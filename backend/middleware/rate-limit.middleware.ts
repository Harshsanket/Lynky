import { createHash } from "node:crypto";
import { getCacheStore } from "../service/redis.client.js";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import type { NextFunction, Request, Response } from "express";
import { env } from "../src/config/env.js";
import { connectDatabase } from "../database/index.database.js";
import { logError, logWarn } from "../service/logger.js";
import { recordHourlyTraffic } from "../service/rate-limit.service.js";
import { CacheRateLimitStore } from "../service/rate-limit-store.service.js";
import { recordTempRateLimitHit } from "../service/temp-metrics.service.js";
import { canUseRedis, refreshRedisHeadroom, reportRedisUnavailable } from "../service/redis-quota.service.js";
import { setRedirectResponseHeaders } from "../src/utils/http-cache.js";
import { getClientIp } from "./proxy-auth.middleware.js";
import { refundRoutineAdminMetric, reserveTrafficQuota, type TrafficScope } from "../service/traffic-quota.service.js";
import { runInBackground } from "../src/utils/background.js";
import { isRoutineAdminSuccess } from "../service/metrics.service.js";

const exemptPaths = new Set([
  "/health",
  "/ready",
  "/api/v1/health",
  "/api/v1/ready",
  "/api/v1/ping",
  "/api/v1/temp-metrics",
  "/api/v1/temp-metrics/reset",
  "/api/v1/temp-metrics/client-redirect",
]);

const trafficScope = (path: string): TrafficScope | undefined => {
  if (/^\/sysadmin\/api(?:\/|$)/.test(path)) return "sysadmin";
  if (/^\/api\/v1\/(?:api|mcp)(?:\/|$)/.test(path)) return "api";
};

const redisCommandCost = (scope: TrafficScope, path: string, method: string): number => {
  // Hourly increment, up to four IP-limit commands, XADD and up to three invalidation attempts.
  if (scope === "api") return 9;
  // Reserve the queue snapshot in addition to the hourly counter and any error metric.
  if (method === "GET" && /^\/sysadmin\/api\/(dashboard|metrics)\/?$/.test(path) && env.METRICS_MODE === "stream") return 3;
  // A manual drain can also check the remaining backlog and read the dashboard queue.
  return method === "POST" && /^\/sysadmin\/api\/metrics\/refresh\/?$/.test(path) ? 16 : 2;
};

let emergencyWindow = 0;
let pendingPublicTraffic = 0;
let recordingPublicTraffic = false;
let emergencyAdminRequests = 0;

const allowEmergency = (units: number): boolean => {
  const window = Math.floor(Date.now() / 60_000);
  if (window !== emergencyWindow) {
    emergencyWindow = window;
    emergencyAdminRequests = 0;
  }
  return (emergencyAdminRequests += units) <= env.SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN;
};

const unavailable = (res: Response): void => {
  res.setHeader("Retry-After", "15");
  res.setHeader("Cache-Control", "no-store");
  res.status(503).json({ success: false, message: "Service is temporarily busy. Please try again." });
};

const rateLimitMessage = "Too many requests. Please try again later.";
const apiWindowMs = 15 * 60 * 1_000;
const apiIpLimit = (scope: "api" | "usage") => env.TRAFFIC_LIMITS.api.per15Minutes > 0 ? rateLimit({
  windowMs: apiWindowMs,
  limit: env.TRAFFIC_LIMITS.api.per15Minutes,
  keyGenerator: (req) => ipKeyGenerator(getClientIp(req)),
  handler: (_req, res) => {
    recordTempRateLimitHit();
    logWarn("rate_limited", { scope, window: "quarter" });
    res.status(429).json({ success: false, message: rateLimitMessage });
  },
  store: new CacheRateLimitStore(`rl:${scope}-ip`, apiWindowMs, !env.isProduction),
  standardHeaders: "draft-8",
  legacyHeaders: false,
}) : null;
const sharedApiIpLimit = apiIpLimit("api");
const usageIpLimit = apiIpLimit("usage");

// Per-client MongoDB windows keep session checks and sign-out available even
// when the dashboard has used its allowance. Activity can occur every 15s.
const sessionLimits = new Map([
  ["GET /sysadmin/api/session", { scope: "session-read", limit: 60 }],
  ["POST /sysadmin/api/session/activity", { scope: "session-activity", limit: 90 }],
  ["POST /sysadmin/api/logout", { scope: "logout", limit: 15 }],
]);

const admitScopedBudget = async (
  res: Response, scope: TrafficScope, units: number, path: string, method: string
): Promise<boolean> => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const quota = await reserveTrafficQuota(
      scope, env.TRAFFIC_LIMITS[scope], units, redisCommandCost(scope, path, method)
    );
    if (quota.retryAt) {
      // A quota denial is in the access log. Sending it to Redis would allow
      // rejected traffic to spend beyond the command budget.
      res.locals.skipRedisRequestMetrics = true;
      logWarn("rate_limited", { scope, window: quota.window });
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((quota.retryAt - Date.now()) / 1_000))));
      res.status(429).json({
        success: false,
        message: quota.window === "month" ? "Monthly Redis budget exhausted." : rateLimitMessage,
      });
      return false;
    }
    const reservation = quota.reservation;
    if (scope === "sysadmin" && reservation) {
      res.once("finish", () => {
        if (isRoutineAdminSuccess(res)) runInBackground(() => refundRoutineAdminMetric(reservation), {
          event: "traffic_quota_refund_failed", maxAttempts: 1,
        });
      });
    }
    return true;
  } catch (error) {
    res.locals.skipRedisRequestMetrics = true;
    logError("traffic_quota_unavailable", error, { scope });
    unavailable(res);
    return false;
  }
};

// Reserve a per-client slot before charging the shared creation budget.
// The Redis counter has a TTL and never stores raw client addresses.
const admitWebCreate = async (req: Request, res: Response): Promise<boolean> => {
  const client = createHash("sha256").update(ipKeyGenerator(getClientIp(req))).digest("hex");
  const limits = [[client, env.WEB_CREATE_PER_IP], ["all", env.WEB_CREATE_PER_MINUTE]] as const;
  res.setHeader("Cache-Control", "no-store");
  try {
    if (env.isProduction && !canUseRedis()) throw new Error("Redis circuit open");
    for (const [scope, limit] of limits) {
      const { count, ttlMs } = await getCacheStore().incrByWithTtl("rl:web-create:" + scope, 1, 60);
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid rate counter");
      if (count > limit) {
        res.locals.skipRedisRequestMetrics = true;
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(ttlMs / 1000))));
        res.status(429).json({ success: false, message: rateLimitMessage });
        return false;
      }
    }
    return true;
  } catch {
    res.locals.skipRedisRequestMetrics = true;
    unavailable(res);
    return false;
  }
};
export const rateLimitMiddleware = async (
  req: Request, res: Response, next: NextFunction
): Promise<void> => {
  const path = (req.path ?? "").toLowerCase();
  const route = path.replace(/\/$/, "");
  if (exemptPaths.has(route)) return next();

  if (req.method === "POST" && route === "/api/v1/urls" && !await admitWebCreate(req, res)) return;
  const scope = trafficScope(path);
  const read = req.method === "GET" || req.method === "HEAD";
  const sessionLimit = scope === "sysadmin" && sessionLimits.get(`${read ? "GET" : req.method} ${route}`);
  if (sessionLimit) {
    res.setHeader("Cache-Control", "no-store");
    const { reserveAdminAttempt, AdminThrottleError } = await import("../service/admin-throttle.service.js");
    try {
      await connectDatabase();
      await reserveAdminAttempt(sessionLimit.scope, ipKeyGenerator(getClientIp(req)), sessionLimit.limit);
    } catch (error) {
      res.locals.skipRedisRequestMetrics = true;
      if (error instanceof AdminThrottleError) {
        recordTempRateLimitHit();
        logWarn("rate_limited", { scope: sessionLimit.scope, window: "quarter" });
        res.setHeader("Retry-After", String(error.retryAfter));
        res.status(429).json({ success: false, message: error.message });
      } else {
        logError("session_limit_unavailable", error, { scope: sessionLimit.scope });
        unavailable(res);
      }
      return;
    }
    res.locals.sessionTraffic = true;
    return next();
  }
  const units = read && route === "/sysadmin/api/dashboard" ? 2 : 1;
  if (scope && !await admitScopedBudget(res, scope, units, path, req.method)) return;

  const redirectCode = ["GET", "HEAD", "POST"].includes(req.method) ? /^\/api\/v1\/r\/([0-9A-Za-z]{1,64})\/?$/i.exec(req.path)?.[1] : undefined;
  if (redirectCode) setRedirectResponseHeaders(res);
  if ((scope || redirectCode) && env.METRICS_MODE === "stream") refreshRedisHeadroom();

  if (!scope) {
    res.locals.redisDegraded = !canUseRedis();
    if (!res.locals.redisDegraded) {
      pendingPublicTraffic++;
      if (!recordingPublicTraffic) {
        recordingPublicTraffic = true;
        runInBackground(async () => {
          try {
            while (pendingPublicTraffic > 0 && canUseRedis()) {
              const count = pendingPublicTraffic;
              pendingPublicTraffic = 0;
              await recordHourlyTraffic(undefined, count);
            }
          } finally {
            recordingPublicTraffic = false;
          }
        }, { event: "public_traffic_counter_failed", maxAttempts: 1 });
      }
    }
    return next();
  }

  try {
    if (env.isProduction && !canUseRedis()) throw new Error("Redis circuit open");
    // Usage reads share the API's monthly Redis budget but have independent
    // hourly and per-IP counters.
    const usageRead = read && route === "/api/v1/api/stats/usage";
    const hourlyScope = usageRead ? "usage" : scope;
    const result = await recordHourlyTraffic(hourlyScope, units);
    const hourLimit = env.TRAFFIC_LIMITS[scope].perHour;
    if (hourLimit) {
      res.setHeader("X-RateLimit-Limit", String(hourLimit));
      res.setHeader("X-RateLimit-Remaining", String(Math.max(0, hourLimit - result.count)));
      res.setHeader("X-RateLimit-Reset", String(Math.floor(Date.now() / 1_000) + result.retryAfterSeconds));

      if (result.count > hourLimit) {
        recordTempRateLimitHit();
        logWarn("rate_limited", { scope: hourlyScope, window: "hour" });
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
        res.status(429).json({ success: false, message: rateLimitMessage });
        return;
      }
    }

    const ipLimit = usageRead ? usageIpLimit : sharedApiIpLimit;
    if (scope === "api" && ipLimit) {
      await ipLimit(req, res, (error?: unknown) => {
        if (!error) return next();
        reportRedisUnavailable();
        res.locals.metricsSuppressed = true;
        unavailable(res);
      });
      return;
    }
    next();
  } catch (error) {
    logError("scoped_rate_limit_failed", error, { scope });
    if (!env.isProduction) return next();
    if (canUseRedis()) reportRedisUnavailable();
    res.locals.redisDegraded = true;
    res.locals.metricsSuppressed = true;

    if (scope === "sysadmin" && allowEmergency(units)) return next();
    unavailable(res);
  }
};

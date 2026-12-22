import { CACHE_METRIC_FIELDS } from "./cache-metric-fields.js";
import { randomUUID } from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import type { Request, Response } from "express";
import {
  ErrorLog,
  MetricsDaily,
  MetricsHour,
  MetricsMinute,
} from "../models/metrics.models.js";
import { getRequestContext } from "./request-context.service.js";
import { METRIC_STREAM_CAPACITY, getCacheStore, type RecordMinuteMetricsInput } from "./redis.client.js";
import { deliverCounterBatch } from "./counter-batch.service.js";
import { flushDueClicks } from "./click-accounting.service.js";
import { scheduleRuntimeSample } from "./telemetry.service.js";
import { env } from "../src/config/env.js";
import { enqueueMetricEvent } from "./metric-stream.service.js";
import { isMetricsPaused } from "./redis-quota.service.js";
import { reserveTrafficQuota } from "./traffic-quota.service.js";
import { getRolledUpStatsSnapshot, markMetricsIncomplete } from "./stats.service.js";
import { logWarn } from "./logger.js";
import { runInBackground } from "../src/utils/background.js";
import {
  getMonthlyMetrics,
  LINK_HISTORY_FIELDS,
  recordMonthlyMetrics,
  REQUEST_ROLLUP_FIELDS,
} from "./monthly-metrics.service.js";

export interface RequestMetricFields {
  cacheHit: number;
  runtimeLookups: number;
  runtimeHits: number;
  redisLookups: number;
  redisHits: number;
  mongoResolutions: number;
  cacheFallbacks: number;
  authFailures: number;
  shortCodeExhausted: number;
  linksGenerated: number;
  linksCreated: number;
  redirects: number;
}

export const emptyRequestMetrics = (): RequestMetricFields => ({
  cacheHit: 0,
  runtimeLookups: 0,
  runtimeHits: 0,
  redisLookups: 0,
  redisHits: 0,
  mongoResolutions: 0,
  cacheFallbacks: 0,
  authFailures: 0,
  shortCodeExhausted: 0,
  linksGenerated: 0,
  linksCreated: 0,
  redirects: 0,
});

export const markRequestMetric = (
  res: Response,
  field: keyof RequestMetricFields,
  amount = 1
): void => {
  const metrics = res.locals.metrics as
    | RequestMetricFields
    | undefined;

  if (metrics) {
    metrics[field] += amount;
  }
};

export const setMetricErrorCode = (
  res: Response,
  errorCode: string,
  message?: string
): void => {
  res.locals.errorCode = errorCode;

  if (message) {
    res.locals.errorMessage = message;
  }
};

const MINUTE_MS = 60_000;
const FLUSH_THROTTLE_MS = 5_000;
const METRIC_TTL_SECONDS = 2 * 60 * 60;
const MINUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ERROR_TTL_MS = 90 * 24 * 60 * 60 * 1000;

let lastFlushAt = 0;

const minuteEpoch = (date = new Date()): number =>
  Math.floor(date.getTime() / MINUTE_MS);

const minuteKey = (epoch: number, route: string): string =>
  `metrics:${epoch}:${route}`;

const pendingMinutesKey = "metrics:pending_minutes";
const minuteRoutesKey = (epoch: number): string =>
  `metrics:minute_routes:${epoch}`;

export const requestRouteLabel = (req: Request): string => {
  const routePath = Array.isArray(req.route?.path)
    ? req.route.path[0]
    : req.route?.path;

  const label =
    routePath !== undefined
      ? `${req.baseUrl}${routePath}`
      : req.baseUrl || "<unmatched>";

  return label.replace(/[^a-zA-Z0-9/:_-]/g, "_").slice(0, 160);
};

const bucketStart = (
  date: Date,
  unit: "hour" | "day"
): Date => {
  const value = new Date(date);

  if (unit === "hour") {
    value.setUTCMinutes(0, 0, 0);
  } else {
    value.setUTCHours(0, 0, 0, 0);
  }

  return value;
};

const rollupInc = (
  values: Record<string, string>,
  fields: readonly string[] = REQUEST_ROLLUP_FIELDS
): Record<string, number> => {
  const inc: Record<string, number> = {};

  for (const field of fields) {
    const value = Number(values[field] ?? 0);

    if (Number.isFinite(value) && value !== 0) {
      inc[field] = value;
    }
  }

  return inc;
};

const rollupUpdate = (
  values: Record<string, string>,
  inc: Record<string, number>
): Record<string, unknown> => {
  const update: Record<string, unknown> = { $inc: inc };
  const min = Number(values.minMs ?? 0);
  const max = Number(values.maxMs ?? 0);

  if (Number.isFinite(min) && values.minMs !== undefined) {
    update.$min = { minMs: min };
  }

  if (Number.isFinite(max) && values.maxMs !== undefined) {
    update.$max = { maxMs: max };
  }

  return update;
};

export const applyMetricRollup = async (
  epoch: number, route: string, values: Record<string, string>, session: ClientSession
): Promise<void> => {
  const inc = rollupInc(values);
  const windowStart = new Date(epoch * MINUTE_MS);
  if (Object.keys(inc).length > 0) {
    const base = { windowStart, route };

    await MetricsMinute.findOneAndUpdate(
      base,
      {
        ...rollupUpdate(values, inc),
        $setOnInsert: {
          expireAt: new Date(windowStart.getTime() + MINUTE_TTL_MS),
        },
      },
      { upsert: true, session }
    );

    const hourStart = bucketStart(windowStart, "hour");

    await MetricsHour.findOneAndUpdate(
      { windowStart: hourStart, route },
      {
        ...rollupUpdate(values, inc),
        $setOnInsert: {
          expireAt: new Date(hourStart.getTime() + HOUR_TTL_MS),
        },
      },
      { upsert: true, session }
    );

    await MetricsDaily.findOneAndUpdate(
      { windowStart: bucketStart(windowStart, "day"), route },
      rollupUpdate(values, inc),
      { upsert: true, session }
    );
  }

  const monthly = {
    ...inc,
    ...rollupInc(values, LINK_HISTORY_FIELDS),
    ...(values.minMs !== undefined ? { minMs: Number(values.minMs) } : {}),
    ...(values.maxMs !== undefined ? { maxMs: Number(values.maxMs) } : {}),
  };
  if (Object.keys(monthly).length > 0) await recordMonthlyMetrics(windowStart, route, monthly, session);
};

const flushOneMinute = async (epoch: number): Promise<void> => {
  const store = getCacheStore();
  const routes = await store.sMembers(minuteRoutesKey(epoch));
  if (routes.length === 0) {
    await store.acknowledgeCounterBatch(minuteKey(epoch, ""), "", { metricIndex: {
      membersKey: minuteRoutesKey(epoch), member: "",
      parentKey: pendingMinutesKey, parentMember: String(epoch),
    } });
  }

  for (const route of routes) {
    await deliverCounterBatch(minuteKey(epoch, route), async (values, session) => {
      await applyMetricRollup(epoch, route, values, session);
    }, { metricIndex: {
      membersKey: minuteRoutesKey(epoch), member: route,
      parentKey: pendingMinutesKey, parentMember: String(epoch),
    } });
  }
};

export const flushOldMetrics = async (
  options: { force?: boolean } = {}
): Promise<void> => {
  const now = Date.now();

  if (!options.force && now - lastFlushAt < FLUSH_THROTTLE_MS) {
    return;
  }

  lastFlushAt = now;

  try {
    const store = getCacheStore();
    const current = minuteEpoch();
    const minutes = await store.sMembers(pendingMinutesKey);

    for (const raw of minutes) {
      const epoch = Number(raw);

      if (!Number.isInteger(epoch) || epoch >= current) {
        continue;
      }

      // Cross-instance lock avoids redundant flushes. The claimed counter
      // batch remains available to retry if a worker loses the lock or exits.
      const lockKey = `metrics:flush:${epoch}`;
      const lockToken = randomUUID();
      const locked = await store.setNx(lockKey, lockToken, 60);

      if (!locked) {
        continue;
      }

      try {
        await flushOneMinute(epoch);
      } finally {
        await store.delIfEquals(lockKey, lockToken).catch(() => {});
      }
    }
  } catch (error) {
    logWarn("metrics_flush_failed", {
      errorCode: "metrics_flush_failed",
      message: (error as Error)?.message ?? String(error),
    });
  }
};

const metricWrites = new Map<string, { input: RecordMinuteMetricsInput; saved: Promise<void> }>();

const queueMetricWrite = (input: RecordMinuteMetricsInput): Promise<void> => {
  const queued = metricWrites.get(input.key);
  if (queued) {
    for (const [field, delta] of Object.entries(input.fields)) {
      queued.input.fields[field] = (queued.input.fields[field] ?? 0) + delta;
    }
    return queued.saved;
  }

  const saved = new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      metricWrites.delete(input.key);
      Promise.resolve().then(() => getCacheStore().recordMinuteMetrics(input)).then(resolve, reject);
    }, 20);
  });
  metricWrites.set(input.key, { input, saved });
  return saved;
};

export const flushMetricsForTests = async (epoch: number): Promise<void> => {
  await flushOneMinute(epoch);
};

const recordErrorLog = async (
  res: Response,
  route: string
): Promise<void> => {
  if (res.statusCode < 500 || mongoose.connection.readyState !== 1) {
    return;
  }

  try {
    await ErrorLog.create({
      at: new Date(),
      route,
      status: res.statusCode,
      errorCode:
        typeof res.locals.errorCode === "string"
          ? res.locals.errorCode
          : null,
      requestId: getRequestContext()?.requestId ?? null,
      message:
        typeof res.locals.errorMessage === "string"
          ? res.locals.errorMessage
          : "Internal server error",
      expireAt: new Date(Date.now() + ERROR_TTL_MS),
    });
  } catch (error) {
    logWarn("error_log_write_failed", {
      errorCode: "error_log_write_failed",
      message: (error as Error)?.message ?? String(error),
    });
  }
};

export const markRoutineAdminSuccess = (res: Response): void => {
  res.locals.routineAdminSuccess = true;
};

export const isRoutineAdminSuccess = (res: Response): boolean =>
  res.locals.routineAdminSuccess === true && res.statusCode >= 200 && res.statusCode < 300;

const flushLegacyMetrics = async (): Promise<void> => {
  if (env.METRICS_MODE === "legacy") await Promise.all([flushOldMetrics(), flushDueClicks()]);
};

export const recordRequestMetrics = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (isRoutineAdminSuccess(res)) return;

  const route = requestRouteLabel(req);
  if (res.locals.skipRedisRequestMetrics) {
    await recordErrorLog(res, route);
    return;
  }

  const fields: Record<string, number> = {};
  if (res.statusCode >= 500) fields.status5xx = 1;
  else if (res.statusCode === 429) fields.status429 = 1;
  else if (res.statusCode >= 400) fields.status4xx = 1;

  const metrics = res.locals.metrics as RequestMetricFields | undefined;
  for (const [field, amount] of Object.entries(metrics ?? {})) {
    if (amount > 0) fields[field] = amount;
  }
  const hasMetrics = res.locals.successfulRedirect === true || Object.keys(fields).length > 0;
  if (res.locals.metricsSuppressed || isMetricsPaused()) {
    if (hasMetrics) markMetricsIncomplete();
    await recordErrorLog(res, route);
    return;
  }
  // Legacy mode drains earlier buckets on later traffic, even when the
  // current response contributes no metrics of its own.
  if (!hasMetrics) {
    if (res.locals.sessionTraffic) return;
    return flushLegacyMetrics();
  }

  const recordedAt = Date.now();
  const epoch = minuteEpoch(new Date(recordedAt));
  try {
    if (env.METRICS_MODE === "stream") {
      // Session checks use MongoDB. Only a reportable failure needs a Redis
      // reservation, and a full metrics budget must never block sign-out.
      if (res.locals.sessionTraffic && env.TRAFFIC_LIMITS.sysadmin.monthlyRedisCommands) {
        const quota = await reserveTrafficQuota("sysadmin", env.TRAFFIC_LIMITS.sysadmin, 0, 1);
        if (quota.retryAt) return recordErrorLog(res, route);
      }
      await enqueueMetricEvent({
        epoch,
        recordedAt,
        route,
        fields,
        ...(res.locals.successfulRedirect ? { click: { success: true, codeHash: null } } : {}),
      });
    } else {
      await queueMetricWrite({
        key: minuteKey(epoch, route),
        pendingKey: pendingMinutesKey,
        routesKey: minuteRoutesKey(epoch),
        ttlSeconds: METRIC_TTL_SECONDS,
        epoch: String(epoch),
        route,
        fields,
      });
    }
  } catch (error) {
    markMetricsIncomplete();
    logWarn("metrics_record_failed", {
      errorCode: "metrics_record_failed",
      message: (error as Error)?.message ?? String(error),
    });
  }

  await recordErrorLog(res, route);
  await flushLegacyMetrics();
};

export const metricsMiddleware = (
  req: Request,
  res: Response,
  next: () => void
): void => {
  res.locals.metrics = emptyRequestMetrics();
  // Sample traffic without opening MongoDB for a cache-only instance.
  if (mongoose.connection.readyState === 1) scheduleRuntimeSample();

  res.on("finish", () => {
    if (mongoose.connection.readyState === 1) scheduleRuntimeSample();
    runInBackground(
      () => recordRequestMetrics(req, res),
      {
        event: "metrics_background_failed",
        errorCode: "metrics_background_failed",
        maxAttempts: 1,
      }
    );
  });

  next();
};

const readQueue = async () => {
  if (env.METRICS_MODE !== "stream" || isMetricsPaused()) return null;
  try {
    const { pending, oldestId } = await getCacheStore().metricQueueState();
    return {
      pending,
      capacity: METRIC_STREAM_CAPACITY,
      checkedAt: new Date().toISOString(),
      oldestAt: oldestId ? new Date(Number(oldestId.split("-")[0])).toISOString() : null,
    };
  } catch {
    logWarn("metrics_queue_read_failed");
    return null;
  }
};

const measureDatabaseLatency = async () => {
  const region = process.env.VERCEL_REGION || "local";
  const db = mongoose.connection.db;
  if (!db) return { region, pingMs: null };
  const start = performance.now();
  try {
    await db.command({ ping: 1 }, { timeoutMS: 1000 });
    return { region, pingMs: Math.round((performance.now() - start) * 10) / 10 };
  } catch {
    return { region, pingMs: null };
  }
};

export const getDashboardMetrics = async () => {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (env.METRICS_MODE === "legacy" && !isMetricsPaused()) await flushOldMetrics();

  const [monthlyMetrics, stats, totals, telemetry, queue, database] = await Promise.all([
    getMonthlyMetrics(),
    getRolledUpStatsSnapshot(),
    MetricsMinute.aggregate<RequestMetricFields>([
      { $match: { windowStart: { $gte: since }, route: { $ne: "__telemetry__" } } },
      { $group: { _id: null,
        ...Object.fromEntries(CACHE_METRIC_FIELDS.map(field => [field, { $sum: `$${field}` }])),
        shortCodeExhausted: { $sum: "$shortCodeExhausted" } } },
    ]),
    MetricsMinute.find({ route: "__telemetry__", windowStart: { $gte: since } })
      .select({ _id: 0, windowStart: 1, eventLoopLagP99Ms: 1, rssMb: 1, sampleCount: 1 })
      .sort({ windowStart: 1 }).lean(),
    readQueue(),
    measureDatabaseLatency(),
  ]);
  return {
    monthlyMetrics, stats, telemetry, database, queue,
    mode: env.METRICS_MODE, paused: isMetricsPaused(),
    cache: Object.fromEntries(CACHE_METRIC_FIELDS.map(field => [field, totals[0]?.[field] ?? 0])) as Record<typeof CACHE_METRIC_FIELDS[number], number>,
    shortCodeExhausted: totals[0]?.shortCodeExhausted ?? 0,
  };
};

export type DashboardMetrics = Awaited<ReturnType<typeof getDashboardMetrics>>;

export const listErrors = async (limit = 100) =>
  ErrorLog.find({})
    .sort({ at: -1 })
    .limit(Math.min(Math.max(limit, 1), 500))
    .lean();

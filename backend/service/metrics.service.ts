import { randomUUID } from "node:crypto";
import type { ClientSession } from "mongoose";
import type { Request, Response } from "express";
import {
  ErrorLog,
  MetricsDaily,
  MetricsHour,
  MetricsMinute,
} from "../models/metrics.models.js";
import { getRequestContext } from "./request-context.service.js";
import { getCacheStore, type RecordMinuteMetricsInput } from "./redis.client.js";
import { deliverCounterBatch } from "./counter-batch.service.js";
import { flushDueClicks } from "./click-accounting.service.js";
import { env } from "../src/config/env.js";
import { enqueueMetricEvent, type StreamMetricEvent } from "./metric-stream.service.js";
import { isMetricsPaused } from "./redis-quota.service.js";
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
  cacheMiss: number;
  redisHit: number;
  redisMiss: number;
  mongoCalls: number;
  redisCalls: number;
  authFailures: number;
  shortCodeExhausted: number;
  linksGenerated: number;
  linksCreated: number;
  redirects: number;
}

export const emptyRequestMetrics = (): RequestMetricFields => ({
  cacheHit: 0,
  cacheMiss: 0,
  redisHit: 0,
  redisMiss: 0,
  mongoCalls: 0,
  redisCalls: 0,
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
  if (Object.keys(inc).length === 0) return;
  const windowStart = new Date(epoch * MINUTE_MS);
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

  await recordMonthlyMetrics(windowStart, route, {
    ...inc,
    ...rollupInc(values, LINK_HISTORY_FIELDS),
    ...(values.minMs !== undefined ? { minMs: Number(values.minMs) } : {}),
    ...(values.maxMs !== undefined ? { maxMs: Number(values.maxMs) } : {}),
  }, session);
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
    queued.input.maxDurationMs = Math.max(queued.input.maxDurationMs ?? queued.input.durationMs, input.durationMs);
    queued.input.durationMs = Math.min(queued.input.durationMs, input.durationMs);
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
  if (res.statusCode < 500) {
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

/**
 * Record one request in the current minute bucket. The bucket is flushed into
 * Mongo by later requests; there is intentionally no per-request Mongo write
 * for successful requests.
 */
export const markRoutineAdminSuccess = (res: Response): void => {
  res.locals.routineAdminSuccess = true;
};

export const isRoutineAdminSuccess = (res: Response): boolean =>
  res.locals.routineAdminSuccess === true && res.statusCode >= 200 && res.statusCode < 300;

export const recordRequestMetrics = async (
  req: Request,
  res: Response,
  durationMs: number
): Promise<void> => {
  if (isRoutineAdminSuccess(res) || res.locals.skipRedisRequestMetrics) return;
  if (res.locals.metricsSuppressed || isMetricsPaused()) {
    markMetricsIncomplete();
    return;
  }

  const route = requestRouteLabel(req);
  const recordedAt = Date.now();
  const epoch = minuteEpoch(new Date(recordedAt));
  const metrics = (res.locals.metrics as RequestMetricFields | undefined) ??
    emptyRequestMetrics();

  try {
    const key = minuteKey(epoch, route);
    const roundedDuration = Math.round(durationMs);
    const fields: Record<string, number> = {
      requests: 1,
      latencyCount: 1,
    };

    if (roundedDuration > 0) {
      fields.latencySum = roundedDuration;
    }

    if (res.statusCode >= 200 && res.statusCode < 400) {
      fields.success = 1;
    } else {
      fields.failed = 1;
    }

    if (res.statusCode >= 500) {
      fields.status5xx = 1;
      fields.errorCount = 1;
    } else if (res.statusCode === 429) {
      fields.status429 = 1;
    } else if (res.statusCode >= 400) {
      fields.status4xx = 1;
    }

    for (const [field, amount] of Object.entries(metrics)) {
      if (amount > 0) {
        fields[field] = (fields[field] ?? 0) + amount;
      }
    }

    if (env.METRICS_MODE === "stream") {
      const click = res.locals.redirectClick as StreamMetricEvent["click"];
      await enqueueMetricEvent({
        epoch,
        recordedAt,
        route,
        durationMs: roundedDuration,
        fields,
        ...(click ? { click } : {}),
      });
    } else {
      await queueMetricWrite({
        key,
        pendingKey: pendingMinutesKey,
        routesKey: minuteRoutesKey(epoch),
        ttlSeconds: METRIC_TTL_SECONDS,
        epoch: String(epoch),
        route,
        durationMs: roundedDuration,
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
  if (env.METRICS_MODE === "legacy") await Promise.all([flushOldMetrics(), flushDueClicks()]);
};

export const metricsMiddleware = (
  req: Request,
  res: Response,
  next: () => void
): void => {
  res.locals.metrics = emptyRequestMetrics();
  const startedAt = performance.now();

  res.on("finish", () => {
    runInBackground(
      () =>
        recordRequestMetrics(
          req,
          res,
          performance.now() - startedAt
        ),
      {
        event: "metrics_background_failed",
        errorCode: "metrics_background_failed",
        maxAttempts: 1,
      }
    );
  });

  next();
};

export interface LatencySummary {
  avgMs: number;
  minMs: number;
  maxMs: number;
}

export interface DashboardMetrics {
  monthlyMetrics: Awaited<ReturnType<typeof getMonthlyMetrics>>;
  stats: Awaited<ReturnType<typeof getRolledUpStatsSnapshot>>;
  hourly: Array<Record<string, any>>;
  daily: Array<Record<string, any>>;
  latestMinute: Record<string, any> | null;
  telemetry: Array<Record<string, any>>;
  errors: Array<Record<string, any>>;
  cache: {
    cacheHit: number;
    cacheMiss: number;
    redisHit: number;
    redisMiss: number;
  };
  shortCodeExhausted: number;
  latency: {
    create: LatencySummary;
    redirect: LatencySummary;
  };
}

const CREATE_ROUTES = new Set([
  "/api/v1/urls",
  "/api/v1/api/urls",
]);
const REDIRECT_ROUTES = new Set(["/:code", "/api/v1/r/:code"]);

const summarizeLatency = (
  entries: Array<Record<string, any>>
): LatencySummary => {
  let sum = 0;
  let count = 0;
  let min = Infinity;
  let max = 0;

  for (const entry of entries) {
    sum += entry.latencySum ?? 0;
    count += entry.latencyCount ?? 0;

    if ((entry.latencyCount ?? 0) > 0) {
      min = Math.min(min, entry.minMs ?? 0);
      max = Math.max(max, entry.maxMs ?? 0);
    }
  }

  return {
    avgMs: count > 0 ? Math.round((sum / count) * 100) / 100 : 0,
    minMs: count > 0 ? min : 0,
    maxMs: count > 0 ? max : 0,
  };
};

export const getDashboardMetrics = async (): Promise<DashboardMetrics> => {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (env.METRICS_MODE === "legacy" && !isMetricsPaused()) await flushOldMetrics();
  const monthlyMetrics = await getMonthlyMetrics();
  const stats = await getRolledUpStatsSnapshot();
  const hourly = await MetricsHour.find({
    windowStart: { $gte: since },
  })
    .sort({ windowStart: -1 })
    .limit(500)
    .lean();
  const daily = await MetricsDaily.find({})
    .sort({ windowStart: -1 })
    .limit(30)
    .lean();
  const latestMinute = await MetricsMinute.findOne({})
    .sort({ windowStart: -1 })
    .lean();
  const telemetry = await MetricsMinute.find({
    route: "__telemetry__",
    windowStart: { $gte: since },
  })
    .select({ _id: 0, windowStart: 1, eventLoopLagP99Ms: 1, rssMb: 1 })
    .sort({ windowStart: 1 })
    .lean();
  const errors = await listErrors(100);

  const cache = hourly.reduce(
    (acc, entry) => ({
      cacheHit: acc.cacheHit + (entry.cacheHit ?? 0),
      cacheMiss: acc.cacheMiss + (entry.cacheMiss ?? 0),
      redisHit: acc.redisHit + (entry.redisHit ?? 0),
      redisMiss: acc.redisMiss + (entry.redisMiss ?? 0),
    }),
    { cacheHit: 0, cacheMiss: 0, redisHit: 0, redisMiss: 0 }
  );
  const shortCodeExhausted = hourly.reduce(
    (sum, entry) => sum + (entry.shortCodeExhausted ?? 0),
    0
  );

  return {
    monthlyMetrics,
    stats,
    hourly,
    daily,
    latestMinute,
    telemetry,
    errors,
    cache,
    shortCodeExhausted,
    latency: {
      create: summarizeLatency(
        hourly.filter((entry) => CREATE_ROUTES.has(entry.route))
      ),
      redirect: summarizeLatency(
        hourly.filter((entry) => REDIRECT_ROUTES.has(entry.route))
      ),
    },
  };
};

export const listErrors = async (limit = 100) =>
  ErrorLog.find({})
    .sort({ at: -1 })
    .limit(Math.min(Math.max(limit, 1), 500))
    .lean();

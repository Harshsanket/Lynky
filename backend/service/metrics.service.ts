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
import { getCacheStore, type RecordMinuteMetricsInput } from "./redis.client.js";
import { deliverCounterBatch } from "./counter-batch.service.js";
import { flushDueClicks } from "./click-accounting.service.js";
import { env } from "../src/config/env.js";
import { enqueueMetricEvent } from "./metric-stream.service.js";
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
  authFailures: number;
  shortCodeExhausted: number;
  linksGenerated: number;
  linksCreated: number;
  redirects: number;
}

export const emptyRequestMetrics = (): RequestMetricFields => ({
  cacheHit: 0,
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
  if (!hasMetrics) return flushLegacyMetrics();

  const recordedAt = Date.now();
  const epoch = minuteEpoch(new Date(recordedAt));
  try {
    if (env.METRICS_MODE === "stream") {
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

  res.on("finish", () => {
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
  };
  shortCodeExhausted: number;
}

export const getDashboardMetrics = async (): Promise<DashboardMetrics> => {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (env.METRICS_MODE === "legacy" && !isMetricsPaused()) await flushOldMetrics();

  const [monthlyMetrics, stats, hourly, daily, latestMinute, telemetry, errors] = await Promise.all([
    getMonthlyMetrics(),
    getRolledUpStatsSnapshot(),
    MetricsHour.find({
      windowStart: { $gte: since },
    })
      .sort({ windowStart: -1 })
      .limit(500)
      .lean(),
    MetricsDaily.find({})
      .sort({ windowStart: -1 })
      .limit(30)
      .lean(),
    MetricsMinute.findOne({})
      .sort({ windowStart: -1 })
      .lean(),
    MetricsMinute.find({
      route: "__telemetry__",
      windowStart: { $gte: since },
    })
      .select({ _id: 0, windowStart: 1, eventLoopLagP99Ms: 1, rssMb: 1 })
      .sort({ windowStart: 1 })
      .lean(),
    listErrors(100),
  ]);

  const cache = { cacheHit: hourly.reduce((sum, entry) => sum + (entry.cacheHit ?? 0), 0) };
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
  };
};

export const listErrors = async (limit = 100) =>
  ErrorLog.find({})
    .sort({ at: -1 })
    .limit(Math.min(Math.max(limit, 1), 500))
    .lean();

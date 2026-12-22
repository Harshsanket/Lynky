import { CACHE_METRIC_FIELDS } from "./cache-metric-fields.js";
import type { ClientSession } from "mongoose";
import { MetricsMonthly } from "../models/metrics.models.js";
import type { IMonthlyMetricRollup } from "../models/metrics.models.js";
import { env } from "../src/config/env.js";
import { decryptMonthlyMetrics, encryptMonthlyMetrics } from "./encryption.service.js";

// Historical snapshots and pending batches can still include these counters.
const HISTORICAL_FIELDS = [
  "requests", "success", "failed", "latencyCount", "latencySum", "errorCount",
  "cacheMiss", "redisHit", "redisMiss", "mongoCalls", "redisCalls",
] as const;
const ACTIVE_ROUTE_FIELDS = [
  "status4xx", "status5xx", "status429",
  ...CACHE_METRIC_FIELDS,
  "authFailures", "shortCodeExhausted",
] as const;

export const REQUEST_ROLLUP_FIELDS = [...ACTIVE_ROUTE_FIELDS, ...HISTORICAL_FIELDS] as const;

export const LINK_HISTORY_FIELDS = ["linksGenerated", "linksCreated", "redirects"] as const;
const ROLLUP_FIELDS = [...REQUEST_ROLLUP_FIELDS, ...LINK_HISTORY_FIELDS] as const;

const PEAK_FIELDS = [
  "eventLoopLagP99Ms", "eventLoopLagMaxMs", "rssMb", "heapUsedMb",
] as const;

const LEGACY_CREATE_ROUTES = new Set(["/api/v1/urls", "/api/v1/api/urls"]);
const LEGACY_REDIRECT_ROUTES = new Set(["/:code", "/api/v1/r/:code"]);

type MetricValues = Partial<Record<
  (typeof ROLLUP_FIELDS)[number] | (typeof PEAK_FIELDS)[number] | "minMs" | "maxMs",
  number
>>;

interface MonthlySnapshot {
  metrics: MetricValues;
  trackedSince?: string;
  perKeyLimit?: { recordedAt: string; value: number };
  hasLegacy?: boolean;
}

type StoredMonth = Pick<IMonthlyMetricRollup, "_id" | "route" | "windowStart" |
  "encryptedMetrics" | "revision" | "updatedAt"> & MetricValues;

const numericFields = [...ROLLUP_FIELDS, ...PEAK_FIELDS, "minMs", "maxMs"] as const;
const cleartextFields = Object.fromEntries(
  [...REQUEST_ROLLUP_FIELDS, ...PEAK_FIELDS, "minMs", "maxMs"].map((field) => [field, 1])
);

const monthStart = (date: Date): Date =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));

const contextFor = (date: Date, route: string): string =>
  JSON.stringify([date.toISOString(), route]);

const mergeMetrics = (target: MetricValues, incoming: MetricValues): void => {
  if (incoming.latencyCount && incoming.minMs !== undefined) {
    target.minMs = target.minMs === undefined
      ? incoming.minMs
      : Math.min(target.minMs, incoming.minMs);
  }

  for (const field of ["maxMs", ...PEAK_FIELDS] as const) {
    const value = incoming[field];
    if (value !== undefined) target[field] = Math.max(target[field] ?? 0, value);
  }

  for (const field of ROLLUP_FIELDS) {
    const value = incoming[field];
    if (value !== undefined) target[field] = (target[field] ?? 0) + value;
  }
};

const hasCleartext = (row: StoredMonth): boolean =>
  numericFields.some((field) => row[field] !== undefined);

const readSnapshot = (row: StoredMonth): MonthlySnapshot => {
  const snapshot = row.encryptedMetrics
    ? JSON.parse(decryptMonthlyMetrics(row.encryptedMetrics, contextFor(row.windowStart, row.route))) as MonthlySnapshot
    : { metrics: {} };

  if (hasCleartext(row)) {
    const legacy: MetricValues = {};
    for (const field of numericFields) {
      const value = row[field];
      if (typeof value === "number" && Number.isFinite(value)) legacy[field] = value;
    }
    if (LEGACY_CREATE_ROUTES.has(row.route)) legacy.linksGenerated = legacy.success ?? 0;
    if (LEGACY_REDIRECT_ROUTES.has(row.route)) legacy.redirects = legacy.success ?? 0;
    mergeMetrics(snapshot.metrics, legacy);
    snapshot.hasLegacy = true;
  }

  return snapshot;
};

// Use a compare-and-swap because MongoDB cannot increment encrypted fields.
// The unique route/month index arbitrates simultaneous inserts.
const updateSnapshot = async (
  windowStart: Date,
  route: string,
  update?: (snapshot: MonthlySnapshot) => void,
  session?: ClientSession
): Promise<MonthlySnapshot> => {
  const key = { windowStart, route };
  const sessionOptions = session ? { session } : {};

  for (let attempt = 0; attempt < 12; attempt++) {
    const row = await MetricsMonthly.findOne(key, null, sessionOptions).lean<StoredMonth>();
    if (row?.encryptedMetrics && !hasCleartext(row) && !update) {
      return readSnapshot(row);
    }

    const snapshot: MonthlySnapshot = row ? readSnapshot(row) : { metrics: {} };
    update?.(snapshot);
    const encryptedMetrics = encryptMonthlyMetrics(
      JSON.stringify(snapshot),
      contextFor(windowStart, route)
    );

    if (row) {
      const result = await MetricsMonthly.updateOne(
        {
          _id: row._id,
          revision: row.revision ?? { $exists: false },
          ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
        },
        {
          $set: { encryptedMetrics, revision: (row.revision ?? 0) + 1 },
          $unset: cleartextFields,
        },
        sessionOptions
      );
      if (result.matchedCount === 1) return snapshot;
      continue;
    }

    try {
      const result = await MetricsMonthly.updateOne(
        key,
        { $setOnInsert: { ...key, encryptedMetrics, revision: 1 } },
        { upsert: true, setDefaultsOnInsert: false, ...sessionOptions }
      );
      if (result.upsertedCount === 1) return snapshot;
    } catch (error) {
      if (session) throw error;
      if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) {
        throw error;
      }
    }
  }

  throw new Error("Monthly metrics could not be saved after concurrent updates");
};

export const recordMonthlyMetrics = async (
  at: Date,
  route: string,
  metrics: MetricValues,
  session?: ClientSession
): Promise<void> => {
  const recordedAt = at.toISOString();
  await updateSnapshot(monthStart(at), route, (snapshot) => {
    mergeMetrics(snapshot.metrics, metrics);
    if (route === "__telemetry__") return;

    if (!snapshot.trackedSince || recordedAt < snapshot.trackedSince) {
      snapshot.trackedSince = recordedAt;
    }
    if (!snapshot.perKeyLimit || recordedAt >= snapshot.perKeyLimit.recordedAt) {
      snapshot.perKeyLimit = { recordedAt, value: env.API_KEY_MONTHLY_LIMIT };
    }
  }, session);
};

const monthName = (date: Date): string => date.toISOString().slice(0, 7);

export const getMonthlyMetrics = async (month?: string, now = new Date()) => {
  const currentStart = monthStart(now);
  const currentMonth = monthName(currentStart);
  const windowStart = month ? new Date(`${month}-01T00:00:00Z`) : currentStart;
  const selectedMonth = monthName(windowStart);
  const isCurrent = selectedMonth === currentMonth;

  const [rows, previous, next] = await Promise.all([
    MetricsMonthly.find({ windowStart }).lean<StoredMonth[]>(),
    MetricsMonthly.findOne({ windowStart: { $lt: windowStart } })
      .select({ windowStart: 1, _id: 0 }).sort({ windowStart: -1 }).lean(),
    isCurrent ? null : MetricsMonthly.findOne({
      windowStart: { $gt: windowStart, $lt: currentStart },
    }).select({ windowStart: 1, _id: 0 }).sort({ windowStart: 1 }).lean(),
  ]);

  const entry: MonthlySnapshot = { metrics: {} };
  for (const row of rows) {
    const snapshot = hasCleartext(row)
      ? await updateSnapshot(row.windowStart, row.route)
      : readSnapshot(row);
    mergeMetrics(entry.metrics, snapshot.metrics);
    if (snapshot.hasLegacy) entry.hasLegacy = true;
    if (snapshot.trackedSince && (!entry.trackedSince || snapshot.trackedSince < entry.trackedSince)) {
      entry.trackedSince = snapshot.trackedSince;
    }
    if (snapshot.perKeyLimit && (!entry.perKeyLimit ||
        snapshot.perKeyLimit.recordedAt > entry.perKeyLimit.recordedAt)) {
      entry.perKeyLimit = snapshot.perKeyLimit;
    }
  }

  const { metrics } = entry;
  const totals = Object.fromEntries(
    [...ACTIVE_ROUTE_FIELDS, ...LINK_HISTORY_FIELDS].map((field) => [field, metrics[field] ?? 0])
  );
  const peaks = Object.fromEntries(
    PEAK_FIELDS.map((field) => [field, metrics[field] ?? null])
  ) as Record<(typeof PEAK_FIELDS)[number], number | null>;

  return {
    currentMonth,
    previousMonth: previous ? monthName(previous.windowStart) : null,
    nextMonth: isCurrent ? null : (next ? monthName(next.windowStart) : currentMonth),
    month: {
      month: selectedMonth,
      hasData: rows.length > 0,
      hasLegacy: entry.hasLegacy ?? false,
      trackedSince: entry.trackedSince ?? null,
      perKeyLimit: entry.perKeyLimit?.value ?? (isCurrent ? env.API_KEY_MONTHLY_LIMIT : null),
      metrics: {
        ...metrics,
        ...totals,
        ...peaks,
        linksCreated: entry.trackedSince ? (metrics.linksCreated ?? 0) : null,
        ...(metrics.latencyCount ? { avgMs: (metrics.latencySum ?? 0) / metrics.latencyCount } : {}),
      },
    },
  };
};

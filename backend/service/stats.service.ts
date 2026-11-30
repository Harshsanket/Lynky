import mongoose from "mongoose";
import { Stats } from "../models/stats.models.js";
import { connectDatabase } from "../database/index.database.js";
import { getCacheStore } from "./redis.client.js";
import { env } from "../src/config/env.js";
import { readStreamMetricBatches } from "./metric-stream.service.js";
import { getCommittedStreamBatches } from "./counter-batch.service.js";
import { canUseRedis, hasRedisHeadroom } from "./redis-quota.service.js";
import { pendingGlobalKey } from "./click-keys.js";
import { runInBackground } from "../src/utils/background.js";

/**
 * Public aggregate counters.
 *
 * A short-lived in-process cache with a single-flight promise keeps the home
 * page (and `/status`) from querying MongoDB on every visit. Redis holds only
 * unflushed deltas, never the authoritative totals.
 */
interface RolledUpStats {
  totalLinks: number;
  totalRedirects: number;
  totalClicksAttempts: number;
  totalClicksSuccess: number;
  totalClicksFailed: number;
  metricsRolledUpAt?: Date;
  metricsIncompleteMonths?: string[];
}

export interface StatsSnapshot extends RolledUpStats {
  pendingRedirects: number;
  stale?: boolean;
  pendingRedirectsStale?: boolean;
}

const CACHE_TTL_MS = 30_000;

let cache: { value: StatsSnapshot; expiresAt: number } | null = null;
let inflight: Promise<StatsSnapshot> | null = null;

const PENDING_LIMIT = 192;
const isStreamConfigured = () => env.METRICS_MODE === "stream" || Boolean(env.QSTASH_METRICS);

const readPendingGlobal = async (): Promise<{ count: number; stale: boolean }> => {
  if (!canUseRedis() || !hasRedisHeadroom()) return { count: 0, stale: true };

  try {
    const store = getCacheStore();
    const legacy = await store.hGetAll(pendingGlobalKey);
    let count = Number(legacy.success ?? 0) || 0;
    if (!isStreamConfigured()) return { count, stale: false };

    const entries = await readStreamMetricBatches(PENDING_LIMIT + 1);
    const batches = new Map(entries.slice(0, PENDING_LIMIT).map(({ batch }) => [batch.id, batch]));
    const committed = await getCommittedStreamBatches([...batches.keys()]);
    for (const [id, batch] of batches) {
      if (!committed.has(id)) count += batch.events.filter((event) => event.click?.success).length;
    }
    return { count, stale: entries.length > PENDING_LIMIT };
  } catch {
    return { count: 0, stale: true };
  }
};

export const getRolledUpStatsSnapshot = async (): Promise<RolledUpStats> => {
  await connectDatabase();

  const stats = await Stats.findOne({ key: "global" }).lean();

  return {
    totalLinks: stats?.totalLinks ?? 0,
    totalRedirects: stats?.totalRedirects ?? 0,
    totalClicksAttempts: stats?.totalClicksAttempts ?? 0,
    totalClicksSuccess: stats?.totalClicksSuccess ?? 0,
    totalClicksFailed: stats?.totalClicksFailed ?? 0,
    ...(stats?.metricsRolledUpAt ? { metricsRolledUpAt: stats.metricsRolledUpAt } : {}),
    ...(stats?.metricsIncompleteMonths?.length ? { metricsIncompleteMonths: stats.metricsIncompleteMonths } : {}),
  };
};

const readStats = async (): Promise<StatsSnapshot> => {
  const stats = await getRolledUpStatsSnapshot();
  const pending = await readPendingGlobal();
  return {
    ...stats,
    pendingRedirects: pending.count,
    ...(pending.stale ? { pendingRedirectsStale: true } : {}),
  };
};

export const getStatsSnapshot = async (
  options: { force?: boolean; cachedOnly?: boolean } = {}
): Promise<StatsSnapshot> => {
  const now = Date.now();
  if (options.cachedOnly) {
    if (!cache) throw new Error("Public stats snapshot is unavailable");
    return { ...cache.value, stale: true };
  }

  if (!options.force && cache && cache.expiresAt > now) {
    return cache.value;
  }

  if (inflight) {
    return inflight;
  }

  inflight = readStats()
    .then((value) => {
      cache = { value, expiresAt: Date.now() + CACHE_TTL_MS };
      return value;
    })
    .catch((error) => {
      if (cache) {
        return { ...cache.value, stale: true };
      }

      throw error;
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
};

let totalLinksCache: { totalLinks: number; expiresAt: number } | undefined;
let totalLinksRequest: Promise<{ totalLinks: number; stale?: boolean }> | undefined;

export const getTotalLinksSnapshot = async (
  cachedOnly = false
): Promise<{ totalLinks: number; stale?: boolean }> => {
  if (cachedOnly) {
    if (totalLinksCache) return { totalLinks: totalLinksCache.totalLinks, stale: true };
    throw new Error("Public link count snapshot is unavailable");
  }
  if (totalLinksCache && totalLinksCache.expiresAt > Date.now()) return totalLinksCache;
  totalLinksRequest ??= connectDatabase().then(async () => {
    const stats = await Stats.findOne({ key: "global" }, { totalLinks: 1 }).lean();
    const totalLinks = stats?.totalLinks ?? 0;
    setCachedTotalLinks(totalLinks);
    return { totalLinks };
  }).catch((error: unknown) => {
    if (totalLinksCache) return { totalLinks: totalLinksCache.totalLinks, stale: true };
    throw error;
  }).finally(() => { totalLinksRequest = undefined; });
  return totalLinksRequest;
};

let gapSaved: string | undefined;
let gapAttemptAfter = 0;
export const markMetricsIncomplete = (): void => {
  if (!env.isProduction || mongoose.connection.readyState !== 1 || Date.now() < gapAttemptAfter) return;

  const month = new Date().toISOString().slice(0, 7);
  if (gapSaved === month) return;
  gapAttemptAfter = Date.now() + 5 * 60_000;
  runInBackground(async () => {
    await Stats.updateOne({ key: "global" }, { $addToSet: { metricsIncompleteMonths: month } }, {
      upsert: true, timeoutMS: 1000,
    });
    gapSaved = month;
    invalidateStatsCache();
  }, { event: "metrics_incomplete_marker_failed", maxAttempts: 1 });
};

export const invalidateStatsCache = (): void => {
  if (cache) {
    cache.expiresAt = 0;
  }
};

export const setCachedTotalLinks = (totalLinks: number): void => {
  totalLinksCache = { totalLinks, expiresAt: Date.now() + CACHE_TTL_MS };
  if (cache) {
    cache = {
      value: { ...cache.value, totalLinks },
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
  }
};

const incrementOnce = async (amount: number) =>
  Stats.findOneAndUpdate(
    { key: "global" },
    {
      $inc: {
        totalLinks: amount,
      },
    },
    {
      upsert: true,
      returnDocument: "after",
      setDefaultsOnInsert: true,
    }
  ).lean();

const incrementTotalLinksBy = async (
  amount: number
): Promise<number> => {
  try {
    const stats = await incrementOnce(amount);
    const totalLinks = stats?.totalLinks ?? 0;

    setCachedTotalLinks(totalLinks);

    return totalLinks;
  } catch (error: any) {
    // Two first-ever requests can race on the unique `key` index; retry once
    // now that the document exists.
    if (error?.code === 11000) {
      const stats = await incrementOnce(amount);
      const totalLinks = stats?.totalLinks ?? 0;

      setCachedTotalLinks(totalLinks);

      return totalLinks;
    }

    throw error;
  }
};

export const incrementTotalLinks = async (): Promise<number> =>
  incrementTotalLinksBy(1);

/*
 * Create-path side effects are delivered after the response. Bursts are
 * coalesced into a single Mongo `$inc` so background stats work does not
 * compete with the create path or issue one write per successful link.
 */
let pendingTotalLinks = 0;
let totalLinksFlushScheduled = false;
const TOTAL_LINKS_COALESCE_MS = 25;

const flushScheduledTotalLinks = async (): Promise<void> => {
  let succeeded = false;

  try {
    await new Promise((resolve) => {
      setTimeout(resolve, TOTAL_LINKS_COALESCE_MS);
    });

    for (let attempt = 1; attempt <= 3; attempt++) {
      const amount = pendingTotalLinks;
      pendingTotalLinks = 0;

      if (amount <= 0) {
        return;
      }

      try {
        await incrementTotalLinksBy(amount);
        succeeded = true;
        break;
      } catch (error) {
        // Put the amount back so a retry (or the next create) cannot lose it.
        pendingTotalLinks += amount;

        if (attempt === 3) {
          throw error;
        }

        await new Promise((resolve) => {
          setTimeout(resolve, 50 * attempt);
        });
      }
    }
  } finally {
    totalLinksFlushScheduled = false;
  }

  if (succeeded && pendingTotalLinks > 0) {
    scheduleTotalLinksFlush();
  }
};

const scheduleTotalLinksFlush = (): void => {
  if (totalLinksFlushScheduled) {
    return;
  }

  totalLinksFlushScheduled = true;

  runInBackground(flushScheduledTotalLinks, {
    event: "stats_increment_failed",
    errorCode: "stats_increment_failed",
    maxAttempts: 1,
    context: { operation: "scheduleTotalLinksIncrement" },
  });
};

export const scheduleTotalLinksIncrement = (): void => {
  pendingTotalLinks++;
  scheduleTotalLinksFlush();
};

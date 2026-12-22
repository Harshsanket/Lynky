import { env } from "../src/config/env.js";
import { connectDatabase } from "../database/index.database.js";
import { Stats } from "../models/stats.models.js";
import { pendingGlobalKey } from "./click-keys.js";
import { deliverCounterBatch } from "./counter-batch.service.js";
import { getCacheStore } from "./redis.client.js";
import { invalidateStatsCache } from "./stats.service.js";

const clickDueKey = "clicks:due";
let lastMaintenanceAt = 0;

const exactModeForCurrentTraffic = async (): Promise<boolean> => {
  if (env.CLICK_STORAGE_MODE === "exact") return true;
  if (env.CLICK_STORAGE_MODE !== "dynamic") return false;

  try {
    const hour = Math.floor(Date.now() / 3_600_000);
    const count = Number((await getCacheStore().get(`rl:global:${hour}`)) ?? 0);
    return !Number.isFinite(count) || count < env.CLICK_EXACT_BELOW_PER_HOUR;
  } catch {
    return true;
  }
};

export const resolveClickStorageMode = async (): Promise<"exact" | "hybrid"> =>
  (await exactModeForCurrentTraffic()) ? "exact" : "hybrid";

const flushCounter = async (key: string): Promise<void> => {
  await deliverCounterBatch(key, async (values, session) => {
    const success = Number(values.success ?? 0);
    // Older deployments also queued per-link buckets. Acknowledge those
    // without applying them; their successes are already in the global bucket.
    if (key === pendingGlobalKey && success > 0) {
      await Stats.updateOne({ key: "global" }, {
        $inc: { totalRedirects: success },
      }, { upsert: true, session });
    }
  }, { clickDueKey });
  if (key === pendingGlobalKey) invalidateStatsCache();
};

export const flushDueClicks = async (options: { force?: boolean } = {}): Promise<void> => {
  const now = Date.now();
  if (env.CLICK_STORAGE_MODE === "exact" || (!options.force && now - lastMaintenanceAt < 5_000)) return;
  lastMaintenanceAt = now;

  const due = await getCacheStore().dueClicks(clickDueKey, now, 32);
  for (const key of due) await flushCounter(key);
};

export const recordSuccessfulRedirect = async (): Promise<void> => {
  if (await exactModeForCurrentTraffic()) {
    // A cache hit can be this instance's first request.
    await connectDatabase();
    await Stats.updateOne({ key: "global" }, {
      $inc: { totalRedirects: 1 },
    }, { upsert: true });
    invalidateStatsCache();
    return;
  }

  const ready = await getCacheStore().recordSuccessfulRedirect({
    key: pendingGlobalKey,
    dueKey: clickDueKey,
    now: Date.now(),
    intervalMs: env.CLICK_FLUSH_INTERVAL_MS,
    threshold: env.CLICK_FLUSH_EVERY_N,
    ttlSeconds: env.CLICK_PENDING_TTL_SECONDS,
  });
  if (ready) await flushCounter(pendingGlobalKey);
};

import { env } from "../src/config/env.js";
import { Link, linkCodeHashFilter } from "../models/link.models.js";
import { Stats } from "../models/stats.models.js";
import { hashCode } from "./code-hash.service.js";
import { pendingCodeKey, pendingGlobalKey } from "./click-keys.js";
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
    if (key === pendingGlobalKey) {
      await Stats.updateOne({ key: "global" }, {
        $inc: {
          totalClicksAttempts: Number(values.attempts ?? 0),
          totalClicksSuccess: success,
          totalClicksFailed: Number(values.failed ?? 0),
          totalRedirects: success,
        },
      }, { upsert: true, session });
    } else if (success > 0) {
      const code = key.slice(pendingCodeKey("").length);
      await Link.updateOne(linkCodeHashFilter(hashCode(code)), {
        $inc: { visitCount: success },
        $max: { lastVisitedAt: new Date(Number(values.lastVisitedAtMs ?? Date.now())) },
      }, { session });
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

export const recordClick = async (code: string, success: boolean): Promise<void> => {
  const now = Date.now();
  if (await exactModeForCurrentTraffic()) {
    await Promise.all([
      Stats.updateOne({ key: "global" }, {
        $inc: {
          totalClicksAttempts: 1,
          ...(success ? { totalClicksSuccess: 1, totalRedirects: 1 } : { totalClicksFailed: 1 }),
        },
      }, { upsert: true }),
      success && Link.updateOne(linkCodeHashFilter(hashCode(code)), {
        $inc: { visitCount: 1 }, $max: { lastVisitedAt: new Date(now) },
      }),
    ]);
    invalidateStatsCache();
    return;
  }

  const ready = await getCacheStore().recordClicks({
    keys: success ? [pendingGlobalKey, pendingCodeKey(code)] : [pendingGlobalKey],
    dueKey: clickDueKey,
    success,
    now,
    intervalMs: env.CLICK_FLUSH_INTERVAL_MS,
    threshold: env.CLICK_FLUSH_EVERY_N,
    ttlSeconds: env.CLICK_PENDING_TTL_SECONDS,
  });
  await Promise.all(ready.map(flushCounter));
};

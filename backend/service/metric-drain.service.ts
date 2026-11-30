import { randomUUID } from "node:crypto";
import type { ClientSession } from "mongoose";
import { env } from "../src/config/env.js";
import { Link, linkCodeHashFilter } from "../models/link.models.js";
import { Stats } from "../models/stats.models.js";
import { flushDueClicks } from "./click-accounting.service.js";
import { commitStreamBatches, expireStreamReceipts } from "./counter-batch.service.js";
import { logWarn } from "./logger.js";
import { readStreamMetricBatches, type StreamMetricBatch } from "./metric-stream.service.js";
import { applyMetricRollup, flushOldMetrics } from "./metrics.service.js";
import { cleanupHourlyRateBuckets } from "./rate-limit.service.js";
import { getCacheStore } from "./redis.client.js";
import { hasRedisHeadroom } from "./redis-quota.service.js";
import { invalidateStatsCache } from "./stats.service.js";

const LOCK_KEY = "metrics:stream-drain:lock";
const BATCH_LIMIT = 96;

let lastCleanupHour = -1;

const applyStreamRollups = async (batches: StreamMetricBatch[], session: ClientSession): Promise<void> => {
  const groups = new Map<string, { epoch: number; route: string; values: Record<string, number> & { minMs: number; maxMs: number } }>();
  const visits = new Map<string, { count: number; lastAt: number }>();
  let success = 0;
  let failed = 0;

  for (const batch of batches) {
    for (const event of batch.events) {
      const key = `${event.epoch}:${event.route}`;
      let group = groups.get(key);
      if (!group) {
        group = { epoch: event.epoch, route: event.route, values: { minMs: event.durationMs, maxMs: event.durationMs } };
        groups.set(key, group);
      }
      group.values.minMs = Math.min(group.values.minMs, event.durationMs);
      group.values.maxMs = Math.max(group.values.maxMs, event.durationMs);
      for (const [field, delta] of Object.entries(event.fields)) {
        group.values[field] = (group.values[field] ?? 0) + delta;
      }

      if (event.click?.success) {
        success++;
        const visit = visits.get(event.click.codeHash) ?? { count: 0, lastAt: 0 };
        visit.count++;
        visit.lastAt = Math.max(visit.lastAt, event.recordedAt);
        visits.set(event.click.codeHash, visit);
      } else if (event.click) {
        failed++;
      }
    }
  }

  for (const { epoch, route, values } of groups.values()) {
    await applyMetricRollup(epoch, route,
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)])), session);
  }

  if (visits.size) {
    await Link.bulkWrite(Array.from(visits, ([codeHash, visit]) => ({
      updateOne: {
        filter: linkCodeHashFilter(codeHash),
        update: { $inc: { visitCount: visit.count }, $max: { lastVisitedAt: new Date(visit.lastAt) } },
      },
    })), { session });
  }

  await Stats.updateOne({ key: "global" }, {
    $inc: { totalClicksAttempts: success + failed, totalClicksSuccess: success,
      totalClicksFailed: failed, totalRedirects: success },
    $set: { metricsRolledUpAt: new Date() },
  }, { upsert: true, session });
};

export const drainMetricStream = async (): Promise<number> => {
  const store = getCacheStore();
  const entries = await readStreamMetricBatches(BATCH_LIMIT);
  if (!entries.length) return 0;

  const batches = new Map(entries.map(({ batch }) => [batch.id, batch]));
  const ids = [...batches.keys()];
  await commitStreamBatches(ids, (fresh, session) =>
    applyStreamRollups(ids.filter((id) => fresh.has(id)).map((id) => batches.get(id)!), session));
  invalidateStatsCache();
  await store.deleteMetricBatches(entries.map(({ streamId }) => streamId));
  await expireStreamReceipts(ids).catch(() => logWarn("metrics_stream_receipt_expiry_failed"));
  return entries.length;
};

export const runMetricsMaintenance = async (
  { streamOnly = false }: { streamOnly?: boolean } = {}
): Promise<{ drained: number; deferred?: true; mayHaveMore?: true }> => {
  if (!hasRedisHeadroom()) return { drained: 0, deferred: true };

  const store = getCacheStore();
  const token = randomUUID();
  if (!await store.setNx(LOCK_KEY, token, 60)) return { drained: 0, deferred: true };

  try {
    let drained = 0;
    let lastCount = 0;
    const deadline = Date.now() + 12_000;
    for (let pass = 0; pass < 4 && Date.now() < deadline; pass++) {
      lastCount = await drainMetricStream();
      drained += lastCount;
      if (lastCount < BATCH_LIMIT) break;
    }
    if (streamOnly) {
      return { drained, ...(lastCount === BATCH_LIMIT ? { mayHaveMore: true } : {}) };
    }
    const hour = Math.floor(Date.now() / 3_600_000);
    if (hour !== lastCleanupHour) {
      await cleanupHourlyRateBuckets();
      lastCleanupHour = hour;
    }
    // Legacy writers can coexist during a rolling deployment. Their counters
    // use separate keys and continue to drain until their last batch clears.
    await flushOldMetrics({ force: true });
    if (env.CLICK_STORAGE_MODE !== "exact") await flushDueClicks({ force: true });
    return { drained };
  } finally {
    await store.delIfEquals(LOCK_KEY, token).catch(() => {});
  }
};

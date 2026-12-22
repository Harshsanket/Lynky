import { Client } from "@upstash/qstash";
import { randomUUID } from "node:crypto";
import type { ClientSession } from "mongoose";
import { env } from "../src/config/env.js";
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
  const groups = new Map<string, { epoch: number; route: string; values: Record<string, number> }>();
  let success = 0;

  for (const batch of batches) {
    for (const event of batch.events) {
      const key = `${event.epoch}:${event.route}`;
      let group = groups.get(key);
      if (!group) {
        group = { epoch: event.epoch, route: event.route, values: {} };
        groups.set(key, group);
      }
      if (event.durationMs !== undefined) {
        group.values.minMs = Math.min(group.values.minMs ?? event.durationMs, event.durationMs);
        group.values.maxMs = Math.max(group.values.maxMs ?? event.durationMs, event.durationMs);
      }
      for (const [field, delta] of Object.entries(event.fields)) {
        group.values[field] = (group.values[field] ?? 0) + delta;
      }

      if (event.click?.success) success++;
    }
  }

  for (const { epoch, route, values } of groups.values()) {
    await applyMetricRollup(epoch, route,
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)])), session);
  }

  await Stats.updateOne({ key: "global" }, {
    ...(success > 0 ? { $inc: { totalRedirects: success } } : {}),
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
): Promise<{ drained: number; deferred?: true; busy?: true; mayHaveMore?: true; continuationScheduled?: true }> => {
  if (!hasRedisHeadroom()) return { drained: 0, deferred: true };

  const store = getCacheStore();
  const token = randomUUID();
  if (!await store.setNx(LOCK_KEY, token, 60)) return { drained: 0, deferred: true, busy: true };

  try {
    let drained = 0;
    let lastCount = 0;
    const deadline = Date.now() + 12_000;
    for (let pass = 0; pass < 4 && Date.now() < deadline; pass++) {
      lastCount = await drainMetricStream();
      drained += lastCount;
      if (lastCount < BATCH_LIMIT) break;
    }
    if (!streamOnly) {
      const hour = Math.floor(Date.now() / 3_600_000);
      if (hour !== lastCleanupHour) {
        await cleanupHourlyRateBuckets();
        lastCleanupHour = hour;
      }
      await flushOldMetrics({ force: true });
      if (env.CLICK_STORAGE_MODE !== "exact") await flushDueClicks({ force: true });
    }
    if (lastCount < BATCH_LIMIT) return { drained };
    const { oldestId } = await store.metricQueueState();
    if (!oldestId) return { drained };
    const config = env.QSTASH_METRICS;
    if (!config?.token) return { drained, mayHaveMore: true };
    // A duplicate delivery cannot enqueue multiple jobs for the same queue head.
    try {
      await new Client({ token: config.token }).publishJSON({
        url: config.url, body: { continuation: true }, delay: 2, retries: 5,
        deduplicationId: `metrics-${oldestId}`,
      });
      return { drained, mayHaveMore: true, continuationScheduled: true };
    } catch {
      logWarn("metrics_continuation_failed");
      return { drained, mayHaveMore: true };
    }
  } finally {
    await store.delIfEquals(LOCK_KEY, token).catch(() => {});
  }
};

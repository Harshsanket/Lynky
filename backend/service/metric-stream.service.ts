import { randomUUID } from "node:crypto";
import { getCacheStore } from "./redis.client.js";

export interface StreamMetricEvent {
  epoch: number;
  recordedAt: number;
  route: string;
  /** Present in batches queued before HTTP latency accounting was retired. */
  durationMs?: number;
  fields: Record<string, number>;
  /** New successes use null so older drainers count them without matching a link. */
  click?: { success: boolean; codeHash: string | null };
}

export interface StreamMetricBatch {
  id: string;
  events: StreamMetricEvent[];
}

const BATCH_SIZE = 32;
const COALESCE_MS = 20;
const MAX_IN_FLIGHT = 16;

interface PendingBatch extends StreamMetricBatch {
  timer: ReturnType<typeof setTimeout>;
  completion: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

let pending: PendingBatch | undefined;
let inFlight = 0;

const sendBatch = (batch: PendingBatch): void => {
  clearTimeout(batch.timer);
  pending = undefined;
  if (inFlight >= MAX_IN_FLIGHT) {
    batch.reject(new Error("Metrics enqueue capacity exhausted"));
    return;
  }

  inFlight++;
  const { id, events } = batch;
  Promise.resolve().then(() => getCacheStore().appendMetricBatch(JSON.stringify({ id, events })))
    .then(batch.resolve, batch.reject)
    .finally(() => { inFlight--; });
};

export const enqueueMetricEvent = (event: StreamMetricEvent): Promise<void> => {
  if (!pending) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const batch: PendingBatch = {
      id: randomUUID(),
      events: [],
      completion: promise,
      resolve,
      reject,
      timer: setTimeout(() => sendBatch(batch), COALESCE_MS),
    };
    pending = batch;
  }

  const batch = pending;
  batch.events.push(event);
  if (batch.events.length >= BATCH_SIZE) sendBatch(batch);
  return batch.completion;
};

export const readStreamMetricBatches = async (limit: number) =>
  (await getCacheStore().readMetricBatches(limit)).map(({ id, payload }) => ({
    streamId: id,
    batch: JSON.parse(payload) as StreamMetricBatch,
  }));

import { randomUUID } from "node:crypto";
import mongoose, { Schema, type ClientSession } from "mongoose";
import { connectDatabase } from "../database/index.database.js";
import { getCacheStore, type CounterBatchIndex } from "./redis.client.js";

const receipts = mongoose.model("CounterBatchReceipt", new Schema({
  _id: { type: String, required: true },
  expireAt: { type: Date, index: { expires: 0 } },
}, { versionKey: false }));

const inFlight = new Map<string, Promise<void>>();

export const deliverCounterBatch = (
  key: string,
  apply: (values: Record<string, string>, session: ClientSession) => Promise<void>,
  index?: { metricIndex?: CounterBatchIndex; clickDueKey?: string }
): Promise<void> => {
  const current = inFlight.get(key);
  if (current) return current;

  const delivery = (async () => {
    const store = getCacheStore();
    const values = await store.claimCounterBatch(key, randomUUID());
    const id = values.batchId;

    if (id) {
      await connectDatabase();
      // The receipt outlives Redis's retry window. Mongo commits it together
      // with all counter changes so a lost acknowledgement can be retried.
      const expireAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await mongoose.connection.transaction(async (session) => {
        const result = await receipts.updateOne(
          { _id: id }, { $setOnInsert: { expireAt } }, { upsert: true, session }
        );
        if (result.upsertedCount === 1) await apply(values, session);
      }, { writeConcern: { w: "majority" } });
    }

    await store.acknowledgeCounterBatch(key, id ?? "", index);
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, delivery);
  return delivery;
};

const streamReceiptId = (id: string): string => `stream:${id}`;

// Stream receipts remain until acknowledgement. A cache or Mongo outage
// can leave work pending beyond the legacy receipt lifetime.
export const commitStreamBatches = async (
  ids: string[], apply: (fresh: Set<string>, session: ClientSession) => Promise<void>
): Promise<void> => {
  await connectDatabase();
  await mongoose.connection.transaction(async (session) => {
    const result = await receipts.bulkWrite(ids.map((id) => ({
      updateOne: {
        filter: { _id: streamReceiptId(id) },
        update: { $setOnInsert: { _id: streamReceiptId(id) } },
        upsert: true,
      },
    })), { session });
    const fresh = new Set(ids.filter((_id, index) => Object.hasOwn(result.upsertedIds, index)));
    if (fresh.size) await apply(fresh, session);
  }, { writeConcern: { w: "majority" } });
};

export const expireStreamReceipts = async (ids: string[]): Promise<void> => {
  await receipts.updateMany({ _id: { $in: ids.map(streamReceiptId) } }, {
    $set: { expireAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
  });
};

export const getCommittedStreamBatches = async (ids: string[]): Promise<Set<string>> => {
  if (!ids.length) return new Set();
  const rows = await receipts.find({ _id: { $in: ids.map(streamReceiptId) } }, { _id: 1 }).lean();
  return new Set(rows.map((row) => row._id.slice("stream:".length)));
};

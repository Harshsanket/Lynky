import mongoose, { Schema } from "mongoose";
import { connectDatabase } from "../database/index.database.js";
import type { TrafficLimitConfig } from "../src/config/env-loader.js";

export type TrafficScope = "api" | "sysadmin";

const TrafficQuota = mongoose.model("TrafficQuota", new Schema({
  _id: { type: String, required: true },
  commands: Number,
  quarter: Number,
  units: Number,
  expiresAt: { type: Date, index: { expires: 0 } },
}, { versionKey: false }));

const QUARTER_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** Reserve worst-case Redis spend before issuing any data-plane command. */
export const reserveTrafficQuota = async (
  scope: TrafficScope,
  limits: TrafficLimitConfig,
  units: number,
  commands: number,
  now = new Date(),
): Promise<{ reservation?: string; retryAt?: number; window?: "month" | "quarter" }> => {
  const monthlyLimit = limits.monthlyRedisCommands;
  // API's 15-minute limit is per IP and uses the shared API Redis store.
  const quarterLimit = scope === "sysadmin" ? limits.per15Minutes : 0;
  if (!monthlyLimit && !quarterLimit) return {};

  const endOfMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const quarter = Math.floor(now.getTime() / QUARTER_MS);
  const id = `${scope}:${now.toISOString().slice(0, 7)}`;
  const currentCommands = { $ifNull: ["$commands", 0] };
  const currentUnits = { $cond: [{ $eq: ["$quarter", quarter] }, "$units", 0] };
  // Keep all enabled checks and the reservation in the same atomic update.
  const checks = [];
  if (monthlyLimit) checks.push({ $lte: [{ $add: [currentCommands, commands] }, monthlyLimit] });
  if (quarterLimit) {
    checks.push({ $lte: [{ $ifNull: ["$quarter", quarter] }, quarter] },
      { $lte: [{ $add: [currentUnits, units] }, quarterLimit] });
  }
  const allowed = { $and: checks };
  await connectDatabase();
  const reserve = () => TrafficQuota.findOneAndUpdate({ _id: id }, [{ $set: {
    commands: monthlyLimit ? { $cond: [allowed, { $add: [currentCommands, commands] }, currentCommands] } : 0,
    ...(quarterLimit ? {
      quarter: { $cond: [allowed, quarter, "$quarter"] },
      units: { $cond: [allowed, { $add: [currentUnits, units] }, "$units"] },
    } : {}),
    expiresAt: new Date(endOfMonth + DAY_MS),
  } }], { upsert: true, updatePipeline: true, returnDocument: "before" }).lean();
  const previous = await reserve().catch((error: { code?: number }) => {
    if (error.code !== 11000) throw error;
    return reserve();
  });
  if (monthlyLimit && (previous?.commands ?? 0) + commands > monthlyLimit) {
    return { retryAt: endOfMonth, window: "month" };
  }
  const previousQuarter = previous?.quarter ?? quarter;
  if (quarterLimit && (previousQuarter > quarter ||
      (previousQuarter === quarter ? previous?.units ?? 0 : 0) + units > quarterLimit)) {
    return { retryAt: (Math.max(previousQuarter, quarter) + 1) * QUARTER_MS, window: "quarter" };
  }
  return monthlyLimit ? { reservation: id } : {};
};

export const refundRoutineAdminMetric = async (reservation: string): Promise<void> => {
  await TrafficQuota.updateOne({ _id: reservation, commands: { $gt: 0 } }, { $inc: { commands: -1 } });
};

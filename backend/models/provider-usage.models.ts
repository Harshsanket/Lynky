import mongoose, { Schema } from "mongoose";

export type ProviderId = "vercel" | "redis" | "qstash" | "mongodb";
export type CollectionStatus = "ok" | "unavailable" | "no-data";

interface ProviderUsageRecord {
  _id: string;
  provider: ProviderId;
  checkedAt: Date;
  status: CollectionStatus;
  observedAt?: Date;
  encryptedUsage?: string;
}

const schema = new Schema<ProviderUsageRecord>({
  _id: { type: String, required: true },
  provider: { type: String, required: true },
  checkedAt: { type: Date, required: true },
  status: { type: String, required: true },
  observedAt: Date,
  encryptedUsage: String,
}, { versionKey: false });

schema.index({ provider: 1, checkedAt: -1 });
schema.index({ provider: 1, observedAt: -1 });

export const ProviderUsageSnapshot = mongoose.model<ProviderUsageRecord>("ProviderUsageSnapshot", schema);

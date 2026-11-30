import mongoose, { Schema } from "mongoose";

const account = new Schema({
  _id: { type: String, required: true },
  revision: { type: Number, required: true },
  encrypted: { type: String, required: true },
}, { versionKey: false });

const challenge = new Schema({
  _id: { type: String, required: true },
  binding: { type: String, required: true },
  encrypted: { type: String, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { versionKey: false });

const throttle = new Schema({
  _id: { type: String, required: true },
  attempts: { type: Number, required: true },
  retryAt: { type: Date },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { versionKey: false });

export const SysadminAccount = mongoose.model("SysadminAccount", account);
export const SysadminChallenge = mongoose.model("SysadminChallenge", challenge);
export const SysadminThrottle = mongoose.model("SysadminThrottle", throttle);

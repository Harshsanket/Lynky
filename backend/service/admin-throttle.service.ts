import { createHash } from "node:crypto";
import { SysadminThrottle } from "../models/sysadmin-auth.models.js";
import { AdminAuthError } from "./admin-auth.service.js";

const WINDOW = 15 * 60_000;

export class AdminThrottleError extends AdminAuthError {
  readonly retryAfter: number;
  constructor(until: number) {
    const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    super(`Too many attempts. Try again in ${seconds} seconds.`, 429, "admin_throttled");
    this.retryAfter = seconds;
  }
}

/** Reserve a request in a shared window before doing cryptography or Siteverify. */
export const reserveAdminAttempt = async (scope: string, source: string, limit: number) => {
  const window = Math.floor(Date.now() / WINDOW);
  const _id = createHash("sha256").update(JSON.stringify([scope, source, window])).digest("hex");
  const expiresAt = new Date((window + 1) * WINDOW);
  // The conditional update keeps a blocked source from reserving additional
  // attempts. A duplicate upsert means the record already reached a limit.
  const query = { _id, attempts: { $lt: limit }, $or: [{ retryAt: { $exists: false } }, { retryAt: { $lte: new Date() } }] };
  try {
    const attempt = await SysadminThrottle.findOneAndUpdate(query, {
      $inc: { attempts: 1 }, $setOnInsert: { expiresAt },
    }, { upsert: true, returnDocument: "after" }).lean();
    return { id: _id, attempts: attempt!.attempts, expiresAt: expiresAt.getTime() };
  } catch (error) {
    if ((error as { code?: number })?.code !== 11000) throw error;
    const existing = await SysadminThrottle.findById(_id).lean();
    if (existing && existing.attempts < limit && (!existing.retryAt || existing.retryAt.getTime() <= Date.now())) {
      const attempt = await SysadminThrottle.findOneAndUpdate(query, { $inc: { attempts: 1 } }, { returnDocument: "after" }).lean();
      if (attempt) return { id: _id, attempts: attempt.attempts, expiresAt: expiresAt.getTime() };
    }
    throw new AdminThrottleError(existing && existing.attempts < limit ? existing.retryAt?.getTime() ?? expiresAt.getTime() : expiresAt.getTime());
  }
};

export const coolDownAdminAttempt = async (attempt: Awaited<ReturnType<typeof reserveAdminAttempt>>) => {
  const delay = Math.min(120_000, 10_000 * 2 ** (attempt.attempts - 1));
  const retryAt = new Date(Math.min(Date.now() + delay, attempt.expiresAt));
  await SysadminThrottle.updateOne({ _id: attempt.id }, { $max: { retryAt } });
};

import { createHash } from "node:crypto";
import { SysadminAccount } from "../../models/sysadmin-auth.models.js";
import { getAdminOrigin, newAdminToken } from "../../service/admin-auth.service.js";
import { encryptSysadmin } from "../../service/encryption.service.js";

/** Seed an authenticated account for tests focused on the protected routes. */
export const seedAdminSession = async (options: { createdAt?: number; lastSeenAt?: number } = {}) => {
  const sessionId = newAdminToken();
  const csrfToken = newAdminToken();
  const state = {
    origin: getAdminOrigin(), username: "sysuser", userId: newAdminToken(),
    session: {
      digest: createHash("sha256").update(sessionId).digest("hex"), csrfToken,
      createdAt: options.createdAt ?? Date.now(), lastSeenAt: options.lastSeenAt ?? Date.now(),
    },
  };
  await SysadminAccount.updateOne({ _id: "sysadmin" }, {
    $inc: { revision: 1 }, $set: { encrypted: encryptSysadmin(JSON.stringify(state), "sysadmin") },
  }, { upsert: true });
  return { sessionId, csrfToken };
};

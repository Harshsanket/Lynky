import crypto from "node:crypto";
import { env } from "../src/config/env.js";

/**
 * Derive the AES-256-GCM and HMAC-SHA-256 keys from the single configured
 * secret. A different derived key is used for each purpose so a leaked
 * ciphertext can never be used to forge an HMAC and vice-versa.
 */
const getKeys = (scope: string) => {
  const secret = env.ENCRYPTION_KEY;

  const aesKey = crypto
    .createHash("sha256")
    .update(`${secret}:${scope}aes`)
    .digest();

  const hmacKey = crypto
    .createHash("sha256")
    .update(`${secret}:${scope}hmac`)
    .digest();

  return { aesKey, hmacKey };
};

const encrypt = (
  value: string,
  scope = "",
  context?: string
): string => {
  const { aesKey, hmacKey } = getKeys(scope);

  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    aesKey,
    iv
  );
  if (context !== undefined) cipher.setAAD(Buffer.from(context));

  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  const payload = Buffer.concat([
    iv,
    authTag,
    ciphertext,
  ]);

  const mac = crypto
    .createHmac("sha256", hmacKey)
    .update(payload)
    .digest();

  return Buffer.concat([payload, mac]).toString(
    "base64url"
  );
};

const decrypt = (
  payload: string,
  scope = "",
  context?: string
): string => {
  const { aesKey, hmacKey } = getKeys(scope);

  const buffer = Buffer.from(payload, "base64url");

  const macLength = 32;
  const ivLength = 12;
  const authTagLength = 16;

  if (buffer.length < ivLength + authTagLength + macLength) {
    throw new Error("Encrypted value is truncated");
  }

  const mac = buffer.subarray(
    buffer.length - macLength
  );

  const data = buffer.subarray(
    0,
    buffer.length - macLength
  );

  const expectedMac = crypto
    .createHmac("sha256", hmacKey)
    .update(data)
    .digest();

  if (
    !crypto.timingSafeEqual(mac, expectedMac)
  ) {
    throw new Error(
      "Encrypted value failed HMAC verification"
    );
  }

  const iv = data.subarray(0, 12);

  const authTag = data.subarray(12, 28);

  const ciphertext = data.subarray(28);

  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    aesKey,
    iv
  );

  decipher.setAuthTag(authTag);
  if (context !== undefined) decipher.setAAD(Buffer.from(context));

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
};

export const encryptUrl = (value: string): string => encrypt(value);
export const decryptUrl = (payload: string): string => decrypt(payload);

export const encryptMonthlyMetrics = (value: string, context: string): string =>
  encrypt(value, "monthly-metrics:", context);

export const decryptMonthlyMetrics = (payload: string, context: string): string =>
  decrypt(payload, "monthly-metrics:", context);

export const encryptProviderUsage = (value: string, snapshotId: string): string =>
  encrypt(value, "provider-usage:", snapshotId);

export const decryptProviderUsage = (payload: string, snapshotId: string): string =>
  decrypt(payload, "provider-usage:", snapshotId);

export const encryptSysadmin = (value: string, context: string): string =>
  encrypt(value, "sysadmin:", context);

export const decryptSysadmin = (payload: string, context: string): string =>
  decrypt(payload, "sysadmin:", context);

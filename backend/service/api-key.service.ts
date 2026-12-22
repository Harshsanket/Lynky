import crypto from "node:crypto";
import mongoose from "mongoose";
import { env } from "../src/config/env.js";
import { PublicError } from "./public-error.service.js";
import {
  ApiKey,
  deriveKeyPrefix,
  getUsageMonth,
  MAX_USAGE_HISTORY_MONTHS,
  type IUsageHistoryEntry,
} from "../models/api-key.models.js";

/**
 * API-key lifecycle + usage accounting.
 *
 * Secrets are never stored — only sha256 hashes. Usage rolls over at each
 * month boundary (`usageMonth`), and `incrementApiKeyUsage` is a single
 * atomic update so the 10k/month quota cannot be bypassed under concurrency.
 */

/** Monthly link quota per API key (configurable via env). */
export const MONTHLY_LINK_LIMIT = env.API_KEY_MONTHLY_LIMIT;

export interface ApiKeyProjection {
  id: string;
  label: string;
  keyPrefix: string;
  status: "active" | "disabled";
  usage: {
    month: string;
    current: number;
    limit: number;
    total12m: number;
  };
  lastUsedAt: Date | null;
  createdAt: Date | null;
}

export class ApiKeyError extends PublicError {
  statusCode: number;
  errorCode: string | undefined;

  constructor(
    message: string,
    statusCode: number,
    errorCode?: string
  ) {
    super(message);

    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

export const hashApiSecret = (
  secret: string
): string => {
  return crypto
    .createHash("sha256")
    .update(secret)
    .digest("hex");
};

/**
 * The exact alphabet `generateApiSecret()` emits (base64url without `=`).
 * The validator below reads this same constant so the two cannot drift.
 */
export const API_SECRET_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const API_SECRET_CHARACTERS = new Set(API_SECRET_ALPHABET);

/**
 * A valid secret is a string of exactly `env.API_KEY_LENGTH` characters from
 * `API_SECRET_ALPHABET`. Reject malformed keys before hitting the database so
 * the backend accepts the same shape the frontend sends.
 */
export const isValidApiSecret = (
  secret: unknown
): boolean => {
  if (
    typeof secret !== "string" ||
    secret.length !== env.API_KEY_LENGTH
  ) {
    return false;
  }

  for (const character of secret) {
    if (!API_SECRET_CHARACTERS.has(character)) {
      return false;
    }
  }

  return true;
};

/**
 * Generate a random API secret of exactly `env.API_KEY_LENGTH` characters
 * drawn from the base64url alphabet.
 *
 * 256 % 64 === 0, so mapping each random byte modulo 64 is unbiased.
 */
export const generateApiSecret = (): string => {
  const length = env.API_KEY_LENGTH;
  const bytes = crypto.randomBytes(length);

  let secret = "";

  for (let i = 0; i < length; i++) {
    secret += API_SECRET_ALPHABET[bytes[i]! % 64]!;
  }

  return secret;
};

export const provisionApiKey = async (
  options: { label: string },
  session?: mongoose.ClientSession
): Promise<{ key: ApiKeyProjection; secret: string }> => {
  const secret = generateApiSecret();
  const currentMonth = getUsageMonth();
  const label = (
    typeof options.label === "string" ? options.label : ""
  )
    .trim()
    .slice(0, 64);

  if (!label) {
    throw new ApiKeyError(
      "A key name is required.",
      400,
      "admin_api_key_invalid_label"
    );
  }

  const key = await new ApiKey({
    keyHash: hashApiSecret(secret),
    label,
    keyPrefix: deriveKeyPrefix(secret),
    status: "active",
    monthlyUsageCount: 0,
    usageMonth: currentMonth,
    usageHistory: [{ month: currentMonth, count: 0 }],
  }).save(session ? { session } : {});

  return {
    key: toProjection(key as unknown as ApiKeyProjectionInput),
    secret,
  };
};

type ApiKeyProjectionInput = {
  _id: mongoose.Types.ObjectId;
  label?: string | null;
  keyPrefix?: string | null;
  status: "active" | "disabled";
  monthlyUsageCount: number;
  usageMonth: string;
  usageHistory?: IUsageHistoryEntry[];
  lastUsedAt?: Date | null;
  createdAt?: Date | null;
};

// UTC month strings sort chronologically. Start on day one so subtracting
// months never rolls a date like March 31 into the following month.
const oldestUsageMonth = (month: string): string => {
  const start = new Date(month + "-01T00:00:00Z");
  start.setUTCMonth(start.getUTCMonth() - MAX_USAGE_HISTORY_MONTHS + 1);
  return getUsageMonth(start);
};

const buildUsageResponse = (key: Pick<ApiKeyProjectionInput, "usageMonth" | "monthlyUsageCount" | "usageHistory">) => {
  const month = getUsageMonth();
  const oldest = oldestUsageMonth(month);
  const currentUsage = key.usageMonth === month ? key.monthlyUsageCount : 0;
  const previous = new Map<string, number>();
  for (const entry of key.usageHistory ?? []) {
    if (entry.month >= oldest && entry.month < month) previous.set(entry.month, entry.count);
  }
  return {
    month,
    currentUsage,
    monthlyLimit: MONTHLY_LINK_LIMIT,
    totalUsage12m: [...previous.values()].reduce((sum, count) => sum + count, currentUsage),
  };
};

// Run after setting the new counter in the same atomic update. Filtering
// the live history preserves refunds that raced with a rollover.
const updateUsageHistory = (month: string) => ({
  $set: {
    usageHistory: {
      $slice: [
        {
          $concatArrays: [
            {
              $filter: {
                input: { $ifNull: ["$usageHistory", []] },
                as: "entry",
                cond: {
                  $and: [
                    { $gte: ["$$entry.month", oldestUsageMonth(month)] },
                    { $lt: ["$$entry.month", month] },
                  ],
                },
              },
            },
            [{ month, count: "$monthlyUsageCount" }],
          ],
        },
        -MAX_USAGE_HISTORY_MONTHS,
      ],
    },
  },
});

const toProjection = (key: ApiKeyProjectionInput): ApiKeyProjection => {
  const usage = buildUsageResponse(key);
  return {
    id: String(key._id),
    label: key.label ?? "",
    keyPrefix: key.keyPrefix ?? "",
    status: key.status,
    usage: {
      month: usage.month,
      current: usage.currentUsage,
      limit: usage.monthlyLimit,
      total12m: usage.totalUsage12m,
    },
    lastUsedAt: key.lastUsedAt ?? null,
    createdAt: key.createdAt ?? null,
  };
};

export const listApiKeys = async (): Promise<ApiKeyProjection[]> => {
  const keys = await ApiKey.find(
    {},
    "label keyPrefix status monthlyUsageCount usageMonth usageHistory lastUsedAt createdAt"
  )
    .sort({ createdAt: -1 })
    .lean();

  return keys.map((key) =>
    toProjection(key as unknown as ApiKeyProjectionInput)
  );
};

export const resetApiKeyUsage = async (
  keyId: mongoose.Types.ObjectId | string,
  session?: mongoose.ClientSession
): Promise<ApiKeyProjection | null> => {
  const currentMonth = getUsageMonth();

  const result = await ApiKey.updateOne(
    { _id: keyId, usageMonth: { $lte: currentMonth } },
    [
      { $set: { usageMonth: currentMonth, monthlyUsageCount: 0 } },
      updateUsageHistory(currentMonth),
    ],
    { updatePipeline: true, ...(session ? { session } : {}) }
  );

  if (result.matchedCount === 0) {
    return null;
  }

  const key = await ApiKey.findById(keyId).session(session ?? null).lean();

  return key
    ? toProjection(key as unknown as ApiKeyProjectionInput)
    : null;
};

export const setApiKeyStatus = async (
  keyId: mongoose.Types.ObjectId | string,
  status: "active" | "disabled",
  session?: mongoose.ClientSession
): Promise<ApiKeyProjection | null> => {
  if (status !== "active" && status !== "disabled") {
    throw new ApiKeyError("Status must be active or disabled.", 400);
  }

  const result = await ApiKey.updateOne(
    { _id: keyId },
    { $set: { status } },
    session ? { session } : {}
  );

  if (result.matchedCount === 0) {
    return null;
  }

  const key = await ApiKey.findById(keyId).session(session ?? null).lean();

  return key
    ? toProjection(key as unknown as ApiKeyProjectionInput)
    : null;
};

/**
 * Permanently remove a key. Works on active and disabled keys; requests that
 * still carry the secret fail authentication afterwards (401). Admin-only —
 * the provisioning CLI never deletes.
 */
export const deleteApiKey = async (
  keyId: mongoose.Types.ObjectId | string,
  session?: mongoose.ClientSession
): Promise<ApiKeyProjection | null> => {
  const key = await ApiKey.findByIdAndDelete(keyId).session(session ?? null).lean();

  return key
    ? toProjection(key as unknown as ApiKeyProjectionInput)
    : null;
};

// Authentication is read-only. Usage reads project inactive keys into this
// month, and the first reservation or reset advances the stored month.
export const findActiveApiKey = async (
  secret: string
) => {
  if (!isValidApiSecret(secret)) {
    throw new ApiKeyError("Invalid API secret.", 401);
  }

  const key = await ApiKey.findOne({
    keyHash: hashApiSecret(secret),
  }).select("_id status").lean();

  if (!key) {
    throw new ApiKeyError("Invalid API secret.", 401);
  }

  if (key.status !== "active") {
    throw new ApiKeyError(
      "This API key is disabled. Contact the owner to re-enable it.",
      403
    );
  }

  return key;
};

export const incrementApiKeyUsage = async (
  keyId: mongoose.Types.ObjectId,
  currentMonth = getUsageMonth()
): Promise<boolean> => {

  // A delayed request for an earlier UTC month must never reset a newer
  // counter. The predicate also enforces the quota on concurrent increments.
  const result = await ApiKey.updateOne(
    {
      _id: keyId,
      status: "active",
      $or: [
        { usageMonth: currentMonth, monthlyUsageCount: { $lt: MONTHLY_LINK_LIMIT } },
        { usageMonth: { $lt: currentMonth } },
      ],
    },
    [
      {
        $set: {
          monthlyUsageCount: {
            $cond: [
              { $lt: ["$usageMonth", currentMonth] },
              1,
              { $add: [{ $ifNull: ["$monthlyUsageCount", 0] }, 1] },
            ],
          },
          usageMonth: currentMonth,
          lastUsedAt: new Date(),
        },
      },
      updateUsageHistory(currentMonth),
    ],
    { updatePipeline: true }
  );

  return result.modifiedCount > 0;
};

/**
 * Best-effort rollback for a reserved usage slot.
 *
 * Called when a request reserved quota but the link could not be created, so
 * validation and database failures do not consume a key's monthly allowance.
 * The decrement is clamped at zero and only touches the reserved month's
 * history entry.
 */
export const decrementApiKeyUsage = async (
  keyId: mongoose.Types.ObjectId,
  reservedMonth = getUsageMonth()
): Promise<boolean> => {

  const result = await ApiKey.updateOne(
    {
      _id: keyId,
      usageHistory: { $elemMatch: { month: reservedMonth, count: { $gt: 0 } } },
    },
    [
      {
        $set: {
          monthlyUsageCount: {
            $cond: [
              { $eq: ["$usageMonth", reservedMonth] },
              { $max: [0, { $subtract: ["$monthlyUsageCount", 1] }] },
              "$monthlyUsageCount",
            ],
          },
          usageHistory: {
            $map: {
              input: { $ifNull: ["$usageHistory", []] },
              as: "entry",
              in: {
                $cond: [
                  { $eq: ["$$entry.month", reservedMonth] },
                  {
                    $mergeObjects: [
                      "$$entry",
                      {
                        count: {
                          $max: [
                            0,
                            {
                              $subtract: [
                                {
                                  $ifNull: [
                                    "$$entry.count",
                                    0,
                                  ],
                                },
                                1,
                              ],
                            },
                          ],
                        },
                      },
                    ],
                  },
                  "$$entry",
                ],
              },
            },
          },
        },
      },
    ],
    { updatePipeline: true }
  );

  return result.modifiedCount > 0;
};

/** Read the live counters for the key authenticated by REST or MCP. */
export const getApiKeyUsageById = async (
  keyId: mongoose.Types.ObjectId
) => {
  const key = await ApiKey.findById(keyId)
    .select("status usageMonth monthlyUsageCount usageHistory")
    .lean();

  if (!key) {
    throw new ApiKeyError("Invalid API secret.", 401);
  }

  if (key.status !== "active") {
    throw new ApiKeyError(
      "This API key is disabled. Contact the owner to re-enable it.",
      403
    );
  }

  return buildUsageResponse(key);
};

import type { Types } from "mongoose";
import { env } from "../src/config/env.js";
import { PublicError } from "./public-error.service.js";
import { Link } from "../models/link.models.js";
import {
  hashCode,
  generateCodeSalt,
  deriveCodeFromSalt,
  isValidCodeSalt,
} from "./code-hash.service.js";
import { isReservedShortCode } from "./shortcode-generater.service.js";
import { hashUrl } from "./url-hasher.service.js";
import { getPublicUrl } from "./url-public-generator.service.js";
import { cleanUrl } from "./url-cleaner.service.js";
import { validateUrl } from "./url-validator.service.js";
import { findLinkByUrlHash } from "./url-existance-checker.service.js";
import { getExpirationDate } from "./url-expiration.service.js";
import { encryptUrl } from "./encryption.service.js";
import { assertNotOwnLink } from "./own-link.service.js";
import { invalidateLinkCache } from "./link-cache.service.js";
import { invalidateRedirectAvailability, invalidateRuntimeRedirectHash } from "./redirect-cache.service.js";
import { isValidCode } from "./shortcode-validator.service.js";
import { logError, logWarn, redactUrl } from "./logger.js";
import { runInBackground } from "../src/utils/background.js";
import {
  addStageTime,
  measureStage,
  measureStageSync,
  type StageTimings,
} from "./stage-timing.service.js";

/** Raised when every allowed short-code attempt collides. */
export class ShortCodeExhaustedError extends Error {
  readonly statusCode = 503;

  constructor() {
    super(
      `Unable to generate a unique short code after ${env.MAX_CODE_ATTEMPTS} attempts`
    );
    this.name = "ShortCodeExhaustedError";
  }
}

/**
 * Create (or refresh) a short link for the given input URL.
 *
 * Pipeline:
 *  1. Validate the URL is HTTP(S).
 *  2. Reject Lynky's own URLs.
 *  3. Clean tracking parameters via the ClearURLs rules.
 *  4. Attempt the insert directly. The `codeHash` and `urlHash` fields are
 *     both unique, so a duplicate-key error (E11000) is disambiguated:
 *       - `codeHash` collision → generate a new salt/code and retry (bounded).
 *       - `urlHash` collision → the destination already exists; adopt its row
 *         instead of inserting a duplicate.
 *     This avoids a separate dedupe read before every create.
 *
 * The original (cleaned) URL is returned for logging/preview purposes; only
 * the encrypted copy is stored.
 */

/** Which unique index rejected an insert, if any. */
const getCollidingIndex = (error: any): string | null => {
  if (error?.code !== 11000) {
    return null;
  }

  // The driver reports the offending key pattern on duplicate-key errors.
  const keyPattern = error?.keyPattern;

  if (keyPattern && typeof keyPattern === "object") {
    const keys = Object.keys(keyPattern);

    if (keys.length > 0) {
      return keys[0]!;
    }
  }

  // Fall back to parsing the driver message, e.g.
  // `E11000 duplicate key error collection: ... index: urlHash_1 ...`.
  const match = String(error?.message ?? "").match(
    /index:\s+([^\s]+)/
  );

  return match?.[1] ?? null;
};

/**
 * Re-derive or reuse the plaintext code for an existing `urlHash` row.
 *
 * Salted rows are stable across Redis loss. Legacy rows without a salt keep
 * the creation-response Redis mapping fallback until they expire.
 */
type ExistingLink = {
  _id: Types.ObjectId;
  code?: string | null;
  codeHash?: string;
  codeSalt?: string | null;
};

/**
 * Refresh an existing link's expiry and build the response for it.
 *
 * A salted row re-derives the same code from `urlHash + codeSalt`. A legacy
 * row can reuse its stored plaintext `code`; when neither is available, it
 * rotates and stores a fresh salt.
 */
const adoptExistingLink = async (
  existing: ExistingLink,
  cleanedUrl: string,
  urlHash: string,
  timings: StageTimings | null
): Promise<{ code: string; originalUrl: string; shortUrl: string; expiresAt: Date; created: boolean } | null> => {
  const expiresAt = getExpirationDate();
  const salt = isValidCodeSalt(existing.codeSalt)
    ? existing.codeSalt
    : null;

  let knownCode: string | null = null;

  if (salt) {
    // The stored hash identifies the published code across generator settings.
    const prefix = deriveCodeFromSalt(urlHash, salt, 8);
    for (let length = 1; length <= prefix.length; length++) {
      const candidate = prefix.slice(0, length);
      if (hashCode(candidate) === existing.codeHash) {
        knownCode = candidate;
        break;
      }
    }
    if (!knownCode) throw new Error("Cannot recover issued short code");
  } else if (
    typeof existing.code === "string" &&
    isValidCode(existing.code)
  ) {
    knownCode = existing.code;
  }

  if (knownCode) {
    const codeHash = hashCode(knownCode);
    if (existing.codeHash && existing.codeHash !== codeHash) {
      throw new Error("Legacy code conflicts with stored short-code hash");
    }
    const update: Record<string, unknown> = {
      $set: {
        expiresAt,
        ...(existing.codeHash === codeHash ? {} : { codeHash }),
      },
    };

    // Unsalted plaintext rows need this field for subsequent adoption.
    if (salt && existing.code) update.$unset = { code: "" };

    const link = await measureStage(
      timings,
      "insertMs",
      () =>
        Link.findOneAndUpdate({ _id: existing._id, disabledAt: { $exists: false } }, update, {
          returnDocument: "after",
        }).lean()
    );

    if (!link) {
      return null;
    }

    await invalidateRedirectAvailability(knownCode);

    // Stable code: no rotation and no legacy Redis mapping. Refresh the edge
    // cache in the background; the old short URL already points at the same
    // destination.
    runInBackground(
      () => invalidateLinkCache(knownCode, { throwOnError: true }),
      {
        event: "cache_invalidation_failed",
        errorCode: "cache_invalidation_failed",
        context: { operation: "adoptExistingLink" },
      }
    );

    return {
      code: knownCode,
      originalUrl: cleanedUrl,
      shortUrl: getPublicUrl(knownCode),
      expiresAt: link.expiresAt,
      created: false,
    };
  }

  /*
   * No recoverable plaintext code: rotate. The new row gets a salt so future
   * adoption is stable even if Redis is unavailable. The old codeHash stops
   * matching immediately; invalidate its new code synchronously.
   */
  for (let attempt = 0; attempt < env.MAX_CODE_ATTEMPTS; attempt++) {
    const codegenStartedAt = timings ? performance.now() : 0;
    const codeSalt = generateCodeSalt();
    const code = deriveCodeFromSalt(urlHash, codeSalt);

    if (isReservedShortCode(code)) {
      addStageTime(timings, "codegenMs", codegenStartedAt);
      if (timings) {
        timings.codegenAttempts += 1;
      }
      continue;
    }

    const codeHash = hashCode(code);

    addStageTime(timings, "codegenMs", codegenStartedAt);

    if (timings) {
      timings.codegenAttempts += 1;
    }

    try {
      const update: Record<string, unknown> = {
        $set: { expiresAt, codeHash, codeSalt },
      };

      if (existing.code) {
        update.$unset = { code: "" };
      }

      const link = await measureStage(
        timings,
        "insertMs",
        () =>
          Link.findOneAndUpdate({
            _id: existing._id,
            disabledAt: { $exists: false },
            codeHash: existing.codeHash ?? { $exists: false },
            codeSalt: existing.codeSalt ?? null,
          }, update, { returnDocument: "after" }).lean()
      );

      if (!link) {
        const winner = await findLinkByUrlHash(urlHash);
        if (winner && winner.expiresAt > new Date() && isValidCodeSalt(winner.codeSalt)) {
          return adoptExistingLink(winner, cleanedUrl, urlHash, timings);
        }
        return null;
      }

      await Promise.all([
        invalidateRedirectAvailability(code),
        existing.codeHash ? invalidateRuntimeRedirectHash(existing.codeHash) : undefined,
        invalidateLinkCache(code),
      ]);

      return {
        code,
        originalUrl: cleanedUrl,
        shortUrl: getPublicUrl(code),
        expiresAt: link.expiresAt,
        created: false,
      };
    } catch (error: any) {
      if (error?.code === 11000) {
        continue;
      }

      throw error;
    }
  }

  throw new ShortCodeExhaustedError();
};

type UrlHashAdoption =
  | {
      status: "adopted";
      result: NonNullable<Awaited<ReturnType<typeof adoptExistingLink>>>;
    }
  | { status: "missing" | "retry" };

/**
 * Adopt the row that won a concurrent insert for the same destination.
 * Returns `missing` when no row exists and `retry` when the winner expired or
 * disappeared before it could be updated.
 */
const adoptByUrlHash = async (
  urlHash: string,
  cleanedUrl: string,
  timings: StageTimings | null
): Promise<UrlHashAdoption> => {
  const winner = await measureStage(
    timings,
    "dedupeMs",
    () => findLinkByUrlHash(urlHash)
  );

  if (!winner) {
    return { status: "missing" };
  }

  // A takedown retains both unique hashes so neither code nor destination can be reissued.
  if (winner.disabledAt) throw new PublicError("This URL is not allowed");

  if (new Date(winner.expiresAt).getTime() <= Date.now()) {
    await measureStage(
      timings,
      "insertMs",
      () =>
        Link.deleteOne({
          _id: (winner as any)._id,
          disabledAt: { $exists: false },
          expiresAt: { $lte: new Date() },
        })
    );

    return { status: "retry" };
  }

  const adopted = await adoptExistingLink(
    winner,
    cleanedUrl,
    urlHash,
    timings
  );

  return adopted
    ? { status: "adopted", result: adopted }
    : { status: "retry" };
};

export interface PreparedUrl {
  cleanedUrl: string;
  urlHash: string;
}

/**
 * Validate and clean an input URL without touching the database.
 *
 * Controllers call this before reserving API-key quota, so invalid or
 * impossible-to-clean URLs never consume a key's monthly allowance.
 */
export const prepareUrl = (
  inputUrl: string,
  timings: StageTimings | null = null
): PreparedUrl =>
  measureStageSync(timings, "algorithmsMs", () => {
    const parsedUrl = measureStageSync(timings, "validationMs", () => {
      const parsed = validateUrl(inputUrl);
      assertNotOwnLink(parsed);
      return parsed;
    });

    void parsedUrl;

    const cleanedUrl = measureStageSync(timings, "cleaningMs", () =>
      cleanUrl(inputUrl)
    );

    /*
     * Cleaning may unwrap a redirect chain and change the destination host, so
     * the own-link guard runs against the final URL *before* full validation:
     * the own-link rejection is the message users of wrapped own links see,
     * while the re-validation then applies every host-level check (shape, IP
     * ranges, public suffix, blocklists) to the unwrapped destination too.
     */
    measureStageSync(timings, "validationMs", () => {
      const cleanedParsedUrl = new URL(cleanedUrl);
      assertNotOwnLink(cleanedParsedUrl);
      validateUrl(cleanedUrl, { enforceMaxLength: false });
    });

    return {
      cleanedUrl,
      urlHash: hashUrl(cleanedUrl),
    };
  });

/**
 * Create (or refresh) a short link for a URL that has already been validated
 * and cleaned by `prepareUrl`.
 */
export const createShortUrlFromPrepared = async (
  { cleanedUrl, urlHash }: PreparedUrl,
  timings: StageTimings | null = null
) => {
  const expiresAt = getExpirationDate();

  for (
    let attempt = 0;
    attempt < env.MAX_CODE_ATTEMPTS;
    attempt++
  ) {
    const codegenStartedAt = timings ? performance.now() : 0;
    const codeSalt = generateCodeSalt();
    const code = deriveCodeFromSalt(urlHash, codeSalt);

    if (isReservedShortCode(code)) {
      addStageTime(timings, "codegenMs", codegenStartedAt);
      if (timings) {
        timings.codegenAttempts += 1;
      }
      continue;
    }

    const codeHash = hashCode(code);

    addStageTime(timings, "codegenMs", codegenStartedAt);

    if (timings) {
      timings.codegenAttempts += 1;
    }

    try {
      const link = await measureStage(
        timings,
        "insertMs",
        () =>
          Link.create({
            codeHash,
            codeSalt,
            originalUrl: encryptUrl(cleanedUrl),
            urlHash,
            expiresAt,
          })
      );

      await invalidateRedirectAvailability(code);
      // New codes are stable: cache invalidation is a best-effort side effect
      // and does not block the create response.
      runInBackground(
        () => invalidateLinkCache(code, { throwOnError: true }),
        {
          event: "cache_invalidation_failed",
          errorCode: "cache_invalidation_failed",
          context: { operation: "createShortUrl", stable: true },
        }
      );

      const shortUrl = getPublicUrl(code);

      return {
        code,
        originalUrl: cleanedUrl,
        shortUrl,
        expiresAt: link.expiresAt,
        created: true,
      };
    } catch (error: any) {
      if (error?.code !== 11000) {
        // Any other database error is not recoverable here.
        logError("DATABASE CREATE ERROR", error, {
          operation: "createShortUrl",
          model: "Link",
          attempt,
          cleanedUrl: redactUrl(cleanedUrl),
          expiresAt: expiresAt.toISOString(),
        });

        throw error;
      }

      const collidingIndex = getCollidingIndex(error);
      const urlHashCollision =
        collidingIndex === "urlHash" ||
        collidingIndex?.includes("urlHash");

      /*
       * A missing index is ambiguous: the driver may omit keyPattern even
       * though the rejected insert lost the urlHash race. Try adoption before
       * treating it as a code collision.
       */
      if (urlHashCollision || collidingIndex === null) {
        const outcome = await adoptByUrlHash(
          urlHash,
          cleanedUrl,
          timings
        );

        if (outcome.status === "adopted") {
          return outcome.result;
        }

        if (collidingIndex === null && outcome.status === "missing") {
          logWarn("SHORT CODE COLLISION", {
            operation: "createShortUrl",
            attempt,
            collidingIndex,
            resolution: "unknown_index_missing_url_hash",
            errorCode: "short_code_collision",
            cleanedUrl: redactUrl(cleanedUrl),
          });
        }

        continue;
      }

      const codeHashCollision =
        collidingIndex?.includes("codeHash") ?? false;

      if (!codeHashCollision) {
        /*
         * An unexpected non-codeHash index collision is a schema problem, not
         * a short-code collision. Log it distinctly so it cannot masquerade as
         * exhaustion.
         */
        logWarn("SHORT CODE COLLISION", {
          operation: "createShortUrl",
          attempt,
          collidingIndex,
          resolution: "legacy_code_index",
          errorCode: "short_code_collision",
          cleanedUrl: redactUrl(cleanedUrl),
        });

        continue;
      }

      // Duplicate codeHash collision: generate a fresh salt and retry. This
      // is expected under load and self-heals within MAX_CODE_ATTEMPTS.
      logWarn("SHORT CODE COLLISION", {
        operation: "createShortUrl",
        attempt,
        collidingIndex,
        resolution: "code_hash",
        errorCode: "short_code_collision",
        cleanedUrl: redactUrl(cleanedUrl),
      });

      continue;
    }
  }

  throw new ShortCodeExhaustedError();
};

import { getUsageMonth } from "../models/api-key.models.js";
import type mongoose from "mongoose";
import {
  ApiKeyError,
  decrementApiKeyUsage,
  incrementApiKeyUsage,
} from "./api-key.service.js";
import {
  createShortUrlFromPrepared,
  prepareUrl,
} from "./url.service.js";
import { scheduleTotalLinksIncrement } from "./stats.service.js";
import type { StageTimings } from "./stage-timing.service.js";
import { logError } from "./logger.js";
import { env } from "../src/config/env.js";

/**
 * Shared API-key link creation pipeline used by both the REST external API
 * (`POST /api/v1/api/urls`) and the stateless MCP tool (`shorten_url`).
 *
 * Validates and cleans the URL first so invalid inputs never reserve quota,
 * atomically claims one slot from the monthly allowance, creates/adopts the
 * short link, and refunds the reserved slot if persistence fails.
 */
export const shortenUrlForApiKey = async (
  rawUrl: string,
  apiKeyId: mongoose.Types.ObjectId,
  timings: StageTimings | null = null,
  operation = "shortenUrlForApiKey"
) => {
  const prepared = prepareUrl(rawUrl, timings);

  let reservedMonth = getUsageMonth();
  let incremented = await incrementApiKeyUsage(apiKeyId, reservedMonth);
  if (!incremented) {
    // Another request may have advanced the key while this one was waiting.
    // Only retry a rejected reservation, never the creation itself.
    const now = getUsageMonth();
    if (now > reservedMonth) {
      reservedMonth = now;
      incremented = await incrementApiKeyUsage(apiKeyId, reservedMonth);
    }
  }

  if (!incremented) {
    throw new ApiKeyError(
      `Monthly quota of ${env.API_KEY_MONTHLY_LIMIT.toLocaleString()} links exceeded. Try again next month.`,
      429
    );
  }

  let result;

  try {
    result = await createShortUrlFromPrepared(prepared, timings);

    if (timings) {
      timings.created = result.created;
    }
  } catch (error) {
    // The slot was reserved but no link was created; refund it cleanly.
    try {
      await decrementApiKeyUsage(apiKeyId, reservedMonth);
    } catch (rollbackError) {
      logError("API KEY USAGE ROLLBACK ERROR", rollbackError, {
        operation,
      });
    }

    throw error;
  }

  if (result.created) {
    scheduleTotalLinksIncrement();
  }

  return result;
};

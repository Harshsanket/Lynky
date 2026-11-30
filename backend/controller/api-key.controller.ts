import type { Request, Response } from "express";
import { ShortCodeExhaustedError } from "../service/url.service.js";
import { shortenUrlForApiKey } from "../service/external-shorten.service.js";
import {
  applyStageTimingHeaders,
  createStageTimings,
} from "../service/stage-timing.service.js";
import {
  ApiKeyError,
  getApiKeyUsageById,
} from "../service/api-key.service.js";
import { logError } from "../service/logger.js";
import {
  markRequestMetric,
  setMetricErrorCode,
} from "../service/metrics.service.js";
import { PublicError, getPublicErrorMessage } from "../service/public-error.service.js";
import { recordTempCreateMetric } from "../service/temp-metrics.service.js";

/**
 * External authenticated shorten endpoint (`/api/v1/api/urls`).
 *
 * Requires a valid API key (enforced by `apiKeyAuthMiddleware`). Used by
 * scripts, iPhone Shortcuts and other non-browser clients.
 */
export const externalShortenController = async (
  req: Request,
  res: Response
) => {
  const startedAt = performance.now();
  const timings = createStageTimings();

  try {
    const { url } = req.body ?? {};

    if (!url || typeof url !== "string") {
      recordTempCreateMetric({
        source: "api",
        status: 400,
        outcome: "validation_error",
        totalMs: performance.now() - startedAt,
        timings,
      });
      return res.status(400).json({
        success: false,
        message: "URL is required",
      });
    }

    const apiKeyId = req.apiKey?.id;

    if (!apiKeyId) {
      recordTempCreateMetric({
        source: "api",
        status: 401,
        outcome: "api_auth",
        totalMs: performance.now() - startedAt,
        timings,
      });
      return res.status(401).json({
        success: false,
        message: "Missing API secret.",
      });
    }

    const result = await shortenUrlForApiKey(
      url,
      apiKeyId,
      timings,
      "externalShortenController"
    );

    applyStageTimingHeaders(res, timings);

    recordTempCreateMetric({
      source: "api",
      status: 201,
      outcome: result.created ? "created" : "adopted",
      totalMs: performance.now() - startedAt,
      timings,
    });

    markRequestMetric(res, "linksGenerated");
    if (result.created) markRequestMetric(res, "linksCreated");

    return res.status(201).json({
      success: true,
      shortUrl: result.shortUrl,
    });
  } catch (error) {
    if (error instanceof ApiKeyError && error.statusCode === 429) {
      recordTempCreateMetric({
        source: "api",
        status: 429,
        outcome: "api_quota",
        totalMs: performance.now() - startedAt,
        timings,
      });

      return res.status(429).json({
        success: false,
        message: error.message,
      });
    }

    if (error instanceof ShortCodeExhaustedError) {
      markRequestMetric(res, "shortCodeExhausted");
      setMetricErrorCode(
        res,
        "short_code_exhausted",
        "Unable to generate a short code right now. Please try again."
      );
      recordTempCreateMetric({
        source: "api",
        status: error.statusCode,
        outcome: "error",
        totalMs: performance.now() - startedAt,
        timings,
      });

      return res.status(error.statusCode).json({
        success: false,
        message: "Unable to generate a short code right now. Please try again.",
      });
    }

    const isPublic = error instanceof PublicError;
    const message = getPublicErrorMessage(error, "Unable to shorten URL");

    if (!isPublic) {
      setMetricErrorCode(res, "request_error", "Unable to shorten URL");
      logError("request_error", error, {
        errorCode: "request_error",
        operation: "externalShortenController",
      });
    }

    recordTempCreateMetric({
      source: "api",
      status: isPublic ? 400 : 500,
      outcome: isPublic ? "validation_error" : "error",
      totalMs: performance.now() - startedAt,
      timings,
    });

    return res.status(isPublic ? 400 : 500).json({
      success: false,
      message,
    });
  }
};

/**
 * Read current usage stats for the supplied API secret
 * (`/api/v1/api/stats/usage`).
 */
export const readApiKeyUsage = async (
  req: Request,
  res: Response
) => {
  try {
    const apiKeyId = req.apiKey?.id;

    if (!apiKeyId) {
      return res.status(401).json({
        success: false,
        message:
          "Missing API secret. Provide it in the Authorization header.",
      });
    }

    const usage = await getApiKeyUsageById(apiKeyId);

    return res.status(200).json({
      success: true,
      data: usage,
    });
  } catch (error) {
    const statusCode =
      error instanceof Error &&
      "statusCode" in error &&
      typeof (error as any).statusCode === "number"
        ? (error as any).statusCode
        : 500;

    const isPublic = error instanceof PublicError;
    const message = getPublicErrorMessage(
      error,
      "Unable to read usage stats"
    );

    if (!isPublic) {
      if (statusCode >= 500) {
        setMetricErrorCode(
          res,
          "request_error",
          "Unable to read usage stats"
        );
      }

      logError("request_error", error, {
        errorCode: "request_error",
        operation: "readApiKeyUsage",
      });
    }

    return res.status(statusCode).json({
      success: false,
      message,
    });
  }
};

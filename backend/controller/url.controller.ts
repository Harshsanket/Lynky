import { connectDatabase } from "../database/index.database.js";
import type { Request, Response } from "express";
import {
  createShortUrlFromPrepared,
  prepareUrl,
  ShortCodeExhaustedError,
} from "../service/url.service.js";
import {
  applyStageTimingHeaders,
  createStageTimings,
} from "../service/stage-timing.service.js";
import { scheduleTotalLinksIncrement } from "../service/stats.service.js";
import { logError } from "../service/logger.js";
import {
  markRequestMetric,
  setMetricErrorCode,
} from "../service/metrics.service.js";
import { PublicError, getPublicErrorMessage } from "../service/public-error.service.js";
import { recordTempCreateMetric } from "../service/temp-metrics.service.js";

const MAX_PUBLIC_CREATES = 4;
let activeCreates = 0;

/** Create a short link for a verified web request. */
export const createShortUrlController = async (
  req: Request,
  res: Response
) => {
  const startedAt = performance.now();
  const timings = createStageTimings();

  if (activeCreates >= MAX_PUBLIC_CREATES) {
    const message = "Create service is busy. Please try again.";
    setMetricErrorCode(res, "create_busy", message);
    return res.set("Retry-After", "1").status(503).json({ success: false, message });
  }

  activeCreates++;
  try {
    const { url } = req.body ?? {};

    if (!url || typeof url !== "string") {
      recordTempCreateMetric({
        source: "public",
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

    const prepared = prepareUrl(url, timings);
    try {
      await connectDatabase();
    } catch (error) {
      const message = "Database is unavailable, please try again later";
      setMetricErrorCode(res, "database_unavailable", message);
      logError("request_error", error, { errorCode: "database_unavailable" });
      return res.status(503).json({ success: false, message });
    }
    if (res.destroyed) return;
    const result = await createShortUrlFromPrepared(prepared, timings);

    if (timings) {
      timings.created = result.created;
    }

    applyStageTimingHeaders(res, timings);

    recordTempCreateMetric({
      source: "public",
      status: 201,
      outcome: result.created ? "created" : "adopted",
      totalMs: performance.now() - startedAt,
      timings,
    });

    markRequestMetric(res, "linksGenerated");
    if (result.created) markRequestMetric(res, "linksCreated");

    const response = res.status(201).json({
      success: true,
      data: {
        shortUrl: result.shortUrl,
      },
    });

    if (result.created) {
      // Best-effort side effect: coalesced and delivered after the response.
      scheduleTotalLinksIncrement();
    }

    return response;
  } catch (error) {
    if (error instanceof ShortCodeExhaustedError) {
      markRequestMetric(res, "shortCodeExhausted");
      setMetricErrorCode(
        res,
        "short_code_exhausted",
        "Unable to generate a short code right now. Please try again."
      );
      recordTempCreateMetric({
        source: "public",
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
        operation: "createShortUrlController",
      });
    }

    recordTempCreateMetric({
      source: "public",
      status: isPublic ? 400 : 500,
      outcome: isPublic ? "validation_error" : "error",
      totalMs: performance.now() - startedAt,
      timings,
    });

    return res.status(isPublic ? 400 : 500).json({
      success: false,
      message,
    });
  } finally {
    activeCreates--;
  }
};

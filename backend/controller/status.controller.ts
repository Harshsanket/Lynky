import type { Request, Response } from "express";
import { getStatsSnapshot, getTotalLinksSnapshot } from "../service/stats.service.js";
import { env } from "../src/config/env.js";
import { logError } from "../service/logger.js";
import { setMetricErrorCode } from "../service/metrics.service.js";
import {
  setStatsCacheHeaders,
  setStatusCacheHeaders,
} from "../src/utils/http-cache.js";

export const statusController = async (
  _req: Request,
  res: Response
) => {
  try {
    const stats = await getTotalLinksSnapshot(res.locals.redisDegraded === true);

    setStatusCacheHeaders(res);

    return res.status(200).json({
      online: true,
      apiKeyLength: env.API_KEY_LENGTH,
      totalLinks: stats.totalLinks,
      ...(stats.stale ? { stale: true } : {}),
    });
  } catch (error) {
    setMetricErrorCode(
      res,
      "status_unavailable",
      "Status is unavailable."
    );
    logError("status_read_error", error, {
      errorCode: "status_unavailable",
      operation: "statusController",
    });

    return res.status(503).json({
      online: false,
      totalLinks: null,
    });
  }
};

export const publicStatsController = async (
  _req: Request,
  res: Response
) => {
  try {
    const stats = await getStatsSnapshot({ cachedOnly: res.locals.redisDegraded === true });

    setStatsCacheHeaders(res);

    return res.status(200).json({
      success: true,
      data: {
        totalLinks: stats.totalLinks,
        totalRedirects: stats.totalRedirects,
        totalClicksAttempts: stats.totalClicksAttempts,
        totalClicksSuccess: stats.totalClicksSuccess,
        totalClicksFailed: stats.totalClicksFailed,
        pendingRedirects: stats.pendingRedirects,
        ...(stats.pendingRedirectsStale ? { pendingRedirectsStale: true } : {}),
        ...(stats.metricsRolledUpAt ? { metricsRolledUpAt: stats.metricsRolledUpAt } : {}),
        ...(stats.metricsIncompleteMonths ? { metricsIncompleteMonths: stats.metricsIncompleteMonths } : {}),
      },
      ...(stats.stale ? { stale: true } : {}),
    });
  } catch (error) {
    setMetricErrorCode(
      res,
      "stats_unavailable",
      "Stats are unavailable."
    );
    logError("stats_read_error", error, {
      errorCode: "stats_unavailable",
      operation: "publicStatsController",
    });

    return res.status(503).json({
      success: false,
      message: "Stats are unavailable.",
    });
  }
};

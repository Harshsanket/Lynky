import type { Response } from "express";
import type { CachedMiss } from "./negative-cache.service.js";

/**
 * Send a 404 JSON response for missing or expired short codes.
 * The frontend redirect page renders `<NotFound />` in-place on 404 without
 * bouncing to the backend.
 */
export const sendShortLinkNotFound = (res: Response, miss?: CachedMiss): void => {
  if (miss?.confirmed) res.locals.skipRedisRequestMetrics = true;
  res.status(404).json({
    success: false,
    message: "Short URL not found or expired",
    ...(miss?.confirmed && {
      code: "short_link_missing",
      cacheForMs: Math.max(0, Math.min(10_000, miss.expiresAt - Date.now())),
    }),
  });
};

export const sendShortLinkGone = (res: Response): void => {
  res.status(410).json({
    success: false,
    message: "This short URL is no longer available",
  });
};

export const sendSuccessfulRedirect = (
  res: Response,
  originalUrl: string
): void => {
  // Browser navigations use Location. Preserve the JSON resolver for API clients.
  if (res.locals.redirectStatus) {
    res.status(res.locals.redirectStatus).location(originalUrl).end();
    return;
  }
  res.status(200).json({
    success: true,
    data: {
      url: originalUrl,
    },
  });
};

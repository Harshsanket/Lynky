import type { Response } from "express";

/**
 * Send a 404 JSON response for missing or expired short codes.
 * The frontend redirect page renders `<NotFound />` in-place on 404 without
 * bouncing to the backend.
 */
export const sendShortLinkNotFound = (res: Response): void => {
  res.status(404).json({
    success: false,
    message: "Short URL not found or expired",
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
  res.status(200).json({
    success: true,
    data: {
      url: originalUrl,
    },
  });
};

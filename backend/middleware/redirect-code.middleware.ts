import type { NextFunction, Request, Response } from "express";
import { isValidCode } from "../service/shortcode-validator.service.js";
import { sendShortLinkNotFound } from "../service/redirect-response.service.js";
import { recordTempRedirectMetric } from "../service/temp-metrics.service.js";

/**
 * Reject impossible short codes before verification and link lookup. These are
 * scanner/favicon noise, not real click attempts, so they must not create a
 * Mongo stats write or bust the stats cache.
 */
export const validateShortCode = async (
  req: Request<{ code: string }>,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!isValidCode(req.params.code)) {
    recordTempRedirectMetric({
      status: 404,
      outcome: "invalid_format",
      cacheLookupMs: 0,
      mongoLookupMs: 0,
      decryptValidateMs: 0,
      totalLookupMs: 0,
    });
    sendShortLinkNotFound(res);
    return;
  }

  next();
};

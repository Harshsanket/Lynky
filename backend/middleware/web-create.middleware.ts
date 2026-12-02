import type { NextFunction, Request, Response } from "express";
import { env } from "../src/config/env.js";
import { recordTempCreateMetric } from "../service/temp-metrics.service.js";
import {
  TurnstileVerificationError,
  verifyTurnstileToken,
} from "../service/turnstile.service.js";

export const requireFrontendWebRequest = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (env.isProduction) {
    if (!env.INTERNAL_PROXY_SECRET) {
      res.status(503).json({ success: false, message: "Web shortening is unavailable." });
      return;
    }

    // The origin identifies the web flow. The authenticated proxy establishes trust.
    if (res.locals.trustedFrontendProxy !== true || req.get("origin") !== env.FRONTEND_URL) {
      res.status(403).json({ success: false, message: "Open Lynky to shorten a link from the web." });
      return;
    }
  }

  if (req.get("authorization") !== undefined) {
    res.status(400).json({ success: false, message: "Use the authenticated API for API keys." });
    return;
  }

  next();
};

export const verifyWebCreate = async (req: Request, res: Response, next: NextFunction) => {
  if (!env.TURNSTILE_HOME_ENABLED) {
    next();
    return;
  }

  const startedAt = performance.now();
  const body = req.body ?? {};

  try {
    await verifyTurnstileToken({
      token: body.turnstileToken ?? body["cf-turnstile-response"],
    });
  } catch (error) {
    if (!(error instanceof TurnstileVerificationError)) throw error;

    recordTempCreateMetric({
      source: "public",
      status: error.statusCode,
      outcome: "turnstile_rejected",
      totalMs: performance.now() - startedAt,
    });
    res.status(error.statusCode).json({ success: false, code: "turnstile_failed", message: error.message });
    return;
  }

  next();
};

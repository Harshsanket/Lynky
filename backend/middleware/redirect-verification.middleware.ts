import { timeRedirectStage } from "../src/utils/redirect-timing.js";
import type { NextFunction, Request, Response } from "express";
import { env } from "../src/config/env.js";
import { setMetricErrorCode } from "../service/metrics.service.js";
import {
  REDIRECT_TURNSTILE_ACTION,
  TurnstileVerificationError,
  verifyTurnstileToken,
} from "../service/turnstile.service.js";

const shortLinkHostname = new URL(env.PUBLIC_URL).hostname;

export const verifyRedirect = async (
  req: Request<{ code: string }>,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!env.TURNSTILE_REDIRECT_ENABLED) {
    next();
    return;
  }

  try {
    await timeRedirectStage(res, "siteverify", () => verifyTurnstileToken({
      token: req.body?.turnstileToken,
      secret: env.TURNSTILE_REDIRECT_SECRET_KEY ?? null,
      action: REDIRECT_TURNSTILE_ACTION,
      hostname: shortLinkHostname,
      expectedCData: req.params.code,
      failOnError: true,
    }));
  } catch (error) {
    if (!(error instanceof TurnstileVerificationError)) throw error;

    setMetricErrorCode(res, "redirect_verification_failed");
    res.status(error.statusCode).json({
      success: false,
      code: "turnstile_failed",
      message: error.message,
    });
    return;
  }

  next();
};

import type { Request, Response } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { env } from "../src/config/env.js";
import { getClientIp } from "../middleware/proxy-auth.middleware.js";
import {
  ADMIN_BROWSER_COOKIE, ADMIN_SESSION_COOKIE, AdminAuthError, activatePasskey, activationOptions,
  clearSessionCookieOptions, enrollmentOptions, finishLogin, finishRegistration, getAdminOrigin,
  getSetupState, isAdminToken, loginOptions, newAdminToken, sessionCookieOptions, startEnrollment, touchAdminSession,
} from "../service/admin-auth.service.js";
import { AdminThrottleError, coolDownAdminAttempt, reserveAdminAttempt } from "../service/admin-throttle.service.js";
import { markRequestMetric, markRoutineAdminSuccess } from "../service/metrics.service.js";
import { logWarn } from "../service/logger.js";
import { TurnstileVerificationError, verifyTurnstileToken } from "../service/turnstile.service.js";

const binding = (req: Request, res: Response): string => {
  const cookie: unknown = req.cookies?.[ADMIN_BROWSER_COOKIE];
  const token = isAdminToken(cookie) ? cookie : newAdminToken();
  res.cookie(ADMIN_BROWSER_COOKIE, token, { ...clearSessionCookieOptions(), maxAge: 15 * 60_000 });
  return token;
};

const remoteSource = (req: Request): string => ipKeyGenerator(getClientIp(req));

type Handler = (req: Request, res: Response) => Promise<unknown>;
const route = (handler: Handler) => async (req: Request, res: Response) => {
  try {
    const data = await handler(req, res);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    if (error instanceof AdminThrottleError) res.setHeader("Retry-After", String(error.retryAfter));
    if (error instanceof AdminAuthError || error instanceof TurnstileVerificationError) {
      if (error.statusCode === 401) markRequestMetric(res, "authFailures");
      return res.status(error.statusCode).json({ success: false, message: error.message,
        ...(error instanceof AdminAuthError ? { code: error.code } : {}) });
    }
    // Never serialize a WebAuthn reply, setup token or code into a log entry.
    logWarn("sysadmin_auth_unavailable");
    return res.status(503).json({ success: false, message: "Sysadmin authentication is unavailable. Try again." });
  }
};

const withProofLimit = async <T>(req: Request, scope: string, limit: number, run: () => Promise<T>): Promise<T> => {
  const attempt = await reserveAdminAttempt(scope, remoteSource(req), limit);
  try {
    return await run();
  } catch (error) {
    if ((error instanceof AdminAuthError || error instanceof TurnstileVerificationError) && [401, 403].includes(error.statusCode)) {
      await coolDownAdminAttempt(attempt);
    }
    throw error;
  }
};

export const authStatus = route(async (req) => getSetupState(req.cookies?.[ADMIN_BROWSER_COOKIE]));
export const beginSetup = route((req, res) => withProofLimit(req, "setup", 5, async () => {
  await startEnrollment("setup", req.body?.token, binding(req, res));
  return { stage: "register" };
}));
export const beginRecovery = route((req, res) => withProofLimit(req, "recovery", 5, async () => {
  if (env.TURNSTILE_SYSADMIN_ENABLED) {
    await verifyTurnstileToken({ token: req.body?.turnstileToken, action: "sysadmin_recovery",
      hostname: new URL(getAdminOrigin()).hostname, failOnError: true });
  }
  await reserveAdminAttempt("recovery-global", "global", 60);
  await startEnrollment("recovery", req.body?.code, binding(req, res));
  res.clearCookie(ADMIN_SESSION_COOKIE, clearSessionCookieOptions());
  logWarn("sysadmin_recovery_started");
  return { stage: "register" };
}));
export const registerOptions = route(async (req, res) => {
  await reserveAdminAttempt("enrollment-options", remoteSource(req), 20);
  return enrollmentOptions(binding(req, res));
});
export const verifyRegistration = route((req, res) => withProofLimit(req, "registration-verify", 8, async () => {
  await finishRegistration(binding(req, res), req.body?.challengeId, req.body?.credential);
  return { stage: "activate" };
}));
export const verifyActivationOptions = route(async (req, res) => {
  await reserveAdminAttempt("activation-options", remoteSource(req), 20);
  return activationOptions(binding(req, res));
});
export const verifyActivation = route((req, res) => withProofLimit(req, "activation-verify", 8, async () => {
  const recoveryCode = await activatePasskey(binding(req, res), req.body?.challengeId, req.body?.credential);
  res.clearCookie(ADMIN_BROWSER_COOKIE, clearSessionCookieOptions());
  logWarn("sysadmin_passkey_activated");
  return { recoveryCode };
}));
export const signInOptions = route(async (req, res) => {
  await reserveAdminAttempt("signin-options", remoteSource(req), 25);
  return loginOptions(binding(req, res));
});
export const signInVerify = route((req, res) => withProofLimit(req, "signin-verify", 12, async () => {
  const { token, data } = await finishLogin(binding(req, res), req.body?.challengeId, req.body?.credential);
  res.cookie(ADMIN_SESSION_COOKIE, token, sessionCookieOptions());
  return data;
}));
export const sessionActivity = route(async (req, res) => {
  const session = await touchAdminSession(req);
  markRoutineAdminSuccess(res);
  return session;
});

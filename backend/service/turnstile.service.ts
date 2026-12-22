import { Pool } from "undici";
import { env } from "../src/config/env.js";
import { logWarn } from "./logger.js";
import { PublicError } from "./public-error.service.js";

export const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_ACTION = "shorten";
export const REDIRECT_TURNSTILE_ACTION = "redirect";
const SITEVERIFY_TIMEOUT_MS = 4000;

// Reuse TLS connections across requests on a warm instance. Bound socket
// count and queue time without changing the deadline or retrying tokens.
let siteverifyPool: Pool | undefined;
const getSiteverifyPool = () => siteverifyPool ??= new Pool(new URL(TURNSTILE_VERIFY_URL).origin, {
  connections: 16,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connectTimeout: SITEVERIFY_TIMEOUT_MS,
});

export class TurnstileVerificationError extends PublicError {
  readonly statusCode: number;

  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = "TurnstileVerificationError";
    this.statusCode = statusCode;
  }
}

export interface VerifyTurnstileInput {
  token: unknown;
  remoteIp?: string | undefined;
  fetchImpl?: typeof fetch;
  action?: string;
  hostname?: string;
  secret?: string | null;
  expectedCData?: string;
  failOnError?: boolean;
}

export interface VerifyTurnstileResult {
  verified: boolean;
  degraded?: boolean;
}

interface SiteverifyPayload {
  success?: boolean;
  action?: string;
  hostname?: string;
  cdata?: string;
}

/**
 * Verify a Cloudflare Turnstile token for a protected action.
 *
 * Production requires a configured verifier and a successful response.
 * Outside production, the verifier is optional and the failure mode is configurable.
 */
export const verifyTurnstileToken = async ({
  token,
  remoteIp,
  fetchImpl = fetch,
  action = TURNSTILE_ACTION,
  hostname,
  secret = env.TURNSTILE_SECRET_KEY,
  expectedCData,
  failOnError = false,
}: VerifyTurnstileInput): Promise<VerifyTurnstileResult> => {
  const failClosed = failOnError || env.isProduction || env.TURNSTILE_FAILURE_MODE === "closed";
  const hostnames = hostname ? [hostname] : env.TURNSTILE_HOSTNAMES;

  if (!secret || (env.isProduction && hostnames.length === 0)) {
    throw new TurnstileVerificationError(
      "Verification service is temporarily unavailable. Please try again.",
      503
    );
  }

  const trimmedToken = typeof token === "string" ? token.trim() : "";

  if (!trimmedToken || trimmedToken.length > 2048) {
    throw new TurnstileVerificationError(
      "Please complete the verification check and try again.",
      403
    );
  }

  let payload: SiteverifyPayload;

  try {
    const body = new URLSearchParams({
      secret,
      response: trimmedToken,
    });

    if (remoteIp) {
      body.set("remoteip", remoteIp);
    }

    const options: RequestInit & { dispatcher: Pool } = {
      dispatcher: getSiteverifyPool(),
      redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
      body,
    };
    const response = await fetchImpl(TURNSTILE_VERIFY_URL, options);

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`siteverify HTTP ${response.status}`);
    }

    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data) || !("success" in data)) {
      throw new Error("Invalid verification response");
    }
    payload = data as SiteverifyPayload;
  } catch (error) {
    logWarn("turnstile_unavailable", {
      errorCode: "turnstile_unavailable",
      failureMode: failClosed ? "closed" : "open",
      message: (error as Error)?.message ?? String(error),
    });

    if (failClosed) {
      throw new TurnstileVerificationError(
        "Verification service is temporarily unavailable. Please try again.",
        503
      );
    }

    return { verified: false, degraded: true };
  }

  if (payload.success !== true) {
    logWarn("turnstile_rejected", {
      errorCode: "turnstile_rejected",
      reason: "invalid_token",
    });

    throw new TurnstileVerificationError(
      "Verification failed. Please try again.",
      403
    );
  }

  const actionMatches =
    payload.action === action ||
    (!env.isProduction && !failOnError && !payload.action);

  if (!actionMatches) {
    logWarn("turnstile_rejected", {
      errorCode: "turnstile_rejected",
      reason: "action_mismatch",
    });

    throw new TurnstileVerificationError(
      "Verification failed. Please try again.",
      403
    );
  }

  if (hostnames.length > 0) {
    const host =
      typeof payload.hostname === "string"
        ? payload.hostname.toLowerCase()
        : "";

    if (!host || !hostnames.includes(host)) {
      logWarn("turnstile_rejected", {
        errorCode: "turnstile_rejected",
        reason: "hostname_mismatch",
      });

      throw new TurnstileVerificationError(
        "Verification failed. Please try again.",
        403
      );
    }
  }

  if (expectedCData !== undefined && payload.cdata !== expectedCData) {
    logWarn("turnstile_rejected", {
      errorCode: "turnstile_rejected",
      reason: "context_mismatch",
    });
    throw new TurnstileVerificationError(
      "Verification failed. Please try again.",
      403
    );
  }

  return { verified: true };
};

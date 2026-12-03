import { env } from "../src/config/env.js";
import { findLinkForRedirect, type RedirectLink } from "./link-lookup.service.js";

const MAX_LOOKUPS = 12;
const MAX_LOOKUPS_PER_SECOND = 25;
const DEGRADED_MAX_LOOKUPS = 2;
const DEGRADED_LOOKUPS_PER_MINUTE = 12;
const DATABASE_RETRY_MS = 5_000;
const REQUEST_DEADLINE_MS = 2_000;

const inFlight = new Map<string, Promise<RedirectLink | null>>();
let retryAfter = 0;
let normalWindow = 0;
let normalLookups = 0;
let emergencyWindow = 0;
let emergencyLookups = 0;

export class RedirectLookupUnavailable extends Error {}

export const resolveColdLink = async (code: string, degraded: boolean): Promise<RedirectLink | null> => {
  let pending = inFlight.get(code);
  if (!pending) {
    if (Date.now() < retryAfter || inFlight.size >= (degraded ? DEGRADED_MAX_LOOKUPS : MAX_LOOKUPS)) {
      throw new RedirectLookupUnavailable("Redirect lookup capacity exhausted");
    }
    const second = Math.floor(Date.now() / 1000);
    if (second !== normalWindow) {
      normalWindow = second;
      normalLookups = 0;
    }
    if (normalLookups >= MAX_LOOKUPS_PER_SECOND) {
      throw new RedirectLookupUnavailable("Redirect lookup rate exhausted");
    }

    if (degraded) {
      const window = Math.floor(Date.now() / 60_000);
      if (window !== emergencyWindow) {
        emergencyWindow = window;
        emergencyLookups = 0;
      }
      if (emergencyLookups >= Math.min(DEGRADED_LOOKUPS_PER_MINUTE, env.REDIRECT_EMERGENCY_RATE_LIMIT_PER_MIN)) {
        throw new RedirectLookupUnavailable("Emergency redirect lookup budget exhausted");
      }
      emergencyLookups++;
    }

    normalLookups++;
    pending = findLinkForRedirect(code)
      .catch((error: unknown) => {
        retryAfter = Date.now() + DATABASE_RETRY_MS;
        throw error;
      })
      .finally(() => inFlight.delete(code));
    inFlight.set(code, pending);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          retryAfter = Date.now() + DATABASE_RETRY_MS;
          reject(new RedirectLookupUnavailable("Redirect lookup timed out"));
        }, REQUEST_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

import { getCacheStore } from "./redis.client.js";
import { runInBackground } from "../src/utils/background.js";
import { cachedLinkKey } from "./link-cache.service.js";
import type { TrafficScope } from "./traffic-quota.service.js";

type HourlyScope = TrafficScope | "usage";

const hourKey = (date = new Date(), scope?: HourlyScope): string =>
  `rl:${scope ?? "global"}:${Math.floor(date.getTime() / 3_600_000)}`;

const secondsUntilNextHour = (date = new Date()): number =>
  3600 - (Math.floor(date.getTime() / 1000) % 3600);

/**
 * One shared counter per scope and UTC hour. Without a scope, this records
 * public traffic for overload detection and dynamic click accounting.
 */
export const recordHourlyTraffic = async (
  scope?: HourlyScope, units = 1
) => {
  const now = new Date();
  const key = hourKey(now, scope);
  const store = getCacheStore();
  const count = await store.incrBy(key, units);
  if (!Number.isSafeInteger(count) || count < units) throw new Error("Invalid hourly rate counter");

  if (count === units) {
    const ttl = secondsUntilNextHour(now) + 3600;
    runInBackground(async () => {
      await store.expire(key, ttl);
    }, { event: "hourly_counter_expiry_failed", maxAttempts: 2 });
  }

  return {
    count,
    retryAfterSeconds: secondsUntilNextHour(now),
  };
};

/**
 * Legacy redirect preflight: one Upstash pipeline for the public INCR and the
 * cached-link GET. Keeps the user-facing path to a single Redis roundtrip.
 */
export const recordRedirectTrafficAndReadCache = async (
  code: string
): Promise<string | null> => {
  const { cachedRaw } = await getCacheStore().redirectPreflight(
    hourKey(),
    cachedLinkKey(code)
  );

  return cachedRaw;
};

// Hour-bucket keys remain independent even if their first expiry write fails.
// The signed worker also sweeps old keys within a bounded window.
export const cleanupHourlyRateBuckets = async (now = new Date()): Promise<void> => {
  const hour = Math.floor(now.getTime() / 3_600_000);
  const scopes = [undefined, "api", "usage", "sysadmin"] as const;
  const obsolete = Array.from({ length: 48 }, (_, offset) => {
    const bucket = new Date((hour - 2 - offset) * 3_600_000);
    return scopes.map((scope) => hourKey(bucket, scope));
  }).flat();
  await getCacheStore().del(...obsolete);
};

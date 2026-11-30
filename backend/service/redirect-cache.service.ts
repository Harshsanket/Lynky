import { getCache } from "@vercel/functions";
import { env } from "../src/config/env.js";
import {
  cachedLinkKey,
  getCachedLink,
  invalidateLinkCache,
  linkTtl,
  parseCachedLink,
  serializeCachedLink,
  type CachedLink,
} from "./link-cache.service.js";
import { clearNegative, isNegativelyCached, markNegative } from "./negative-cache.service.js";
import { hashCode } from "./code-hash.service.js";
import { getCacheStore } from "./redis.client.js";
import { canUseRedis, hasRedisHeadroom } from "./redis-quota.service.js";
import { logWarn } from "./logger.js";

const cache = getCache({ namespace: "lynky-redirect-v1" });
const POSITIVE_TTL_SECONDS = 60;
const NEGATIVE_TTL_SECONDS = 10;
const RUNTIME_RETRY_MS = 30_000;
const MAX_SHARED_NEGATIVES_PER_MINUTE = 8;

const MISSING = "missing";
type CacheTier = "runtime" | "redis" | "mongo";

export interface RedirectCacheResult {
  tier: CacheTier;
  link: CachedLink | null;
  missing: boolean;
}

let runtimeUnavailableUntil = 0;
let negativeWindow = 0;
let negativeWrites = 0;
const negativePending = new Map<string, Promise<void>>();
const positivePending = new Map<string, Promise<void>>();

const onRuntimeError = (): void => {
  if (Date.now() >= runtimeUnavailableUntil) {
    logWarn("runtime_redirect_cache_unavailable", { retryAfterSeconds: RUNTIME_RETRY_MS / 1000 });
    runtimeUnavailableUntil = Date.now() + RUNTIME_RETRY_MS;
  }
};

const fallbackTier = (): CacheTier => hasRedisHeadroom() ? "redis" : "mongo";
const tag = (key: string) => `lynky-redirect-${key}`;

export const getRedirectCacheEntry = async (code: string): Promise<RedirectCacheResult> => {
  const key = hashCode(code);
  let tier: CacheTier = env.REDIRECT_CACHE_MODE === "runtime"
    ? (Date.now() < runtimeUnavailableUntil ? fallbackTier() : "runtime")
    : (env.REDIRECT_CACHE_MODE === "mongo" ? "mongo" : fallbackTier());

  if (tier === "runtime") {
    try {
      const stored = await cache.get(key);
      if (stored === MISSING) return { tier, link: null, missing: true };
      const link = typeof stored === "string" ? parseCachedLink(stored) : null;
      return { tier, link, missing: !link && isNegativelyCached(code) };
    } catch {
      onRuntimeError();
      tier = fallbackTier();
    }
  }

  const link = tier === "redis" ? await getCachedLink(code) : null;
  return { tier, link, missing: !link && isNegativelyCached(code) };
};

export const cacheResolvedRedirect = async (
  tier: CacheTier, code: string, link: CachedLink
): Promise<void> => {
  const ttl = linkTtl(link.expiresAt, Math.min(POSITIVE_TTL_SECONDS, env.HOT_CACHE_TTL_SECONDS));
  if (ttl <= 0) return;

  if (tier === "runtime" && env.RUNTIME_CACHE_WRITES !== "off") {
    const key = hashCode(code);
    let pending = positivePending.get(key);
    if (!pending) {
      pending = Promise.resolve(negativePending.get(key))
        .then(() => cache.set(key, serializeCachedLink(link), { ttl, tags: [tag(key)], name: "" }))
        .catch(onRuntimeError)
        .finally(() => positivePending.delete(key));
      positivePending.set(key, pending);
    }
    await pending;
  } else if (tier === "redis" && hasRedisHeadroom()) {
    await getCacheStore().setNx(cachedLinkKey(code), serializeCachedLink(link), ttl);
  }
};

export const rememberMissingRedirect = (code: string): void => markNegative(code, NEGATIVE_TTL_SECONDS * 1000);

// Admit repeated local misses only, with a second bound on shared writes.
// Single, random nonexistent codes stay in the short-lived local cache.
export const cacheRepeatedMissingRedirect = async (code: string): Promise<void> => {
  if (env.RUNTIME_CACHE_WRITES !== "all" || !isNegativelyCached(code) ||
    Date.now() < runtimeUnavailableUntil) return;

  const key = hashCode(code);
  if (negativePending.has(key) || positivePending.has(key)) return;
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== negativeWindow) {
    negativeWindow = minute;
    negativeWrites = 0;
  }
  if (negativeWrites >= MAX_SHARED_NEGATIVES_PER_MINUTE) return;
  negativeWrites++;

  // Consume the local hint. The shared marker covers subsequent requests.
  clearNegative(code);
  const pending = cache.set(key, MISSING, { ttl: NEGATIVE_TTL_SECONDS, tags: [tag(key)], name: "" })
    .catch(onRuntimeError)
    .finally(() => negativePending.delete(key));
  negativePending.set(key, pending);
  await pending;
};

export const invalidateRuntimeRedirectHash = async (key: string): Promise<void> => {
  if (env.REDIRECT_CACHE_MODE !== "runtime") return;
  try {
    await Promise.all([negativePending.get(key), positivePending.get(key)]);
    await cache.expireTag(tag(key));
  } catch {
    onRuntimeError();
  }
};

export const invalidateRedirectAvailability = async (code: string): Promise<void> => {
  clearNegative(code);
  await invalidateRuntimeRedirectHash(hashCode(code));
};

// Remove a rejected cached destination before falling back to MongoDB.
export const invalidateRedirectEntry = async (tier: CacheTier, code: string): Promise<void> => {
  if (tier === "runtime") {
    try {
      await cache.delete(hashCode(code));
    } catch {
      onRuntimeError();
    }
  } else if (tier === "redis" && canUseRedis()) {
    await invalidateLinkCache(code);
  }
};

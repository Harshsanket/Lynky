import { getCache } from "@vercel/functions";
import { env } from "../src/config/env.js";
import {
  cachedLinkKey,
  readCachedLink,
  invalidateLinkCache,
  linkTtl,
  parseCachedLink,
  serializeCachedLink,
  type CachedLink,
} from "./link-cache.service.js";
import { clearNegative, getCachedMiss, markNegative, type CachedMiss } from "./negative-cache.service.js";
import { hashCode } from "./code-hash.service.js";
import { getCacheStore } from "./redis.client.js";
import { canUseRedis, hasRedisHeadroom } from "./redis-quota.service.js";
import { logWarn } from "./logger.js";

const cache = getCache({ namespace: "lynky-redirect-v2", keyHashFunction: (digest) => digest });
const POSITIVE_TTL_SECONDS = 60;
const NEGATIVE_TTL_SECONDS = 10;
const RUNTIME_RETRY_MS = 30_000;
const MAX_SHARED_NEGATIVES_PER_MINUTE = 8;

// A fixed prefix binds both positive and negative payloads to their lookup identity.
const runtimeValue = (digest: string, payload: string) => `${digest}\n${payload}`;
type CacheTier = "runtime" | "redis" | "mongo";

export interface RedirectCacheResult {
  tier: CacheTier;
  cacheFallback: boolean;
  link: CachedLink | null;
  missing: CachedMiss | null;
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

const tag = (key: string) => `lynky-redirect-${key}`;

export const getRedirectCacheEntry = async (code: string): Promise<RedirectCacheResult> => {
  const mode = env.REDIRECT_CACHE_MODE;
  if (mode === "runtime" && Date.now() >= runtimeUnavailableUntil) {
    try {
      const digest = hashCode(code);
      const raw = await cache.get(digest);
      const prefix = runtimeValue(digest, "");
      const stored = typeof raw === "string" && raw.startsWith(prefix) ? raw.slice(prefix.length) : null;
      if (typeof stored === "string" && stored.startsWith("missing:")) {
        const expiresAt = Number(stored.slice("missing:".length));
        if (Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) {
          return { tier: "runtime", cacheFallback: false, link: null, missing: { confirmed: true, expiresAt } };
        }
      }
      const link = typeof stored === "string" ? parseCachedLink(stored) : null;
      return { tier: "runtime", cacheFallback: false, link, missing: link ? null : getCachedMiss(code) };
    } catch {
      onRuntimeError();
    }
  }

  if (mode === "mongo" || !hasRedisHeadroom()) {
    return { tier: "mongo", cacheFallback: mode !== "mongo", link: null, missing: getCachedMiss(code) };
  }

  const { link, unavailable } = await readCachedLink(code);
  return {
    tier: "redis",
    cacheFallback: mode === "runtime" || unavailable,
    link,
    missing: link ? null : getCachedMiss(code),
  };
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
        .then(() => cache.set(key, runtimeValue(key, serializeCachedLink(link)), { ttl, tags: [tag(key)], name: "" }))
        .catch(onRuntimeError)
        .finally(() => positivePending.delete(key));
      positivePending.set(key, pending);
    }
    await pending;
  } else if (tier === "redis" && hasRedisHeadroom()) {
    await getCacheStore().setNx(cachedLinkKey(code), serializeCachedLink(link), ttl);
  }
};

export const rememberMissingRedirect = (code: string): CachedMiss => markNegative(code, NEGATIVE_TTL_SECONDS * 1000);

// Admit repeated local misses only, with a second bound on shared writes.
// Single, random nonexistent codes stay in the short-lived local cache.
export const cacheRepeatedMissingRedirect = async (code: string): Promise<void> => {
  const miss = getCachedMiss(code);
  if (env.RUNTIME_CACHE_WRITES !== "all" || !miss?.confirmed ||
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
  const pending = cache.set(key, runtimeValue(key, `missing:${miss.expiresAt}`), {
    ttl: Math.max(1, Math.ceil((miss.expiresAt - Date.now()) / 1000)), tags: [tag(key)], name: "",
  })
    .catch(onRuntimeError)
    .finally(() => negativePending.delete(key));
  negativePending.set(key, pending);
  await pending;
};

export const invalidateRuntimeRedirectHash = async (key: string, strict = false): Promise<void> => {
  if (env.REDIRECT_CACHE_MODE !== "runtime" && !strict) return;
  try {
    await Promise.all([negativePending.get(key), positivePending.get(key)]);
    await cache.expireTag(tag(key));
    if (strict) await cache.delete(key);
  } catch (error) {
    onRuntimeError();
    if (strict) throw error;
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

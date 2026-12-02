import assert from "node:assert/strict";
import test from "node:test";
import { getCache } from "@vercel/functions";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://localhost/unused";
process.env.ENCRYPTION_KEY = "runtime-cache-identity-test-only-key";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.REDIRECT_CACHE_MODE = "runtime";
process.env.RUNTIME_CACHE_WRITES = "all";

const { hashCode } = await import("../service/code-hash.service.js");
const { cacheResolvedRedirect, getRedirectCacheEntry } = await import("../service/redirect-cache.service.js");
const cache = getCache({ namespace: "lynky-redirect-v2", keyHashFunction: key => key });

test("runtime reads require the full digest in the provider key and cached value", async () => {
  const first = "Ab1234";
  const second = "Cd5678";
  const link = { originalUrl: "fixture-ciphertext", expiresAt: new Date(Date.now() + 60_000) };
  await cacheResolvedRedirect("runtime", first, link);
  const stored = await cache.get(hashCode(first));
  assert.equal(typeof stored, "string");
  assert.deepEqual((await getRedirectCacheEntry(first)).link, link);

  for (const payload of [stored, hashCode(first) + "\nmissing:" + link.expiresAt.getTime(), "missing", JSON.stringify(link)]) {
    await cache.set(hashCode(second), payload);
    const result = await getRedirectCacheEntry(second);
    assert.equal(result.tier, "runtime");
    assert.equal(result.link, null);
    assert.equal(result.missing, null);
  }
});

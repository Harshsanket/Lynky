import test from "node:test";
import assert from "node:assert/strict";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";
import { once } from "node:events";

const shortLinkHost = "short.lynky.example";
const shortCode = "Abc123";
const proxySecret = "fixture-frontend-proxy-secret";
const redirectSecret = "fixture-redirect-secret";
const destination = "https://example.org/redirect-fixture";

Object.assign(process.env, {
  ...scopedTrafficEnv,
  NODE_ENV: "production",
  MONGODB_URI: "mongodb://127.0.0.1:1/lynky-redirect-test",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  FRONTEND_URL: "https://lynky.example",
  PUBLIC_URL: `https://${shortLinkHost}`,
  EXPIRATION_DAYS: "3",
  INTERNAL_PROXY_SECRET: proxySecret,
  TURNSTILE_SECRET_KEY: "fixture-home-secret",
  TURNSTILE_REDIRECT_ENABLED: "true",
  TURNSTILE_REDIRECT_SECRET_KEY: redirectSecret,
  UPSTASH_REDIS_REST_URL: "https://redis.example",
  UPSTASH_REDIS_REST_TOKEN: "fixture-redis-token",
  CLICK_STORAGE_MODE: "hybrid",
  CLICK_FLUSH_EVERY_N: "1000",
});

const { env } = await import("../src/config/env.js");
const { MemoryCacheStore, setCacheStoreForTests } = await import("../service/redis.client.js");
const { encryptUrl } = await import("../service/encryption.service.js");
const { setCachedLink } = await import("../service/link-cache.service.js");
const { TURNSTILE_VERIFY_URL } = await import("../service/turnstile.service.js");
const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");
const { default: app } = await import("../src/app.js");

const httpRequest = fetch;

test("production releases a hot destination only after verifying the redirect token", async (t) => {
  const store = new MemoryCacheStore();
  setCacheStoreForTests(store);
  await setCachedLink(shortCode, {
    originalUrl: encryptUrl(destination),
    expiresAt: new Date(Date.now() + 60_000),
  });

  const verifier = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(String(input), TURNSTILE_VERIFY_URL);
    assert.ok(init?.body instanceof URLSearchParams);
    assert.equal(init.body.get("secret"), redirectSecret);
    const token = init.body.get("response");
    if (token === "outage") return new Response(null, { status: 503 });

    return Response.json({
      success: token !== "rejected",
      hostname: token === "wrong-host" ? "lynky.example" : shortLinkHost,
      action: token === "wrong-action" ? "shorten" : "redirect",
      cdata: token === "wrong-code" ? "Def456" : shortCode,
    });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await flushBackgroundTasksForTests();
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/api/v1/r/${shortCode}`;
  const trustedHeaders = { "x-lynky-proxy": proxySecret };
  const resolveLink = (turnstileToken?: string) =>
    httpRequest(endpoint, {
      method: "POST",
      headers: { ...trustedHeaders, "content-type": "application/json" },
      body: JSON.stringify({ turnstileToken }),
    });

  for (const method of ["GET", "HEAD"]) {
    const response = await httpRequest(endpoint, { method, headers: trustedHeaders });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }

  const missing = await resolveLink();
  assert.equal(missing.status, 403);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.equal((await missing.json()).code, "turnstile_failed");
  assert.equal(verifier.mock.callCount(), 0);

  for (const token of ["rejected", "wrong-action", "wrong-host", "wrong-code", "outage"]) {
    const response = await resolveLink(token);
    assert.equal(response.status, token === "outage" ? 503 : 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.code, "turnstile_failed");
    assert.equal(body.data, undefined);
  }

  let releaseCounter!: (value: number) => void;
  const stalledCounter = new Promise<number>((resolve) => { releaseCounter = resolve; });
  const counter = t.mock.method(store, "incrBy", () => stalledCounter);
  const accepted = await Promise.race([
    resolveLink("accepted"),
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Redirect waited for traffic counter")), 2_000);
      timer.unref();
      stalledCounter.then(() => clearTimeout(timer));
    }),
  ]).finally(() => releaseCounter(1));
  assert.ok(counter.mock.callCount() > 0);
  counter.mock.restore();
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get("cache-control"), "no-store");
  const timings = accepted.headers.get("server-timing") ?? "";
  assert.doesNotMatch(timings, /redis_admission_cache;dur=[\d.]+/);
  assert.match(timings, /siteverify;dur=[\d.]+/);
  assert.match(timings, /redirect_cache;dur=[\d.]+/);
  assert.ok(accepted.headers.get("x-request-id"));
  assert.deepEqual(await accepted.json(), { success: true, data: { url: destination } });
  assert.equal(verifier.mock.callCount(), 6);

  env.TURNSTILE_REDIRECT_SECRET_KEY = undefined;
  try {
    assert.equal((await resolveLink("accepted")).status, 503);
    assert.equal(verifier.mock.callCount(), 6);

    env.TURNSTILE_REDIRECT_ENABLED = false;
    const unverified = await resolveLink();
    assert.equal(unverified.status, 200);
    assert.equal(unverified.headers.get("cache-control"), "no-store");
    assert.deepEqual(await unverified.json(), { success: true, data: { url: destination } });
    assert.equal(verifier.mock.callCount(), 6);

    // Exercise the real loopback HTTP path using a hot destination.
    const durations: number[] = [];
    for (const method of [...Array<string>(12).fill("GET"), "HEAD"]) {
      const started = performance.now();
      const visit = await httpRequest(endpoint, { method, headers: trustedHeaders, redirect: "manual" });
      durations.push(performance.now() - started);
      assert.equal(visit.status, 302);
      assert.equal(visit.headers.get("location"), destination);
      assert.equal(visit.headers.get("cache-control"), "no-store");
    }
    const p90 = durations.sort((a, b) => a - b)[Math.floor(durations.length * 0.9)]!;
    assert.ok(p90 < 150, `hot loopback redirect p90 was ${p90} ms`);
  } finally {
    env.TURNSTILE_REDIRECT_ENABLED = true;
    env.TURNSTILE_REDIRECT_SECRET_KEY = redirectSecret;
  }

  for (const token of ["rejected", "accepted"]) {
    const visit = await httpRequest(endpoint, {
      method: "POST", headers: trustedHeaders, redirect: "manual",
      body: new URLSearchParams({ turnstileToken: token }),
    });
    assert.equal(visit.status, token === "accepted" ? 303 : 403);
    assert.equal(visit.headers.get("location"), token === "accepted" ? destination : null);
  }
});

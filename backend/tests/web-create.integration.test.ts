import test from "node:test";
import assert from "node:assert/strict";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";

const mongoUri = process.env.TEST_MONGODB_URI;
const frontend = "https://lynky.example";
const proxySecret = "test-frontend-proxy-secret";

Object.assign(process.env, {
  ...scopedTrafficEnv,
  NODE_ENV: "production",
  MONGODB_URI: mongoUri ?? "mongodb://127.0.0.1:1/lynky-web-gate",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  PUBLIC_URL: frontend,
  FRONTEND_URL: frontend,
  EXPIRATION_DAYS: "3",
  INTERNAL_PROXY_SECRET: proxySecret,
  TURNSTILE_HOME_ENABLED: "true",
  TURNSTILE_SECRET_KEY: "test-turnstile-secret",
  TURNSTILE_HOSTNAMES: "lynky.example",
  TURNSTILE_FAILURE_MODE: "open",
  UPSTASH_REDIS_REST_URL: "https://redis.example",
  UPSTASH_REDIS_REST_TOKEN: "test-token",
});

const { env } = await import("../src/config/env.js");
const { MemoryCacheStore, setCacheStoreForTests } = await import("../service/redis.client.js");
setCacheStoreForTests(new MemoryCacheStore());
const { default: app } = await import("../src/app.js");
const { TURNSTILE_VERIFY_URL } = await import("../service/turnstile.service.js");
const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");

const request = fetch;
const trustedHeaders = { origin: frontend, "x-lynky-proxy": proxySecret };

async function withServer(run: (endpoint: string) => Promise<void>) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    await run(`http://127.0.0.1:${address.port}/api/v1/urls`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await flushBackgroundTasksForTests();
  }
}

const createLink = (endpoint: string, headers: Record<string, string>, token?: string, url = "https://example.com/web-gate") =>
  request(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ url, turnstileToken: token }),
  });

test("production web creation requires the frontend proxy and a verified browser request", async (t) => {
  const verifier = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    assert.equal(String(input), TURNSTILE_VERIFY_URL);
    return new Response("unavailable", { status: 503 });
  });

  await withServer(async (endpoint) => {
    assert.equal((await createLink(endpoint, { origin: frontend })).status, 403);
    const preflight = await request(endpoint, {
      method: "OPTIONS",
      headers: { origin: frontend, "access-control-request-method": "POST" },
    });
    assert.equal(preflight.status, 403);
    assert.equal((await createLink(endpoint, { ...trustedHeaders, origin: "https://other.example" })).status, 403);
    assert.equal((await createLink(endpoint, { ...trustedHeaders, authorization: "invalid" })).status, 400);
    assert.equal((await createLink(endpoint, trustedHeaders)).status, 403);
    assert.equal(verifier.mock.callCount(), 0);

    const response = await createLink(endpoint, trustedHeaders, "fixture-token");
    assert.equal(response.status, 503);
    assert.match((await response.json()).message, /Verification service/);
    assert.equal(verifier.mock.callCount(), 1);
  });
});

test("production fails closed when the frontend route is missing verification configuration", async () => {
  const { INTERNAL_PROXY_SECRET, TURNSTILE_SECRET_KEY } = env;

  try {
    await withServer(async (endpoint) => {
      env.INTERNAL_PROXY_SECRET = undefined;
      assert.equal((await createLink(endpoint, { origin: frontend })).status, 503);

      env.INTERNAL_PROXY_SECRET = INTERNAL_PROXY_SECRET;
      env.TURNSTILE_SECRET_KEY = undefined;
      assert.equal((await createLink(endpoint, trustedHeaders, "fixture-token")).status, 503);
    });
  } finally {
    env.INTERNAL_PROXY_SECRET = INTERNAL_PROXY_SECRET;
    env.TURNSTILE_SECRET_KEY = TURNSTILE_SECRET_KEY;
  }
});

test("the verified frontend can create a link", { skip: !mongoUri }, async (t) => {
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    assert.equal(String(input), TURNSTILE_VERIFY_URL);
    return Response.json({ success: true, hostname: "lynky.example", action: "shorten" });
  });

  const { default: mongoose } = await import("mongoose");
  const { Link } = await import("../models/link.models.js");
  // This disposable replica set runs without production TLS.
  await mongoose.connect(mongoUri!);
  let shortcode: string | undefined;

  try {
    await withServer(async (endpoint) => {
      const response = await createLink(endpoint, trustedHeaders, "verified-fixture-token", "https://example.com/verified-web-gate");
      assert.equal(response.status, 201);
      shortcode = new URL((await response.json()).data.shortUrl).pathname.slice(1);
    });
  } finally {
    if (shortcode) {
      const { hashCode } = await import("../service/code-hash.service.js");
      await Link.deleteOne({ codeHash: hashCode(shortcode) });
    }
    await mongoose.disconnect();
  }
});

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";

const uri = process.env.TEST_MONGODB_URI;
Object.assign(process.env, {
  NODE_ENV: "test",
  EXPIRATION_DAYS: "30",
  MONGODB_URI: uri ?? "mongodb://127.0.0.1:1/lynky-integration-skipped",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  PUBLIC_URL: "https://lynky.test",
  METRICS_MODE: "paused",
  TURNSTILE_REDIRECT_SECRET_KEY: "",
});

const { default: mongoose } = await import("mongoose");
const { connectDatabase } = await import("../database/index.database.js");
const { Link } = await import("../models/link.models.js");
const { hashCode } = await import("../service/code-hash.service.js");
const { hashUrl } = await import("../service/url-hasher.service.js");
const { encryptUrl } = await import("../service/encryption.service.js");
const { MemoryCacheStore, setCacheStoreForTests } = await import("../service/redis.client.js");
const { reportRedisUnavailable } = await import("../service/redis-quota.service.js");
const { default: redirects } = await import("../routes/redirect.routes.js");
const { env } = await import("../src/config/env.js");
const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");

test("cold redirect admission follows cache health", { skip: !uri }, async (t) => {
  await connectDatabase();
  const links = Array.from({ length: 26 }, () => {
    const code = randomBytes(6).toString("hex");
    return { code, url: `https://example.com/admission/${code}` };
  });
  t.after(async () => {
    await flushBackgroundTasksForTests();
    await Link.deleteMany({ codeHash: { $in: links.map(({ code }) => hashCode(code)) } });
    await mongoose.disconnect();
  });
  await Link.insertMany(links.map(({ code, url }) => ({
    codeHash: hashCode(code), urlHash: hashUrl(url), originalUrl: encryptUrl(url),
    expiresAt: new Date(Date.now() + 3_600_000),
  })));

  const server = express().use("/api/v1", redirects).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/api/v1/r/`;

  // Each scenario gets its own fixed admission window, independent of test speed.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const scenario of [
    { mode: "redis", admitted: 25, failure: undefined },
    { mode: "mongo", admitted: 25, failure: undefined },
    { mode: "redis", admitted: 12, failure: "read error" },
    { mode: "redis", admitted: 12, failure: "open circuit" },
    { mode: "runtime", admitted: 12, failure: "runtime outage" },
  ] as const) {
    const { mode, admitted, failure } = scenario;
    await t.test(`${mode} with ${failure ?? "healthy dependencies"}`, async (subtest) => {
      now += 60_000;
      env.REDIRECT_CACHE_MODE = mode;
      const store = new MemoryCacheStore();
      setCacheStoreForTests(store);
      if (failure === "read error") {
        subtest.mock.method(store, "get", async () => { throw new Error("Redis unavailable"); });
      }
      if (failure === "open circuit") reportRedisUnavailable();
      if (failure === "runtime outage") {
        const context = Symbol.for("@vercel/request-context");
        const cache = { get: async () => { throw new Error("Runtime Cache unavailable"); } };
        Reflect.set(globalThis, context, { get: () => ({ cache }) });
        subtest.after(() => { Reflect.deleteProperty(globalThis, context); });
      }

      for (const [index, link] of links.slice(0, admitted + 1).entries()) {
        const response = await fetch(endpoint + link.code, { method: "POST" });
        assert.equal(response.headers.get("cache-control"), "no-store");
        if (index === admitted) {
          assert.equal(response.status, 503);
          assert.match((await response.json()).message, /busy/i);
          assert.equal(response.headers.get("retry-after"), "5");
        } else {
          assert.equal(response.status, 200, `cold lookup ${index + 1}`);
          assert.equal((await response.json()).data.url, link.url);
        }
      }
      await flushBackgroundTasksForTests();
    });
  }
});

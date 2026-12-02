import test from "node:test";
import assert from "node:assert/strict";
import express from "express";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-test";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.API_RATE_LIMIT_PER_HOUR = "3";
process.env.API_RATE_LIMIT_PER_15_MIN = "2";
process.env.SYSADMIN_RATE_LIMIT_PER_HOUR = "3";

const { MemoryCacheStore, setCacheStoreForTests } = await import("../service/redis.client.js");
const { rateLimitMiddleware } = await import("../middleware/rate-limit.middleware.js");
const { env } = await import("../src/config/env.js");

const withLimiter = async (run: (get: (path: string) => Promise<Response>) => Promise<void>) => {
  const app = express();
  app.use(rateLimitMiddleware);
  app.use((_req, res) => { res.sendStatus(200); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string) => fetch(base + path);

  try {
    await run(get);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
};

test("API and MCP share both rate windows, and only Sysadmin uses the separate weighted bucket", async () => {
  setCacheStoreForTests(new MemoryCacheStore());
  await withLimiter(async (get) => {
    assert.equal((await get("/api/v1/api/stats/usage")).status, 200);
    assert.equal((await get("/api/v1/mcp")).status, 200);
    const quarterLimit = await get("/api/v1/api/stats/usage");
    assert.equal(quarterLimit.status, 429);
    assert.equal(quarterLimit.headers.get("ratelimit-policy")?.includes("w=900"), true);
    assert.ok(Number(quarterLimit.headers.get("retry-after")) > 0);

    const hourlyLimit = await get("/API/v1/MCP/");
    assert.equal(hourlyLimit.status, 429);
    assert.equal(hourlyLimit.headers.get("x-ratelimit-limit"), "3");
    assert.equal(hourlyLimit.headers.get("x-ratelimit-remaining"), "0");

    assert.equal((await get("/sysadmin/api/session")).status, 200);
    const dashboard = await get("/SYSADMIN/api/dashboard/");
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.headers.get("x-ratelimit-remaining"), "0");
    assert.equal((await get("/sysadmin/api/session")).status, 429);

    for (const path of ["/health", "/ready", "/api/v1/ping", "/api/v1/stats", "/api/v1/urls", "/api/v1/r/abc123"]) {
      for (let i = 0; i < 4; i++) {
        const response = await get(path);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-ratelimit-limit"), null);
      }
    }
  });
});

test("a weighted dashboard request cannot use a partially available hour", async () => {
  setCacheStoreForTests(new MemoryCacheStore());
  await withLimiter(async (get) => {
    assert.equal((await get("/sysadmin/api/session")).status, 200);
    assert.equal((await get("/sysadmin/api/session")).status, 200);
    assert.equal((await get("/sysadmin/api/dashboard")).status, 429);
  });
});

test("Redis exhaustion preserves the weighted Sysadmin fallback and rejects API traffic", async () => {
  class ExhaustedStore extends MemoryCacheStore {
    override async incrBy(): Promise<number> {
      throw new Error("Redis quota exhausted");
    }
  }
  setCacheStoreForTests(new ExhaustedStore());
  env.isProduction = true;
  env.SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN = 3;
  await withLimiter(async (get) => {
    assert.equal((await get("/sysadmin/api/dashboard")).status, 200);
    assert.equal((await get("/sysadmin/api/session")).status, 200);
    assert.equal((await get("/sysadmin/api/session")).status, 503);
    assert.equal((await get("/api/v1/mcp")).status, 503);
    assert.equal((await get("/api/v1/stats")).status, 200);
  });
});

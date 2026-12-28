import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import mongoose from "mongoose";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";

Object.assign(process.env, {
  ...scopedTrafficEnv,
  NODE_ENV: "production",
    INTERNAL_PROXY_SECRET: "fixture-proxy-secret",
  MONGODB_URI: "mongodb://127.0.0.1:1/lynky-readiness-test",
  PUBLIC_URL: "https://lynky.example",
  FRONTEND_URL: "https://lynky.example",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  EXPIRATION_DAYS: "3",
  UPSTASH_REDIS_REST_URL: "https://redis.example",
  UPSTASH_REDIS_REST_TOKEN: "fixture-token",
});

const { reportRedisUnavailable } = await import("../service/redis-quota.service.js");
const { default: routes } = await import("../routes/health.routes.js");

test("readiness reports a Redis outage at HTTP 200 and verifies recovery", async (t) => {
  Object.defineProperty(mongoose.connection, "readyState", { configurable: true, value: 1 });
  let mongoReachable = true;
  const mongoWrite = t.mock.fn(async (filter: unknown, update: unknown) => {
    assert.deepEqual(filter, { _id: "write" });
    assert.deepEqual(update, { $currentDate: { checkedAt: true } });
    if (!mongoReachable) return new Promise(() => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    return { ok: 1 };
  });
  Object.defineProperty(mongoose.connection, "db", { configurable: true, value: { collection: (name: string) => {
    assert.equal(name, "readiness");
    return { updateOne: mongoWrite };
  } } });
  const request = globalThis.fetch;
  let reachable = true;
  const ping = t.mock.method(globalThis, "fetch", async (url: URL | string, options: RequestInit) => {
    assert.equal(new URL(url).origin, "https://redis.example");
    assert.deepEqual(JSON.parse(String(options.body)), [["ping"]]);
    if (!reachable) return Response.json({ error: "Redis unreachable" }, { status: 503 });
    const encoded = new Headers(options.headers).get("upstash-encoding") === "base64";
    return Response.json([{ result: encoded ? Buffer.from("PONG").toString("base64") : "PONG" }]);
  });

  const server = express().use(routes).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const checkReady = async (available: boolean) => {
    const response = await request(origin + "/ready");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, available ? "ready" : "degraded", JSON.stringify(body));
    assert.equal(body.db.status, "ok");
    assert.deepEqual(body.cache, { configured: true, mode: "redis", available });
  };

  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await Promise.all([checkReady(true), checkReady(true)]);
  assert.equal(ping.mock.callCount(), 1);

  assert.equal(mongoWrite.mock.callCount(), 1);
  now += 1_001;
  mongoReachable = false;
  const stalled = await Promise.all(Array.from({ length: 8 }, () => request(origin + "/ready")));
  for (const response of stalled) {
    assert.equal(response.status, 503);
    assert.equal((await response.json()).db.status, "unavailable");
  }
  assert.equal(mongoWrite.mock.callCount(), 2);
  mongoReachable = true;
  now += 1_001;
  await checkReady(true);

  reachable = false;
  reportRedisUnavailable();
  await checkReady(false);
  assert.equal((await request(origin + "/health")).status, 200);
  assert.equal(ping.mock.callCount(), 1);

  now += 16_000;
  await checkReady(false);
  await checkReady(false);
  assert.equal(ping.mock.callCount(), 2);

  reachable = true;
  now += 16_000;
  await Promise.all([checkReady(true), checkReady(true)]);
  assert.equal(ping.mock.callCount(), 3);
});

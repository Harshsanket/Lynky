import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const round = (value) => Number(value.toFixed(3));
const codeOf = (path) => path.split("/").at(-1);

export async function runFailureMatrix({
  get, webCreate, shortcut, rpc, resolveLink, drain, redis, networkFaults, Link, Stats, redisCommands,
  seedAdminSession, ADMIN_SESSION_COOKIE, flushBackgroundTasksForTests, cachedCodes, fault, env,
}) {
  const output = process.env.LAB_OUTPUT;
  assert.ok(output);
  await mkdir(output, { recursive: true });
  const results = [];
  const { mongo, redis: redisNetwork, mongoControl, redisControl } = networkFaults;
  const { runMetricsMaintenance } = await import("../../service/metric-drain.service.js");
  const { hasRedisHeadroom } = await import("../../service/redis-quota.service.js");
  const target = (name) => "https://example.com/failure-lab/" + name;
  const attempt = (name) => webCreate(target(name));
  const { sessionId } = await seedAdminSession();
  const admin = () => get("/sysadmin/api/session", { cookie: ADMIN_SESSION_COOKIE + "=" + sessionId });
  const api = () => get("/api/v1/api/stats/usage", bearer);
  const mcp = () => rpc("get_api_usage");
  let current;

  async function check(label, request, expected, inspect) {
    const started = performance.now();
    const response = await request();
    const ttfbMs = round(performance.now() - started);
    let data;
    try { data = await response.json(); } catch { /* only statuses matter on empty replies */ }
    const row = { label, status: response.status, ttfbMs, latencyMs: round(performance.now() - started),
      retryAfter: response.headers.get("retry-after"), expected };
    if (typeof data?.drained === "number") row.drain = { drained: data.drained, deferred: Boolean(data.deferred) };
    current.checks.push(row);
    assert.ok(expected.includes(response.status), label + " returned " + response.status);
    if (inspect) inspect(data, response);
    return data;
  }

  async function phase(name, kind, run) {
    current = { name, kind, checks: [] };
    results.push(current);
    try {
      await run();
      current.outcome = "observed";
    } catch (error) {
      current.outcome = "unexpected";
      current.assertion = error.message;
      console.error(error);
    } finally {
      await writeFile(join(output, "failures.json"), JSON.stringify(results, null, 2) + "\n");
      console.log(JSON.stringify({ scenario: name, outcome: current.outcome, checks: current.checks.length }));
    }
  }

  async function checkWorkerRecovery(label) {
    const data = await check(label, drain, [200, 503]);
    if (data?.success === false) {
      try {
        current.directWorkerRetry = await runMetricsMaintenance();
      } catch (error) {
        current.workerError = { name: error.name, code: error.code, message: error.message };
        console.error(JSON.stringify({ workerRecoveryError: current.workerError }));
      }
    }
    return data;
  }

  const seedCode = async (name) => {
    const result = await attempt(name);
    assert.equal(result.status, 201, await result.clone().text());
    return "/api/v1/r/" + codeOf(new URL((await result.json()).data.shortUrl).pathname);
  };
  const warm = await seedCode("warm");
  const cold = await seedCode("cold");
  const otherCold = await seedCode("fresh-cold");
  const bearer = (await import("../../service/api-key.service.js").then((module) => module.provisionApiKey({ label: "Docker failure reads" }))
    .then((key) => ({ authorization: "Bearer " + key.secret })));
  await resolveLink(warm);
  await get("/api/v1/status");
  await get("/api/v1/stats");
  await flushBackgroundTasksForTests();

  await phase("Turnstile unavailable and proof replay", "mocked managed service", async () => {
    fault.turnstile(true);
    try {
      await check("web create", () => attempt("turnstile-fail"), [503]);
      await check("verified redirect", () => resolveLink(warm), [503]);
      await check("liveness", () => get("/health"), [200]);
    } finally { fault.turnstile(false); }
    const proof = "fixture:" + randomUUID();
    await check("fresh proof after recovery", () => webCreate(target("turnstile-recovered"), proof), [201]);
    await check("reused proof", () => webCreate(target("turnstile-replay"), proof), [403]);
  });

  await phase("Atlas logical storage quota", "MongoDB server failpoint with a simulated quota error", async () => {
    const linksBefore = await Link.countDocuments();
    await flushBackgroundTasksForTests();
    const queue = await redis.xlen("lynky:metrics:stream:v1");
    const totals = await Stats.findOne({ key: "global" }).lean();
    await mongoControl.command({ configureFailPoint: "failCommand", mode: "alwaysOn", data: {
      failCommands: ["insert", "update", "findAndModify", "bulkWrite", "commitTransaction"], errorCode: 8000,
      appName: "lynky-failure-app",
    } });
    try {
      await check("cold redirect remains readable", () => resolveLink(cold), [200]);
      await check("web create fails", () => attempt("mongo-full"), [500, 503]);
      await check("REST quota ledger cannot write", api, [503]);
      await check("MCP quota ledger cannot write", mcp, [503]);
      await check("Sysadmin quota ledger cannot write", admin, [503]);
      await check("readiness while writes are blocked", () => get("/ready"), [200]);
      await check("worker rejects unsuccessful rollup", drain, [503]);
      assert.equal(await Link.countDocuments(), linksBefore);
      assert.ok(await redis.xlen("lynky:metrics:stream:v1") >= queue);
      assert.equal((await Stats.findOne({ key: "global" }).lean()).totalRedirects, totals.totalRedirects);
    } finally {
      await mongoControl.command({ configureFailPoint: "failCommand", mode: "off" });
    }
    await flushBackgroundTasksForTests();
    await check("worker recovers after writes return", drain, [200], (data) => assert.ok(data.drained > 0));
    await check("creation recovers", () => attempt("mongo-full"), [201]);
    assert.equal(await Link.countDocuments(), linksBefore + 1);
  });

  await phase("MongoDB network loss", "live container sockets cut", async () => {
    await resolveLink(warm);
    await flushBackgroundTasksForTests();
    mongo.pause();
    try {
      await check("static health endpoint", () => get("/health"), [200]);
      const readiness = await check("readiness immediately after disconnect", () => get("/ready"), [200, 503]);
      current.initialReadiness = readiness.status;
      await check("warm verified redirect", () => resolveLink(warm), [200]);
      await check("cold verified redirect", () => resolveLink(otherCold), [503],
        (_, response) => assert.equal(response.headers.get("retry-after"), "5"));
      await check("REST request", api, [503]);
      await check("MCP request", mcp, [503]);
      await check("web create", () => attempt("mongo-offline"), [500, 503]);
      await delay(10_500);
      await check("readiness after connection monitor catches up", () => get("/ready"), [503]);
      fault.quota(true);
      try {
        await check("warm redirect with both dependencies unavailable", () => resolveLink(warm), [200]);
        await check("cold redirect with both dependencies unavailable", () => resolveLink(otherCold), [503]);
        await check("Sysadmin with both dependencies unavailable", admin, [503]);
      } finally { fault.quota(false); }
    } finally { mongo.restore(); }
    await delay(15_200);
    await check("readiness recovers", () => get("/ready"), [200]);
    await check("cold lookup recovers", () => resolveLink(otherCold), [200]);
  });

  await phase("Redis memory full with no eviction", "native Redis container memory limit", async () => {
    await resolveLink(warm);
    await flushBackgroundTasksForTests();
    await redisControl.set("storage-proof", "readable");
    const previousMemory = (await redisControl.config("GET", "maxmemory"))[1];
    const previousPolicy = (await redisControl.config("GET", "maxmemory-policy"))[1];
    await redisControl.config("SET", "maxmemory-policy", "noeviction");
    await redisControl.config("SET", "maxmemory", "1");
    try {
      await assert.rejects(redisControl.set("storage-overflow-proof", "too large"), /OOM/i);
      assert.equal(await redisControl.get("storage-proof"), "readable");
      current.nativeReadWhileFull = true;
      await check("worker lock write is rejected", drain, [503]);
      await check("warm redirect after Redis write rejection", () => resolveLink(warm), [200]);
      await check("new web link is paused", () => attempt("redis-full"), [503]);
      await check("REST usage while Redis writes fail", api, [503]);
      await check("MCP while Redis writes fail", mcp, [503]);
      await check("Sysadmin emergency read", admin, [200]);
      assert.equal(await redisControl.del("storage-proof"), 1);
      current.nativeDeleteWhileFull = true;
    } finally {
      await redisControl.config("SET", "maxmemory", previousMemory);
      await redisControl.config("SET", "maxmemory-policy", previousPolicy);
    }
    await delay(15_200);
    await check("REST recovers after memory is available", api, [200]);
    await checkWorkerRecovery("worker recovery after pressure clears");
  });

  await phase("Fresh worker process after a reconnect", "same Docker data, new Node process", async () => {
    const queue = await redisControl.xlen("lynky:metrics:stream:v1");
    if (!queue) {
      current.recovery = "The original worker already drained the queue.";
      return;
    }
    const { stdout } = await promisify(execFile)(process.execPath,
      ["--import", "tsx", "tests/failure-lab/recover-worker.mjs"], { timeout: 30_000 });
    const result = stdout.trim().split("\n").filter((line) => line.includes('"freshWorker"')).map(JSON.parse).at(-1);
    assert.ok(result);
    assert.ok(result.freshWorker.drained >= queue);
    assert.equal(result.freshWorker.remaining, 0);
    current.recovery = result.freshWorker;
  });

  await phase("Redis network loss", "live container sockets cut", async () => {
    await resolveLink(warm);
    await flushBackgroundTasksForTests();
    redisNetwork.pause();
    try {
      await check("hot redirect", () => resolveLink(warm), [200]);
      await check("web create", () => attempt("redis-offline"), [503]);
      await check("MCP", mcp, [503]);
      await check("cached public stats", () => get("/api/v1/stats"), [200],
        (data) => assert.equal(data.stale, true));
      await check("worker defers", drain, [200], (data) => assert.equal(data.deferred, true));
    } finally {
      redisNetwork.restore();
      await delay(15_200);
    }
    await check("creation recovers", () => attempt("redis-offline"), [201]);
  });

  await phase("Runtime Cache access fails", "mocked Vercel Runtime Cache", async () => {
    fault.runtime(true);
    try {
      cachedCodes.clear();
      await check("valid link falls through to authoritative storage", () => resolveLink(warm), [200]);
    } finally { fault.runtime(false); }
  });

  await phase("Provider Redis allowance at 449999, 450000, and 500000", "mocked Upstash meter and command rejections", async () => {
    Object.assign(env.PROVIDER_USAGE, { redisCommandLimit: 500_000, redisCommandReserve: 50_000, redisDatabaseId: "fixture-redis",
      upstashEmail: "fixture@example.org", upstashApiKey: "fixture-management-key" });
    const actualNow = Date.now;
    try {
      await flushBackgroundTasksForTests();
      fault.meter(449_999);
      const beforeReserve = await checkWorkerRecovery("worker permitted below guard");
      assert.equal(beforeReserve.deferred, undefined);
      assert.equal(hasRedisHeadroom(), true);
      Date.now = () => actualNow() + 301_000;
      fault.meter(450_000);
      await check("drain defers at reserve threshold", drain, [200], (data) => assert.deepEqual(data, { drained: 0, deferred: true }));
      await flushBackgroundTasksForTests();
      const before = { ...redisCommands };
      await check("verified redirect inside reserve", () => resolveLink(warm), [200]);
      await flushBackgroundTasksForTests();
      assert.equal(redisCommands.incrby - before.incrby, 1);
      assert.equal(redisCommands.xadd, before.xadd);
      current.reserveRedirectRedisCommands = 1;
      Date.now = () => actualNow() + 602_000;
      fault.meter(500_000);
      fault.quota(true);
      await check("worker defers at hard threshold", drain, [200], (data) => assert.equal(data.deferred, true));
      await check("existing link still resolves at hard quota", () => resolveLink(warm), [200]);
      await check("web creation stops at hard quota", () => attempt("redis-quota-full"), [503]);
      await check("REST stops at hard quota", api, [503]);
      await check("Sysadmin emergency still connects to MongoDB", admin, [200]);
      Date.now = () => actualNow() + 903_000;
      fault.quota(false);
      fault.meter(0);
      const afterReserve = await checkWorkerRecovery("worker after meter and provider recover");
      assert.equal(afterReserve.deferred, undefined);
      assert.equal(hasRedisHeadroom(), true);
      await check("MCP recovers", mcp, [200]);
    } finally {
      fault.quota(false);
      Date.now = actualNow;
    }
  });

  assert.equal(results.filter((row) => row.outcome !== "observed").length, 0, "See failures.json for unexpected results");
}

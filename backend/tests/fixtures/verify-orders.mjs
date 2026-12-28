import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import Redis from "ioredis";
import proxyRequest from "../../../frontend/middleware.js";

// This runner only accepts disposable, local infrastructure.
const mongo = new URL(process.env.TEST_MONGODB_URI);
const redisUrl = new URL(process.env.TEST_REDIS_URL);
assert.equal(mongo.protocol, "mongodb:");
assert.equal(redisUrl.protocol, "redis:");
for (const target of [mongo, redisUrl]) {
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.username, "");
  assert.equal(target.password, "");
}
assert.match(mongo.pathname, /^\/lynky_fixture_[A-Za-z0-9_]+$/);
assert.match(redisUrl.pathname, /^\/(?:[1-9]|1[0-5])$/);
const count = Number(process.env.FIXTURE_CREATES ?? 24);
const quotaOnly = process.argv.includes("--quota");
const streamOnly = process.argv.includes("--stream-capacity");
const mixedLoad = process.argv.includes("--mixed-load");
const failureMatrix = process.argv.includes("--failure-matrix");
const streamMode = streamOnly || mixedLoad || failureMatrix;
const networkFaults = failureMatrix
  ? await (await import("../failure-lab/network-faults.mjs")).openFaultConnections(mongo, redisUrl)
  : null;
const scheduleUrl = "https://metrics-fixture.example/internal/metrics/drain";
const signingKey = randomBytes(32).toString("hex");
assert.ok(Number.isInteger(count) && count >= 9 && count <= 10_000);
const frontend = "https://lynky-fixture.example";
const sharedSecret = randomBytes(24).toString("hex");
const redirectSecret = randomBytes(24).toString("hex");
Object.assign(process.env, {
  NODE_ENV: "production",
  MONGODB_URI: mongo.href,
  FRONTEND_URL: frontend,
  PUBLIC_URL: frontend,
  EXPIRATION_DAYS: "1",
  ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  UPSTASH_REDIS_REST_URL: "https://redis-fixture.example",
  UPSTASH_REDIS_REST_TOKEN: sharedSecret,
  INTERNAL_PROXY_SECRET: sharedSecret,
  TURNSTILE_HOME_ENABLED: "true",
  TURNSTILE_SYSADMIN_ENABLED: "true",
  TURNSTILE_SECRET_KEY: sharedSecret,
  TURNSTILE_REDIRECT_ENABLED: "true",
  TURNSTILE_REDIRECT_SECRET_KEY: redirectSecret,
  TURNSTILE_HOSTNAMES: "lynky-fixture.example",
  SYSADMIN_RECOVERY_PEPPER: "",
  WEB_CREATE_PER_IP: "150000", WEB_CREATE_PER_MINUTE: "150000",
  API_RATE_LIMIT_PER_HOUR: mixedLoad ? "20000" : String(count + 1000),
  API_RATE_LIMIT_PER_15_MIN: mixedLoad ? "20000" : String(count + 100),
  SYSADMIN_RATE_LIMIT_PER_HOUR: mixedLoad ? "300" : "60",
  SYSADMIN_RATE_LIMIT_PER_15_MIN: mixedLoad ? "300" : "30",
  API_REDIS_COMMAND_LIMIT_PER_MONTH: mixedLoad || failureMatrix ? "149272" : "0",
  SYSADMIN_REDIS_COMMAND_LIMIT_PER_MONTH: mixedLoad || failureMatrix ? "5000" : "0",
  API_KEY_MONTHLY_LIMIT: mixedLoad ? "10000" : quotaOnly ? "3" : String(count),
  API_KEY_LENGTH: quotaOnly ? "43" : "45",
  HOT_VISIT_THRESHOLD: "2",
  CLICK_STORAGE_MODE: "hybrid",
  METRICS_MODE: streamMode ? "stream" : "legacy",
  REDIRECT_CACHE_MODE: streamMode ? "runtime" : "legacy",
  QSTASH_TOKEN: "",
  QSTASH_CURRENT_SIGNING_KEY: streamMode ? signingKey : "",
  QSTASH_NEXT_SIGNING_KEY: streamMode ? randomBytes(32).toString("hex") : "",
  QSTASH_METRICS_URL: streamMode ? scheduleUrl : "",
  CLICK_FLUSH_EVERY_N: "4",
  CLICK_FLUSH_INTERVAL_MS: "500",
  TEMP_METRICS_ENABLED: "true",
  SERVER_STAGE_TIMINGS: "false",
});

const redis = new Redis(redisUrl.href, { maxRetriesPerRequest: 1 });
if (failureMatrix) redis.on("error", () => {});
assert.equal(await redis.dbsize(), 0, "Use an empty disposable Redis database");
const verificationTokens = new Set();
const networkFetch = globalThis.fetch;
const { TURNSTILE_VERIFY_URL } = await import("../../service/turnstile.service.js");
const redisCommands = {};
const encode = (value) => typeof value === "string" ? Buffer.from(value).toString("base64")
  : Array.isArray(value) ? value.map(encode) : value;
let loseOneCounterAcknowledgement = false;
let acknowledgementsLost = 0;
let failStreamAcknowledgement = false;
let failRedis = false;
let failRuntimeCache = false;
let failTurnstile = false;
let runtimeWrites = 0;
let runtimeReadsServed = 0;
let meterEnabled = false;
let meterValue = 455_000;
const runtimeValues = new Map();

if (streamMode) {
  globalThis[Symbol.for("@vercel/request-context")] = {
    get: () => ({
      cache: {
        async get(key) {
          if (failRuntimeCache) throw new Error("Simulated Runtime Cache outage");
          const value = runtimeValues.get(key);
          if (!value || value.expires <= Date.now()) return null;
          runtimeReadsServed++;
          return value.value;
        },
        async set(key, value, { ttl, tags }) {
          runtimeWrites++;
          runtimeValues.set(key, { value, tags, expires: Date.now() + ttl * 1000 });
        },
        async delete(key) { runtimeValues.delete(key); },
        async expireTag(tag) {
          for (const [key, value] of runtimeValues) {
            if (value.tags.includes(tag)) runtimeValues.delete(key);
          }
        },
      },
    }),
  };
}

// Translate the Upstash wire protocol to real Redis commands and Lua locally.
// All other network access is restricted to this fixture's two HTTP servers.
globalThis.fetch = async (input, init) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  if (target.href === TURNSTILE_VERIFY_URL) {
    if (failTurnstile) return new Response("fixture Turnstile unavailable", { status: 503 });
    const form = new URLSearchParams(init.body);
    const token = form.get("response");
    const redirectCode = token?.startsWith("fixture-redirect:") ? token.split(":")[1] : undefined;
    const accepted = !verificationTokens.has(token) && (redirectCode
      ? form.get("secret") === redirectSecret
      : form.get("secret") === sharedSecret && token?.startsWith("fixture:"));
    if (accepted) verificationTokens.add(token);
    return Response.json({
      success: Boolean(accepted),
      hostname: "lynky-fixture.example",
      action: redirectCode ? "redirect" : token?.startsWith("fixture:admin-") ? "sysadmin_recovery" : "shorten",
      cdata: redirectCode,
    });
  }
  if (meterEnabled && target.href === "https://api.upstash.com/v2/redis/stats/fixture-redis") {
    return Response.json({ total_monthly_requests: meterValue });
  }
  if (target.origin !== process.env.UPSTASH_REDIS_REST_URL) {
    assert.equal(target.hostname, "127.0.0.1");
    return networkFetch(input, init);
  }

  const request = input instanceof Request ? input : new Request(input, init);
  assert.equal(request.headers.get("authorization"), `Bearer ${sharedSecret}`);
  const payload = await request.json();
  const pipeline = target.pathname.endsWith("/pipeline");
  const commands = pipeline ? payload : [payload];
  const transaction = redis.pipeline();
  for (const [name, ...args] of commands) {
    const command = name.toLowerCase();
    redisCommands[command] = (redisCommands[command] ?? 0) + 1;
    if (failRedis || (failStreamAcknowledgement && command === "xdel")) {
      return Response.json({ error: "Fixture quota or acknowledgement failure" }, { status: 429 });
    }
    if (loseOneCounterAcknowledgement && command === "eval" && String(args[0]).includes("SCARD")) {
      acknowledgementsLost++;
      return Response.json({ error: "Fixture lost an acknowledgement" }, { status: 400 });
    }
    transaction.call(command, ...args.map(String));
  }
  const replies = (await transaction.exec()).map(([error, result], index) => {
    if (error) return { error: error.message };
    if (commands[index][0].toLowerCase() === "hgetall") result = Object.entries(result).flat();
    return { result: request.headers.get("upstash-encoding") === "base64" ? encode(result) : result };
  });
  return Response.json(pipeline ? replies : replies[0]);
};

const { default: mongoose } = await import("mongoose");
const { connectDatabase } = await import("../../database/index.database.js");
const { default: backend } = await import("../../src/app.js");
const { initializeEngines } = await import("../../service/engines/runtime.js");
const { Link } = await import("../../models/link.models.js");
const { Stats } = await import("../../models/stats.models.js");
const { ApiKey } = await import("../../models/api-key.models.js");
const { MetricsMonthly } = await import("../../models/metrics.models.js");
const { provisionApiKey } = await import("../../service/api-key.service.js");
const { hashCode } = await import("../../service/code-hash.service.js");
const { decryptUrl } = await import("../../service/encryption.service.js");
const { getCacheStore } = await import("../../service/redis.client.js");
const { flushBackgroundTasksForTests } = await import("../../src/utils/background.js");
const { flushMetricsForTests } = await import("../../service/metrics.service.js");
const { getMonthlyMetrics } = await import("../../service/monthly-metrics.service.js");
const { flushDueClicks } = await import("../../service/click-accounting.service.js");
const { isNegativelyCached } = await import("../../service/negative-cache.service.js");
const { performance } = await import("node:perf_hooks");

const listen = async (server) => {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
};
const frontServer = createHttpServer(async (req, res) => {
  try {
    const headers = new Headers(req.headers);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : req;
    const proxied = await proxyRequest(new Request(new URL(req.url, frontend), {
      method: req.method, headers, ...(body ? { body, duplex: "half" } : {}),
    }));
    res.statusCode = proxied.status;
    for (const [key, value] of proxied.headers) res.setHeader(key, value);
    res.end(await proxied.bytes());
  } catch (error) {
    console.error(error);
    res.writeHead(500).end();
  }
});
const backServer = createHttpServer(backend);
const close = (server) => server.listening && new Promise((resolve) => server.close(resolve));
let linkReads = 0;
let canDropFixture = false;
const checks = [];
const fixtureMongoClients = new Set();
const trackMongoClient = () => fixtureMongoClients.add(mongoose.connection.getClient());
if (failureMatrix) mongoose.connection.on("connected", trackMongoClient);
try {
  initializeEngines();
  await mongoose.connect(mongo.href);
  await connectDatabase();
  const collections = await mongoose.connection.db.listCollections().toArray();
  for (const collection of collections) {
    assert.equal(await mongoose.connection.db.collection(collection.name).findOne(), null,
      "Use an empty disposable MongoDB database");
  }
  canDropFixture = true;
  await Promise.all([Link.init(), Stats.init(), ApiKey.init(), MetricsMonthly.init()]);
  mongoose.set("debug", (table, method, query) => {
    if (table === "links" && method === "findOne" && query.expiresAt) linkReads++;
  });
  process.env.BACKEND_ORIGIN = await listen(backServer);
  const base = await listen(frontServer);
  const post = (path, body, headers = {}, origin = base) => networkFetch(`${origin}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const { secret } = await provisionApiKey({ label: "Disposable verification" });
  const bearer = { authorization: `Bearer ${secret}` };
  const rpc = (name, args = {}, headers = bearer) => post("/api/v1/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }, headers);
  const webCreate = (url, token = `fixture:${randomUUID()}`) => post("/api/v1/urls", {
    url, turnstileToken: token,
  }, { origin: frontend, "x-lynky-proxy": "discard-this-client-header" });
  const destination = (index) => `https://example.com/fixture/${index}?a=%2f&utm_source=fixture&a=%2f`;
  const shortcut = (url, headers = bearer) => post("/api/v1/api/urls", { url }, headers);
  const get = (path, headers) => networkFetch(`${base}${path}`, { headers });
  const resolveLink = (path) => post(path, {
    turnstileToken: `fixture-redirect:${path.split("/").at(-1)}:${randomUUID()}`,
  });
  const use = () => get("/api/v1/api/stats/usage", bearer);
  const successFrom = async (channel, url) => {
    const response = await (channel === "web" ? webCreate(url) : channel === "rest" ? shortcut(url) : rpc("shorten_url", { url }));
    const body = await response.json();
    assert.ok(response.ok, `${channel} ${response.status} ${JSON.stringify(body)}`);
    const data = channel === "web" ? body.data : channel === "rest" ? body : body.result?.structuredContent;
    assert.equal(typeof data?.shortUrl, "string", `${channel} ${JSON.stringify(body)}`);
    if (channel === "rest") assert.equal(body.success, true);
    return new URL(data.shortUrl).pathname;
  };

  if (mixedLoad || failureMatrix) {
    const { signedDrain, runMixedLoad } = await import("../failure-lab/mixed-load.mjs");
    const { seedAdminSession } = await import("./sysadmin-session.js");
    const { ADMIN_SESSION_COOKIE } = await import("../../service/admin-auth.service.js");
    const { env } = await import("../../src/config/env.js");
    const fixture = { post, get, resolveLink, webCreate, provisionApiKey, redis, mongoose, Link, Stats, redisCommands,
      seedAdminSession, ADMIN_SESSION_COOKIE, frontend, flushBackgroundTasksForTests,
      drain: signedDrain(networkFetch, process.env.BACKEND_ORIGIN, scheduleUrl, signingKey) };
    if (mixedLoad) await runMixedLoad(fixture);
    else await (await import("../failure-lab/failures.mjs")).runFailureMatrix({
      ...fixture, rpc, shortcut, bearer, successFrom, env, networkFaults,
      cachedCodes: runtimeValues,
      fault: {
        quota: (active) => { failRedis = active; },
        runtime: (active) => { failRuntimeCache = active; },
        turnstile: (active) => { failTurnstile = active; },
        acknowledgedStream: (active) => { failStreamAcknowledgement = active; },
        meter: (value) => { meterEnabled = true; meterValue = value; },
      },
    });
  } else if (streamOnly) {
    const endpoint = process.env.BACKEND_ORIGIN + "/internal/metrics/drain";
    const signedToken = (body) => {
      const encodeJson = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: "Upstash", sub: scheduleUrl, exp: now + 60, nbf: now - 1,
        body: createHash("sha256").update(body).digest("base64url") };
      const data = encodeJson({ alg: "HS256", typ: "JWT" }) + "." + encodeJson(claims);
      return data + "." + createHmac("sha256", signingKey).update(data).digest("base64url");
    };
    const drain = (body = "", token = signedToken(body)) => networkFetch(endpoint, {
      method: "POST", body, headers: { "upstash-signature": token },
    });
    assert.equal((await drain("", "bad-token")).status, 401);
    assert.equal((await drain("changed", signedToken("original"))).status, 401);

    const code = (await successFrom("web", destination("stream"))).slice(1);
    const path = `/api/v1/r/${code}`;
    const originalLink = await Link.collection.findOne({ codeHash: hashCode(code) });
    const beforeReads = linkReads;
    const beforeWrites = runtimeWrites;
    const beforeServed = runtimeReadsServed;
    const resolved = await Promise.all([resolveLink(path), resolveLink(path)]);
    for (const response of resolved) assert.equal(response.status, 200);
    await flushBackgroundTasksForTests();
    assert.equal(linkReads - beforeReads, 1);
    assert.equal(runtimeWrites - beforeWrites, 1);
    const runtimeKey = `lynky-redirect-v2$${hashCode(code)}`;
    const cachedValue = runtimeValues.get(runtimeKey).value;
    const [identity, payload] = cachedValue.split("\n");
    assert.equal(identity, hashCode(code));
    assert.ok(JSON.parse(payload).expiresAt);
    assert.ok(!JSON.parse(payload).originalUrl.includes("https://"));

    const baseline = { ...redisCommands };
    const beforeWarm = runtimeReadsServed;
    const warm = await resolveLink(path);
    assert.equal(warm.status, 200);
    assert.equal(runtimeReadsServed - beforeWarm, 1);
    assert.equal(warm.headers.get("cache-control"), "no-store");
    await flushBackgroundTasksForTests();
    assert.deepEqual(Object.fromEntries(Object.entries(redisCommands).map(([key, count]) =>
      [key, count - (baseline[key] ?? 0)]).filter(([, delta]) => delta)),
    { incrby: 1, eval: 1 });
    assert.equal(linkReads - beforeReads, 1);

    const pending = (await (await get("/api/v1/stats")).json()).data;
    assert.equal(pending.pendingRedirects, 3);
    assert.equal(pending.totalRedirects, 0);
    await flushBackgroundTasksForTests();

    const updateStats = Stats.updateOne;
    Stats.updateOne = function (filter, update, ...rest) {
      if (update.$set?.metricsRolledUpAt) throw new Error("Simulated pre-commit Mongo failure");
      return updateStats.call(this, filter, update, ...rest);
    };
    try {
      assert.equal((await drain()).status, 503);
      assert.deepEqual(await Link.collection.findOne({ codeHash: hashCode(code) }), originalLink);
    } finally {
      Stats.updateOne = updateStats;
    }

    failStreamAcknowledgement = true;
    assert.equal((await drain()).status, 503);
    assert.deepEqual(await Link.collection.findOne({ codeHash: hashCode(code) }), originalLink);
    failStreamAcknowledgement = false;
    const drained = await drain();
    assert.equal(drained.status, 200);
    assert.ok((await drained.json()).drained > 0);
    assert.deepEqual(await Link.collection.findOne({ codeHash: hashCode(code) }), originalLink);
    assert.equal(await redis.xlen("lynky:metrics:stream:v1"), 0);
    assert.equal((await Stats.findOne({ key: "global" }).lean()).totalRedirects, 3);

    // An interrupted worker must be retried even without a separate publish credential.
    const queue = getCacheStore();
    assert.deepEqual(await queue.metricQueueState(), { pending: 0, oldestId: null });
    const lockKey = "metrics:stream-drain:lock";
    assert.ok(await queue.setNx(lockKey, "interrupted", 60));
    assert.equal((await drain()).status, 503);
    await queue.delIfEquals(lockKey, "interrupted");
    const queued = redis.pipeline();
    for (let i = 0; i < 385; i++) {
      queued.xadd("lynky:metrics:stream:v1", "*", "payload", JSON.stringify({ id: randomUUID(), events: [] }));
    }
    await queued.exec();
    const backlog = await queue.metricQueueState();
    assert.equal(backlog.pending, 385);
    assert.ok(backlog.oldestId);
    const partial = await drain();
    assert.equal(partial.status, 503);
    assert.equal(partial.headers.get("retry-after"), "30");
    assert.equal((await partial.json()).mayHaveMore, true);
    assert.equal((await queue.metricQueueState()).pending, 1);
    assert.equal((await drain()).status, 200);
    assert.equal((await queue.metricQueueState()).pending, 0);

    const runtimeMonth = (await getMonthlyMetrics()).month.metrics;
    assert.equal(runtimeMonth.redirects, 3);
    assert.equal(runtimeMonth.runtimeHits, runtimeMonth.cacheHit);
    assert.equal(runtimeMonth.runtimeLookups, 3);
    assert.equal(runtimeMonth.mongoResolutions, 3 - runtimeMonth.runtimeHits);
    // Either concurrent request may find the entry filled by its peer.
    assert.equal(runtimeMonth.cacheHit, runtimeReadsServed - beforeServed);

    const stored = await Link.collection.findOneAndDelete({ codeHash: hashCode(code) });
    runtimeValues.clear();
    const missingReads = linkReads;
    assert.equal((await resolveLink(path)).status, 404);
    assert.equal((await resolveLink(path)).status, 404);
    await flushBackgroundTasksForTests();
    assert.ok([...runtimeValues.values()].some(({ value }) => typeof value === "string" && value.startsWith(hashCode(code) + "\nmissing:")));
    assert.equal((await resolveLink(path)).status, 404);
    assert.equal(linkReads - missingReads, 1);
    await Link.collection.insertOne(stored);
    assert.equal(await successFrom("web", destination("stream")), "/" + code);
    assert.equal((await resolveLink(path)).status, 200);
    await flushBackgroundTasksForTests();

    const { setCachedLink } = await import("../../service/link-cache.service.js");
    await setCachedLink(code, { originalUrl: stored.originalUrl, expiresAt: stored.expiresAt });
    failRuntimeCache = true;
    const fallbackReads = linkReads;
    assert.equal((await resolveLink(path)).status, 200);
    await flushBackgroundTasksForTests();
    assert.equal(linkReads, fallbackReads);

    failRedis = true;
    assert.equal((await resolveLink(path)).status, 200);
    // Shared creation limits must be available before consuming a challenge or writing a link.
    const proofsBeforeDenial = verificationTokens.size;
    const deniedWeb = await webCreate(destination("overload"));
    assert.equal(deniedWeb.status, 503);
    assert.equal(deniedWeb.headers.get("retry-after"), "15");
    assert.equal(verificationTokens.size, proofsBeforeDenial);
    const blockedCreate = await shortcut(destination("scoped-overload"));
    assert.equal(blockedCreate.status, 503);
    assert.equal(blockedCreate.headers.get("retry-after"), "15");
    const emergency = await Promise.all(Array.from({ length: 19 }, () =>
      resolveLink(`/api/v1/r/${randomBytes(8).toString("hex")}`)));
    assert.ok(emergency.some(({ status }) => status === 503));
    assert.ok(linkReads - fallbackReads <= 12);
    assert.ok(emergency.filter(({ status }) => status === 404).length < emergency.length);
    for (const response of emergency.filter(({ status }) => status === 503)) {
      assert.ok(Number(response.headers.get("retry-after")) > 0);
    }
    failRedis = false;
    failRuntimeCache = false;
    await flushBackgroundTasksForTests();
    await delay(30_100);
    assert.equal((await webCreate(destination("overload"))).status, 201);
    assert.equal((await resolveLink(path)).status, 200);
    assert.equal(await drain().then((response) => response.status), 200);
    await flushBackgroundTasksForTests();
    const { env } = await import("../../src/config/env.js");
    Object.assign(env.PROVIDER_USAGE, { redisCommandLimit: 500_000, redisDatabaseId: "fixture-redis",
      upstashEmail: "fixture@example.org", upstashApiKey: "fixture-management-key" });
    meterEnabled = true;
    const deferred = await drain();
    assert.deepEqual(await deferred.json(), { drained: 0, deferred: true });
    const beforePause = { ...redisCommands };
    assert.equal((await resolveLink(path)).status, 200);
    await flushBackgroundTasksForTests();
    assert.equal(redisCommands.incrby - beforePause.incrby, 1);
    assert.equal(redisCommands.eval, beforePause.eval);

    env.RUNTIME_CACHE_WRITES = "positive";
    const beforeNegativeWrite = runtimeWrites;
    const repeatMissing = `/api/v1/r/${randomBytes(8).toString("hex")}`;
    assert.equal((await resolveLink(repeatMissing)).status, 404);
    assert.equal((await resolveLink(repeatMissing)).status, 404);
    await flushBackgroundTasksForTests();
    assert.equal(runtimeWrites, beforeNegativeWrite);

    const slowCode = randomBytes(8).toString("hex");
    const originalFind = Link.findOne;
    Link.findOne = function (filter, ...args) {
      const query = originalFind.call(this, filter, ...args);
      if (filter.codeHash?.$eq === hashCode(slowCode) && filter.expiresAt) {
        const execute = query.exec.bind(query);
        query.exec = async () => {
          await delay(2150);
          return execute();
        };
      }
      return query;
    };
    try {
      const slow = await resolveLink(`/api/v1/r/${slowCode}`);
      assert.equal(slow.status, 503);
      assert.equal(slow.headers.get("retry-after"), "5");
      assert.equal((await resolveLink(path)).status, 200);
      await delay(250);
    } finally {
      Link.findOne = originalFind;
    }
    console.log(JSON.stringify({ streamWarmCommands: 2, rolledUp: 3, missingShared: true,
      rollbackBeforeCommit: true, retryAfterCommit: true, cacheAndRedisFallback: true,
      recovered: true, quotaReserve: true, slowDatabaseBounded: true }));
  } else if (quotaOnly) {
    assert.equal(secret.length, 43);
    assert.equal((await shortcut(destination("fake-43"), { authorization: `Bearer ${"x".repeat(43)}` })).status, 401);
    await successFrom("rest", destination("quota-a"));
    await successFrom("mcp", destination("quota-b"));
    const competing = await Promise.all([
      shortcut(destination("quota-c-rest")), rpc("shorten_url", { url: destination("quota-c-mcp") }),
    ]);
    const [restContender, mcpContender] = await Promise.all(competing.map((response) => response.json()));
    assert.equal(Number(Boolean(restContender.shortUrl)) + Number(Boolean(mcpContender.result?.structuredContent?.shortUrl)), 1);
    const denied = await Promise.all([shortcut(destination("over-rest")), rpc("shorten_url", { url: destination("over-mcp") })]);
    assert.equal(denied[0].status, 429);
    assert.match((await denied[0].json()).message, /monthly quota/i);
    assert.equal(denied[1].status, 200);
    const mcpDenial = (await denied[1].json()).result;
    assert.equal(mcpDenial.isError, true);
    assert.match(mcpDenial.content[0].text, /monthly quota/i);
    const restUsage = await use();
    assert.equal(restUsage.status, 200);
    const restUsageBody = await restUsage.json();
    assert.equal(restUsageBody.data.currentUsage, 3);
    const mcpUsage = await rpc("get_api_usage");
    assert.equal(mcpUsage.status, 200);
    assert.equal((await mcpUsage.json()).result.structuredContent.currentUsage, 3);
    assert.equal(await Link.countDocuments(), 3);
    assert.equal((await ApiKey.findOne().lean()).monthlyUsageCount, 3);
    console.log(JSON.stringify({ quota: 3, successful: 3, confirmedStored: 3, restDenied: 429, mcpDenied: "tool error", restUsage: restUsageBody, issued43Accepted: true, fake43Rejected: true }));
  } else {
    const direct = process.env.BACKEND_ORIGIN;
    assert.equal((await networkFetch(`${direct}/health`)).status, 200);
    assert.equal((await networkFetch(`${direct}/ready`)).status, 200);
    assert.equal((await networkFetch(`${direct}/api/v1/status`)).status, 403);
    assert.equal((await post("/api/v1/urls", { url: destination("blocked") }, { origin: frontend }, direct)).status, 403);
    assert.equal((await post("/api/v1/api/urls", { url: destination("blocked") }, bearer, direct)).status, 403);
    assert.equal((await networkFetch(`${direct}/sysadmin/api/session`)).status, 403);
    assert.equal((await get("/api/v1/temp-metrics")).status, 404);
    assert.equal((await webCreate(destination("no-verification"), "")).status, 403);
    assert.equal((await shortcut(destination("fake-key"), { authorization: `Bearer ${"x".repeat(43)}` })).status, 401);
    assert.equal((await shortcut(destination("fake-shape"), { authorization: `Bearer ${"x".repeat(45)}` })).status, 401);
    assert.equal((await rpc("shorten_url", { url: destination("fake-key") }, { authorization: "Bearer invalid" })).status, 401);
    assert.equal(await Link.countDocuments(), 0);
    checks.push("proxy and health exceptions", "Turnstile rejection", "fake REST/MCP bearer keys", "production diagnostics disabled");

    const missing = `/api/v1/r/${randomBytes(8).toString("hex")}`;
    const missingCode = missing.split("/").at(-1);
    const priorReads = linkReads;
    assert.equal((await resolveLink(missing)).status, 404);
    assert.equal(linkReads - priorReads, 1);
    assert.equal((await resolveLink(missing)).status, 404);
    assert.equal(linkReads - priorReads, 1);
    assert.equal(isNegativelyCached(missingCode), true);
    const negativeStart = performance.now();

    const channels = ["web", "rest", "mcp"];
    const repeats = Math.floor(count / 25) || 1;
    const unique = count - repeats;
    const totals = { web: 0, rest: 0, mcp: 0 };
    const codes = new Array(unique);
    const started = performance.now();
    let next = 0;
    let failed;
    await Promise.all(Array.from({ length: 24 }, async () => {
      while (!failed && next < unique) {
        const index = next++;
        const channel = channels[index % channels.length];
        try {
          codes[index] = await successFrom(channel, destination(index));
          totals[channel]++;
        } catch (error) {
          failed = error;
        }
      }
    }));
    if (failed) throw failed;
    // Reserve index 0 for the negative cache restoration check below.
    for (let index = 1; index < repeats; index++) {
      const channel = channels[(unique + index - 1) % channels.length];
      assert.equal(await successFrom(channel, destination(index)), codes[index]);
      totals[channel]++;
    }
    const restored = `/api/v1/r${codes[0]}`;
    const restoredLink = await Link.collection.findOneAndDelete({ codeHash: hashCode(codes[0].slice(1)) });
    assert.ok(restoredLink);
    assert.equal((await resolveLink(restored)).status, 404);
    assert.equal(isNegativelyCached(codes[0].slice(1)), true);
    await Link.collection.insertOne(restoredLink);
    const restoreChannel = channels[(count - 1) % channels.length];
    assert.equal(await successFrom(restoreChannel, destination(0)), codes[0]);
    totals[restoreChannel]++;
    const elapsedSeconds = (performance.now() - started) / 1000;
    assert.equal(new Set(codes).size, unique);
    assert.equal((await Link.countDocuments()), unique);
    assert.equal((await ApiKey.findOne().lean()).monthlyUsageCount, totals.rest + totals.mcp);
    const resolved = await resolveLink(restored);
    assert.equal(resolved.status, 200);
    assert.equal((await resolved.json()).data.url, "https://example.com/fixture/0?a=%2f&a=%2f");
    assert.equal(isNegativelyCached(codes[0].slice(1)), false);

    const hotPath = `/api/v1/r${codes[1]}`;
    const hotCode = codes[1].slice(1);
    const beforeHot = linkReads;
    for (let hits = 0; hits < 2; hits++) {
      assert.equal((await resolveLink(hotPath)).status, 200);
      await flushBackgroundTasksForTests();
    }
    assert.equal(linkReads - beforeHot, 2);
    const cached = JSON.parse(await getCacheStore().get(`link:${hotCode}`));
    assert.equal(decryptUrl(cached.originalUrl), "https://example.com/fixture/1?a=%2f&a=%2f");
    const ttl = await redis.pttl(`lynky:link:${hotCode}`);
    for (const hit of await Promise.all(Array.from({ length: 6 }, () => resolveLink(hotPath)))) {
      assert.equal(hit.status, 200);
    }
    await flushBackgroundTasksForTests();
    assert.equal(linkReads - beforeHot, 2);
    assert.ok(await redis.pttl(`lynky:link:${hotCode}`) < ttl);
    checks.push("cold Mongo lookup", "promotion with encrypted cache value", "warm Redis redirects and fixed TTL", "negative hit and restoration");

    const admin = "/sysadmin/api";
    assert.equal((await get(`${admin}/metrics`)).status, 401);
    assert.equal((await post(`${admin}/api-keys`, { label: "anonymous" }, { origin: frontend })).status, 401);
    const { seedAdminSession } = await import("./sysadmin-session.js");
    const { ADMIN_SESSION_COOKIE } = await import("../../service/admin-auth.service.js");
    assert.equal((await post(`${admin}/login`, {}, { origin: frontend })).status, 404);
    const { sessionId, csrfToken } = await seedAdminSession();
    const cookie = `${ADMIN_SESSION_COOKIE}=${sessionId}`;
    assert.equal((await get(`${admin}/metrics`, { cookie })).status, 200);
    assert.equal((await post(`${admin}/api-keys`, { label: "wrong origin" }, { cookie, "x-csrf-token": csrfToken })).status, 403);
    assert.equal((await post(`${admin}/api-keys`, { label: "missing CSRF" }, { cookie, origin: frontend })).status, 403);
    assert.equal((await post(`${admin}/api-keys`, { label: "valid CSRF" }, { cookie, origin: frontend, "x-csrf-token": csrfToken })).status, 201);
    const deniedRecovery = () => post(`${admin}/auth/recovery`, {
      code: "ABCDEFGH", turnstileToken: `fixture:admin-${randomUUID()}`,
    }, { origin: frontend });
    assert.equal((await deniedRecovery()).status, 401);
    assert.equal((await deniedRecovery()).status, 429);
    assert.equal((await get(`${admin}/session`, { cookie })).status, 200);
    assert.equal((await post(`${admin}/logout`, {}, { cookie, origin: frontend, "x-csrf-token": csrfToken })).status, 200);
    assert.equal((await get(`${admin}/metrics`, { cookie })).status, 401);
    checks.push("Sysadmin access, CSRF, logout, recovery cooldown");

    // The independent negative attempt is allowed to age while the load runs.
    await delay(Math.max(0, 30_150 - (performance.now() - negativeStart)));
    const beforeExpiry = linkReads;
    assert.equal((await resolveLink(missing)).status, 404);
    assert.equal(linkReads - beforeExpiry, 1);
    await flushBackgroundTasksForTests();
    await delay(550);
    await flushDueClicks({ force: true });
    checks.push("negative cache expires and retries Mongo");

    const pendingMinutes = (await getCacheStore().sMembers("metrics:pending_minutes")).map(Number);
    assert.ok(pendingMinutes.length, "expected pending error or product metrics");
    // Fail an acknowledgement after the transaction commits. The next flush
    // must find the same staged hash and leave every rollup unchanged.
    loseOneCounterAcknowledgement = true;
    await assert.rejects(() => flushMetricsForTests(pendingMinutes[0]));
    loseOneCounterAcknowledgement = false;
    assert.ok(acknowledgementsLost > 0);
    for (const epoch of pendingMinutes) await flushMetricsForTests(epoch);
    const currentMonth = (await getMonthlyMetrics()).month.metrics;
    assert.equal(currentMonth.linksGenerated, count);
    assert.equal(currentMonth.linksCreated, unique);
    assert.equal(currentMonth.redirects, 9);
    assert.equal(currentMonth.cacheHit, 6);
    for (const retired of ["cacheMiss", "redisHit", "redisMiss", "mongoCalls", "redisCalls"]) assert.equal(Object.hasOwn(currentMonth, retired), false);
    const globalStats = await Stats.findOne({ key: "global" }).lean();
    assert.equal(globalStats.totalLinks, unique);
    assert.equal(globalStats.totalRedirects, 9);
    assert.equal((await Link.findOne({ codeHash: hashCode(hotCode) }).lean()).visitCount, undefined);
    for (const row of await MetricsMonthly.collection.find().toArray()) {
      assert.equal(typeof row.encryptedMetrics, "string");
      assert.equal(row.requests, undefined);
    }
    checks.push("retry-safe Redis/Mongo rollups", "encrypted monthly history and exact totals");
    console.log(JSON.stringify({ successful: count, byChannel: totals, stored: unique, reused: repeats, elapsedSeconds, redisCommands, redirects: 9, cacheHits: 6, checks }));
  }
} finally {
  networkFaults?.restore();
  await Promise.all([close(frontServer), close(backServer)]);
  await flushBackgroundTasksForTests();
  if (canDropFixture) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (failureMatrix) {
    mongoose.connection.off("connected", trackMongoClient);
    // The outage trials can replace the app's client. Release the old clients too.
    await Promise.all([...fixtureMongoClients].map((client) => client.close()));
  }
  await redis.flushdb();
  await redis.quit();
  await networkFaults?.close();
  globalThis.fetch = networkFetch;
}

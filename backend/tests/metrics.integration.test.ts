import test, { after, before } from "node:test";
import assert from "node:assert/strict";

const testMongoUri = process.env.TEST_MONGODB_URI;

process.env.NODE_ENV = "test";
process.env.MONGODB_URI =
  testMongoUri ?? "mongodb://127.0.0.1:1/lynky-integration-skipped";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";

const mongoose = (await import("mongoose")).default;
const { connectDatabase } = await import(
  "../database/index.database.js"
);
const { MemoryCacheStore, setCacheStoreForTests } = await import(
  "../service/redis.client.js"
);
const {
  MetricsDaily,
  MetricsHour,
  MetricsMinute,
  MetricsMonthly,
  ErrorLog,
} = await import("../models/metrics.models.js");
const { SysadminChallenge, SysadminThrottle } = await import("../models/sysadmin-auth.models.js");
const {
  emptyRequestMetrics,
  flushMetricsForTests,
  recordRequestMetrics,
  setMetricErrorCode,
} = await import("../service/metrics.service.js");
const { getMonthlyMetrics, recordMonthlyMetrics } = await import(
  "../service/monthly-metrics.service.js"
);

setCacheStoreForTests(new MemoryCacheStore());

const run = testMongoUri ? test : test.skip;
const route = "/test-metrics";
const failureRoute = "/test-short-code-exhausted";
const idempotentRoute = "/test-idempotent";
const mappingRoute = "/test-metrics-mapping";
const storeFailureRoute = "/test-metrics-store-failure";
const zeroRoute = "/test-metrics-zero";

before(async () => {
  if (!testMongoUri) return;

  await connectDatabase();
});

after(async () => {
  if (!testMongoUri) return;

  await Promise.all([
    MetricsMinute.deleteMany({
      route: {
        $in: [
          route,
          failureRoute,
          idempotentRoute,
          mappingRoute,
          storeFailureRoute,
          zeroRoute,
        ],
      },
    }),
    MetricsHour.deleteMany({
      route: {
        $in: [
          route,
          failureRoute,
          idempotentRoute,
          mappingRoute,
          storeFailureRoute,
          zeroRoute,
          "/api/v1/urls",
          "/:code",
        ],
      },
    }),
    MetricsDaily.deleteMany({
      route: {
        $in: [
          route,
          failureRoute,
          idempotentRoute,
          mappingRoute,
          storeFailureRoute,
          zeroRoute,
        ],
      },
    }),
    MetricsMonthly.deleteMany({
      route: {
        $in: [
          route,
          failureRoute,
          idempotentRoute,
          mappingRoute,
          storeFailureRoute,
          zeroRoute,
        ],
      },
    }),
    ErrorLog.deleteMany({
      route: {
        $in: [
          route,
          failureRoute,
          idempotentRoute,
          mappingRoute,
          storeFailureRoute,
          zeroRoute,
        ],
      },
    }),
  ]);
  await mongoose.disconnect();
});

const fakeRequest = () =>
  ({
    baseUrl: route,
    route: { path: "" },
  }) as any;

const fakeResponse = (statusCode: number) =>
  ({
    statusCode,
    locals: {
      metrics: emptyRequestMetrics(),
      errorCode: statusCode >= 500 ? "test_error" : undefined,
      errorMessage: statusCode >= 500 ? "Test failure" : undefined,
    },
  }) as any;

run("buffers a request minute and flushes rollups to Mongo", async () => {
  const res = fakeResponse(200);

  res.locals.metrics.cacheHit = 2;
  res.locals.metrics.linksGenerated = 1;
  res.locals.metrics.linksCreated = 1;

  await recordRequestMetrics(fakeRequest(), res);

  const minute = Math.floor(Date.now() / 60_000);

  await flushMetricsForTests(minute);

  const doc = await MetricsMinute.findOne({ route }).lean();

  assert.equal(doc?.requests, undefined);
  assert.equal(doc?.success, undefined);
  assert.equal(doc?.cacheHit, 2);
  for (const field of ["cacheMiss", "redisHit", "redisMiss", "mongoCalls", "redisCalls"]) assert.ok(!Object.hasOwn(doc!, field));
  assert.equal(doc?.latencySum, undefined);
  assert.equal(doc?.latencyCount, undefined);
  assert.ok(doc?.expireAt instanceof Date);

  assert.ok(await MetricsHour.findOne({ route }).lean());
  assert.ok(await MetricsDaily.findOne({ route }).lean());
  const encrypted = await MetricsMonthly.collection.findOne({ route });
  assert.equal(typeof encrypted?.encryptedMetrics, "string");
  assert.equal(encrypted?.requests, undefined);
  assert.equal(encrypted?.cacheHit, undefined);
  assert.equal(encrypted?.linksCreated, undefined);

  const current = await getMonthlyMetrics();
  assert.equal(current.month.month, current.currentMonth);
  assert.equal(current.nextMonth, null);
  assert.equal(current.month.metrics.linksCreated, 1);
  assert.equal(current.month.metrics.linksGenerated, 1);
});

run("reads and preserves months older than a year through encryption and concurrent updates", async () => {
  const now = new Date();
  const windowStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 18, 1));
  const month = windowStart.toISOString().slice(0, 7);
  const key = { route: "/api/v1/urls", windowStart };

  try {
    await MetricsMonthly.collection.insertOne({ ...key, requests: 7, success: 5, cacheMiss: 4, redisHit: 2, redisMiss: 3, mongoCalls: 5, redisCalls: 7 });

    const current = await getMonthlyMetrics(undefined, now);
    assert.equal(current.previousMonth, month);
    const selected = await getMonthlyMetrics(month, now);
    assert.equal(selected.nextMonth, current.month.month);
    const older = selected.month;
    assert.equal(older?.hasLegacy, true);
    assert.equal(older?.metrics.linksGenerated, 5);
    assert.equal(older?.metrics.linksCreated, null);
    assert.equal(older?.perKeyLimit, null);
    assert.equal((await MetricsMonthly.collection.findOne(key))?.success, undefined);

    await Promise.all([1, 2, 3, 4].map((n) => recordMonthlyMetrics(windowStart, key.route, {
      requests: 1,
      success: 1,
      linksGenerated: 1,
      linksCreated: n % 2,
      latencyCount: 1,
      latencySum: n,
      minMs: n,
      maxMs: n,
    })));

    const updated = (await getMonthlyMetrics(month, now)).month;
    assert.equal(updated?.metrics.requests, 11);
    assert.equal(updated?.metrics.cacheMiss, 4);
    assert.equal(updated?.metrics.redisHit, 2);
    assert.equal(updated?.metrics.redisMiss, 3);
    assert.equal(updated?.metrics.mongoCalls, 5);
    assert.equal(updated?.metrics.redisCalls, 7);
    assert.equal(updated?.metrics.linksGenerated, 9);
    assert.equal(updated?.metrics.linksCreated, 2);
    assert.equal(updated?.metrics.minMs, 1);
    assert.equal(updated?.metrics.avgMs, 2.5);
    assert.equal(updated?.metrics.maxMs, 4);
    assert.equal(updated?.perKeyLimit, 10000);
  } finally {
    await MetricsMonthly.deleteMany(key);
  }
});

run("writes an ErrorLog for 5xx responses", async () => {
  const res = fakeResponse(500);

  setMetricErrorCode(
    res,
    "database_unavailable",
    "Database is unavailable, please try again later"
  );

  await recordRequestMetrics(fakeRequest(), res);

  const error = await ErrorLog.findOne({ route }).lean();

  assert.equal(error?.status, 500);
  assert.equal(error?.errorCode, "database_unavailable");
  assert.equal(
    error?.message,
    "Database is unavailable, please try again later"
  );
  assert.ok(error?.expireAt instanceof Date);
});

run("flushes a minute bucket exactly once", async () => {
  await recordRequestMetrics(
    { baseUrl: idempotentRoute, route: { path: "" } } as any,
    fakeResponse(404)
  );

  const minute = Math.floor(Date.now() / 60_000);

  await flushMetricsForTests(minute);
  await flushMetricsForTests(minute);

  const doc = await MetricsMinute.findOne({
    route: idempotentRoute,
  }).lean();

  assert.equal(doc?.status4xx, 1);
});

run("counts short-code exhaustion and records its error code", async () => {
  const res = {
    statusCode: 503,
    locals: {
      metrics: emptyRequestMetrics(),
      errorCode: "short_code_exhausted",
    },
  } as any;

  res.locals.metrics.shortCodeExhausted = 2;

  await recordRequestMetrics(
    { baseUrl: failureRoute, route: { path: "" } } as any,
    res
  );

  const minute = Math.floor(Date.now() / 60_000);

  await flushMetricsForTests(minute);

  const doc = await MetricsMinute.findOne({ route: failureRoute }).lean();

  assert.equal(doc?.shortCodeExhausted, 2);
  assert.equal(doc?.status5xx, 1);

  const error = await ErrorLog.findOne({
    route: failureRoute,
    errorCode: "short_code_exhausted",
  }).lean();

  assert.ok(error);
});

run("maps status classes and passthrough metrics into one hash", async () => {
  const store = new MemoryCacheStore();

  setCacheStoreForTests(store);

  const minute = Math.floor(Date.now() / 60_000);
  const key = `metrics:${minute}:${mappingRoute}`;
  const request = () =>
    ({ baseUrl: mappingRoute, route: { path: "" } }) as any;

  const ok = fakeResponse(200);

  ok.locals.metrics.cacheHit = 2;

  await recordRequestMetrics(request(), ok);

  let hash = await store.hGetAll(key);

  assert.deepEqual(hash, { cacheHit: "2" });

  const throttled = fakeResponse(429);

  throttled.locals.metrics.authFailures = 3;

  await recordRequestMetrics(request(), throttled);

  const missing = fakeResponse(404);

  await recordRequestMetrics(request(), missing);

  const failed = fakeResponse(500);

  await recordRequestMetrics(request(), failed);

  hash = await store.hGetAll(key);

  assert.deepEqual(hash, {
    cacheHit: "2", status429: "1", status4xx: "1", status5xx: "1", authFailures: "3",
  });
});

run("routine success creates no metric hash or pending minute", async (context) => {
  const store = new MemoryCacheStore();
  const recordedAt = new Date("2026-01-01T00:00:30.000Z");

  setCacheStoreForTests(store);
  context.mock.timers.enable({ apis: ["Date"], now: recordedAt });

  await recordRequestMetrics(
    { baseUrl: zeroRoute, route: { path: "" } } as any,
    fakeResponse(200)
  );

  const minute = Math.floor(recordedAt.getTime() / 60_000);
  const hash = await store.hGetAll(`metrics:${minute}:${zeroRoute}`);

  assert.deepEqual(hash, {});
  assert.deepEqual(await store.sMembers("metrics:pending_minutes"), []);

  setCacheStoreForTests(new MemoryCacheStore());
});

run("a routine success can flush an older legacy error without queuing itself", async (t) => {
  const store = new MemoryCacheStore();
  setCacheStoreForTests(store);
  const epoch = Math.floor(Date.now() / 60_000) - 2;
  const windowStart = new Date(epoch * 60_000);
  await store.recordMinuteMetrics({
    key: `metrics:${epoch}:${zeroRoute}`, pendingKey: "metrics:pending_minutes",
    routesKey: `metrics:minute_routes:${epoch}`, epoch: String(epoch), route: zeroRoute,
    fields: { status4xx: 1 }, ttlSeconds: 7200,
  });
  // Advance past the maintenance throttle without delaying the test.
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 6000);
  await recordRequestMetrics(fakeRequest(), fakeResponse(200));
  assert.deepEqual(await store.sMembers("metrics:pending_minutes"), []);
  assert.equal((await MetricsMinute.findOne({ route: zeroRoute, windowStart }).lean())?.status4xx, 1);
});

run("swallows metric-store failures and logs the warning", async () => {
  const store = new MemoryCacheStore();

  store.recordMinuteMetrics = async () => {
    throw new Error("redis down");
  };

  setCacheStoreForTests(store);

  const warnings: string[] = [];
  const originalWarn = console.warn;

  console.warn = (line?: unknown) => {
    warnings.push(String(line));
  };

  try {
    await assert.doesNotReject(() =>
      recordRequestMetrics(
        { baseUrl: storeFailureRoute, route: { path: "" } } as any,
        fakeResponse(400)
      )
    );
  } finally {
    console.warn = originalWarn;
    setCacheStoreForTests(new MemoryCacheStore());
  }

  assert.ok(
    warnings.some((line) => line.includes("metrics_record_failed")),
    warnings.join("\n")
  );

  const minute = Math.floor(Date.now() / 60_000);

  assert.deepEqual(
    await store.hGetAll(`metrics:${minute}:${storeFailureRoute}`),
    {}
  );
});

run("declares the expected TTL indexes", async () => {
  await Promise.all([MetricsMinute.init(), MetricsHour.init(), MetricsDaily.init(),
    MetricsMonthly.init(), ErrorLog.init(), SysadminChallenge.init(), SysadminThrottle.init()]);
  const minuteIndexes = await MetricsMinute.collection.indexes();
  const hourIndexes = await MetricsHour.collection.indexes();
  const dailyIndexes = await MetricsDaily.collection.indexes();
  const monthlyIndexes = await MetricsMonthly.collection.indexes();
  const errorIndexes = await ErrorLog.collection.indexes();
  const challengeIndexes = await SysadminChallenge.collection.indexes();
  const throttleIndexes = await SysadminThrottle.collection.indexes();

  const ttl = (indexes: any[], name: string) => {
    const index = indexes.find((entry) => entry.name === name);

    assert.ok(index, `missing ${name}`);
    assert.equal(index.expireAfterSeconds, 0);
  };

  ttl(minuteIndexes, "expireAt_1");
  ttl(hourIndexes, "expireAt_1");
  ttl(errorIndexes, "expireAt_1");
  ttl(challengeIndexes, "expiresAt_1");
  ttl(throttleIndexes, "expiresAt_1");

  assert.ok(
    errorIndexes.some(
      (entry) => entry.name === "at_-1" && entry.key?.at === -1
    )
  );

  assert.equal(
    dailyIndexes.some((entry) => entry.name === "expireAt_1"),
    false
  );
  assert.equal(
    monthlyIndexes.some((entry) => entry.name === "expireAt_1"),
    false
  );
});

for (const mode of ["legacy", "stream"] as const) {
  run(`${mode} preserves product-only successes and records only eligible HTTP errors`, async (t) => {
    const { env } = await import("../src/config/env.js");
    const { drainMetricStream } = await import("../service/metric-drain.service.js");
    const previous = env.METRICS_MODE;
    env.METRICS_MODE = mode;
    t.after(() => { env.METRICS_MODE = previous; });
    const store = new MemoryCacheStore();
    setCacheStoreForTests(store);
    const startMinute = Math.floor(Date.now() / 60_000);
    const beforeMonth = (await getMonthlyMetrics()).month.metrics;
    const productRoute = "/product-only-" + mode;
    const errorRoute = "/errors-only-" + mode;
    const request = (path: string) => ({ baseUrl: path, route: { path: "" } }) as any;
    const product = fakeResponse(201);
    product.locals.metrics.linksGenerated = 1;
    product.locals.metrics.linksCreated = 1;
    await recordRequestMetrics(request(productRoute), product);
    const redirect = fakeResponse(200);
    redirect.locals.metrics.redirects = 1;
    await recordRequestMetrics(request(productRoute), redirect);
    for (const status of [200, 302, 404, 429, 503]) {
      await recordRequestMetrics(request(errorRoute), fakeResponse(status));
    }
    if (mode === "stream") {
      const entries = await store.readMetricBatches(10);
      const events = entries.flatMap(({ payload }) => JSON.parse(payload).events);
      assert.equal(events.length, 5);
      assert.ok(events.every(event => !Object.hasOwn(event, "durationMs")));
      await drainMetricStream();
    } else {
      for (let epoch = startMinute; epoch <= Math.floor(Date.now() / 60_000); epoch++) await flushMetricsForTests(epoch);
    }
    for (const model of [MetricsMinute, MetricsHour, MetricsDaily]) {
      assert.equal(await model.countDocuments({ route: productRoute }), 0);
      const rows = await model.find({ route: errorRoute }).lean();
      for (const field of ["status4xx", "status429", "status5xx"] as const) {
        assert.equal(rows.reduce((sum, row) => sum + row[field], 0), 1);
      }
      for (const row of rows) {
        for (const retired of ["requests", "success", "failed", "errorCount", "latencyCount", "latencySum", "minMs", "maxMs"]) {
          assert.equal(Object.hasOwn(row, retired), false, retired);
        }
      }
    }
    const afterMonth = (await getMonthlyMetrics()).month.metrics;
    for (const field of ["linksGenerated", "linksCreated", "redirects", "status4xx", "status429", "status5xx"] as const) {
      assert.equal(afterMonth[field], (beforeMonth[field] ?? 0) + 1, field);
    }
    assert.equal(await ErrorLog.countDocuments({ route: errorRoute }), 1);
    const routes = { route: { $in: [productRoute, errorRoute] } };
    await Promise.all([MetricsMinute, MetricsHour, MetricsDaily, MetricsMonthly, ErrorLog].map(model =>
      model.collection.deleteMany(routes)));
  });
}

run("dashboard aggregates more than 500 minute rows and excludes old samples", async (t) => {
  const { getDashboardMetrics } = await import("../service/metrics.service.js");
  const prefix = "/test-dashboard-count/";
  const before = await getDashboardMetrics();
  t.after(async () => { await MetricsMinute.deleteMany({ route: /^\/test-dashboard-count\// }); });
  await MetricsMinute.insertMany(Array.from({ length: 502 }, (_, index) => ({
    route: prefix + index, windowStart: new Date(Date.now() - (index === 501 ? 25 * 3600000 : 0)),
    cacheHit: 2, redisHits: 2, redisLookups: 3, shortCodeExhausted: 1,
  })));
  const result = await getDashboardMetrics();
  assert.equal(result.cache.redisHits - before.cache.redisHits, 1002);
  assert.equal(result.cache.redisLookups - before.cache.redisLookups, 1503);
  assert.equal(result.cache.cacheHit - before.cache.cacheHit, 1002);
  assert.equal(result.shortCodeExhausted - before.shortCodeExhausted, 501);
  assert.equal(typeof result.database.pingMs, "number");
  for (const key of ["errors", "daily", "hourly", "latestMinute"]) assert.ok(!(key in result));
});

run("a full drain schedules a signed continuation and reports the remaining queue", async (t) => {
  const { randomUUID } = await import("node:crypto");
  const { Client } = await import("@upstash/qstash");
  const { env } = await import("../src/config/env.js");
  const { runMetricsMaintenance } = await import("../service/metric-drain.service.js");
  const { getDashboardMetrics } = await import("../service/metrics.service.js");
  const store = new MemoryCacheStore();
  setCacheStoreForTests(store);
  const previous = { METRICS_MODE: env.METRICS_MODE, QSTASH_METRICS: env.QSTASH_METRICS };
  t.after(() => { Object.assign(env, previous); setCacheStoreForTests(new MemoryCacheStore()); });
  env.METRICS_MODE = "stream";
  const url = "https://fixture.invalid/internal/metrics/drain";
  env.QSTASH_METRICS = { url, currentKey: "fixture", nextKey: "next", token: "publisher" };
  const publish = t.mock.method(Client.prototype, "publishJSON", async () => ({ messageId: "scheduled" }));
  for (let i = 0; i < 385; i++) {
    await store.appendMetricBatch(JSON.stringify({ id: randomUUID(), events: [] }));
  }
  assert.equal((await getDashboardMetrics()).queue?.pending, 385);
  const first = await runMetricsMaintenance({ streamOnly: true });
  assert.deepEqual(first, { drained: 384, mayHaveMore: true, continuationScheduled: true });
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(publish.mock.calls[0]!.arguments[0]!.url, url);
  const remaining = (await getDashboardMetrics()).queue;
  assert.equal(remaining?.pending, 1);
  assert.ok(remaining?.oldestAt);
  assert.deepEqual(await runMetricsMaintenance({ streamOnly: true }), { drained: 1 });
  assert.equal((await store.metricQueueState()).pending, 0);
  assert.equal(publish.mock.callCount(), 1);
});

import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-unit";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";

const mongoose = (await import("mongoose")).default;
const { env } = await import("../src/config/env.js");
const { ErrorLog } = await import("../models/metrics.models.js");
const { Stats } = await import("../models/stats.models.js");
const { MemoryCacheStore, setCacheStoreForTests } = await import("../service/redis.client.js");
const { emptyRequestMetrics, recordRequestMetrics } = await import("../service/metrics.service.js");
const { encryptUrl } = await import("../service/encryption.service.js");
const { setCachedLink } = await import("../service/link-cache.service.js");
const { redirectToOriginalUrl } = await import("../controller/redirect.controller.js");
const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");

const makeReq = (baseUrl: string) =>
  ({ baseUrl, route: { path: "" } }) as any;

const makeRes = (statusCode: number, locals: Record<string, unknown> = {}) => {
  const res: any = {
    statusCode,
    locals: {
      metrics: emptyRequestMetrics(),
      ...locals,
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
    setHeader() {
      return res;
    },
    append() {
      return res;
    },
    getHeader() {
      return undefined;
    },
  };
  return res;
};

const withReadyState = (t: test.TestContext, state: number) => {
  const descriptor = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  Object.defineProperty(mongoose.connection, "readyState", {
    configurable: true,
    get: () => state,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(mongoose.connection, "readyState", descriptor);
    else delete (mongoose.connection as any).readyState;
  });
};

test("recordRequestMetrics still writes 5xx ErrorLog when metrics are paused or Redis-suppressed", async (t) => {
  const previousMode = env.METRICS_MODE;
  t.after(() => { env.METRICS_MODE = previousMode; });
  withReadyState(t, 1);

  const store = new MemoryCacheStore();
  setCacheStoreForTests(store);
  const appendBatch = t.mock.method(store, "appendMetricBatch");
  const recordMinute = t.mock.method(store, "recordMinuteMetrics");
  const created: Array<Record<string, unknown>> = [];
  t.mock.method(ErrorLog, "create", async (doc: Record<string, unknown>) => {
    created.push(doc);
    return doc as any;
  });

  env.METRICS_MODE = "paused";
  await recordRequestMetrics(makeReq("/api/v1/urls"), makeRes(503, { errorCode: "create_busy" }));

  env.METRICS_MODE = "stream";
  await recordRequestMetrics(makeReq("/api/v1/r/:code"), makeRes(500, { metricsSuppressed: true, errorCode: "request_error" }));
  await recordRequestMetrics(makeReq("/sysadmin/api/dashboard"), makeRes(503, { skipRedisRequestMetrics: true, errorCode: "traffic_quota_unavailable" }));
  env.METRICS_MODE = "paused";
  await recordRequestMetrics(makeReq("/api/v1/urls"), makeRes(400));

  assert.equal(created.length, 3);
  assert.deepEqual(
    created.map((entry) => [entry.route, entry.status, entry.errorCode]),
    [
      ["/api/v1/urls", 503, "create_busy"],
      ["/api/v1/r/:code", 500, "request_error"],
      ["/sysadmin/api/dashboard", 503, "traffic_quota_unavailable"],
    ]
  );
  assert.equal(appendBatch.mock.callCount(), 0);
  assert.equal(recordMinute.mock.callCount(), 0);
});

test("recordRequestMetrics skips ErrorLog when MongoDB is not connected", async (t) => {
  const previousMode = env.METRICS_MODE;
  t.after(() => { env.METRICS_MODE = previousMode; });
  withReadyState(t, 0);

  env.METRICS_MODE = "paused";
  const errorCreate = t.mock.method(ErrorLog, "create", async () => ({}) as any);
  await recordRequestMetrics(makeReq("/api/v1/urls"), makeRes(500));
  assert.equal(errorCreate.mock.callCount(), 0);
});

test("redirectToOriginalUrl counts exact-mode redirects in MongoDB even when metrics are paused", async (t) => {
  const prevMetrics = env.METRICS_MODE;
  const prevClick = env.CLICK_STORAGE_MODE;
  const prevCache = env.REDIRECT_CACHE_MODE;
  t.after(() => {
    env.METRICS_MODE = prevMetrics;
    env.CLICK_STORAGE_MODE = prevClick;
    env.REDIRECT_CACHE_MODE = prevCache;
  });

  const store = new MemoryCacheStore();
  setCacheStoreForTests(store);
  const recordRedirect = t.mock.method(store, "recordSuccessfulRedirect");
  const statsUpdates: Array<{ filter: unknown; update: unknown }> = [];
  t.mock.method(Stats, "updateOne", async (filter: unknown, update: unknown) => {
    statsUpdates.push({ filter, update });
    return { matchedCount: 1, modifiedCount: 1 } as any;
  });

  await setCachedLink("exact1", {
    originalUrl: encryptUrl("https://example.com/target"),
    expiresAt: new Date(Date.now() + 60_000),
  });

  env.METRICS_MODE = "paused";
  env.REDIRECT_CACHE_MODE = "redis";
  env.CLICK_STORAGE_MODE = "exact";

  const exactRes = makeRes(200);
  await redirectToOriginalUrl({ params: { code: "exact1" } } as any, exactRes);
  await flushBackgroundTasksForTests();

  assert.equal(exactRes.statusCode, 200);
  assert.equal(statsUpdates.length, 1);
  assert.deepEqual(statsUpdates[0], {
    filter: { key: "global" },
    update: { $inc: { totalRedirects: 1 } },
  });
  assert.equal(recordRedirect.mock.callCount(), 0);

  env.CLICK_STORAGE_MODE = "hybrid";
  const hybridRes = makeRes(200);
  await redirectToOriginalUrl({ params: { code: "exact1" } } as any, hybridRes);
  await flushBackgroundTasksForTests();

  assert.equal(hybridRes.statusCode, 200);
  assert.equal(statsUpdates.length, 1);
  assert.equal(recordRedirect.mock.callCount(), 0);
});

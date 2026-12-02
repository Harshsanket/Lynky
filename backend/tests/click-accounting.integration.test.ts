import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import crypto from "node:crypto";

const baseMongoUri = process.env.TEST_MONGODB_URI;
const testMongoUri = baseMongoUri
  ? baseMongoUri.replace(/\/[^/?]+(\?.*)?$/, "/lynky-click-test$1")
  : undefined;

process.env.NODE_ENV = "test";
process.env.MONGODB_URI =
  testMongoUri ?? "mongodb://127.0.0.1:1/lynky-integration-skipped";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.CLICK_STORAGE_MODE = "hybrid";
process.env.CLICK_FLUSH_EVERY_N = "1";
process.env.CLICK_FLUSH_INTERVAL_MS = "1";

const mongoose = (await import("mongoose")).default;
const { connectDatabase } = await import(
  "../database/index.database.js"
);
const { MemoryCacheStore, setCacheStoreForTests } = await import(
  "../service/redis.client.js"
);
const { Link } = await import("../models/link.models.js");
const { Stats } = await import("../models/stats.models.js");
const { hashCode } = await import("../service/code-hash.service.js");
const { encryptUrl } = await import("../service/encryption.service.js");
const { env } = await import("../src/config/env.js");
const { default: app } = await import("../src/app.js");
const { drainMetricStream } = await import("../service/metric-drain.service.js");
const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");
const { setCachedLink } = await import("../service/link-cache.service.js");
const { getMonthlyMetrics } = await import("../service/monthly-metrics.service.js");
const { flushMetricsForTests } = await import("../service/metrics.service.js");
const { getStatsSnapshot } = await import("../service/stats.service.js");
const run = testMongoUri ? test : test.skip;
const createdHashes: string[] = [];

before(async () => {
  if (!testMongoUri) return;

  await connectDatabase();
  await Link.init();
  await Stats.deleteOne({ key: "global" });
});

after(async () => {
  if (!testMongoUri) return;

  await Link.deleteMany({ urlHash: { $in: createdHashes } });
  await Stats.deleteOne({ key: "global" });
  await mongoose.disconnect();
});

const makeLink = async () => {
  const code = crypto.randomBytes(4).toString("hex").slice(0, 6);
  const urlHash = `${crypto.randomBytes(32).toString("hex")}`;

  createdHashes.push(urlHash);

  await Link.create({
    codeHash: hashCode(code),
    originalUrl: encryptUrl("https://example.com/clicked"),
    urlHash,
    expiresAt: new Date(Date.now() + 60_000),
  });

  return code;
};

for (const [storage, metrics] of [
  ["exact", "legacy"], ["hybrid", "legacy"], ["hybrid", "stream"],
] as const) {
  run(`${storage}/${metrics}: only a served cache entry adds a hit, only successful redirects count`, async (t) => {
    env.CLICK_STORAGE_MODE = storage;
    env.METRICS_MODE = metrics;
    const store = new MemoryCacheStore();
    setCacheStoreForTests(store);
    const code = await makeLink();
    const missing = code + "x";
    const filter = { codeHash: hashCode(code) };
    const before = await Link.collection.findOne(filter);
    assert.ok(before);
    assert.equal(Object.hasOwn(before, "visitCount"), false);
    assert.equal(Object.hasOwn(before, "lastVisitedAt"), false);
    const monthBefore = (await getMonthlyMetrics()).month.metrics;
    const baseline = (await Stats.findOne({ key: "global" }).lean())?.totalRedirects ?? 0;

    const linkOperations: string[] = [];
    mongoose.set("debug", (collection: string, operation: string) => {
      if (collection === Link.collection.name && operation !== "findOne") linkOperations.push(operation);
    });
    t.after(() => { mongoose.set("debug", false); });
    const server = app.listen(0, "127.0.0.1");
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const metricWrites = t.mock.method(store, "recordMinuteMetrics");
    let successes = 0;
    let hits = 0;
    for (const scenario of ["cold", "cached", "rejected cache entry", "missing", "cached missing"]) {
      const notFound = scenario === "missing" || scenario === "cached missing";
      const requested = notFound ? missing : code;
      const status = notFound ? 404 : 200;
      if (scenario === "cached" || scenario === "rejected cache entry") {
        await setCachedLink(code, {
          originalUrl: scenario === "cached" ? before.originalUrl : "invalid ciphertext",
          expiresAt: before.expiresAt,
        });
      }
      if (!notFound) successes++;
      if (scenario === "cached") hits++;
      const response: Response = await fetch(`http://127.0.0.1:${addr.port}/api/v1/r/${requested}`, { method: "POST" });
      const body = await response.json();
      assert.equal(response.status, status);
      if (status === 200) assert.equal(body.data.url, "https://example.com/clicked");
      else assert.equal(body.code, "short_link_missing");

      await flushBackgroundTasksForTests();
      if (metrics === "stream") {
        const [entry] = await store.readMetricBatches(1);
        if (status === 200) {
          assert.ok(entry);
          const [event] = JSON.parse(entry.payload).events;
          assert.equal(Object.hasOwn(event.fields, "mongoCalls"), false);
          assert.equal(Object.hasOwn(event.fields, "redisCalls"), false);
          assert.deepEqual(event.click, { success: true, codeHash: null });
        } else {
          assert.equal(entry, undefined);
        }
        const pending = await getStatsSnapshot({ force: true });
        assert.equal(pending.pendingRedirects, status === 200 ? 1 : 0);
        await drainMetricStream();
        assert.equal(await drainMetricStream(), 0);
      }
      if (metrics === "legacy") {
        assert.equal(metricWrites.mock.callCount(), successes);
        for (const epoch of await store.sMembers("metrics:pending_minutes")) {
          await flushMetricsForTests(Number(epoch));
        }
      }
      const month = (await getMonthlyMetrics()).month.metrics;
      assert.equal(month.redirects, (monthBefore.redirects ?? 0) + successes, scenario);
      assert.equal(month.cacheHit, (monthBefore.cacheHit ?? 0) + hits, scenario);
      const stats = await Stats.collection.findOne({ key: "global" });
      assert.ok(stats);
      assert.equal(stats.totalRedirects, baseline + successes, scenario);
      for (const field of ["totalClicksAttempts", "totalClicksSuccess", "totalClicksFailed"]) {
        assert.equal(Object.hasOwn(stats, field), false);
      }
      assert.deepEqual(await Link.collection.findOne(filter), before);
      assert.equal(await Link.collection.findOne({ codeHash: hashCode(missing) }), null);
      assert.deepEqual(linkOperations, []);
    }
  });
}

run("replaying a legacy stream batch counts only its success once", async () => {
  const store = new MemoryCacheStore();
  setCacheStoreForTests(store);
  const code = await makeLink();
  const filter = { codeHash: hashCode(code) };
  const before = await Link.collection.findOne(filter);
  const baseline = (await Stats.findOne({ key: "global" }).lean())?.totalRedirects ?? 0;
  const recordedAt = Date.now();
  const event = { epoch: Math.floor(recordedAt / 60000), recordedAt, route: "/api/v1/r/:code",
    fields: { requests: 1 }, durationMs: 1 };
  const payload = JSON.stringify({ id: crypto.randomUUID(), events: [true, false].map(success => ({
    ...event, click: { success, codeHash: hashCode(code) },
  })) });
  for (let delivery = 0; delivery < 2; delivery++) {
    await store.appendMetricBatch(payload);
    await drainMetricStream();
    assert.equal((await Stats.findOne({ key: "global" }).lean())?.totalRedirects, baseline + 1);
    assert.deepEqual(await Link.collection.findOne(filter), before);
  }
});

import assert from "node:assert/strict";
import mongoose from "mongoose";
import Redis from "ioredis";

// Run only against the temporary database from the failure fixture.
const mongoUrl = new URL(process.env.TEST_MONGODB_URI);
const redisUrl = new URL(process.env.TEST_REDIS_URL);
assert.equal(mongoUrl.protocol, "mongodb:");
assert.equal(mongoUrl.hostname, "127.0.0.1");
assert.equal(mongoUrl.pathname, "/lynky_fixture_failure_matrix");
assert.equal(redisUrl.protocol, "redis:");
assert.equal(redisUrl.hostname, "127.0.0.1");
assert.equal(redisUrl.pathname, "/14");
for (const url of [mongoUrl, redisUrl]) assert.ok(!url.username && !url.password);
process.env.MONGODB_URI = mongoUrl.href;

const redis = new Redis(redisUrl.href, { maxRetriesPerRequest: 1 });
const { setCacheStoreForTests } = await import("../../service/redis.client.js");
const { runMetricsMaintenance } = await import("../../service/metric-drain.service.js");
const stream = "lynky:metrics:stream:v1";
setCacheStoreForTests({
  async setNx(key, val, seconds) {
    return await redis.set("lynky:" + key, val, "EX", seconds, "NX") === "OK";
  },
  async delIfEquals(key, value) {
    return Number(await redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
      1, "lynky:" + key, value,
    )) === 1;
  },
  async metricQueueState() {
    const [first] = await redis.xrange(stream, "-", "+", "COUNT", 1);
    return { pending: await redis.xlen(stream), oldestId: first?.[0] ?? null };
  },
  async readMetricBatches(limit) {
    return (await redis.xrange(stream, "-", "+", "COUNT", limit)).map(([id, [, payload]]) => ({ id, payload }));
  },
  async deleteMetricBatches(ids) {
    if (ids.length) await redis.xdel(stream, ...ids);
  },
});
try {
  const started = performance.now();
  let drained = 0;
  for (let pass = 0; pass < 20 && await redis.xlen(stream); pass++) {
    const result = await runMetricsMaintenance({ streamOnly: true });
    if (!result.drained) break;
    drained += result.drained;
  }
  console.log(JSON.stringify({ freshWorker: { drained, remaining: await redis.xlen(stream),
    latencyMs: Number((performance.now() - started).toFixed(3)) } }));
} finally {
  await mongoose.disconnect();
  await redis.quit();
}

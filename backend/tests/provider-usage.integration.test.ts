import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";

const mongoUri = process.env.TEST_MONGODB_URI;
const databaseUrl = mongoUri ? new URL(mongoUri) : new URL("mongodb://127.0.0.1:1");
if (mongoUri) assert.equal(databaseUrl.hostname, "127.0.0.1", "Provider tests require loopback MongoDB");
databaseUrl.pathname = `/lynky_providers_${randomBytes(6).toString("hex")}`;

const proxySecret = "test-provider-frontend";
Object.assign(process.env, {
  NODE_ENV: "test",
  MONGODB_URI: databaseUrl.href,
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  PUBLIC_URL: "https://lynky.test",
  FRONTEND_URL: "https://lynky.test",
  EXPIRATION_DAYS: "3",
  INTERNAL_PROXY_SECRET: proxySecret,
  UPSTASH_EMAIL: "fixture@example.org",
  UPSTASH_API_KEY: "fixture-upstash-management",
  UPSTASH_REDIS_DATABASE_ID: "fixture-redis",
  UPSTASH_QSTASH_USER_ID: "fixture-qstash",
  UPSTASH_REDIS_CONFIRMED_COMMAND_LIMIT: "500000",
  VERCEL_USAGE_TOKEN: "fixture-vercel",
  VERCEL_USAGE_TEAM_ID: "fixture-team",
  VERCEL_USAGE_FRONTEND_PROJECT_ID: "fixture-front",
  VERCEL_USAGE_BACKEND_PROJECT_ID: "fixture-back",
});

const { connectDatabase } = await import("../database/index.database.js");
const { default: app } = await import("../src/app.js");
const { ADMIN_SESSION_COOKIE } = await import("../service/admin-auth.service.js");
const { seedAdminSession } = await import("./fixtures/sysadmin-session.js");
const { ProviderUsageSnapshot } = await import("../models/provider-usage.models.js");
const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");
const httpRequest = fetch;

test("checks provider usage only on an authenticated dashboard request and keeps the last good reading", { skip: !mongoUri }, async (t) => {
  const mongoose = await connectDatabase();
  const db = mongoose.connection.db;
  assert.ok(db);
  const command = db.command.bind(db);
  t.mock.method(db, "command", async (...args: Parameters<typeof command>) => {
    if (args[0].atlasSize === 1) return { ok: 1, atlasSize: 125 * 1024 ** 2 };
    return command(...args);
  });

  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  let redisUnavailable = false;
  const providerFetch = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const authorization = new Headers(init?.headers).get("authorization");

    if (url.hostname === "api.upstash.com") {
      assert.equal(authorization, `Basic ${Buffer.from("fixture@example.org:fixture-upstash-management").toString("base64")}`);
      if (url.pathname === "/v2/redis/stats/fixture-redis") {
        if (redisUnavailable) return new Response(null, { status: 429 });
        return Response.json({
          total_monthly_requests: 12_450,
          total_monthly_read_requests: 11_400,
          total_monthly_write_requests: 1_050,
          total_monthly_bandwidth: 500_000_000,
          current_storage: 1_000_000,
        });
      }
      assert.equal(url.pathname, "/v2/qstash/stats/fixture-qstash");
      assert.equal(url.searchParams.get("period"), "1d");
      return Response.json({
        daily_requests: [{ x: "2000-01-01 23:00:00 +0000 UTC", y: 989 }, { x: `${day} 00:00:00 +0000 UTC`, y: 34 }],
        daily_qstash_messages: [
          { id: "retry", data_points: [{ x: `${day} 00:00:00 +0000 UTC`, y: 2 }] },
          { id: "failed", data_points: [{ x: `${day} 00:00:00 +0000 UTC`, y: 1 }] },
        ],
        dlq_message_count: 0,
      });
    }

    assert.equal(url.origin + url.pathname, "https://api.vercel.com/v1/billing/charges");
    assert.equal(authorization, "Bearer fixture-vercel");
    assert.equal(url.searchParams.get("teamId"), "fixture-team");
    const usage = (SkuId: string, ProjectId: string, ConsumedQuantity: string, ConsumedUnit = "requests") =>
      JSON.stringify({ ChargeCategory: "Usage", SkuId, Tags: { ProjectId }, ConsumedQuantity, ConsumedUnit });
    return new Response([
      usage("edge_request", "fixture-front", "120"),
      usage("edge_request", "fixture-front", "2"),
      usage("functionInvocation", "fixture-back", "50"),
      usage("fluid_cpu_duration", "fixture-back", "0.1", "hours"),
      usage("edge_request", "different-project", "99999"),
    ].join("\n"));
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await flushBackgroundTasksForTests();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const report = `${base}/sysadmin/api/metrics/providers`;
  const trusted = { "x-lynky-proxy": proxySecret, origin: "https://lynky.test" };
  const { sessionId, csrfToken } = await seedAdminSession();
  const sessionHeaders = { ...trusted, cookie: `${ADMIN_SESSION_COOKIE}=${sessionId}` };
  const adminHeaders = { ...sessionHeaders, "x-csrf-token": csrfToken };
  const readUsage = (headers: Record<string, string> = adminHeaders) => httpRequest(report, { method: "POST", headers });

  assert.equal((await httpRequest(report, { headers: adminHeaders })).status, 404);
  assert.equal((await readUsage({ ...adminHeaders, "x-lynky-proxy": "invalid" })).status, 403);
  assert.equal((await readUsage({ ...adminHeaders, origin: "https://other.test" })).status, 403);
  assert.equal((await readUsage(trusted)).status, 401);
  assert.equal((await readUsage(sessionHeaders)).status, 403);
  assert.equal(providerFetch.mock.callCount(), 0);
  assert.equal(await ProviderUsageSnapshot.countDocuments(), 0);

  const result = await readUsage();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(await ProviderUsageSnapshot.countDocuments(), 4);
  const stored = await ProviderUsageSnapshot.collection.findOne({ provider: "redis" });
  assert.equal(stored?.meters, undefined);
  assert.equal(typeof stored?.encryptedUsage, "string");
  assert.ok(!stored?.encryptedUsage?.includes("fixture-upstash-management"));

  const { data } = await result.json();
  const redis = data.find(({ provider }: { provider: string }) => provider === "redis");
  const qstash = data.find(({ provider }: { provider: string }) => provider === "qstash");
  const vercel = data.find(({ provider }: { provider: string }) => provider === "vercel");
  const atlas = data.find(({ provider }: { provider: string }) => provider === "mongodb");
  assert.equal(redis.status, "current");
  assert.equal(redis.meters[0].value, 12_450);
  assert.equal(redis.meters[0].limit, 500_000);
  assert.equal(qstash.meters[0].value, 34);
  assert.equal(qstash.meters[0].limit, 1_000);
  assert.equal(qstash.meters.find(({ id }: { id: string }) => id === "retries").value, 2);
  assert.deepEqual(vercel.meters.map(({ scope, value }: { scope: string; value: number }) => [scope, value]),
    [["Frontend", 122], ["Backend", 50], ["Backend", 0.1]]);
  assert.equal(atlas.meters[0].value, 125);
  assert.equal(atlas.meters[0].limit, 512);
  assert.equal(atlas.meters[0].unit, "MiB");
  assert.equal(providerFetch.mock.callCount(), 3);

  assert.deepEqual((await (await readUsage()).json()).data, data);
  assert.equal(providerFetch.mock.callCount(), 3);

  redisUnavailable = true;
  await ProviderUsageSnapshot.updateMany({}, { $set: { checkedAt: new Date(Date.now() - 16 * 60_000) } });
  const staleResult = await readUsage();
  assert.equal(await ProviderUsageSnapshot.countDocuments(), 4);
  const stale = (await staleResult.json()).data.find(({ provider }: { provider: string }) => provider === "redis");
  assert.equal(stale.status, "stale");
  assert.equal(stale.observedAt, redis.observedAt);
  assert.equal(stale.meters[0].value, 12_450);
  assert.equal(providerFetch.mock.callCount(), 6);
});

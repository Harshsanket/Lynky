import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { runRedirectProbe } from "../scripts/redirect-probe.mjs";

test("benchmark validates cold and cached destinations and excludes errors", {
  skip: !process.env.TEST_MONGODB_URI, timeout: 60_000,
}, async (t) => {
  const uri = new URL(process.env.TEST_MONGODB_URI);
  assert.equal(uri.hostname, "127.0.0.1", "Use a disposable local replica set");
  uri.pathname = "/lynky_redirect_bench_" + randomUUID();
  Object.assign(process.env, {
    NODE_ENV: "test", MONGODB_URI: uri.href, ENCRYPTION_KEY: randomUUID(),
    PUBLIC_URL: "https://lynky.test", FRONTEND_URL: "https://lynky.test",
    EXPIRATION_DAYS: "30", INTERNAL_PROXY_SECRET: "",
    TURNSTILE_HOME_ENABLED: "false", TURNSTILE_REDIRECT_ENABLED: "false",
    TURNSTILE_SYSADMIN_ENABLED: "false", REDIRECT_CACHE_MODE: "redis",
    UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "",
    METRICS_MODE: "paused", CLICK_STORAGE_MODE: "hybrid",
  });
  const { default: app } = await import("../src/app.js");
  const { connectDatabase } = await import("../database/index.database.js");
  const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");
  const mongo = await connectDatabase();
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await flushBackgroundTasksForTests();
    await mongo.connection.dropDatabase();
    await mongo.disconnect();
  });
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const links = new Map();
  for (let i = 0; i < 12; i++) {
    const url = "https://example.org/benchmark/" + i;
    const response = await fetch(origin + "/api/v1/urls", {
      method: "POST", body: JSON.stringify({ url }), headers: { "content-type": "application/json" },
    });
    assert.equal(response.status, 201);
    links.set(new URL((await response.json()).data.shortUrl).pathname.slice(1), url);
  }
  assert.equal(links.size, 12);
  for (const hot of [false, true]) {
    await flushBackgroundTasksForTests();
    const result = await runRedirectProbe(origin, [...links.keys()], links, { hot });
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.unsuccessful, 0);
  }
  await assert.rejects(runRedirectProbe(origin, ["Missing000"], links, { hot: false }), /no valid 302/);
});

import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, createHmac } from "node:crypto";

const round = (value) => Number(value.toFixed(3));
const distribution = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted.length ? round(sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)]) : null;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
};

export const signedDrain = (send, origin, scheduleUrl, signingKey) => () => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(new Date().getTime() / 1000);
  const claims = { iss: "Upstash", sub: scheduleUrl, exp: now + 60, nbf: now - 1,
    body: createHash("sha256").update("").digest("base64url") };
  const data = encode({ alg: "HS256", typ: "JWT" }) + "." + encode(claims);
  const signed = data + "." + createHmac("sha256", signingKey).update(data).digest("base64url");
  return send(origin + "/internal/metrics/drain", { method: "POST", body: "", headers: { "Upstash-Signature": signed } });
};

export async function runMixedLoad({
  post, get, resolveLink, webCreate, provisionApiKey, redis, mongoose, Link, Stats, redisCommands,
  seedAdminSession, ADMIN_SESSION_COOKIE, frontend, drain, flushBackgroundTasksForTests,
}) {
  const creates = Number(process.env.LAB_CREATES ?? 100_000);
  const concurrency = Number(process.env.LAB_CONCURRENCY ?? 32);
  const redirectPaceMs = Number(process.env.LAB_REDIRECT_PACE_MS ?? 0);
  assert.ok(Number.isInteger(creates) && creates >= 40 && creates <= 100_000 && creates % 40 === 0);
  assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 64);
  assert.ok(Number.isInteger(redirectPaceMs) && redirectPaceMs >= 0 && redirectPaceMs <= 1_000);
  const output = process.env.LAB_OUTPUT;
  assert.ok(output);
  await mkdir(output, { recursive: true });
  const feed = createGzip();
  const log = createWriteStream(join(output, "requests.ndjson.gz"));
  feed.pipe(log);
  const logDone = finished(log);
  const begin = performance.now();
  const database = mongoose.connection.db;
  const samples = new Map();
  const report = { samples: {}, interval: [], errors: [], commandCounts: null };
  const write = (event) => feed.write(JSON.stringify(event) + "\n");
  let next = 0;
  let completed = 0;
  const paths = new Array(creates);
  const failed = [];
  const { secret: restSecret } = await provisionApiKey({ label: "Docker REST load" });
  const { secret: mcpSecret } = await provisionApiKey({ label: "Docker MCP load" });
  const { sessionId, csrfToken } = await seedAdminSession();
  const dashboardHeaders = { cookie: ADMIN_SESSION_COOKIE + "=" + sessionId };
  const adminPost = { ...dashboardHeaders, origin: frontend, "X-CSRF-Token": csrfToken };

  async function measured(group, request, isSuccess, index) {
    const started = performance.now();
    let sample;
    let body;
    try {
      const response = await request();
      const ttfbMs = round(performance.now() - started);
      body = await response.json();
      sample = { group, index, status: response.status, ok: isSuccess(response, body),
        ttfbMs, durationMs: round(performance.now() - started), requestId: response.headers.get("x-request-id") };
    } catch (error) {
      sample = { group, index, status: 0, ok: false, durationMs: round(performance.now() - started), error: error.name };
    }
    if (!samples.has(group)) samples.set(group, []);
    samples.get(group).push(sample);
    write({ kind: "request", elapsedMs: round(started - begin), ...sample });
    return sample.ok ? body : null;
  }

  const channel = (index) => index % 40 < 34 ? "web" : index % 40 < 37 ? "rest" : "mcp";
  const generate = async (index, retry = false) => {
    const source = channel(index);
    const url = "https://example.com/lynky-docker-load/" + index.toString(36) + "?utm_source=lab";
    const request = {
      web: () => webCreate(url),
      rest: () => post("/api/v1/api/urls", { url }, { authorization: "Bearer " + restSecret }),
      mcp: () => post("/api/v1/mcp", { jsonrpc: "2.0", id: index,
        method: "tools/call", params: { name: "shorten_url", arguments: { url } } },
      { authorization: "Bearer " + mcpSecret }),
    }[source];
    const from = (body) => source === "web" ? body?.data?.shortUrl :
      source === "rest" ? body?.shortUrl : body?.result?.structuredContent?.shortUrl;
    const data = await measured(retry ? source + ".retry" : source, request,
      (response, body) => response.ok && typeof from(body) === "string", index);
    if (data) paths[index] = new URL(from(data)).pathname;
    return Boolean(data);
  };

  let intervalRunning = false;
  const capture = async () => {
    if (intervalRunning) return;
    intervalRunning = true;
    try {
      const [dbStats, memory, streamEntries, dbStatus] = await Promise.all([
        database.command({ dbStats: 1 }), redis.info("memory"),
        redis.xlen("lynky:metrics:stream:v1"),
        database.admin().serverStatus(),
      ]);
      const metric = { kind: "capacity", elapsedMs: round(performance.now() - begin), completed,
        documents: dbStats.objects, mongoDataBytes: dbStats.dataSize, mongoIndexBytes: dbStats.indexSize,
        mongoConnections: dbStatus.connections.current, mongoOpcounters: dbStatus.opcounters,
        redisUsedBytes: Number(/^used_memory:(\d+)/m.exec(memory)?.[1]), streamEntries,
        runnerRssBytes: process.memoryUsage.rss(), redisCommands: { ...redisCommands } };
      report.interval.push(metric);
      write(metric);
    } catch (error) {
      report.errors.push(error.name);
    } finally {
      intervalRunning = false;
    }
  };

  let adminRepeat = 0;
  const cadence = Math.max(1, Math.floor(creates / 40));
  let nextAdmin = 0;
  let adminInFlight = Promise.resolve();
  let totalDrained = 0;
  const checkedAdmin = () => {
    if (completed < nextAdmin || adminRepeat >= 40) return;
    const index = adminRepeat++;
    nextAdmin += cadence;
    adminInFlight = adminInFlight.then(async () => {
      await Promise.all([
        measured("sysadmin.session", () => get("/sysadmin/api/session", dashboardHeaders),
          (res, data) => res.ok && data?.data?.authenticated === true, index),
        measured("sysadmin.dashboard", () => get("/sysadmin/api/dashboard", dashboardHeaders),
          (res, data) => res.ok && Boolean(data?.data?.metrics), index),
        measured("sysadmin.provider-usage", () => post("/sysadmin/api/metrics/providers", {}, adminPost),
          (res) => res.ok, index),
        measured("sysadmin.activity", () => post("/sysadmin/api/session/activity", {}, adminPost),
          (res, data) => res.ok && data?.data?.authenticated === true, index),
      ]);
    });
  };

  async function drainOnce(group, index) {
    const result = await measured(group, drain, (res, data) => res.ok && typeof data?.drained === "number", index);
    totalDrained += result?.drained ?? 0;
    return result?.drained ?? 0;
  }

  await capture();
  checkedAdmin();
  const timer = setInterval(() => { void capture(); }, 5000);
  let workerInFlight = Promise.resolve();
  let nextDrain = Math.max(40, creates / 4);
  const loadStart = performance.now();
  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < creates) {
        const index = next++;
        if (!await generate(index)) failed.push(index);
        completed++;
        checkedAdmin();
        if (completed >= nextDrain) {
          const milestone = completed;
          nextDrain += Math.max(40, creates / 4);
          console.log(JSON.stringify({ progress: completed, total: creates, errors: failed.length }));
          workerInFlight = workerInFlight.then(() => drainOnce("metrics.during-load", milestone));
        }
      }
    }));
  } finally {
    clearInterval(timer);
  }
  const loadSeconds = (performance.now() - loadStart) / 1000;
  await Promise.all([adminInFlight, workerInFlight]);
  for (const index of failed) {
    await delay(10);
    await generate(index, true);
  }
  await flushBackgroundTasksForTests();
  const samplesForRedirect = paths.filter(Boolean).slice(0, 160);
  for (const path of samplesForRedirect) {
    if (redirectPaceMs) await delay(redirectPaceMs);
    const endpoint = "/api/v1/r/" + path.split("/").at(-1);
    await measured("redirect.cold", () => resolveLink(endpoint), (res) => res.ok);
    await measured("redirect.warm", () => resolveLink(endpoint), (res) => res.ok);
  }
  for (let i = 0; i < 60; i++) {
    if (redirectPaceMs) await delay(redirectPaceMs);
    const endpoint = "/api/v1/r/miss" + i.toString(36).padStart(4, "0");
    await measured("redirect.missing", () => resolveLink(endpoint), (res) => res.status === 404);
    await measured("redirect.repeat-miss", () => resolveLink(endpoint), (res) => res.status === 404);
  }
  await flushBackgroundTasksForTests();
  const queuedBeforeCatchup = await redis.xlen("lynky:metrics:stream:v1");
  for (let pass = 0; pass < 128 && await redis.xlen("lynky:metrics:stream:v1") > 0; pass++) {
    if (!await drainOnce("metrics.catch-up", pass)) break;
  }
  await capture();
  const [documents, stats, streamRemaining, mongoVersion, redisInfo] = await Promise.all([
    Link.countDocuments(), Stats.findOne({ key: "global" }).lean(), redis.xlen("lynky:metrics:stream:v1"),
    database.admin().buildInfo(), redis.info("server"),
  ]);
  report.config = { webPercent: 85, restPercent: 7.5, mcpPercent: 7.5, creates, concurrency,
    sysadminSweeps: adminRepeat, apiHourlyFixture: true, redirectPaceMs, node: process.version, mongo: mongoVersion.version,
    redis: /^redis_version:(.+)/m.exec(redisInfo)?.[1]?.trim() };
  report.result = { loadSeconds: round(loadSeconds), createsPerSecond: round(creates / loadSeconds), firstAttemptFailures: failed.length,
    successfulResponses: paths.filter(Boolean).length, uniqueShortCodes: new Set(paths.filter(Boolean)).size, mongoLinkCount: documents,
    mongoLinksTotal: stats?.totalLinks, queuedBeforeCatchup, totalDrained, streamRemaining };
  report.commandCounts = { ...redisCommands };
  for (const [group, rows] of samples) {
    const statuses = {};
    for (const row of rows) statuses[row.status] = (statuses[row.status] ?? 0) + 1;
    report.samples[group] = { statuses, successful: rows.filter((r) => r.ok).length,
      latencyMs: distribution(rows.map((row) => row.durationMs)),
      ttfbMs: distribution(rows.flatMap((row) => row.ttfbMs === undefined ? [] : [row.ttfbMs])),
      successLatencyMs: distribution(rows.filter((row) => row.ok).map((row) => row.durationMs)) };
  }
  feed.end();
  await logDone;
  await writeFile(join(output, "load-summary.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ mixedLoad: report.config, ...report.result }));
  assert.equal(documents, creates, "Every test input must result in a MongoDB link");
  assert.equal(report.result.uniqueShortCodes, creates, "Every test input must return one unique code");
}

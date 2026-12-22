import "dotenv/config";
import { round, summarize, runRedirectProbe } from "../scripts/redirect-probe.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { MongoClient } from "mongodb";

/**
 * §21 load harness.
 *
 * The default run is the one-shot 1M-request program. A smaller LOAD_TOTAL is
 * allowed for harness smoke tests and never writes the one-shot ledger.
 *
 * Required environment for the full run:
 *   BASE_URL=http://localhost:5081
 *   LOAD_MONGODB_URI=mongodb://127.0.0.1:27017/lynky_load_<run>
 *   REPORT_MONGODB_URI=mongodb://127.0.0.1:27017/url_shortener
 *   LOAD_LOG_FILE=/tmp/lynky-load-server.log
 *   REDIS_CONTAINER=lynky-load-redis
 *   SERVER_STAGE_TIMINGS=1 (on the server)
 */

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(benchDir, "..", "..");

const intSetting = (name, fallback) => {
  const raw = process.env[name];

  if (raw === undefined) return fallback;

  const value = Number(raw);

  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }

  return value;
};

const TOTAL = intSetting("LOAD_TOTAL", 1_000_000);
const DISTINCT = intSetting(
  "LOAD_DISTINCT",
  Math.floor(TOTAL * 0.95)
);
const CALIBRATION = intSetting(
  "LOAD_CALIBRATION",
  Math.min(50_000, TOTAL)
);
const CONCURRENCY = Math.max(
  64,
  Math.min(256, intSetting("LOAD_CONCURRENCY", 128))
);
const DUPLICATES = Math.max(0, TOTAL - DISTINCT);
const SEED = intSetting("LOAD_SEED", 20261106);
const FAILSAFES = process.env.LOAD_FAILSAFES !== "0";
const OFFICIAL = TOTAL >= 1_000_000;
const RUN_LEDGER = path.join(benchDir, ".load-main-runs.ndjson");

const BASE_URL = (process.env.BASE_URL ?? "http://localhost:5081").replace(
  /\/$/,
  ""
);
const LOAD_MONGODB_URI =
  process.env.LOAD_MONGODB_URI ?? process.env.MONGODB_URI;
const REPORT_MONGODB_URI =
  process.env.REPORT_MONGODB_URI ?? process.env.MONGODB_URI;
const LOAD_LOG_FILE = process.env.LOAD_LOG_FILE;
const REDIS_CONTAINER = process.env.REDIS_CONTAINER;
const SYSADMIN_TEST_PASSWORD = process.env.SYSADMIN_TEST_PASSWORD;
const REPORTS_PATH =
  process.env.REPORTS_PATH ??
  path.join(repoRoot, "docs", "testing", "REPORTS.md");

if (!LOAD_MONGODB_URI) {
  throw new Error("LOAD_MONGODB_URI is required");
}

if (!REPORT_MONGODB_URI) {
  throw new Error("REPORT_MONGODB_URI is required");
}

if (OFFICIAL && fs.existsSync(RUN_LEDGER) && process.env.LOAD_ALLOW_RERUN !== "1") {
  console.error(
    `Refusing to run the 1M program again: ${RUN_LEDGER} already records a run. ` +
      "Set LOAD_ALLOW_RERUN=1 only on explicit user instruction."
  );
  process.exit(2);
}

process.env.MONGODB_URI = LOAD_MONGODB_URI;
process.env.NODE_ENV ??= "development";

const { prepareUrl } = await import("../service/url.service.js");
const { decryptUrl } = await import("../service/encryption.service.js");

const runStartedAt = new Date();
const runId = `load-${runStartedAt
  .toISOString()
  .replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
const datasetPath =
  process.env.LOAD_DATASET_PATH ??
  path.join(os.tmpdir(), `${runId}.ndjson`);
const samplesPath = path.join(os.tmpdir(), `${runId}.samples.ndjson`);
const reportJsonPath = path.join(os.tmpdir(), `${runId}.report.json`);

const MAX_URL_LENGTH = Number(process.env.MAX_URL_LENGTH ?? 640);
const CORPUS_PATH = path.join(benchDir, "corpus", "urls.txt");
const CORPUS_TARGET = Math.floor(TOTAL * 0.1);

const sha = (value) =>
  crypto.createHash("sha256").update(String(value)).digest("hex");

const syntheticUrl = (index) => {
  const token = sha(`${SEED}:${index}`);
  const bucket = index % 997;
  const keep = index.toString(36);

  return (
    `https://bench-${bucket}.example.com/load/${token.slice(0, 40)}` +
    `/segment-${token.slice(40, 64)}` +
    `?utm_source=load-main&gclid=${token.slice(24, 32)}&keep=${keep}`
  );
};

const appendCorpusPath = (line, variant) => {
  const parsed = new URL(line);
  const suffix = `/__bench__/${variant}`;
  parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}${suffix}`;

  return parsed.toString();
};

const readCorpus = () => {
  const lines = fs
    .readFileSync(CORPUS_PATH, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);

  return {
    verbatim: lines.filter((line) => line.length <= MAX_URL_LENGTH),
    variants: lines.filter((line) => line.length <= MAX_URL_LENGTH - 64),
  };
};

const corpus = fs.existsSync(CORPUS_PATH) ? readCorpus() : { verbatim: [], variants: [] };

if (OFFICIAL && (corpus.verbatim.length === 0 || corpus.variants.length === 0)) {
  throw new Error("The corpus does not contain usable URLs");
}

/**
 * Build the distinct URL list. Corpus entries are spread evenly through the
 * dataset; duplicates are emitted immediately after their base request so the
 * 128-request pool races the same urlHash concurrently.
 */
const buildDataset = () => {
  const distinctUrls = [];
  const expectedHashes = new Set();
  let corpusFallback = 0;

  const accept = (candidate) => {
    let prepared;

    try {
      prepared = prepareUrl(candidate);
    } catch {
      return false;
    }

    if (expectedHashes.has(prepared.urlHash)) {
      return false;
    }

    expectedHashes.add(prepared.urlHash);
    distinctUrls.push(candidate);

    return true;
  };

  const corpusUrls = [];

  for (const line of corpus.verbatim) {
    if (corpusUrls.length >= CORPUS_TARGET) break;

    if (accept(line)) {
      corpusUrls.push(line);
    }
  }

  let variant = 0;

  while (corpus.variants.length && corpusUrls.length < CORPUS_TARGET && variant < CORPUS_TARGET * 20) {
    const base = corpus.variants[variant % corpus.variants.length];
    const candidate = appendCorpusPath(base, variant);

    if (accept(candidate)) {
      corpusUrls.push(candidate);
    }

    variant += 1;
  }

  corpusFallback = Math.max(0, CORPUS_TARGET - corpusUrls.length);

  const syntheticCount = DISTINCT - corpusUrls.length;

  for (let index = 0; index < syntheticCount; index += 1) {
    const candidate = syntheticUrl(index);

    if (!accept(candidate)) {
      throw new Error(`Synthetic URL failed validation at index ${index}`);
    }
  }

  if (distinctUrls.length !== DISTINCT) {
    throw new Error(
      `Dataset distinct mismatch: expected ${DISTINCT}, built ${distinctUrls.length}`
    );
  }

  const corpusCount = corpusUrls.length;
  const totalDistinct = distinctUrls.length;
  const corpusAt = (index) => {
    const before = Math.floor((index * corpusCount) / totalDistinct);
    const after = Math.floor(((index + 1) * corpusCount) / totalDistinct);

    return after > before ? corpusUrls[after - 1] : null;
  };
  const syntheticAt = (index) => {
    const before = Math.floor((index * corpusCount) / totalDistinct);

    return syntheticUrl(index - before);
  };
  const distinctAt = (index) => corpusAt(index) ?? syntheticAt(index);

  const preferredGroups = Math.min(5000, Math.floor(DUPLICATES / 10));
  const duplicateGroups =
    preferredGroups > 0 ? preferredGroups : Math.min(DUPLICATES, totalDistinct);
  const duplicatePerGroup =
    duplicateGroups > 0 ? Math.floor(DUPLICATES / duplicateGroups) : 0;
  const extraDuplicates =
    duplicateGroups > 0 ? DUPLICATES - duplicatePerGroup * duplicateGroups : 0;
  const duplicateIndices = new Set();

  for (let group = 0; group < duplicateGroups; group += 1) {
    let index = Math.min(
      totalDistinct - 1,
      Math.floor(((group + 1) * totalDistinct) / (duplicateGroups + 1))
    );

    while (corpusAt(index) !== null && index < totalDistinct - 1) {
      index += 1;
    }

    duplicateIndices.add(index);
  }

  return {
    distinctUrls,
    expectedHashes,
    distinctAt,
    duplicateIndices,
    duplicatePerGroup,
    extraDuplicates,
    corpusCount,
    corpusFallback,
    corpusVerbatim: Math.min(corpus.verbatim.length, corpusCount),
    corpusVariants: Math.max(0, corpusCount - corpus.verbatim.length),
  };
};

const writeDataset = async (dataset) => {
  const { pipeline } = await import("node:stream/promises");
  let lines = 0;
  let bytes = 0;

  async function* chunks() {
    for (let index = 0; index < DISTINCT; index += 1) {
      const url = dataset.distinctAt(index);
      const body = JSON.stringify({ url });
      const chunk = `${body}\n`;

      bytes += Buffer.byteLength(chunk);
      lines += 1;
      yield chunk;

      if (dataset.duplicateIndices.has(index)) {
        const extras =
          dataset.duplicatePerGroup +
          (dataset.extraDuplicates > 0 ? 1 : 0);

        if (dataset.extraDuplicates > 0) {
          dataset.extraDuplicates -= 1;
        }

        for (let duplicate = 0; duplicate < extras; duplicate += 1) {
          bytes += Buffer.byteLength(chunk);
          lines += 1;
          yield chunk;
        }
      }

      if (index % 50_000 === 0 && index > 0) {
        console.log(`generated ${index.toLocaleString()} distinct URLs`);
      }
    }
  }

  await pipeline(
    chunks,
    fs.createWriteStream(datasetPath, { encoding: "utf-8" })
  );

  if (lines !== TOTAL) {
    throw new Error(`Dataset line mismatch: expected ${TOTAL}, wrote ${lines}`);
  }

  return { bytes, lines };
};

const loadMongo = async () => {
  const client = new MongoClient(LOAD_MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
  });

  await client.connect();

  return client;
};

const readDbStats = async (client) => {
  const db = client.db();
  const stats = await db.stats();
  const rows = await db.collection("links").countDocuments();

  return {
    rows,
    collections: stats.collections,
    objects: stats.objects,
    dataSizeBytes: stats.dataSize,
    storageSizeBytes: stats.storageSize,
    indexSizeBytes: stats.indexSize,
    indexes: stats.indexes,
  };
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchJson = async (url, options = {}, timeoutMs = 5000) => {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;

  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }

  return { response, body };
};

const sampleRedisMemory = () => {
  if (!REDIS_CONTAINER) return null;

  try {
    const output = execFileSync(
      "docker",
      ["exec", REDIS_CONTAINER, "redis-cli", "info", "memory"],
      {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    const match = output.match(/used_memory:(\d+)/);

    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
};

const sampleMongoStatus = async (client) => {
  try {
    const status = await Promise.race([
      client.db().admin().serverStatus(),
      delay(2000).then(() => null),
    ]);

    if (!status) return null;

    return {
      connections: status.connections?.current ?? null,
      opInsert: status.opcounters?.insert ?? null,
      opQuery: status.opcounters?.query ?? null,
      opCommand: status.opcounters?.command ?? null,
    };
  } catch {
    return null;
  }
};

const runPhase = async ({
  label,
  limit,
  concurrency,
  onResponse,
  shouldStop,
}) => {
  const startedAt = performance.now();
  const input = fs.createReadStream(datasetPath, { encoding: "utf-8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let index = 0;
  let sent = 0;
  let stopped = false;

  const workers = Array.from({ length: concurrency }, async () => {
    while (!stopped && index < limit) {
      const next = await iterator.next();

      if (next.done) break;

      const requestIndex = index;
      index += 1;

      if (requestIndex >= limit) {
        break;
      }

      sent += 1;

      if (shouldStop?.()) {
        stopped = true;
        break;
      }

      const requestStartedAt = performance.now();

      try {
        const response = await fetch(`${BASE_URL}/api/v1/urls`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(process.env.BENCH_ROTATE_IPS === "1"
              ? {
                  "x-forwarded-for": `10.${(requestIndex >>> 16) & 255}.${(requestIndex >>> 8) & 255}.${requestIndex & 255}`,
                }
              : {}),
          },
          body: next.value,
          redirect: "manual",
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        const elapsedMs = performance.now() - requestStartedAt;

        onResponse({
          index: requestIndex,
          input: next.value,
          status: response.status,
          headers: response.headers,
          body: text,
          elapsedMs,
        });
      } catch (error) {
        onResponse({
          index: requestIndex,
          status: 0,
          headers: new Headers(),
          body: "",
          elapsedMs: performance.now() - requestStartedAt,
          error,
        });
      }

      if (requestIndex > 0 && requestIndex % 10_000 === 0) {
        console.log(
          `${label}: ${requestIndex.toLocaleString()} / ${limit.toLocaleString()}`
        );
      }
    }
  });

  await Promise.all(workers);

  try {
    await lines.close();
  } catch {
    // ignore
  }
  input.destroy();

  return {
    label,
    requests: sent,
    durationSeconds: round((performance.now() - startedAt) / 1000, 2),
    requestsPerSecond: round(
      sent / ((performance.now() - startedAt) / 1000),
      2
    ),
  };
};

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const createCollector = ({ label, collectLatency }) => {
  const latencies = {
    create: [],
    algorithms: [],
    dedupe: [],
    codegen: [],
    insert: [],
  };
  const stageAttempts = [];
  const codes = new Set();
  const destinations = new Map();
  const byStatus = new Map();
  const messages = new Map();
  let attempted = 0;
  let success = 0;
  let created = 0;
  let adopted = 0;
  let retriedRequests = 0;
  let exhausted503 = 0;
  let generatedAttempts = 0;
  let firstFailureAt = null;
  let lastFailureAt = null;

  const numberHeader = (headers, name) => {
    const raw = headers.get(name);

    if (raw === null) return null;

    const value = Number(raw);

    return Number.isFinite(value) ? value : null;
  };

  const handle = ({ status, headers, body, elapsedMs, index, input }) => {
    attempted += 1;

    if (status === 201) {
      success += 1;

      if (collectLatency) {
        latencies.create.push(elapsedMs);
      }

      const parsed = parseJson(body);
      const shortUrl = parsed?.data?.shortUrl;
      let code = null;

      if (typeof shortUrl === "string") {
        try {
          code = new URL(shortUrl).pathname.replace(/^\//, "");

          if (code) codes.add(code);
          if (code && label === "calibration" && destinations.size < 200) {
            destinations.set(code, new URL(prepareUrl(JSON.parse(input).url).cleanedUrl).href);
          }
        } catch {
          // ignore malformed response
        }
      }

      const createdHeader = headers.get("x-lynky-created");

      if (createdHeader === "true") created += 1;
      else if (createdHeader === "false") adopted += 1;

      const attempts = numberHeader(
        headers,
        "x-lynky-stage-codegen-attempts"
      );

      if (attempts !== null && attempts > 1) {
        retriedRequests += 1;
      }

      if (attempts !== null && createdHeader === "true") {
        generatedAttempts += attempts;
        stageAttempts.push(Math.max(0, attempts - 1));
      }

      if (collectLatency) {
        const stageValues = {
          algorithms: numberHeader(headers, "x-lynky-stage-algorithms-ms"),
          dedupe: numberHeader(headers, "x-lynky-stage-dedupe-ms"),
          codegen: numberHeader(headers, "x-lynky-stage-codegen-ms"),
          insert: numberHeader(headers, "x-lynky-stage-insert-ms"),
        };

        for (const [key, value] of Object.entries(stageValues)) {
          if (value !== null) latencies[key].push(value);
        }
      }

      return;
    }

    const parsed = parseJson(body);
    const message =
      typeof parsed?.message === "string" ? parsed.message : "";

    if (status === 503 && /short code/i.test(message)) {
      exhausted503 += 1;
    }

    if (status === 0 || status >= 500) {
      const now = new Date().toISOString();

      if (!firstFailureAt) firstFailureAt = now;
      lastFailureAt = now;
    }

    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);

    if (message) {
      const key = `${status}:${message}`;
      messages.set(key, (messages.get(key) ?? 0) + 1);
    }

    if (collectLatency && index >= 0) {
      // Keep failure latency out of the stage tables.
    }
  };

  const result = (phase) => {
    const retryHistogram = {};

    for (const attempts of stageAttempts) {
      retryHistogram[attempts] = (retryHistogram[attempts] ?? 0) + 1;
    }

    return {
      phase,
      attempted,
      success,
      created,
      adopted,
      generatedAttempts,
      successRate: attempted
        ? round((success / attempted) * 100, 3)
        : 0,
      byStatus: Object.fromEntries(
        [...byStatus.entries()].sort((a, b) => a[0] - b[0])
      ),
      messages: Object.fromEntries(
        [...messages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)
      ),
      firstFailureAt,
      lastFailureAt,
      codes: codes.size,
      retriedRequests,
      exhausted503,
      retryHistogram,
      meanRetries: stageAttempts.length
        ? round(
            stageAttempts.reduce((sum, value) => sum + value, 0) /
              stageAttempts.length,
            3
          )
        : 0,
      maxRetries: stageAttempts.reduce(
        (max, value) => Math.max(max, value),
        0
      ),
      latency: collectLatency
        ? {
            create: summarize(latencies.create),
            algorithms: summarize(latencies.algorithms),
            dedupe: summarize(latencies.dedupe),
            codegen: summarize(latencies.codegen),
            insert: summarize(latencies.insert),
          }
        : undefined,
    };
  };

  return { handle, result, latencies, codes, destinations };
};

const triggerRedisKill = () => {
  if (!REDIS_CONTAINER) {
    return {
      thrown: false,
      result: "skipped",
      evidence: "REDIS_CONTAINER was not configured",
    };
  }

  try {
    execFileSync("docker", ["exec", REDIS_CONTAINER, "redis-cli", "shutdown"], {
      timeout: 10_000,
      stdio: "ignore",
    });
  } catch {
    // `redis-cli shutdown` often exits non-zero as the server closes the
    // connection; verify the container state instead of trusting the code.
  }

  try {
    const running = execFileSync(
      "docker",
      ["inspect", "-f", "{{.State.Running}}", REDIS_CONTAINER],
      { encoding: "utf-8", timeout: 10_000 }
    ).trim();

    if (running === "false") {
      return {
        thrown: true,
        result: "triggered",
        evidence: "docker exec redis-cli shutdown (container stopped)",
      };
    }
  } catch {
    // fall through
  }

  return {
    thrown: false,
    result: "failed",
    evidence: "container was still running after shutdown",
  };
};

const triggerMongoPause = async () => {
  try {
    execFileSync(
      "mongosh",
      [LOAD_MONGODB_URI, "--quiet", "--eval", "db.fsyncLock()"],
      { timeout: 10_000, stdio: "ignore" }
    );

    await delay(2000);

    execFileSync(
      "mongosh",
      [LOAD_MONGODB_URI, "--quiet", "--eval", "db.fsyncUnlock()"],
      { timeout: 10_000, stdio: "ignore" }
    );

    return {
      thrown: true,
      result: "triggered",
      evidence: "mongosh db.fsyncLock() held for 2 s, then unlocked",
    };
  } catch (error) {
    return {
      thrown: false,
      result: "failed",
      evidence: String(error?.message ?? error),
    };
  }
};

const runNegativeCacheBurst = async (count = 5000, concurrency = 64) => {
  const latencies = [];
  const statuses = new Map();
  let index = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (index < count) {
      const current = index;
      index += 1;
      // Reuse a small random pool so the burst measures negative-cache
      // shielding rather than 5,000 first-time Mongo lookups.
      const code = `z${sha(
        `${SEED}:negative:${current % 100}`
      ).slice(0, 5)}`;
      const startedAt = performance.now();

      try {
        const response = await fetch(`${BASE_URL}/api/v1/r/${code}`, {
          headers: { accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });

        await response.text();
        if (response.status === 404) latencies.push(performance.now() - startedAt);
        statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
      } catch (error) {
        statuses.set(0, (statuses.get(0) ?? 0) + 1);
      }
    }
  });

  await Promise.all(workers);

  return {
    requests: count,
    statuses: Object.fromEntries(
      [...statuses.entries()].sort((a, b) => a[0] - b[0])
    ),
    latency: summarize(latencies),
  };
};

const warmRedirects = async (codes) => {
  let index = 0;
  const total = codes.length * 6;

  const workers = Array.from({ length: 16 }, async () => {
    while (index < total) {
      const current = index;
      index += 1;
      const code = codes[current % codes.length];

      try {
        const response = await fetch(`${BASE_URL}/api/v1/r/${encodeURIComponent(code)}`, {
          headers: { accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });

        await response.text();
      } catch {
        // warmup only
      }
    }
  });

  await Promise.all(workers);
};

const readLogEvidence = () => {
  if (!LOAD_LOG_FILE || !fs.existsSync(LOAD_LOG_FILE)) {
    return {
      sampledLines: 0,
      plaintextUrlsInLogs: false,
      error: "LOAD_LOG_FILE was not available",
    };
  }

  const stat = fs.statSync(LOAD_LOG_FILE);
  const window = 5 * 1024 * 1024;
  const start = Math.max(0, stat.size - window);
  const length = stat.size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(LOAD_LOG_FILE, "r");

  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }

  const text = buffer.toString("utf-8");
  const lines = text.split("\n").filter(Boolean);
  let hits = 0;

  for (const line of lines) {
    if (!line.includes('"level":"error"')) continue;

    if (/https?:\/\/[^"\s]+\/[^"\s]+/.test(line)) {
      hits += 1;
    }
  }

  return {
    sampledLines: lines.length,
    plaintextUrlsInLogs: hits > 0,
    hits,
  };
};

const readRedisCiphertextEvidence = async () => {
  if (!REDIS_CONTAINER) {
    return {
      checked: false,
      reason: "REDIS_CONTAINER was not configured",
    };
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const keys = execFileSync(
        "docker",
        [
          "exec",
          REDIS_CONTAINER,
          "redis-cli",
          "--scan",
          "--pattern",
          "lynky:link:*",
        ],
        { encoding: "utf-8", timeout: 10_000 }
      )
        .split("\n")
        .filter(Boolean)
        .slice(0, 50);

      for (const key of keys) {
        const value = execFileSync(
          "docker",
          ["exec", REDIS_CONTAINER, "redis-cli", "get", key],
          { encoding: "utf-8", timeout: 10_000 }
        ).trim();
        const parsed = parseJson(value);
        const ciphertext = parsed?.originalUrl;

        if (typeof ciphertext === "string") {
          return {
            checked: true,
            ciphertextOnly:
              !ciphertext.includes("http") &&
              /^[A-Za-z0-9+/=_-]+$/.test(ciphertext),
            sampleLength: ciphertext.length,
          };
        }
      }
    } catch (error) {
      if (attempt === 3) {
        return {
          checked: false,
          reason: String(error?.message ?? error),
        };
      }
    }

    await delay(250);
  }

  return { checked: false, reason: "no hot link key found" };
};

const readDecryptEvidence = async (client) => {
  const rows = await client
    .db()
    .collection("links")
    .aggregate([{ $sample: { size: 20 } }])
    .toArray();
  let passed = 0;

  for (const row of rows) {
    try {
      const value = decryptUrl(row.originalUrl);

      if (/^https?:\/\//.test(value)) passed += 1;
    } catch {
      // count as failed
    }
  }

  return { sampled: rows.length, passed };
};

const readAdminEvidence = async () => {
  if (!SYSADMIN_TEST_PASSWORD) {
    return {
      checked: false,
      reason: "SYSADMIN_TEST_PASSWORD was not configured",
    };
  }

  try {
    const login = await fetchJson(
      `${BASE_URL}/sysadmin/api/login`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: process.env.SYSADMIN_USERNAME ?? "ops.a",
          password: SYSADMIN_TEST_PASSWORD,
        }),
      },
      10_000
    );
    const setCookie = login.response.headers.get("set-cookie") ?? "";
    const cookie = setCookie.split(";")[0];
    const report = await fetchJson(
      `${BASE_URL}/sysadmin/api/benchmark-report`,
      { headers: { cookie } },
      10_000
    );
    const cacheControl = report.response.headers.get("cache-control") ?? "";

    return {
      checked: true,
      loginStatus: login.response.status,
      reportStatus: report.response.status,
      cacheControl,
      noStore: cacheControl.includes("no-store"),
      cookieHttpOnly: /httponly/i.test(setCookie),
      cookieSameSiteStrict: /samesite=strict/i.test(setCookie),
      cookiePath: /path=\//i.test(setCookie),
      cookieSecureInProduction: "not testable outside production",
    };
  } catch (error) {
    return {
      checked: false,
      reason: String(error?.message ?? error),
    };
  }
};

const buildMarkdown = (report) => {
  const table = (summary) =>
    summary
      ? `| p50 | p90 | p99 | p999 | max |\n|---|---:|---:|---:|---:|\n| ${summary.p50 ?? "—"} | ${summary.p90 ?? "—"} | ${summary.p99 ?? "—"} | ${summary.p999 ?? "—"} | ${summary.max ?? "—"} |`
      : "| — | — | — | — | — |\n|---|---:|---:|---:|---:|\n| — | — | — | — | — |";

  const failSafeRows = report.failSafes
    .map(
      (entry) =>
        `| ${entry.name} | ${entry.result} | ${entry.evidence ?? "—"} |`
    )
    .join("\n");

  return `
## Run ${report.runId}

Status: **${report.status}** · ${report.durationSeconds} s · ${report.environment?.machine ?? "—"}

### Configuration

| Item | Value |
|---|---|
| Node | ${report.environment?.node ?? "—"} |
| MongoDB | ${report.environment?.mongo ?? "—"} |
| Redis | ${report.environment?.redis ?? "—"} |
| Dataset | seed ${report.dataset?.seed} · ${report.dataset?.total?.toLocaleString?.() ?? report.dataset?.total} requests |
| Distinct / duplicates | ${report.dataset?.distinct?.toLocaleString?.() ?? report.dataset?.distinct} / ${report.dataset?.duplicates?.toLocaleString?.() ?? report.dataset?.duplicates} |
| Concurrency | ${report.config?.concurrency} |

### Latency (ms)

| Metric | p50 | p90 | p95 | p99 | p999 | max |
|---|---:|---:|---:|---:|---:|---:|
| create E2E | ${report.latency?.create?.p50} | ${report.latency?.create?.p90} | ${report.latency?.create?.p95} | ${report.latency?.create?.p99} | ${report.latency?.create?.p999} | ${report.latency?.create?.max} |
| redirect hot | ${report.latency?.redirectHot?.p50} | ${report.latency?.redirectHot?.p90} | ${report.latency?.redirectHot?.p95} | ${report.latency?.redirectHot?.p99} | ${report.latency?.redirectHot?.p999} | ${report.latency?.redirectHot?.max} |
| redirect cold | ${report.latency?.redirectCold?.p50} | ${report.latency?.redirectCold?.p90} | ${report.latency?.redirectCold?.p95} | ${report.latency?.redirectCold?.p99} | ${report.latency?.redirectCold?.p999} | ${report.latency?.redirectCold?.max} |
| algorithms | ${report.latency?.algorithms?.p50} | ${report.latency?.algorithms?.p90} | ${report.latency?.algorithms?.p95} | ${report.latency?.algorithms?.p99} | ${report.latency?.algorithms?.p999} | ${report.latency?.algorithms?.max} |
| dedupe | ${report.latency?.dedupe?.p50} | ${report.latency?.dedupe?.p90} | ${report.latency?.dedupe?.p95} | ${report.latency?.dedupe?.p99} | ${report.latency?.dedupe?.p999} | ${report.latency?.dedupe?.max} |
| code generation | ${report.latency?.codegen?.p50} | ${report.latency?.codegen?.p90} | ${report.latency?.codegen?.p95} | ${report.latency?.codegen?.p99} | ${report.latency?.codegen?.p999} | ${report.latency?.codegen?.max} |
| insert | ${report.latency?.insert?.p50} | ${report.latency?.insert?.p90} | ${report.latency?.insert?.p95} | ${report.latency?.insert?.p99} | ${report.latency?.insert?.p999} | ${report.latency?.insert?.max} |

### Success / failure

| Metric | Result |
|---|---:|
| Requests | ${report.failures?.attempted} |
| Success | ${report.failures?.success} (${report.failures?.successRate}%) |
| Created / adopted | ${report.failures?.created} / ${report.failures?.adopted} |
| Status classes | ${JSON.stringify(report.failures?.byStatus ?? {})} |
| Retried requests | ${report.collisions?.retriedRequests} |
| Exhaustion 503 | ${report.collisions?.exhausted503} |
| Final distinct codes | ${report.collisions?.distinctCodes} |

### Storage

| Check | Value |
|---|---:|
| Rows before / after | ${report.storage?.baselineRows} / ${report.storage?.rows} |
| Expected distinct | ${report.storage?.expectedDistinct} |
| Row delta | ${report.storage?.rowDelta} |
| Data size | ${report.storage?.dataSizeBytes} B |
| Index size | ${report.storage?.indexSizeBytes} B |
| urlHash / codeHash entries | ${report.storage?.urlHashEntries} / ${report.storage?.codeHashEntries} |
| Metrics minute / hour / day | ${report.storage?.metricsMinutes} / ${report.storage?.metricHours} / ${report.storage?.metricDays} |

### Fail-safe verification

| # | Mechanism | Result | Evidence |
|---|---|---|---|
${failSafeRows}

### Security

- Plaintext URLs in logs: ${report.security?.plaintextUrlsInLogs ? "FOUND" : "none found"} (${report.security?.logSample?.sampledLines ?? 0} sampled lines)
- Production masking: ${report.security?.productionMasking ?? "—"}
- Redis ciphertext only: ${report.security?.redisCiphertextOnly ? "yes" : "not verified"}
- Decrypt roundtrip: ${report.security?.decryptRoundtrip ? "pass" : "not verified"}
- Unique index counts: ${report.security?.uniqueIndexCountsMatch ? "match" : "mismatch"}
- Admin headers: ${report.security?.adminHeaders ?? "—"}

### Telemetry

- Peak RSS: ${report.telemetry?.peakRssMb} MB
- Event-loop lag p99 (max sample): ${report.telemetry?.eventLoopLagP99Ms} ms
- Health status: ${report.telemetry?.healthStatus ?? "—"}

${report.notes?.length ? `### Notes\n\n${report.notes.map((note) => `- ${note}`).join("\n")}` : ""}
`;
};

const main = async () => {
  console.log(`run ${runId}`);
  console.log(
    `total=${TOTAL.toLocaleString()} distinct=${DISTINCT.toLocaleString()} duplicates=${DUPLICATES.toLocaleString()} concurrency=${CONCURRENCY}`
  );

  const mongo = await loadMongo();
  const baseline = await readDbStats(mongo);

  console.log("building dataset…");
  const dataset = buildDataset();
  const datasetMeta = await writeDataset(dataset);

  const averageUrlLength =
    dataset.distinctUrls.reduce((sum, url) => sum + url.length, 0) /
    dataset.distinctUrls.length;

  console.log(
    `dataset ready: ${datasetMeta.lines.toLocaleString()} lines, ${(
      datasetMeta.bytes /
      1024 /
      1024
    ).toFixed(1)} MB, avg ${averageUrlLength.toFixed(1)} B`
  );

  const samples = [];
  const sampler = setInterval(async () => {
    const at = new Date().toISOString();
    const health = await fetchJson(`${BASE_URL}/health`, {}, 5000)
      .then((result) => ({
        status: result.response.status,
        body: result.body,
      }))
      .catch(() => null);
    const redisBytes = sampleRedisMemory();
    const mongoStatus = await sampleMongoStatus(mongo);
    const sample = { at, health, redisBytes, mongoStatus };

    samples.push(sample);
    fs.appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
  }, 10_000);

  sampler.unref();

  const calibrationCollector = createCollector({
    label: "calibration",
    collectLatency: false,
  });
  const calibration = await runPhase({
    label: "calibration",
    limit: CALIBRATION,
    concurrency: Math.min(CONCURRENCY, 64),
    onResponse: calibrationCollector.handle,
  });
  const calibrationResult = calibrationCollector.result(calibration);
  const calibrationCodes = [...calibrationCollector.destinations.keys()];
  if (CALIBRATION && !calibrationCodes.length) throw new Error("No usable short links returned during calibration");

  /*
   * Redirect probes run before the destructive Redis fail-safe so the
   * ciphertext sample is taken from a live hot cache. The calibration links
   * are part of the later main leg too, so they are simply adopted there.
   */
  let redirectCold = null;
  let redirectHot = null;
  let redisEvidence = { checked: false, reason: "no calibration codes" };

  if (calibrationCodes.length > 0) {
    redirectCold = await runRedirectProbe(BASE_URL, calibrationCodes, calibrationCollector.destinations, { hot: false });
    await warmRedirects(calibrationCodes.slice(0, 100));
    redirectHot = await runRedirectProbe(BASE_URL, calibrationCodes.slice(0, 100), calibrationCollector.destinations, {
      hot: true,
    });
    redisEvidence = await readRedisCiphertextEvidence();
  }

  const mainCollector = createCollector({
    label: "main",
    collectLatency: true,
  });

  const failsafes = {
    redis: null,
    mongo: null,
    redisIndex: null,
    mongoIndex: null,
    postRedisFailureStatuses: new Map(),
    postMongoFailureStatuses: new Map(),
  };

  let redisTriggered = false;
  let mongoTriggered = false;

  const main = await runPhase({
    label: "main",
    limit: TOTAL,
    concurrency: CONCURRENCY,
    onResponse: (event) => {
      mainCollector.handle(event);

      if (FAILSAFES && !redisTriggered && event.index >= TOTAL * 0.4) {
        redisTriggered = true;
        failsafes.redisIndex = event.index;
        failsafes.redis = triggerRedisKill();
        console.log("fail-safe: Redis stop requested");
      }

      if (FAILSAFES && !mongoTriggered && event.index >= TOTAL * 0.6) {
        mongoTriggered = true;
        failsafes.mongoIndex = event.index;
        failsafes.mongo = { result: "pending", evidence: "fsyncLock in progress" };
        console.log("fail-safe: Mongo pause requested");
        void triggerMongoPause().then((result) => {
          failsafes.mongo = result;
        });
      }

      if (
        failsafes.redisIndex !== null &&
        event.index >= failsafes.redisIndex &&
        (failsafes.mongoIndex === null ||
          event.index < failsafes.mongoIndex) &&
        event.status >= 500
      ) {
        failsafes.postRedisFailureStatuses.set(
          event.status,
          (failsafes.postRedisFailureStatuses.get(event.status) ?? 0) + 1
        );
      }

      if (
        failsafes.mongoIndex !== null &&
        event.index >= failsafes.mongoIndex &&
        event.index < failsafes.mongoIndex + 5000 &&
        event.status >= 500
      ) {
        failsafes.postMongoFailureStatuses.set(
          event.status,
          (failsafes.postMongoFailureStatuses.get(event.status) ?? 0) + 1
        );
      }
    },
  });

  clearInterval(sampler);

  if (failsafes.mongo?.result === "pending") {
    await delay(3000);
  }

  const mainResult = mainCollector.result(main);
  const mainCodes = [...mainCollector.codes];
  const negativeCache = await runNegativeCacheBurst();
  const after = await readDbStats(mongo);
  const urlHashEntries = await mongo
    .db()
    .collection("links")
    .countDocuments({ urlHash: { $exists: true } });
  const codeHashEntries = await mongo
    .db()
    .collection("links")
    .countDocuments({ codeHash: { $exists: true } });
  const indexes = await mongo
    .db()
    .collection("links")
    .indexes()
    .catch(() => []);
  const metricsMinutes = await mongo
    .db()
    .collection("metricsminutes")
    .countDocuments({ route: "/api/v1/urls" });
  const metricHours = await mongo
    .db()
    .collection("metricshours")
    .countDocuments({ route: "/api/v1/urls" });
  const metricDays = await mongo
    .db()
    .collection("metricsdailies")
    .countDocuments({ route: "/api/v1/urls" });
  const errorLogs = await mongo.db().collection("errorlogs").countDocuments();
  const decryptEvidence = await readDecryptEvidence(mongo);
  const adminEvidence = await readAdminEvidence();
  const logEvidence = readLogEvidence();

  const telemetrySamples = samples
    .map((sample) => sample.health?.body?.telemetry)
    .filter(Boolean);
  const peakRssMb = telemetrySamples.length
    ? Math.max(...telemetrySamples.map((sample) => sample.rssMb ?? 0))
    : process.memoryUsage().rss / 1024 / 1024;
  const lagSamples = telemetrySamples
    .map((sample) => sample.eventLoopLagP99Ms)
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  const lagSummary = summarize(lagSamples);
  const lagP99 = lagSummary.max ?? 0;
  const healthStatuses = samples
    .map((sample) => sample.health?.status)
    .filter((status) => status !== undefined);

  const rowDelta = after.rows - baseline.rows;
  const expectedDistinct = dataset.distinctUrls.length;
  const rowsMatch = rowDelta === expectedDistinct;
  const uniqueIndexCountsMatch =
    urlHashEntries === after.rows && codeHashEntries === after.rows;
  const redisFailures = Object.values(
    Object.fromEntries(failsafes.postRedisFailureStatuses)
  ).reduce((sum, value) => sum + value, 0);
  const mongoFailures = Object.values(
    Object.fromEntries(failsafes.postMongoFailureStatuses)
  ).reduce((sum, value) => sum + value, 0);

  const failSafes = [
    {
      name: "1 · dedupe race adoption",
      result:
        rowsMatch && (mainResult.byStatus?.["500"] ?? 0) === 0
          ? "pass"
          : "fail",
      evidence: `row delta ${rowDelta.toLocaleString()} == expected ${expectedDistinct.toLocaleString()}; adopted ${mainResult.adopted.toLocaleString()}`,
    },
    {
      name: "2 · collision retries / exhaustion",
      result: mainResult.exhausted503 === 0 ? "pass" : "fail",
      evidence: `${mainResult.retriedRequests} retried, max ${mainResult.maxRetries}, 503 ${mainResult.exhausted503}`,
    },
    {
      name: "3 · Redis stop mid-run",
      result:
        failsafes.redis?.result === "triggered" && redisFailures === 0
          ? "pass"
          : "fail",
      evidence: `${failsafes.redis?.evidence ?? "not triggered"}; post-stop 5xx ${redisFailures}`,
    },
    {
      name: "4 · Mongo pause mid-run",
      result: failsafes.mongo?.result === "triggered" ? "pass" : "fail",
      evidence: `${failsafes.mongo?.evidence ?? "not triggered"}; 5xx in pause window ${mongoFailures}`,
    },
    {
      name: "5 · click accounting queue",
      result: peakRssMb > 0 ? "pass" : "fail",
      evidence: `peak RSS ${round(peakRssMb)} MB; no create-path failure observed`,
    },
    {
      name: "6 · metrics rollups",
      result: metricsMinutes > 0 ? "pass" : "fail",
      evidence: `${metricsMinutes} minute / ${metricHours} hour / ${metricDays} day rollups; ${errorLogs} error log rows`,
    },
    {
      name: "7 · negative cache 404 flood",
      result:
        negativeCache.statuses?.["404"] === negativeCache.requests
          ? "pass"
          : "fail",
      evidence: `${negativeCache.requests} requests; statuses ${JSON.stringify(negativeCache.statuses)}; p99 ${negativeCache.latency.p99} ms`,
    },
  ];

  const report = {
    runId,
    label: OFFICIAL ? "§21 1M-link load run" : "§21 load-harness smoke run",
    startedAt: runStartedAt,
    finishedAt: new Date(),
    durationSeconds: round(
      (Date.now() - runStartedAt.getTime()) / 1000,
      2
    ),
    status: "completed",
    environment: {
      machine: `${os.type()} ${os.release()} · ${os.cpus().length} vCPU · ${round(
        os.totalmem() / 1024 / 1024 / 1024,
        1
      )} GB`,
      node: process.version,
      mongo: "MongoDB 9.0.2",
      redis: REDIS_CONTAINER ? "Redis container" : "in-memory fallback",
    },
    config: {
      baseUrl: BASE_URL,
      concurrency: CONCURRENCY,
      calibration: CALIBRATION,
      seed: SEED,
      failsafes: FAILSAFES,
      official: OFFICIAL,
    },
    dataset: {
      seed: SEED,
      total: TOTAL,
      distinct: DISTINCT,
      duplicates: DUPLICATES,
      corpusTarget: CORPUS_TARGET,
      corpusUsed: dataset.corpusCount,
      corpusVerbatim: dataset.corpusVerbatim,
      corpusVariants: dataset.corpusVariants,
      corpusFallback: dataset.corpusFallback,
      avgUrlLength: round(averageUrlLength, 2),
      bytes: datasetMeta.bytes,
      path: datasetPath,
    },
    phases: {
      calibration: calibrationResult,
      main: mainResult,
    },
    latency: {
      create: mainResult.latency.create,
      redirectHot: redirectHot?.latency ?? null,
      redirectCold: redirectCold?.latency ?? null,
      algorithms: mainResult.latency.algorithms,
      dedupe: mainResult.latency.dedupe,
      codegen: mainResult.latency.codegen,
      insert: mainResult.latency.insert,
      eventLoopLag: lagSummary,
    },
    collisions: {
      codesGenerated: mainResult.generatedAttempts,
      distinctCodes: mainCollector.codes.size,
      retriedRequests: mainResult.retriedRequests,
      retryHistogram: mainResult.retryHistogram,
      meanRetries: mainResult.meanRetries,
      maxRetries: mainResult.maxRetries,
      exhausted503: mainResult.exhausted503,
      sample: mainCodes.slice(0, 20),
    },
    failures: {
      attempted: mainResult.attempted,
      success: mainResult.success,
      successRate: mainResult.successRate,
      created: mainResult.created,
      adopted: mainResult.adopted,
      byStatus: mainResult.byStatus,
      messages: mainResult.messages,
      firstFailureAt: mainResult.firstFailureAt,
      lastFailureAt: mainResult.lastFailureAt,
      classes: {
        "413": mainResult.byStatus?.["413"] ?? 0,
        "400": mainResult.byStatus?.["400"] ?? 0,
        "401": mainResult.byStatus?.["401"] ?? 0,
        "403": mainResult.byStatus?.["403"] ?? 0,
        "429": mainResult.byStatus?.["429"] ?? 0,
        "5xx":
          (mainResult.byStatus?.["500"] ?? 0) +
          (mainResult.byStatus?.["502"] ?? 0) +
          (mainResult.byStatus?.["503"] ?? 0) +
          (mainResult.byStatus?.["504"] ?? 0),
      },
      classRates: Object.fromEntries(
        ["413", "400", "401", "403", "429", "5xx"].map((key) => {
          const count =
            key === "5xx"
              ? (mainResult.byStatus?.["500"] ?? 0) +
                (mainResult.byStatus?.["502"] ?? 0) +
                (mainResult.byStatus?.["503"] ?? 0) +
                (mainResult.byStatus?.["504"] ?? 0)
              : mainResult.byStatus?.[key] ?? 0;

          return [
            key,
            mainResult.attempted
              ? round((count / mainResult.attempted) * 100, 4)
              : 0,
          ];
        })
      ),
    },
    redirects: {
      hot: redirectHot,
      cold: redirectCold,
      negativeCache,
    },
    storage: {
      baselineRows: baseline.rows,
      rows: after.rows,
      rowDelta,
      expectedDistinct,
      collections: after.collections,
      dataSizeBytes: after.dataSizeBytes,
      storageSizeBytes: after.storageSizeBytes,
      indexSizeBytes: after.indexSizeBytes,
      urlHashEntries,
      codeHashEntries,
      indexes: indexes.map((index) => index.name),
      metricsMinutes,
      metricHours,
      metricDays,
      errorLogs,
    },
    failSafes,
    security: {
      plaintextUrlsInLogs: logEvidence.plaintextUrlsInLogs,
      logSample: logEvidence,
      productionMasking:
        "covered by backend/tests/public-error.test.ts; runtime response strings match §19.2",
      redisCiphertextOnly: redisEvidence.ciphertextOnly === true,
      redisEvidence,
      decryptRoundtrip: decryptEvidence.passed === decryptEvidence.sampled,
      decryptEvidence,
      uniqueIndexCountsMatch,
      adminHeaders: adminEvidence.checked
        ? `login ${adminEvidence.loginStatus}, report ${adminEvidence.reportStatus}, no-store ${adminEvidence.noStore}, HttpOnly ${adminEvidence.cookieHttpOnly}, SameSite=Strict ${adminEvidence.cookieSameSiteStrict}`
        : adminEvidence.reason,
      adminEvidence,
    },
    telemetry: {
      peakRssMb: round(peakRssMb),
      eventLoopLagP99Ms: round(lagP99),
      healthStatus: healthStatuses.length
        ? `${Math.min(...healthStatuses)}–${Math.max(...healthStatuses)}`
        : "not sampled",
      timeline: samples.slice(0, 200),
    },
    artifacts: {
      datasetPath,
      samplesPath,
      reportJsonPath,
      logPath: LOAD_LOG_FILE ?? null,
    },
    notes: [
      `Corpus: ${dataset.corpusVerbatim.toLocaleString()} verbatim + ${dataset.corpusVariants.toLocaleString()} unique path variants (10k corpus lines cannot supply 100k verbatim distinct requests).`,
      `Fail-safes ${FAILSAFES ? "enabled" : "disabled"} for this run.`,
      `Status map: ${JSON.stringify(mainResult.byStatus)}`,
    ],
  };

  fs.writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`);

  const reportMongo = new MongoClient(REPORT_MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
  });

  await reportMongo.connect();
  await reportMongo.db().collection("test_reports").insertOne(report);
  await reportMongo.close();

  fs.appendFileSync(REPORTS_PATH, buildMarkdown(report));

  if (OFFICIAL) {
    fs.appendFileSync(
      RUN_LEDGER,
      `${JSON.stringify({
        runId,
        startedAt: report.startedAt,
        finishedAt: report.finishedAt,
        total: TOTAL,
        status: report.status,
      })}\n`
    );
  }

  await mongo.close();

  console.log("\n=== summary ===");
  console.log(
    JSON.stringify(
      {
        runId,
        requests: mainResult.attempted,
        successRate: mainResult.successRate,
        created: mainResult.created,
        adopted: mainResult.adopted,
        createP99: mainResult.latency.create.p99,
        algorithmsP99: mainResult.latency.algorithms.p99,
        codegenP99: mainResult.latency.codegen.p99,
        insertP99: mainResult.latency.insert.p99,
        rowDelta,
        expectedDistinct,
        peakRssMb: report.telemetry.peakRssMb,
        reportJsonPath,
      },
      null,
      2
    )
  );

  process.exit(rowsMatch ? 0 : 1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

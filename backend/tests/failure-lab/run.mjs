import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient } from "mongodb";
import Redis from "ioredis";

const suite = process.env.LAB_SUITE;
assert.ok(["load", "failures"].includes(suite), "LAB_SUITE must be load or failures");
const uri = (database) => `mongodb://127.0.0.1:27017/${database}?directConnection=true&replicaSet=lynkyLab`;
const bootstrap = new MongoClient("mongodb://127.0.0.1:27017/admin?directConnection=true", {
  serverSelectionTimeoutMS: 900,
});
const redis = new Redis("redis://127.0.0.1:6379", { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
redis.on("error", () => {});

async function waitFor(label, operation) {
  const start = Date.now();
  let error;
  while (Date.now() - start < 120_000) {
    try {
      if (await operation()) return;
    } catch (failure) {
      error = failure;
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`, { cause: error });
}

try {
  await waitFor("MongoDB", () => bootstrap.db().command({ ping: 1 }));
  try {
    await bootstrap.db().command({ replSetInitiate: { _id: "lynkyLab", members: [{ _id: 0, host: "127.0.0.1:27017" }] } });
  } catch (error) {
    if (error.codeName !== "AlreadyInitialized") throw error;
  }
  await waitFor("MongoDB primary", async () => (await bootstrap.db().command({ hello: 1 })).isWritablePrimary);
  await waitFor("Redis", async () => {
    if (redis.status === "wait") await redis.connect();
    if (redis.status !== "ready") return false;
    return await redis.ping() === "PONG";
  });
} finally {
  await bootstrap.close();
  redis.disconnect();
}

const run = (args, env = {}) => new Promise((resolve, reject) => {
  const processHandle = spawn(process.execPath, args, { stdio: "inherit", env: { ...process.env, ...env } });
  processHandle.once("error", reject);
  processHandle.once("exit", (status, signal) => status === 0 ? resolve() : reject(new Error(`${args.join(" ")} exited with ${status ?? signal}`)));
});

const fixture = (mode, db, index) => run(["--import", "tsx", "tests/fixtures/verify-orders.mjs", mode], {
  TEST_MONGODB_URI: uri(`lynky_fixture_${db}`), TEST_REDIS_URL: `redis://127.0.0.1:6379/${index}`,
});
if (suite === "load") {
  await fixture("--mixed-load", "mixed_load", 13);
} else {
  const backendTests = (await readdir("tests")).filter((name) => name.endsWith(".test.ts")).map((name) => "tests/" + name);
  const stages = [
    () => fixture("--failure-matrix", "failure_matrix", 14),
    () => run(["--import", "tsx", "--import", "./tests/fixtures/turnstile-env.ts", "--test", "--test-concurrency=1", ...backendTests, "../frontend/src/lib/deployment-config.test.js"],
      { TEST_MONGODB_URI: uri("lynky_lab_guard_tests") }),
    () => fixture("--stream-capacity", "stream_recovery", 15),
  ];
  // Storage pressure is server-wide.
  for (const stage of stages) {
    try { await stage(); } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
}

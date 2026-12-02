import { disabledTurnstileEnv } from "./fixtures/turnstile-env.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadEnv } from "../src/config/env-loader.js";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));

const readEnvFile = (filePath: string): Record<string, string> => {
  const values: Record<string, string> = {};

  for (const line of fs.readFileSync(filePath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separator = trimmed.indexOf("=");

    if (separator === -1) {
      continue;
    }

    values[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
  }

  return values;
};

const baseEnv = {
  ...disabledTurnstileEnv,
  MONGODB_URI: "mongodb://127.0.0.1:27017/lynky-test",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  PUBLIC_URL: "http://localhost:5001",
  EXPIRATION_DAYS: "7",
};

test("frontend request-shape values match the backend contract", () => {
  const env = loadEnv(baseEnv);
  const frontend = readEnvFile(
    path.join(testDir, "..", "..", "frontend", ".env.example")
  );
  const backend = readEnvFile(
    path.join(testDir, "..", ".env.example")
  );

  assert.equal(
    Number(frontend.VITE_API_KEY_LENGTH),
    env.API_KEY_LENGTH
  );
  assert.equal(
    Number(frontend.VITE_MAX_URL_LENGTH),
    env.MAX_URL_LENGTH
  );
  assert.equal(
    Number(backend.API_KEY_LENGTH),
    env.API_KEY_LENGTH
  );
  for (const [name, value] of Object.entries(scopedTrafficEnv)) {
    assert.equal(backend[name], value);
  }
});

test("defaults cache and click settings", () => {
  const env = loadEnv(baseEnv);

  assert.equal(env.UPSTASH_REDIS_REST_URL, undefined);
  assert.equal(env.UPSTASH_REDIS_REST_TOKEN, undefined);
  assert.deepEqual(env.TRAFFIC_LIMITS.api, { perHour: 0, per15Minutes: 0, monthlyRedisCommands: 0 });
  assert.deepEqual(env.TRAFFIC_LIMITS.sysadmin, { perHour: 0, per15Minutes: 0, monthlyRedisCommands: 0 });
  assert.equal(env.HOT_VISIT_THRESHOLD, 4);
  assert.equal(env.HOT_WINDOW_SECONDS, 300);
  assert.equal(env.HOT_CACHE_TTL_SECONDS, 900);
  assert.equal(env.CLICK_STORAGE_MODE, "hybrid");
  assert.equal(env.CLICK_FLUSH_EVERY_N, 10);
  assert.equal(env.CLICK_PENDING_TTL_SECONDS, 86400);
});

test("accepts Upstash REST credentials and normalises the URL", () => {
  const env = loadEnv({
    ...baseEnv,
    UPSTASH_REDIS_REST_URL: "https://upstash.example/",
    UPSTASH_REDIS_REST_TOKEN: "test-token",
  });

  assert.equal(env.UPSTASH_REDIS_REST_URL, "https://upstash.example");
  assert.equal(env.UPSTASH_REDIS_REST_TOKEN, "test-token");
});

test("rejects partial or invalid Upstash credentials", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        UPSTASH_REDIS_REST_URL: "https://upstash.example",
      }),
    /must be set together/
  );

  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        UPSTASH_REDIS_REST_TOKEN: "test-token",
      }),
    /must be set together/
  );

  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        UPSTASH_REDIS_REST_URL: "redis://upstash.example",
        UPSTASH_REDIS_REST_TOKEN: "test-token",
      }),
    /UPSTASH_REDIS_REST_URL must be a valid/
  );
});

test("requires Upstash credentials in production", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        FRONTEND_URL: "https://lynky.example",
      }),
    /required in production/
  );
});

test("rejects invalid numeric cache settings", () => {
  for (const [name, value] of [
    ["API_RATE_LIMIT_PER_15_MIN", "0"],
    ["SYSADMIN_RATE_LIMIT_PER_HOUR", "0"],
    ["SYSADMIN_REDIS_COMMAND_LIMIT_PER_MONTH", "-1"],
    ["HOT_VISIT_THRESHOLD", "1.5"],
    ["HOT_WINDOW_SECONDS", "0"],
    ["HOT_CACHE_TTL_SECONDS", "999999"],
    ["CLICK_FLUSH_EVERY_N", "0"],
    ["CLICK_FLUSH_INTERVAL_MS", "1.2"],
    ["CLICK_PENDING_TTL_SECONDS", "0"],
  ] as const) {
    assert.throws(
      () => loadEnv({ ...baseEnv, [name]: value }),
      /must be an integer/,
      `${name}=${value}`
    );
  }
});

test("validates scoped budgets against the configured provider reserve", () => {
  const settings = {
    ...baseEnv,
    API_RATE_LIMIT_PER_15_MIN: "60",
    API_RATE_LIMIT_PER_HOUR: "200",
    SYSADMIN_RATE_LIMIT_PER_15_MIN: "30",
    UPSTASH_REDIS_CONFIRMED_COMMAND_LIMIT: "500",
    UPSTASH_REDIS_COMMAND_RESERVE: "100",
    API_REDIS_COMMAND_LIMIT_PER_MONTH: "320",
    SYSADMIN_REDIS_COMMAND_LIMIT_PER_MONTH: "80",
  };
  assert.throws(() => loadEnv(settings), /require METRICS_MODE=stream or paused/);
  const configured = loadEnv({ ...settings, METRICS_MODE: "stream" });
  assert.deepEqual(configured.TRAFFIC_LIMITS.api, { perHour: 200, per15Minutes: 60, monthlyRedisCommands: 320 });
  assert.equal(configured.TRAFFIC_LIMITS.sysadmin.per15Minutes, 30);
  assert.equal(configured.TRAFFIC_LIMITS.sysadmin.monthlyRedisCommands, 80);
  assert.throws(() => loadEnv({ ...settings, METRICS_MODE: "stream", UPSTASH_REDIS_COMMAND_RESERVE: "101" }),
    /budgets and reserve must fit/);
});

test("validates the click storage mode", () => {
  for (const mode of ["hybrid", "exact", "dynamic"]) {
    const env = loadEnv({ ...baseEnv, CLICK_STORAGE_MODE: mode });
    assert.equal(env.CLICK_STORAGE_MODE, mode);
  }

  assert.throws(
    () => loadEnv({ ...baseEnv, CLICK_STORAGE_MODE: "sometimes" }),
    /CLICK_STORAGE_MODE must be one of/
  );
});

test("validates the optional sysadmin recovery secret", () => {
  assert.equal(loadEnv(baseEnv).SYSADMIN_RECOVERY_PEPPER, undefined);
  assert.throws(() => loadEnv({ ...baseEnv, SYSADMIN_RECOVERY_PEPPER: "short" }), /64 hex characters/);
  assert.equal(loadEnv({ ...baseEnv, SYSADMIN_RECOVERY_PEPPER: "ab".repeat(32) }).SYSADMIN_RECOVERY_PEPPER, "ab".repeat(32));
});

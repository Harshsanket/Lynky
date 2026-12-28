import { disabledTurnstileEnv } from "./fixtures/turnstile-env.js";
import test from "node:test";
import assert from "node:assert/strict";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-test";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.TURNSTILE_SECRET_KEY = "test-turnstile-secret";
process.env.TURNSTILE_HOSTNAMES = "lynky.example";
process.env.TURNSTILE_FAILURE_MODE = "open";

const { loadEnv } = await import("../src/config/env-loader.js");
const { env } = await import("../src/config/env.js");
const {
  TurnstileVerificationError,
  verifyTurnstileToken,
} = await import("../service/turnstile.service.js");

test("env-loader parses Turnstile settings and defaults failure mode to open", () => {
  const baseEnv = {
    ...disabledTurnstileEnv,
    MONGODB_URI: "mongodb://127.0.0.1:27017/lynky-test",
    ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
    PUBLIC_URL: "http://localhost:5001",
    EXPIRATION_DAYS: "7",
  };

  const defaults = loadEnv(baseEnv);
  assert.equal(defaults.TURNSTILE_SECRET_KEY, undefined);
  assert.deepEqual(defaults.TURNSTILE_HOSTNAMES, []);
  assert.equal(defaults.TURNSTILE_FAILURE_MODE, "open");

  const prod = loadEnv({
    ...baseEnv,
    ...scopedTrafficEnv,
    NODE_ENV: "production",
    INTERNAL_PROXY_SECRET: "fixture-proxy-secret",
    PUBLIC_URL: "https://lynky.example",
    FRONTEND_URL: "https://lynky.example",
    UPSTASH_REDIS_REST_URL: "https://upstash.example",
    UPSTASH_REDIS_REST_TOKEN: "token",
    TURNSTILE_SECRET_KEY: "secret",
  });
  assert.deepEqual(prod.TURNSTILE_HOSTNAMES, ["lynky.example"]);

  assert.throws(
    () => loadEnv({ ...baseEnv, TURNSTILE_FAILURE_MODE: "maybe" }),
    /TURNSTILE_FAILURE_MODE must be one of/
  );
});

test("rejects missing or oversized Turnstile tokens when configured", async () => {
  await assert.rejects(
    () => verifyTurnstileToken({ token: "" }),
    (error) =>
      error instanceof TurnstileVerificationError && error.statusCode === 403
  );

  await assert.rejects(
    () => verifyTurnstileToken({ token: "a".repeat(2049) }),
    (error) =>
      error instanceof TurnstileVerificationError && error.statusCode === 403
  );
});

test("verifies valid Turnstile responses and checks action and hostname", async () => {
  const ok = await verifyTurnstileToken({
    token: "valid-token",
    remoteIp: "203.0.113.10",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          success: true,
          action: "shorten",
          hostname: "lynky.example",
        }),
        { status: 200 }
      ),
  });
  assert.equal(ok.verified, true);

  await assert.rejects(
    () =>
      verifyTurnstileToken({
        token: "valid-token",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              success: true,
              action: "other",
              hostname: "lynky.example",
            }),
            { status: 200 }
          ),
      }),
    (error) =>
      error instanceof TurnstileVerificationError && error.statusCode === 403
  );

  await assert.rejects(
    () =>
      verifyTurnstileToken({
        token: "valid-token",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              success: true,
              action: "shorten",
              hostname: "evil.example",
            }),
            { status: 200 }
          ),
      }),
    (error) =>
      error instanceof TurnstileVerificationError && error.statusCode === 403
  );
});

test("fails open on siteverify outage when TURNSTILE_FAILURE_MODE=open", async () => {
  const result = await verifyTurnstileToken({
    token: "valid-token",
    fetchImpl: async () => {
      throw new Error("network timeout");
    },
  });

  assert.deepEqual(result, { verified: false, degraded: true });
});

test("fails closed on siteverify outage when TURNSTILE_FAILURE_MODE=closed", async () => {
  const original = env.TURNSTILE_FAILURE_MODE;
  env.TURNSTILE_FAILURE_MODE = "closed";

  try {
    await assert.rejects(
      () =>
        verifyTurnstileToken({
          token: "valid-token",
          fetchImpl: async () => new Response("bad gateway", { status: 502 }),
        }),
      (error) =>
        error instanceof TurnstileVerificationError && error.statusCode === 503
    );
  } finally {
    env.TURNSTILE_FAILURE_MODE = original;
  }
});

test("Siteverify reuses its pool while each verification has a separate deadline", async () => {
  const calls: Array<RequestInit & { dispatcher?: unknown }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    assert.ok(init);
    calls.push(init);
    return Response.json({ success: true, action: "shorten", hostname: "lynky.example" });
  };
  for (const token of ["first", "second"]) {
    assert.deepEqual(await verifyTurnstileToken({ token, fetchImpl }), { verified: true });
  }
  assert.ok(calls[0]?.dispatcher);
  assert.equal(calls[0].dispatcher, calls[1]?.dispatcher);
  assert.equal(calls[0].redirect, "error");
  assert.ok(calls[0].signal);
  assert.notEqual(calls[0].signal, calls[1]?.signal);
});

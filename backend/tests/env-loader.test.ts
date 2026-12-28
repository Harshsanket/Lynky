import { disabledTurnstileEnv } from "./fixtures/turnstile-env.js";
import test from "node:test";
import assert from "node:assert/strict";

import { loadEnv } from "../src/config/env-loader.js";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";

const baseEnv = {
  ...disabledTurnstileEnv,
  MONGODB_URI: "mongodb://127.0.0.1:27017/lynky-test",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  PUBLIC_URL: "http://localhost:5001",
  EXPIRATION_DAYS: "7",
};

const upstashEnv = {
  INTERNAL_PROXY_SECRET: "fixture-proxy-secret",
  PUBLIC_URL: "https://lynky.example",
  ...scopedTrafficEnv,
  UPSTASH_REDIS_REST_URL: "https://upstash.example",
  UPSTASH_REDIS_REST_TOKEN: "test-token",
};

test("production requires explicit hourly and 15-minute limits", () => {
  for (const name of Object.keys(scopedTrafficEnv)) {
    assert.throws(() => loadEnv({
      ...baseEnv, ...upstashEnv, [name]: undefined,
      NODE_ENV: "production", FRONTEND_URL: "https://lynky.example",
    }), new RegExp(`${name} is required in production`));
  }
});

test("treats lowercase production as production", () => {
  const env = loadEnv({
    ...baseEnv,
    ...upstashEnv,
    NODE_ENV: "production",
    FRONTEND_URL: "https://lynky.example",
  });

  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.isProduction, true);
  assert.deepEqual(env.ALLOWED_ORIGINS, ["https://lynky.example"]);
});

test("treats uppercase production as production", () => {
  const env = loadEnv({
    ...baseEnv,
    ...upstashEnv,
    NODE_ENV: "PRODUCTION",
    FRONTEND_URL: "https://lynky.example",
  });

  assert.equal(env.isProduction, true);
});

test("requires FRONTEND_URL in production", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, ...upstashEnv, NODE_ENV: "production" }),
    /FRONTEND_URL is not configured/
  );
});

test("normalises a trailing slash on FRONTEND_URL", () => {
  const env = loadEnv({
    ...baseEnv,
    ...upstashEnv,
    NODE_ENV: "production",
    FRONTEND_URL: "https://lynky.example/",
  });

  assert.deepEqual(env.ALLOWED_ORIGINS, ["https://lynky.example"]);
});

test("allows local development without FRONTEND_URL", () => {
  const env = loadEnv(baseEnv);

  assert.equal(env.NODE_ENV, "development");
  assert.equal(env.isProduction, false);
  assert.deepEqual(env.ALLOWED_ORIGINS, ["http://localhost:5173"]);
});

test("production rejects the published example encryption key and disables temporary metrics", () => {
  const production = { ...baseEnv, ...upstashEnv, NODE_ENV: "production", FRONTEND_URL: "https://lynky.example" };
  assert.throws(() => loadEnv({
    ...production, ENCRYPTION_KEY: "a9Pz/oGv9YZMsHZ7xkpchPwfrMWW7dr9eRdupIu8CBI=",
  }), /published example/);
  assert.equal(loadEnv({ ...production, TEMP_METRICS_ENABLED: "true" }).TEMP_METRICS_ENABLED, false);
});

test("respects a configured API key length", () => {
  const env = loadEnv({ ...baseEnv, API_KEY_LENGTH: "64" });

  assert.equal(env.API_KEY_LENGTH, 64);
});

test("rejects an invalid MONGODB_URI", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, MONGODB_URI: "https://example.com" }),
    /MONGODB_URI is invalid/
  );
});

test("rejects a non-positive monthly limit", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        API_KEY_MONTHLY_LIMIT: "-1",
      }),
    /API_KEY_MONTHLY_LIMIT must be an integer/
  );
});

test("rejects an invalid port", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, PORT: "70000" }),
    /PORT is not configured correctly/
  );
});

test("rejects an invalid code attempt count", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, MAX_CODE_ATTEMPTS: "0" }),
    /MAX_CODE_ATTEMPTS is not configured correctly/
  );
});

test("rejects a key length larger than the UI limit", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, API_KEY_LENGTH: "513" }),
    /API_KEY_LENGTH must be an integer between 16 and 512/
  );
});

test("rejects non-integer numeric configuration", () => {
  for (const [name, value] of [
    ["API_KEY_LENGTH", "45.5"],
    ["MIN_CODE_LENGTH", "4.5"],
    ["MAX_CODE_LENGTH", "5.5"],
    ["MAX_CODE_ATTEMPTS", "2.5"],
    ["MAX_URL_LENGTH", "640.5"],
  ] as const) {
    assert.throws(
      () => loadEnv({ ...baseEnv, [name]: value }),
      /not configured correctly|must be an integer/,
      `${name}=${value} should be rejected`
    );
  }
});

test("rejects unknown NODE_ENV values", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, NODE_ENV: "staging" }),
    /NODE_ENV must be one of/
  );
});

test("requires a strong enough encryption key", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, ENCRYPTION_KEY: "short-key" }),
    /ENCRYPTION_KEY must be at least 32 characters/
  );
});

test("validates PUBLIC_URL shape", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, PUBLIC_URL: "not a url" }),
    /PUBLIC_URL must be a valid/
  );

  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        PUBLIC_URL: "https://example.com/?token=1",
      }),
    /PUBLIC_URL must be a valid/
  );

  for (const url of ["https://example.com/lynky/", "https://example.com/lynky"]) {
    assert.throws(() => loadEnv({ ...baseEnv, PUBLIC_URL: url }), /without a subpath/);
  }
  const env = loadEnv({ ...baseEnv, PUBLIC_URL: "https://example.com/" });
  assert.equal(env.PUBLIC_URL, "https://example.com");
});

test("validates FRONTEND_URL as an origin", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        ...upstashEnv,
        NODE_ENV: "production",
        FRONTEND_URL: "https://example.com/path",
      }),
    /FRONTEND_URL must be a valid http\(s\) origin/
  );

  const env = loadEnv({
    ...baseEnv,
    ...upstashEnv,
    NODE_ENV: "production",
    FRONTEND_URL: "https://example.com/",
  });

  assert.equal(env.FRONTEND_URL, "https://example.com");
});

test("development CORS includes a configured FRONTEND_URL", () => {
  const env = loadEnv({
    ...baseEnv,
    FRONTEND_URL: "http://localhost:4173/",
  });

  assert.deepEqual(env.ALLOWED_ORIGINS, [
    "http://localhost:5173",
    "http://localhost:4173",
  ]);
});

test("rejects a cleartext Upstash URL in production", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        FRONTEND_URL: "https://lynky.example",
        UPSTASH_REDIS_REST_URL: "http://upstash.example",
        UPSTASH_REDIS_REST_TOKEN: "test-token",
      }),
    /UPSTASH_REDIS_REST_URL/
  );
});

test("caps MAX_URL_LENGTH at 4096", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, MAX_URL_LENGTH: "4097" }),
    /MAX_URL_LENGTH must be an integer between 1 and 4096/
  );
});

test("rejects a code length beyond the generator's entropy", () => {
  assert.throws(
    () => loadEnv({ ...baseEnv, MAX_CODE_LENGTH: "9" }),
    /MAX_CODE_LENGTH must be <= 8/
  );
});

test("rejects Vercel production without NODE_ENV", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        ...upstashEnv,
        VERCEL_ENV: "production",
        FRONTEND_URL: "https://lynky.example",
      }),
    /NODE_ENV must be set to production when VERCEL_ENV=production/
  );
});

test("rejects stage timings in production", () => {
  assert.throws(
    () =>
      loadEnv({
        ...baseEnv,
        ...upstashEnv,
        NODE_ENV: "production",
        FRONTEND_URL: "https://lynky.example",
        SERVER_STAGE_TIMINGS: "1",
      }),
    /SERVER_STAGE_TIMINGS is development-only/
  );
});

test("allows full runtime validation only outside production", () => {
  const development = loadEnv({
    ...baseEnv,
    CONFIG_FULL_RUNTIME_VALIDATION: "true",
  });

  assert.equal(development.CONFIG_FULL_RUNTIME_VALIDATION, true);

  const production = loadEnv({
    ...baseEnv,
    ...upstashEnv,
    NODE_ENV: "production",
    FRONTEND_URL: "https://lynky.example",
    CONFIG_FULL_RUNTIME_VALIDATION: "true",
  });

  assert.equal(production.CONFIG_FULL_RUNTIME_VALIDATION, false);
});

test("private public suffixes are rejected by default", () => {
  const env = loadEnv(baseEnv);

  assert.equal(env.ALLOW_PRIVATE_SUFFIXES, false);
});

test("ALLOW_PRIVATE_SUFFIXES accepts 1/true in any case", () => {
  for (const value of ["1", "true", "TRUE", " True "]) {
    const env = loadEnv({
      ...baseEnv,
      ALLOW_PRIVATE_SUFFIXES: value,
    });

    assert.equal(env.ALLOW_PRIVATE_SUFFIXES, true, value);
  }

  for (const value of ["0", "false", "", "yes"]) {
    const env = loadEnv({
      ...baseEnv,
      ALLOW_PRIVATE_SUFFIXES: value,
    });

    assert.equal(env.ALLOW_PRIVATE_SUFFIXES, false, value);
  }
});

test("requires an explicit Turnstile setting for every flow", () => {
  for (const flag of Object.keys(disabledTurnstileEnv)) {
    for (const value of [undefined, "", "0", "maybe"]) {
      assert.throws(() => loadEnv({ ...baseEnv, [flag]: value }),
        new RegExp(`${flag} must be set to true or false`));
    }
  }

  const configured = loadEnv({ ...baseEnv, TURNSTILE_SYSADMIN_ENABLED: "true" });
  assert.equal(configured.TURNSTILE_HOME_ENABLED, false);
  assert.equal(configured.TURNSTILE_REDIRECT_ENABLED, false);
  assert.equal(configured.TURNSTILE_SYSADMIN_ENABLED, true);
});

test("production deployment cannot select development controls or insecure transport", () => {
  const production = {
    ...baseEnv, ...upstashEnv, NODE_ENV: "production", VERCEL_ENV: "production",
    FRONTEND_URL: "https://lynky.example",
  };
  for (const NODE_ENV of ["test", "DEVELOPMENT", "", "unknown"]) {
    assert.throws(() => loadEnv({ ...production, NODE_ENV }), /NODE_ENV must be set to production/);
  }
  for (const setting of ["FRONTEND_URL", "PUBLIC_URL"]) {
    assert.throws(() => loadEnv({ ...production, [setting]: "http://lynky.example" }), /HTTPS/);
  }
  for (const option of ["TLS=false", "ssl=false", "tlsInsecure=true", "tlsAllowInvalidCertificates=true", "tlsAllowInvalidHostnames=true"]) {
    assert.throws(() => loadEnv({ ...production, MONGODB_URI: baseEnv.MONGODB_URI + "?" + option }), /verified TLS/);
  }
  assert.throws(() => loadEnv({ ...production, INTERNAL_PROXY_SECRET: "" }), /INTERNAL_PROXY_SECRET/);
  assert.throws(() => loadEnv({ ...production, TURNSTILE_HOME_ENABLED: "true" }), /TURNSTILE_SECRET_KEY/);
  assert.throws(() => loadEnv({ ...production, TURNSTILE_REDIRECT_ENABLED: "true" }), /TURNSTILE_REDIRECT_SECRET_KEY/);
  assert.equal(loadEnv({ ...production, BLOCKLIST_FAILURE_MODE: "open" }).BLOCKLIST_FAILURE_MODE, "closed");
});

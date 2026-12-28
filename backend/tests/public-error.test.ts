import test from "node:test";
import assert from "node:assert/strict";
import { scopedTrafficEnv } from "./fixtures/traffic-limits.js";

Object.assign(process.env, scopedTrafficEnv);
process.env.NODE_ENV = "production";
process.env.INTERNAL_PROXY_SECRET = "fixture-proxy-secret";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-test";
process.env.FRONTEND_URL = "https://lynky.test";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.EXPIRATION_DAYS = "30";
process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";

const { PublicError, getPublicErrorMessage } = await import(
  "../service/public-error.service.js"
);

test("production keeps PublicError copy", () => {
  assert.equal(
    getPublicErrorMessage(
      new PublicError("This URL is not allowed"),
      "Internal server error"
    ),
    "This URL is not allowed"
  );
});

test("production masks internal error text behind the fallback", () => {
  assert.equal(
    getPublicErrorMessage(
      new Error("database password=secret"),
      "Internal server error"
    ),
    "Internal server error"
  );

  assert.equal(
    getPublicErrorMessage(
      new Error("stack trace detail"),
      "Unable to shorten URL"
    ),
    "Unable to shorten URL"
  );
});

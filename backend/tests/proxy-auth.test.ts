import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-test";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.INTERNAL_PROXY_SECRET = "proxy-secret-test-value";

const { proxyAuthMiddleware } = await import(
  "../middleware/proxy-auth.middleware.js"
);
const { decryptUrl } = await import("../service/encryption.service.js");
const { isReservedShortCode } = await import(
  "../service/shortcode-generater.service.js"
);

const makeRes = () => ({
  locals: {} as Record<string, unknown>,
  statusCode: 200,
  body: undefined as unknown,
  status(code: number) {
    this.statusCode = code;
    return this;
  },
  json(body: unknown) {
    this.body = body;
    return this;
  },
});

test("proxyAuthMiddleware rejects direct calls without valid proxy header", () => {
  const res = makeRes();
  let called = false;

  proxyAuthMiddleware(
    { path: "/api/v1/urls", header: () => undefined } as any,
    res as any,
    () => {
      called = true;
    }
  );

  assert.equal(called, false);
  assert.equal(res.statusCode, 403);
});

test("proxyAuthMiddleware allows matching proxy header and /health", () => {
  const res1 = makeRes();
  let called1 = false;
  proxyAuthMiddleware(
    { path: "/health", header: () => undefined } as any,
    res1 as any,
    () => {
      called1 = true;
    }
  );
  assert.equal(called1, true);

  const res2 = makeRes();
  let called2 = false;
  proxyAuthMiddleware(
    {
      path: "/api/v1/urls",
      header: (name: string) =>
        name.toLowerCase() === "x-lynky-proxy"
          ? "proxy-secret-test-value"
          : undefined,
    } as any,
    res2 as any,
    () => {
      called2 = true;
    }
  );
  assert.equal(called2, true);
  assert.equal(res2.locals.trustedFrontendProxy, true);
});

test("decryptUrl rejects truncated ciphertext cleanly", () => {
  assert.throws(
    () => decryptUrl("short"),
    /Encrypted value is truncated/
  );
});

test("reserved frontend routes are excluded from short codes", () => {
  assert.equal(isReservedShortCode("blog"), true);
  assert.equal(isReservedShortCode("ABOUT"), true);
  assert.equal(isReservedShortCode("temp-metrics"), true);
  assert.equal(isReservedShortCode("xY91k"), false);
});

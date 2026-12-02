import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-test";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.FRONTEND_URL = "https://frontend.test";
process.env.EXPIRATION_DAYS = "30";

const {
  sendShortLinkGone,
  sendShortLinkNotFound,
  sendSuccessfulRedirect,
} = await import("../service/redirect-response.service.js");
const { setRedirectResponseHeaders } = await import("../src/utils/http-cache.js");

const makeRes = () => {
  const res = {
    locals: {},
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    location: undefined as string | undefined,
    setHeader(key: string, value: string) {
      this.headers[key.toLowerCase()] = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    redirect(code: number, url: string) {
      this.statusCode = code;
      this.location = url;
      return this;
    },
  };

  return res;
};

test("missing or expired codes return a 404 JSON error", () => {
  const res = makeRes();

  sendShortLinkNotFound(res as any);

  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, {
    success: false,
    message: "Short URL not found or expired",
  });
});

test("redirect routes set no-store and no-referrer headers", () => {
  const res = makeRes();
  setRedirectResponseHeaders(res as any);

  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["vercel-cdn-cache-control"], "no-store");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
});

test("policy failures return a 410 JSON error", () => {
  const res = makeRes();
  sendShortLinkGone(res as any);
  assert.equal(res.statusCode, 410);
});

test("successful resolves return the destination as JSON", () => {
  const res = makeRes();

  sendSuccessfulRedirect(res as any, "https://example.com/");

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    success: true,
    data: { url: "https://example.com/" },
  });
});

test("only confirmed misses carry a bounded remaining browser cache lifetime", (t) => {
  t.mock.method(Date, "now", () => 100_000);
  for (const [expiresAt, expected] of [[130_000, 10_000], [101_500, 1500], [99_000, 0]] as const) {
    const res = makeRes();
    sendShortLinkNotFound(res as any, { confirmed: true, expiresAt });
    assert.deepEqual(res.body, {
      success: false, code: "short_link_missing", cacheForMs: expected, message: "Short URL not found or expired",
    });
  }
  const rejected = makeRes();
  sendShortLinkNotFound(rejected as any, { confirmed: false, expiresAt: 130_000 });
  assert.equal(Object.hasOwn(rejected.body as object, "cacheForMs"), false);
});

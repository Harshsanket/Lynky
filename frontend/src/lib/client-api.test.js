import test from "node:test";
import assert from "node:assert/strict";
import { apiAt } from "../api/client.api.js";

test("a throttled request exposes Retry-After to the usage page", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ message: "Too many requests" }, { status: 429, headers: { "Retry-After": "120" } }));
  await assert.rejects(apiAt("")("/api/stats/usage"), { status: 429, retryAfter: "120" });
});

test("a timeout after response headers rejects the request", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => ({
    ok: true,
    text: () => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }));
  await assert.rejects(apiAt("")("/test", { timeoutMs: 10 }), /timed out/);
});

test("empty responses succeed and malformed JSON rejects", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  assert.equal(await apiAt("")("/test"), undefined);
  fetch.mock.mockImplementation(async () => new Response("invalid"));
  await assert.rejects(apiAt("")("/test"), SyntaxError);
});

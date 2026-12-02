import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";

const frontend = "https://frontend.example";
Object.assign(process.env, {
  NODE_ENV: "test",
  MONGODB_URI: "mongodb://127.0.0.1:1/lynky-cors-test",
  PUBLIC_URL: "https://lynky.example",
  FRONTEND_URL: frontend,
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  EXPIRATION_DAYS: "30",
});

const { corsMiddleware } = await import("../middleware/cors.middleware.js");

test("MCP preflight allows the protocol-version header only for a trusted origin", async (t) => {
  const server = express().use(corsMiddleware).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const requestedHeaders = ["authorization", "content-type", "mcp-protocol-version"];
  const preflight = (origin: string) => fetch(`http://127.0.0.1:${address.port}/api/v1/mcp`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": requestedHeaders.join(", "),
    },
  });

  const allowed = await preflight(frontend);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), frontend);
  const allowedHeaders = allowed.headers.get("access-control-allow-headers")?.toLowerCase().split(/\s*,\s*/);
  for (const header of requestedHeaders) assert.ok(allowedHeaders?.includes(header), header);

  const denied = await preflight("https://unrelated.example");
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

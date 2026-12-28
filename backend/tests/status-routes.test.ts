import test, { after } from "node:test";
import assert from "node:assert/strict";

const baseMongoUri = process.env.TEST_MONGODB_URI;
const testMongoUri = baseMongoUri
  ? baseMongoUri.replace(
      /\/[^/?]+(\?.*)?$/,
      "/lynky-status-routes$1"
    )
  : undefined;

process.env.NODE_ENV = "test";
process.env.MONGODB_URI =
  testMongoUri ?? "mongodb://127.0.0.1:1/lynky-integration-skipped";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.API_KEY_LENGTH = "43";

const run = testMongoUri ? test : test.skip;
const mongoose = (await import("mongoose")).default;

after(async () => {
  await mongoose.disconnect();
});

run("POST /api/v1/status returns the same body as GET", async () => {
  const { default: app } = await import("../src/app.js");
  const server = app.listen(0);

  await new Promise<void>((resolve) => {
    server.once("listening", () => resolve());
  });

  const address = server.address();

  assert.ok(address && typeof address === "object");

  const base = `http://127.0.0.1:${address.port}`;

  try {
    const getResponse = await fetch(`${base}/api/v1/status`);
    const postResponse = await fetch(`${base}/api/v1/status`, {
      method: "POST",
    });

    const statsResponse = await fetch(`${base}/api/v1/stats`);
    for (const response of [getResponse, postResponse, statsResponse]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("vercel-cdn-cache-control"), "no-store");
    }
    const body = await getResponse.json();
    assert.equal(body.apiKeyLength, 43);
    assert.deepEqual(await postResponse.json(), body);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

run("MCP setup can verify an issued key without spending quota", async () => {
  const { default: app } = await import("../src/app.js");
  const { connectDatabase } = await import("../database/index.database.js");
  const { provisionApiKey, deleteApiKey } = await import("../service/api-key.service.js");
  await connectDatabase();
  const { key, secret } = await provisionApiKey({ label: "MCP setup test" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const status = await fetch(`${base}/api/v1/status`).then((response) => response.json()) as { apiKeyLength: number };
    assert.equal(secret.length, status.apiKeyLength);
    const checkKey = (value: string) => fetch(`${base}/api/v1/api/stats/usage`, {
      headers: { Authorization: `Bearer ${value}` },
    });
    assert.equal((await checkKey("x".repeat(status.apiKeyLength - 1))).status, 401);
    assert.equal((await checkKey("x".repeat(status.apiKeyLength))).status, 401);
    const response = await checkKey(secret);
    assert.equal(response.status, 200);
    const body = await response.json() as { success: boolean; data: { currentUsage: number } };
    assert.equal(body.success, true);
    assert.equal(body.data.currentUsage, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await deleteApiKey(key.id);
  }
});

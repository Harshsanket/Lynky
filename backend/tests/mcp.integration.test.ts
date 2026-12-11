import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Types } from "mongoose";

const testMongoUri = process.env.TEST_MONGODB_URI;

process.env.NODE_ENV = "test";
process.env.MONGODB_URI =
  testMongoUri ?? "mongodb://127.0.0.1:1/lynky-mcp-integration-skipped";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.API_KEY_MONTHLY_LIMIT = "2";
process.env.API_RATE_LIMIT_PER_15_MIN = "50";

const mongoose = (await import("mongoose")).default;
const { connectDatabase } = await import("../database/index.database.js");
const { initializeEngines } = await import("../service/engines/runtime.js");
const { ApiKey } = await import("../models/api-key.models.js");
const { Link } = await import("../models/link.models.js");
const { hashUrl } = await import("../service/url-hasher.service.js");
const { provisionApiKey } = await import("../service/api-key.service.js");
const { default: app } = await import("../src/app.js");

const run = testMongoUri ? test : test.skip;
const createdHashes: string[] = [];
const createdKeyIds: Types.ObjectId[] = [];
let baseUrl = "";
let server: ReturnType<typeof app.listen> | null = null;

before(async () => {
  if (!testMongoUri) return;

  initializeEngines();
  await connectDatabase();
  await Link.init();

  server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/api/v1/mcp`;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  if (!testMongoUri) return;

  await ApiKey.deleteMany({ _id: { $in: createdKeyIds } });
  await Link.deleteMany({ urlHash: { $in: createdHashes } });
  await mongoose.disconnect();
});

const postMcp = async (body: unknown, secret?: string, protocolVersion?: string) =>
  fetch(baseUrl, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
    },
    body: JSON.stringify(body),
  });

run("rejects GET/DELETE with 405 and missing/bad Bearer auth with 401", async () => {
  const getRes = await fetch(baseUrl, { method: "GET" });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get("allow"), "POST");

  const delRes = await fetch(baseUrl, { method: "DELETE" });
  assert.equal(delRes.status, 405);

  const unauthRes = await postMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(unauthRes.status, 401);
});

run("executes initialize, tools/list, shorten_url, get_api_usage, and quota limit", async () => {
  const provisioned = await provisionApiKey({ label: "mcp-integration-test" });
  createdKeyIds.push(new mongoose.Types.ObjectId(provisioned.key.id));
  const version = "2025-11-25";

  const initRes = await postMcp(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } },
    provisioned.secret
  );
  assert.equal(initRes.status, 200);
  const initJson = (await initRes.json()) as any;
  assert.equal(initJson.result.serverInfo.name, "lynky");
  assert.equal(initJson.result.protocolVersion, version);

  const notifRes = await postMcp(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    provisioned.secret,
    version
  );
  assert.equal(notifRes.status, 202);

  const listRequest = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  const listRes = await postMcp(listRequest, provisioned.secret, version);
  assert.equal(listRes.status, 200);
  const { result } = (await listRes.json()) as { result: { tools: { name: string }[] } };
  assert.deepEqual(result.tools.map(({ name }) => name), ["shorten_url", "get_api_usage"]);

  const unsupportedRes = await postMcp(listRequest, provisioned.secret, "1900-01-01");
  assert.equal(unsupportedRes.status, 400);
  const unsupportedBody = (await unsupportedRes.json()) as { error: { message: string } };
  assert.match(unsupportedBody.error.message, /MCP-Protocol-Version/);

  // Clean & shorten 2 links (limit=2) -> third hits quota
  for (let i = 0; i < 2; i += 1) {
    const dest = `https://example.com/mcp-test-${crypto.randomUUID()}?utm_source=agent`;
    const cleaned = dest.replace("?utm_source=agent", "");
    createdHashes.push(hashUrl(cleaned));

    const callRes = await postMcp(
      {
        jsonrpc: "2.0",
        id: 10 + i,
        method: "tools/call",
        params: { name: "shorten_url", arguments: { url: dest } },
      },
      provisioned.secret
    );
    assert.equal(callRes.status, 200);
    const json = (await callRes.json()) as any;
    assert.equal(json.result.isError, undefined);
    assert.ok(json.result.structuredContent.shortUrl.startsWith("https://lynky.test/"));
    assert.equal(json.result.structuredContent.cleanedUrl, cleaned);
  }

  // get_api_usage does not consume quota and reports 2 / 2
  const usageRes = await postMcp(
    {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "get_api_usage", arguments: {} },
    },
    provisioned.secret
  );
  assert.equal(usageRes.status, 200);
  const usageJson = (await usageRes.json()) as any;
  assert.equal(usageJson.result.structuredContent.currentUsage, 2);
  assert.equal(usageJson.result.structuredContent.monthlyLimit, 2);

  // Third shorten returns tool error (isError: true) without crashing HTTP transport
  const overQuotaRes = await postMcp(
    {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "shorten_url",
        arguments: { url: `https://example.com/mcp-over-${crypto.randomUUID()}` },
      },
    },
    provisioned.secret
  );
  assert.equal(overQuotaRes.status, 200);
  const overJson = (await overQuotaRes.json()) as any;
  assert.equal(overJson.result.isError, true);
  assert.match(overJson.result.content[0].text, /Monthly quota/i);
});

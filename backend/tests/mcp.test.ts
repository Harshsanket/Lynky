import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-mcp-unit";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.EXPIRATION_DAYS = "30";
process.env.API_KEY_MONTHLY_LIMIT = "100";

const {
  DEFAULT_PROTOCOL_VERSION,
  MCP_TOOLS,
  handleMcpMessage,
  parseMcpRequest,
} = await import("../service/mcp.service.js");

const fakeKeyId = new mongoose.Types.ObjectId();

test("parseMcpRequest accepts valid single JSON-RPC 2.0 calls", () => {
  const parsed = parseMcpRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });

  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.request.method, "tools/list");
    assert.equal(parsed.request.id, 1);
  }
});

test("parseMcpRequest rejects JSON-RPC batch arrays and malformed payloads", () => {
  for (const invalid of [
    [{ jsonrpc: "2.0", id: 1, method: "ping" }],
    null,
    "hello",
    { jsonrpc: "1.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 1, method: "" },
    { jsonrpc: "2.0", id: null, method: "tools/call" },
    { jsonrpc: "2.0", id: {}, method: "tools/call" },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: ["bad"] },
  ]) {
    const parsed = parseMcpRequest(invalid);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.status, 400);
    }
  }
});

test("handleMcpMessage handles initialize, ping, tools/list, and notifications", async () => {
  const initRes = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: "init-1",
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    },
    fakeKeyId
  );
  assert.equal(initRes.kind, "json");
  if (initRes.kind === "json") {
    assert.equal(initRes.status, 200);
    assert.equal((initRes.body.result as any).protocolVersion, "2025-03-26");
    assert.equal((initRes.body.result as any).serverInfo.name, "lynky");
  }

  const notifRes = await handleMcpMessage(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    fakeKeyId
  );
  assert.equal(notifRes.kind, "accepted");

  const pingRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "ping" },
    fakeKeyId
  );
  assert.equal(pingRes.kind, "json");

  const listRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    fakeKeyId
  );
  assert.equal(listRes.kind, "json");
  if (listRes.kind === "json") {
    const tools = (listRes.body.result as any).tools;
    assert.equal(tools.length, MCP_TOOLS.length);
    assert.equal(tools[0].annotations.idempotentHint, false);
    assert.equal(tools[1].annotations.readOnlyHint, true);
    assert.equal(tools[1].annotations.idempotentHint, true);
    assert.deepEqual(
      tools.map((t: any) => t.name),
      ["shorten_url", "get_api_usage"]
    );
  }
});

test("initialize negotiates supported revisions and offers the newest supported fallback", async () => {
  for (const [requested, expected] of [
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2024-11-05", "2024-11-05"],
    ["1900-01-01", DEFAULT_PROTOCOL_VERSION],
  ]) {
    const outcome = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: requested } },
      fakeKeyId
    );
    assert.equal(outcome.kind, "json");
    assert.equal((outcome.body.result as { protocolVersion: string }).protocolVersion, expected);
  }
});

test("handleMcpMessage returns HTTP 200 JSON-RPC errors for unknown methods/tools and invalid args", async () => {
  const unknownMethod = await handleMcpMessage(
    { jsonrpc: "2.0", id: 10, method: "resources/list" },
    fakeKeyId
  );
  assert.equal(unknownMethod.kind, "json");
  if (unknownMethod.kind === "json") {
    assert.equal(unknownMethod.status, 200);
    assert.equal((unknownMethod.body.error as any).code, -32601);
  }

  const unknownTool = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "clean_url", arguments: { url: "https://example.com" } },
    },
    fakeKeyId
  );
  assert.equal(unknownTool.kind, "json");
  if (unknownTool.kind === "json") {
    assert.equal(unknownTool.status, 200);
    assert.equal((unknownTool.body.error as any).code, -32602);
  }

  const badArgs = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "shorten_url", arguments: ["https://example.com"] },
    },
    fakeKeyId
  );
  assert.equal(badArgs.kind, "json");
  if (badArgs.kind === "json") {
    assert.equal(badArgs.status, 200);
    assert.equal((badArgs.body.error as any).code, -32602);
  }

  for (const name of ["shorten_url", "get_api_usage"]) {
    const extraArgs = await handleMcpMessage({
      jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name, arguments: { url: "https://example.com", unexpected: true } },
    }, fakeKeyId);
    assert.equal(extraArgs.kind, "json");
    assert.equal((extraArgs.body.error as { code: number }).code, -32602);
  }

  const missingUrl = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "shorten_url", arguments: {} },
    },
    fakeKeyId
  );
  assert.equal(missingUrl.kind, "json");
  if (missingUrl.kind === "json") {
    assert.equal(missingUrl.status, 200);
    assert.equal((missingUrl.body.error as any).code, -32602);
  }
});

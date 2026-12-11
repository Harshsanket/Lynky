import type { Request, Response } from "express";
import {
  handleMcpMessage,
  parseMcpRequest,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "../service/mcp.service.js";
import { markRequestMetric, setMetricErrorCode } from "../service/metrics.service.js";

/**
 * Stateless Streamable HTTP MCP handler (`POST /api/v1/mcp`).
 */
export const mcpPostController = async (req: Request, res: Response) => {
  const parsed = parseMcpRequest(req.body);

  if (!parsed.ok) {
    return res.status(parsed.status).json(parsed.body);
  }

  const protocolVersion = req.get("MCP-Protocol-Version");
  if (
    parsed.request.method !== "initialize" &&
    protocolVersion !== undefined &&
    !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)
  ) {
    return res.status(400).json({
      jsonrpc: "2.0",
      id: parsed.request.id ?? null,
      error: { code: -32600, message: "Unsupported MCP-Protocol-Version header." },
    });
  }

  const apiKeyId = req.apiKey?.id;

  if (!apiKeyId) {
    return res.status(401).json({
      success: false,
      message: "Missing API secret.",
    });
  }

  const outcome = await handleMcpMessage(parsed.request, apiKeyId);

  if (outcome.kind === "accepted") {
    return res.status(202).end();
  }

  if (outcome.shortCodeExhausted) {
    markRequestMetric(res, "shortCodeExhausted");
    setMetricErrorCode(
      res,
      "short_code_exhausted",
      "Unable to generate a short code right now. Please try again."
    );
  }

  if (outcome.linkCreated !== undefined) {
    markRequestMetric(res, "linksGenerated");
    if (outcome.linkCreated) markRequestMetric(res, "linksCreated");
  }

  return res.status(outcome.status).json(outcome.body);
};

/**
 * Stateless MCP endpoint rejects persistent SSE GET / DELETE requests cleanly.
 */
export const mcpMethodNotAllowedController = (_req: Request, res: Response) => {
  res.setHeader("Allow", "POST");
  return res.status(405).json({
    success: false,
    message: "Method not allowed. Use POST /api/v1/mcp for stateless MCP requests.",
  });
};

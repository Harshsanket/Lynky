import type mongoose from "mongoose";
import { ApiKeyError, getApiKeyUsageById } from "./api-key.service.js";
import { shortenUrlForApiKey } from "./external-shorten.service.js";
import { ShortCodeExhaustedError } from "./url.service.js";
import { createStageTimings } from "./stage-timing.service.js";
import { recordTempCreateMetric } from "./temp-metrics.service.js";
import { getPublicErrorMessage, PublicError } from "./public-error.service.js";
import { logError } from "./logger.js";

export const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const LEGACY_STREAMABLE_VERSION = "2025-03-26";

export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  DEFAULT_PROTOCOL_VERSION,
  "2025-06-18",
  LEGACY_STREAMABLE_VERSION,
  "2024-11-05",
];

export const MCP_TOOLS = [
  {
    name: "shorten_url",
    description:
      "Clean and shorten a public HTTP(S) URL. Each successful call uses one monthly slot, including reuse of an existing link. Repeating a call can extend the link's expiry.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The HTTP or HTTPS URL to clean and shorten.",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "get_api_usage",
    description:
      "Check the key's UTC monthly quota, current usage and 12-month total without spending a shortening slot. Use this to verify setup.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export type McpDispatchOutcome =
  | { kind: "accepted" }
  | {
      kind: "json";
      status: number;
      body: Record<string, unknown>;
      shortCodeExhausted?: boolean;
      linkCreated?: boolean;
    };

const rpcResult = (id: JsonRpcId, result: unknown) => ({
  jsonrpc: "2.0",
  id,
  result,
});

const rpcError = (
  id: JsonRpcId | null,
  code: number,
  message: string
) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

const toolTextResult = (
  id: JsonRpcId,
  payload: unknown,
  isError = false
) => ({
  kind: "json" as const,
  status: 200,
  body: rpcResult(id, {
    content: [
      {
        type: "text",
        text:
          typeof payload === "string"
            ? payload
            : JSON.stringify(payload, null, 2),
      },
    ],
    ...(typeof payload === "object" && payload !== null && !isError
      ? { structuredContent: payload }
      : {}),
    ...(isError ? { isError: true } : {}),
  }),
});

/**
 * Validate raw JSON body as a single JSON-RPC 2.0 message (batches are
 * rejected so clients cannot pack multiple link creations into one HTTP
 * rate-limit increment).
 */
export const parseMcpRequest = (
  raw: unknown
):
  | { ok: true; request: JsonRpcRequest }
  | { ok: false; status: number; body: Record<string, unknown> } => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      status: 400,
      body: rpcError(null, -32600, "Invalid Request"),
    };
  }

  const candidate = raw as Record<string, unknown>;
  const id = candidate.id;
  if (id !== undefined && typeof id !== "string" &&
      !(typeof id === "number" && Number.isInteger(id))) {
    return { ok: false, status: 400, body: rpcError(null, -32600, "Invalid request ID") };
  }

  if (
    candidate.jsonrpc !== "2.0" ||
    typeof candidate.method !== "string" ||
    !candidate.method.trim()
  ) {
    return {
      ok: false,
      status: 400,
      body: rpcError(id ?? null, -32600, "Invalid Request"),
    };
  }

  if (
    candidate.params !== undefined &&
    (typeof candidate.params !== "object" ||
      candidate.params === null ||
      Array.isArray(candidate.params))
  ) {
    return {
      ok: false,
      status: 400,
      body: rpcError(id ?? null, -32602, "Invalid params"),
    };
  }

  return {
    ok: true,
    request: {
      jsonrpc: "2.0",
      ...(id !== undefined ? { id } : {}),
      method: candidate.method,
      ...(candidate.params !== undefined
        ? { params: candidate.params as Record<string, unknown> }
        : {}),
    },
  };
};

/**
 * Dispatch a validated single MCP JSON-RPC 2.0 request for an authenticated
 * API token. Stateless per HTTP request (compatible with Vercel serverless).
 */
export const handleMcpMessage = async (
  reqMsg: JsonRpcRequest,
  apiKeyId: mongoose.Types.ObjectId
): Promise<McpDispatchOutcome> => {
  // Notifications omit `id` per JSON-RPC 2.0 / Streamable HTTP spec -> 202.
  if (reqMsg.id === undefined) {
    return { kind: "accepted" };
  }

  const id = reqMsg.id;

  switch (reqMsg.method) {
    case "initialize": {
      const requested =
        typeof reqMsg.params?.protocolVersion === "string"
          ? reqMsg.params.protocolVersion
          : LEGACY_STREAMABLE_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;

      return {
        kind: "json",
        status: 200,
        body: rpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          serverInfo: {
            name: "lynky",
            version: "1.0.0",
          },
        }),
      };
    }

    case "ping": {
      return {
        kind: "json",
        status: 200,
        body: rpcResult(id, {}),
      };
    }

    case "tools/list": {
      return {
        kind: "json",
        status: 200,
        body: rpcResult(id, { tools: MCP_TOOLS }),
      };
    }

    case "tools/call": {
      const toolName = reqMsg.params?.name;
      const rawArgs = reqMsg.params?.arguments;
      if (
        rawArgs !== undefined &&
        (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
      ) {
        return {
          kind: "json",
          status: 200,
          body: rpcError(id, -32602, "Invalid tool arguments"),
        };
      }
      const args = (rawArgs as Record<string, unknown> | undefined) ?? {};

      // Reject arguments outside the published schema before reserving quota.
      if ((toolName === "get_api_usage" && Object.keys(args).length > 0) ||
          (toolName === "shorten_url" && Object.keys(args).some((key) => key !== "url"))) {
        return {
          kind: "json",
          status: 200,
          body: rpcError(id, -32602, toolName === "get_api_usage"
            ? "get_api_usage takes no arguments."
            : "shorten_url accepts only the url argument."),
        };
      }

      if (toolName === "get_api_usage") {
        try {
          const usage = await getApiKeyUsageById(apiKeyId);
          return toolTextResult(id, usage, false);
        } catch (error) {
          if (error instanceof ApiKeyError || error instanceof PublicError) {
            return toolTextResult(id, error.message, true);
          }

          logError("request_error", error, {
            errorCode: "request_error",
            operation: "mcp:get_api_usage",
          });
          return toolTextResult(id, "Unable to read usage stats", true);
        }
      }

      if (toolName === "shorten_url") {
        const startedAt = performance.now();
        const timings = createStageTimings();
        const url = args.url;

        if (typeof url !== "string" || !url.trim()) {
          recordTempCreateMetric({
            source: "api",
            status: 400,
            outcome: "validation_error",
            totalMs: performance.now() - startedAt,
            timings,
          });
          return {
            kind: "json",
            status: 200,
            body: rpcError(id, -32602, "URL is required"),
          };
        }

        try {
          const created = await shortenUrlForApiKey(
            url,
            apiKeyId,
            timings,
            "mcp:shorten_url"
          );

          recordTempCreateMetric({
            source: "api",
            status: 201,
            outcome: created.created ? "created" : "adopted",
            totalMs: performance.now() - startedAt,
            timings,
          });

          return {
            ...toolTextResult(id, {
              shortUrl: created.shortUrl,
              cleanedUrl: created.originalUrl,
              expiresAt: created.expiresAt.toISOString(),
              created: created.created,
            }),
            linkCreated: created.created,
          };
        } catch (error) {
          if (error instanceof ApiKeyError && error.statusCode === 429) {
            recordTempCreateMetric({
              source: "api",
              status: 429,
              outcome: "api_quota",
              totalMs: performance.now() - startedAt,
              timings,
            });
            return toolTextResult(id, error.message, true);
          }

          if (error instanceof ShortCodeExhaustedError) {
            recordTempCreateMetric({
              source: "api",
              status: 503,
              outcome: "error",
              totalMs: performance.now() - startedAt,
              timings,
            });
            const outcome = toolTextResult(
              id,
              "Unable to generate a short code right now. Please try again.",
              true
            );
            return { ...outcome, shortCodeExhausted: true };
          }

          const isPublic = error instanceof PublicError || error instanceof ApiKeyError;
          const message = getPublicErrorMessage(error, "Unable to shorten URL");

          if (!isPublic) {
            logError("request_error", error, {
              errorCode: "request_error",
              operation: "mcp:shorten_url",
            });
          }

          recordTempCreateMetric({
            source: "api",
            status: isPublic ? 400 : 500,
            outcome: isPublic ? "validation_error" : "error",
            totalMs: performance.now() - startedAt,
            timings,
          });

          return toolTextResult(id, message, true);
        }
      }

      return {
        kind: "json",
        status: 200,
        body: rpcError(id, -32602, `Unknown tool: ${String(toolName ?? "")}`),
      };
    }

    default: {
      return {
        kind: "json",
        status: 200,
        body: rpcError(id, -32601, `Method not found: ${reqMsg.method}`),
      };
    }
  }
};

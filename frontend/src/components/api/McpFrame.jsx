/**
 * McpFrame — copyable MCP client configuration card for `POST /api/v1/mcp`.
 */

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { mono } from "../../lib/theme";
import { MCP_ENDPOINT_URL } from "../../lib/config";

export default function McpFrame() {
  const [copyStatus, setCopyStatus] = useState("");
  const copied = copyStatus === "copied";

  const configJson = JSON.stringify(
    {
      mcpServers: {
        lynky: {
          type: "http",
          url: MCP_ENDPOINT_URL,
          headers: {
            Authorization: "Bearer <your-api-secret>",
          },
        },
      },
    },
    null,
    2
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(configJson);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };

  return (
    <div
      className="overflow-hidden border"
      style={{
        borderColor: "var(--color-border)",
        backgroundColor: "var(--color-bg-alt)",
      }}
    >
      <div
        className="flex items-center justify-between gap-4 border-b px-5 py-3"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div className="flex items-center gap-3">
          <span
            className="text-[9px] uppercase tracking-[0.16em]"
            style={{ ...mono, color: "var(--color-clean)" }}
          >
            MCP HTTP
          </span>

          <span
            className="text-[10px]"
            style={{ ...mono, color: "var(--color-ink)" }}
          >
            /api/v1/mcp
          </span>
        </div>

        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em]"
          style={{
            ...mono,
            color: copied ? "var(--color-clean)" : "var(--color-ink-soft)",
          }}
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5" />
              <span>copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>Copy configuration</span>
            </>
          )}
        </button>
      </div>
      <p role="status" className={copyStatus === "failed" ? "px-5 py-2 text-sm text-(--color-dirty)" : "sr-only"}>
        {copied ? "Configuration copied." : copyStatus === "failed" ? "Could not copy the configuration." : ""}
      </p>

      <div className="grid sm:grid-cols-[92px_1fr]">
        <div
          className="border-b px-5 py-4 sm:border-b-0 sm:border-r"
          style={{ borderColor: "var(--color-border)" }}
        >
          <span
            className="text-[9px] uppercase tracking-[0.13em]"
            style={{ ...mono, color: "var(--color-ink-soft)" }}
          >
            client config
          </span>
        </div>

        <pre
          className="overflow-x-auto px-5 py-5 text-xs leading-[1.8]"
          style={{ ...mono, color: "var(--color-ink)" }}
        >
          {configJson}
        </pre>
      </div>

      <div
        className="grid border-t sm:grid-cols-[92px_1fr]"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div
          className="border-b px-5 py-4 sm:border-b-0 sm:border-r"
          style={{ borderColor: "var(--color-border)" }}
        >
          <span
            className="text-[9px] uppercase tracking-[0.13em]"
            style={{ ...mono, color: "var(--color-clean)" }}
          >
            tools
          </span>
        </div>

        <pre
          className="overflow-x-auto px-5 py-5 text-xs leading-[1.8]"
          style={{ ...mono, color: "var(--color-clean)" }}
        >
{`shorten_url   { "url": "https://…" }  ->  { shortUrl, cleanedUrl, expiresAt, created }
get_api_usage {}                      ->  { month, currentUsage, monthlyLimit, totalUsage12m }`}
        </pre>
      </div>
    </div>
  );
}

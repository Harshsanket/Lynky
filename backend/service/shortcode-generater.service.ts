export const BASE62_ALPHABET =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * Reserved single-segment routes owned by the frontend/API shell. Short-code
 * generation skips these so a code can never shadow a site page.
 */
export const RESERVED_SHORT_CODES = new Set([
  "blog",
  "about",
  "api",
  "mcp",
  "iphone-shortcut",
  "sysadmin",
  "health",
  "ready",
  "ping",
  "stats",
  "status",
  "temp-metrics",
  "not-found",
]);

export const isReservedShortCode = (code: string): boolean =>
  RESERVED_SHORT_CODES.has(code.toLowerCase());

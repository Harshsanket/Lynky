/**
 * Public configuration exposed to the UI.
 *
 * These are build-time Vite values. Only expose what the frontend needs to
 * construct a valid request; backend policy (quota, expiry, code lengths)
 * remains authoritative and is displayed from API responses instead.
 */

const env = import.meta.env ?? {};

const stripTrailingSlash = (value) => value.replace(/\/$/, '');

export const SITE_URL = stripTrailingSlash(
  env.VITE_SITE_URL ||
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'http://localhost:5173'),
);

export const MCP_SETUP_URL = new URL(
  env.VITE_MCP_SETUP_URL?.trim() || '/mcp.json',
  SITE_URL,
).href;

export const MCP_ENDPOINT_URL = new URL('/api/v1/mcp', SITE_URL).href;

export const SHORT_URL = stripTrailingSlash(
  env.VITE_SHORT_URL || SITE_URL,
);

export const API_BASE_URL = stripTrailingSlash(
  new URL(env.VITE_API_URL || '/api/v1', SITE_URL).href,
);

export const HOME_TURNSTILE_ENABLED = env.VITE_TURNSTILE_HOME_ENABLED?.trim() === 'true';
export const SYSADMIN_TURNSTILE_ENABLED = env.VITE_TURNSTILE_SYSADMIN_ENABLED?.trim() === 'true';
export const TURNSTILE_SITE_KEY = env.VITE_TURNSTILE_SITE_KEY?.trim();

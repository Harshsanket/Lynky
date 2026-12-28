/**
 * Sysadmin API client. Admin routes live at the backend root (`/sysadmin/api`),
 * not under the public `/api/v1` prefix, and use a Mongo session cookie.
 */

import { apiAt } from "./client.api";

const API_URL = import.meta.env.VITE_API_URL || "";
const API_ROOT = import.meta.env.PROD ? "" : API_URL.replace(/\/api\/v1\/?$/, "");
const adminRequest = apiAt(`${API_ROOT}/sysadmin/api`);
const request = (path, options = {}) =>
  adminRequest(path, { credentials: "include", ...options });

export const getAdminSession = () => request("/session");

const adminPost = (path, data = {}, headers) => request(path, {
  method: "POST", body: JSON.stringify(data), ...(headers ? { headers } : {}),
});

export const getSysadminAuthStatus = () => request("/auth/status");
export const startSysadminSetup = (token) => adminPost("/auth/setup", { token });
export const startSysadminRecovery = (code, turnstileToken) => adminPost("/auth/recovery", { code, turnstileToken });
export const getPasskeyOptions = (flow) => adminPost(`/auth/${flow}/options`);
export const verifyPasskey = (flow, challengeId, credential) => adminPost(`/auth/${flow}/verify`, { challengeId, credential });
export const markAdminActivity = (csrfToken) => adminPost("/session/activity", {}, { "X-CSRF-Token": csrfToken });

export const adminLogout = (csrfToken) =>
  request("/logout", {
    method: "POST",
    headers: { "X-CSRF-Token": csrfToken },
  });

export const getAdminErrors = (signal) => request("/errors?limit=100", { signal });
export const getAdminMetrics = (signal) => request("/metrics", { signal });
export const getAdminDashboard = (signal) => request("/dashboard", { signal });

export const refreshAdminMetrics = (csrfToken, signal) => request("/metrics/refresh", {
  method: "POST",
  headers: { "X-CSRF-Token": csrfToken },
  signal,
  timeoutMs: 30_000,
});

export const getAdminProviderUsage = (csrfToken, signal) => request("/metrics/providers", {
  method: "POST",
  headers: { "X-CSRF-Token": csrfToken },
  signal,
});

export const getAdminMonthlyMetrics = (month, signal) =>
  request(`/metrics/monthly?month=${encodeURIComponent(month)}`, { signal });

export const getAdminApiKeys = () => request("/api-keys");

export const createApiKey = (csrfToken, label) =>
  request("/api-keys", {
    method: "POST",
    headers: { "X-CSRF-Token": csrfToken },
    body: JSON.stringify({ label }),
  });

export const resetApiKeyUsage = (csrfToken, id) =>
  request(`/api-keys/${id}/reset-usage`, {
    method: "POST",
    headers: { "X-CSRF-Token": csrfToken },
  });

export const setApiKeyStatus = (csrfToken, id, status) =>
  request(`/api-keys/${id}/${status === "disabled" ? "disable" : "enable"}`, {
    method: "POST",
    headers: { "X-CSRF-Token": csrfToken },
  });

export const deleteApiKey = (csrfToken, id) =>
  request(`/api-keys/${id}`, {
    method: "DELETE",
    headers: { "X-CSRF-Token": csrfToken },
  });

export const disableLink = (csrfToken, code) =>
  adminPost("/links/disable", { code }, { "X-CSRF-Token": csrfToken });

/**
 * Usage API — read an API key's monthly usage (authenticated).
 */

import { api } from "./client.api";

export const getApiKeyUsage = async (secretKey, signal) => {
  return api("/api/stats/usage", {
    signal,
    headers: {
      Authorization: `Bearer ${secretKey}`,
    },
  });
};

/**
 * URL API — shorten a URL (public endpoint used by the home page).
 */

import { api } from "./client.api";

export const createShortUrl = async (url, turnstileToken) => {
  return api("/urls", {
    method: "POST",
    body: JSON.stringify({
      url,
      ...(turnstileToken ? { turnstileToken } : {}),
    }),
  });
};
/**
 * Shared fetch wrapper + error type for the Lynky backend API.
 *
 * Every `api/` module builds on this so error handling and JSON parsing are
 * consistent across the app.
 */

const API_URL = import.meta.env?.VITE_API_URL;
const REQUEST_TIMEOUT_MS = 15_000;

/** Error raised for non-2xx responses, carrying status and response body. */
export class ApiError extends Error {
  constructor(status, data, retryAfter = null) {
    super(data?.message || `API error: ${status}`);
    this.status = status;
    this.data = data;
    this.retryAfter = retryAfter;
  }
}

/**
 * Perform an API request against `VITE_API_URL`.
 *
 * Sets `Content-Type: application/json` only when a body is present (GETs with
 * no body should stay simple requests), applies a timeout, and resolves with
 * the parsed JSON body. Throws an `ApiError` when the response is not OK.
 */
const request = async (baseUrl, endpoint, options = {}) => {
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...fetchOptions } = options;
  const controller = new AbortController();
  let timedOut = false;

  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const abortFromCaller = () => controller.abort();

  if (options.signal?.aborted) {
    controller.abort();
  } else {
    options.signal?.addEventListener("abort", abortFromCaller, {
      once: true,
    });
  }

  const headers = new Headers(options.headers);

  if (
    options.body !== undefined &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });

    let data;

    try {
      const body = await response.text();
      if (body) data = JSON.parse(body);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (response.ok) throw error;
    }

    if (!response.ok) {
      if (
        response.status >= 500 &&
        typeof window !== "undefined"
      ) {
        window.dispatchEvent(new CustomEvent("lynky:api-error"));
      }

      throw new ApiError(response.status, data, response.headers.get("Retry-After"));
    }

    return data;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(
        timedOut
          ? "Request timed out. Please try again."
          : "Request cancelled.",
        { cause: error },
      );
    }

    if (typeof window !== "undefined" && !(error instanceof ApiError)) {
      window.dispatchEvent(new CustomEvent("lynky:api-error"));
    }

    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
};

/**
 * Public API client rooted at `VITE_API_URL`.
 */
export const api = (endpoint, options = {}) => {
  if (!API_URL) {
    throw new Error(
      "VITE_API_URL is not configured. Set it to the backend API base URL.",
    );
  }

  return request(API_URL, endpoint, options);
};

/**
 * Build a client for another same-origin or absolute root (for example the
 * sysadmin API). An empty base URL deliberately means same-origin.
 */
export const apiAt = (baseUrl) => (endpoint, options = {}) =>
  request(baseUrl, endpoint, options);

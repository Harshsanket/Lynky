import type { Request, Response } from "express";
import { env } from "../src/config/env.js";
import { decryptUrl } from "../service/encryption.service.js";
import { logError, logWarn } from "../service/logger.js";
import { assertNotOwnLink } from "../service/own-link.service.js";
import { PublicError } from "../service/public-error.service.js";
import { validateUrl } from "../service/url-validator.service.js";
import {
  getCachedLink,
  invalidateLinkCache,
  parseCachedLink,
  recordVisitWindow,
  setCachedLink,
  type CachedLink,
} from "../service/link-cache.service.js";
import {
  isNegativelyCached,
  markNegative,
} from "../service/negative-cache.service.js";
import { recordClick } from "../service/click-accounting.service.js";
import { RedirectLookupUnavailable, resolveColdLink } from "../service/redirect-lookup.service.js";
import { hashCode } from "../service/code-hash.service.js";
import { hasRedisHeadroom, isMetricsPaused } from "../service/redis-quota.service.js";
import {
  cacheRepeatedMissingRedirect,
  cacheResolvedRedirect,
  getRedirectCacheEntry,
  invalidateRedirectEntry,
  rememberMissingRedirect,
  type RedirectCacheResult,
} from "../service/redirect-cache.service.js";
import {
  sendShortLinkGone,
  sendShortLinkNotFound,
  sendSuccessfulRedirect,
} from "../service/redirect-response.service.js";
import {
  markRequestMetric,
  setMetricErrorCode,
} from "../service/metrics.service.js";
import { runInBackground } from "../src/utils/background.js";
import { recordTempRedirectMetric } from "../service/temp-metrics.service.js";

const validateStoredDestination = (originalUrl: string): void => {
  // Blocklists are deliberately skipped at redirect time: a list update must
  // not break links that were valid when created.
  assertNotOwnLink(
    validateUrl(originalUrl, {
      enforceMaxLength: false,
      checkBlocklists: false,
    })
  );
};

const sendServerError = (res: Response, message: string): Response => {
  return res.status(500).json({
    success: false,
    message,
  });
};

const captureClick = (res: Response, code: string, success: boolean): void => {
  if (res.locals.metricsSuppressed || isMetricsPaused()) return;

  if (env.METRICS_MODE === "stream" && env.CLICK_STORAGE_MODE === "hybrid") {
    res.locals.redirectClick = { codeHash: hashCode(code), success };
    return;
  }

  runInBackground(() => recordClick(code, success), {
    event: "redirect_background_failed",
    maxAttempts: 1,
  });
};

const cacheColdSuccess = (tier: RedirectCacheResult["tier"], code: string, link: CachedLink): void => {
  if (env.REDIRECT_CACHE_MODE !== "legacy") {
    runInBackground(() => cacheResolvedRedirect(tier, code, link), {
      event: "redirect_cache_write_failed", maxAttempts: 1,
    });
  } else if (tier === "redis" && hasRedisHeadroom()) {
    runInBackground(async () => {
      if (await recordVisitWindow(code) >= env.HOT_VISIT_THRESHOLD) await setCachedLink(code, link);
    }, { event: "redirect_cache_write_failed", maxAttempts: 1 });
  }
};

const readLegacyRedirectCache = async (res: Response, code: string): Promise<RedirectCacheResult> => {
  const preflight = res.locals.redirectCacheRaw as string | null | undefined;
  const link = preflight === undefined ? await getCachedLink(code) : parseCachedLink(preflight);
  if (preflight && !link) await invalidateLinkCache(code);
  return { tier: "redis", link, missing: !link && isNegativelyCached(code) };
};

export const redirectToOriginalUrl = async (
  req: Request<{ code: string }>,
  res: Response
) => {
  const { code } = req.params;
  const totalStart = performance.now();
  let cacheLookupMs = 0;
  let mongoLookupMs = 0;
  let decryptValidateMs = 0;

  try {
    const cacheStart = performance.now();
    const degraded = res.locals.redisDegraded === true;
    const { tier, link: cached, missing } =
      env.REDIRECT_CACHE_MODE === "legacy" && !degraded
        ? await readLegacyRedirectCache(res, code)
        : await getRedirectCacheEntry(code);
    cacheLookupMs = performance.now() - cacheStart;

    if (cached) {
      markRequestMetric(res, "cacheHit");
      if (tier === "redis") {
        markRequestMetric(res, "redisHit");
        markRequestMetric(res, "redisCalls");
      }

      try {
        const dvStart = performance.now();
        const originalUrl = decryptUrl(cached.originalUrl);

        validateStoredDestination(originalUrl);
        decryptValidateMs = performance.now() - dvStart;

        markRequestMetric(res, "redirects");
        captureClick(res, code, true);
        sendSuccessfulRedirect(res, originalUrl);
        recordTempRedirectMetric({
          status: 200,
          outcome: "hot_cache",
          cacheLookupMs,
          mongoLookupMs: 0,
          decryptValidateMs,
          totalLookupMs: performance.now() - totalStart,
        });
        return;
      } catch (error) {
        // A corrupt/stale cache entry must not turn into a broken redirect;
        // drop it and retry through MongoDB.
        await invalidateRedirectEntry(tier, code);

        logWarn("link_cache_entry_rejected", {
          operation: "redirectToOriginalUrl",
          kind:
            error instanceof PublicError ? "policy" : "corruption",
        });
      }
    } else {
      markRequestMetric(res, "cacheMiss");
      if (tier === "redis") {
        markRequestMetric(res, "redisMiss");
        markRequestMetric(res, "redisCalls");
      }
    }

    if (missing) {
      if (tier === "runtime" && isNegativelyCached(code)) {
        runInBackground(() => cacheRepeatedMissingRedirect(code), {
          event: "redirect_negative_cache_write_failed", maxAttempts: 1,
        });
      }
      captureClick(res, code, false);
      sendShortLinkNotFound(res);
      recordTempRedirectMetric({
        status: 404,
        outcome: "negative_cache",
        cacheLookupMs,
        mongoLookupMs: 0,
        decryptValidateMs: 0,
        totalLookupMs: performance.now() - totalStart,
      });
      return;
    }

    let link;

    try {
      const mongoStart = performance.now();
      const fallback = degraded || tier === "mongo" || (tier === "redis" && env.REDIRECT_CACHE_MODE !== "legacy");
      link = await resolveColdLink(code, fallback);
      mongoLookupMs = performance.now() - mongoStart;
      markRequestMetric(res, "mongoCalls");
    } catch (error) {
      res.locals.metricsSuppressed = true;
      setMetricErrorCode(
        res,
        "database_unavailable",
        "Database is unavailable, please try again later"
      );
      if (!(error instanceof RedirectLookupUnavailable)) logError("request_error", error, {
        errorCode: "database_unavailable",
        operation: "redirectToOriginalUrl",
      });

      res.setHeader("Retry-After", "5");
      res.status(503).json({
        success: false,
        message: "Database is unavailable, please try again later",
      });
      recordTempRedirectMetric({
        status: 503,
        outcome: "error",
        cacheLookupMs,
        mongoLookupMs,
        decryptValidateMs: 0,
        totalLookupMs: performance.now() - totalStart,
      });
      return;
    }

    if (!link) {
      if (env.REDIRECT_CACHE_MODE === "legacy") markNegative(code);
      else rememberMissingRedirect(code);
      captureClick(res, code, false);
      sendShortLinkNotFound(res);
      recordTempRedirectMetric({
        status: 404,
        outcome: "not_found",
        cacheLookupMs,
        mongoLookupMs,
        decryptValidateMs: 0,
        totalLookupMs: performance.now() - totalStart,
      });
      return;
    }

    let originalUrl: string;
    const dvStart = performance.now();

    try {
      originalUrl = decryptUrl(link.originalUrl);
    } catch (error) {
      setMetricErrorCode(
        res,
        "redirect_decrypt_error",
        "Unable to resolve destination"
      );
      logError("request_error", error, {
        errorCode: "redirect_decrypt_error",
        operation: "redirectToOriginalUrl",
        kind: "corruption",
      });

      captureClick(res, code, false);
      sendServerError(res, "Unable to resolve destination");
      recordTempRedirectMetric({
        status: 500,
        outcome: "error",
        cacheLookupMs,
        mongoLookupMs,
        decryptValidateMs: performance.now() - dvStart,
        totalLookupMs: performance.now() - totalStart,
      });
      return;
    }

    try {
      validateStoredDestination(originalUrl);
    } catch (error) {
      const policyFailure = error instanceof PublicError;

      if (env.REDIRECT_CACHE_MODE === "legacy") markNegative(code);
      captureClick(res, code, false);

      if (policyFailure) {
        logWarn("redirect_destination_rejected", {
          operation: "redirectToOriginalUrl",
          kind: "policy",
        });
      } else {
        setMetricErrorCode(
          res,
          "redirect_corruption",
          "Unable to resolve destination"
        );
        logError("request_error", error, {
          errorCode: "redirect_corruption",
          operation: "redirectToOriginalUrl",
          kind: "corruption",
        });
      }

      if (policyFailure) {
        sendShortLinkGone(res);
        recordTempRedirectMetric({
          status: 410,
          outcome: "gone",
          cacheLookupMs,
          mongoLookupMs,
          decryptValidateMs: performance.now() - dvStart,
          totalLookupMs: performance.now() - totalStart,
        });
      } else {
        sendServerError(res, "Unable to resolve destination");
        recordTempRedirectMetric({
          status: 500,
          outcome: "error",
          cacheLookupMs,
          mongoLookupMs,
          decryptValidateMs: performance.now() - dvStart,
          totalLookupMs: performance.now() - totalStart,
        });
      }

      return;
    }

    decryptValidateMs = performance.now() - dvStart;
    markRequestMetric(res, "redirects");
    captureClick(res, code, true);
    sendSuccessfulRedirect(res, originalUrl);
    recordTempRedirectMetric({
      status: 200,
      outcome: "cold_mongo",
      cacheLookupMs,
      mongoLookupMs,
      decryptValidateMs,
      totalLookupMs: performance.now() - totalStart,
    });
    cacheColdSuccess(tier, code, link);
  } catch (error) {
    setMetricErrorCode(res, "request_error", "Unable to redirect");
    logError("request_error", error, {
      errorCode: "request_error",
      operation: "redirectToOriginalUrl",
    });

    captureClick(res, code, false);
    sendServerError(res, "Unable to redirect");
    recordTempRedirectMetric({
      status: 500,
      outcome: "error",
      cacheLookupMs,
      mongoLookupMs,
      decryptValidateMs,
      totalLookupMs: performance.now() - totalStart,
    });
  }
};

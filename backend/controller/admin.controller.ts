import type { Request, Response } from "express";
import { env } from "../src/config/env.js";
import {
  ADMIN_SESSION_COOKIE,
  AdminAuthError,
  clearSessionCookieOptions,
  csrfTokenMatches,
  endAdminSession,
  getAdminSessionFromRequest,
  withAdminMutation,
} from "../service/admin-auth.service.js";
import {
  getDashboardMetrics,
  listErrors,
  markRequestMetric,
  markRoutineAdminSuccess,
  setMetricErrorCode,
} from "../service/metrics.service.js";
import {
  ApiKeyError,
  deleteApiKey,
  listApiKeys,
  provisionApiKey,
  resetApiKeyUsage,
  setApiKeyStatus,
} from "../service/api-key.service.js";
import { getLatestTestReport } from "../service/test-report.service.js";
import { getMonthlyMetrics } from "../service/monthly-metrics.service.js";
import { getProviderUsage } from "../service/provider-usage.service.js";
import { runMetricsMaintenance } from "../service/metric-drain.service.js";
import { checkRedisHeadroom, hasRedisHeadroom } from "../service/redis-quota.service.js";
import { logError, logInfo, logWarn } from "../service/logger.js";
import { Link, linkCodeHashFilter } from "../models/link.models.js";
import { hashCode } from "../service/code-hash.service.js";
import { isValidCode } from "../service/shortcode-validator.service.js";
import { invalidateLinkCache } from "../service/link-cache.service.js";
import { invalidateRuntimeRedirectHash } from "../service/redirect-cache.service.js";

const noStore = (res: Response): void => {
  res.setHeader("Cache-Control", "no-store");
};

const sendAuthError = (res: Response, error: AdminAuthError): Response => {
  if (error.statusCode === 401) {
    markRequestMetric(res, "authFailures");
  }

  return res.status(error.statusCode).json({
    success: false,
    message: error.message,
  });
};

const requireSession = async (req: Request) => {
  const session = await getAdminSessionFromRequest(req);

  if (!session) {
    throw new AdminAuthError("Authentication required.", 401);
  }

  return session;
};

const requireCsrfSession = async (req: Request): Promise<void> => {
  const session = await requireSession(req);
  if (!csrfTokenMatches(req.get("x-csrf-token"), session.csrfToken)) {
    throw new AdminAuthError("Invalid request.", 403, "csrf_failed");
  }
};

const getSysadminMetrics = async () => ({
  ...await getDashboardMetrics(),
  hourlyRefresh: env.METRICS_MODE === "stream" && Boolean(env.QSTASH_METRICS),
});

const API_KEY_ID = /^[a-f0-9]{24}$/i;

const parseApiKeyId = (
  value: string | string[] | undefined
): string => {
  const id = Array.isArray(value) ? value[0] : value;

  if (!id || !API_KEY_ID.test(id)) {
    throw new ApiKeyError(
      "Invalid API key id.",
      400,
      "admin_api_key_invalid_id"
    );
  }

  return id;
};

const handleAdminApiKeyError = (
  res: Response,
  error: unknown
): Response => {
  if (error instanceof AdminAuthError) {
    return sendAuthError(res, error);
  }

  if (error instanceof ApiKeyError) {
    if (error.errorCode) {
      res.locals.errorCode = error.errorCode;
    } else if (error.statusCode === 404) {
      res.locals.errorCode = "admin_api_key_not_found";
    }

    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
    });
  }

  setMetricErrorCode(
    res,
    "admin_api_key_error",
    "API keys are unavailable."
  );
  logError("admin_api_key_error", error, {
    errorCode: "admin_api_key_error",
  });

  return res.status(503).json({
    success: false,
    message: "API keys are unavailable.",
  });
};

export const adminLogoutController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    await endAdminSession(req);

    res.clearCookie(
      ADMIN_SESSION_COOKIE,
      clearSessionCookieOptions()
    );

    return res.status(200).json({ success: true });
  } catch (error) {
    if (error instanceof AdminAuthError) {
      return sendAuthError(res, error);
    }

    setMetricErrorCode(res, "admin_logout_error", "Unable to sign out.");
    logError("admin_logout_error", error, {
      errorCode: "admin_logout_error",
    });

    return res.status(500).json({
      success: false,
      message: "Unable to sign out.",
    });
  }
};

export const adminSessionController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    const session = await getAdminSessionFromRequest(req);

    if (!session) {
      if (req.cookies?.[ADMIN_SESSION_COOKIE] === undefined) markRoutineAdminSuccess(res);
      else markRequestMetric(res, "authFailures");
      return res.status(200).json({
        success: true,
        data: { authenticated: false },
      });
    }

    markRoutineAdminSuccess(res);
    return res.status(200).json({
      success: true,
      data: session,
    });
  } catch (error) {
    setMetricErrorCode(
      res,
      "admin_session_error",
      "Admin session is unavailable."
    );
    logError("admin_session_error", error, {
      errorCode: "admin_session_error",
    });

    return res.status(503).json({
      success: false,
      message: "Admin session is unavailable.",
    });
  }
};

export const adminMetricsController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    await requireSession(req);
    const metrics = await getSysadminMetrics();
    markRoutineAdminSuccess(res);
    return res.status(200).json({
      success: true,
      data: metrics,
    });
  } catch (error) {
    if (error instanceof AdminAuthError) {
      return sendAuthError(res, error);
    }

    setMetricErrorCode(
      res,
      "admin_metrics_error",
      "Metrics are unavailable."
    );
    logError("admin_metrics_error", error, {
      errorCode: "admin_metrics_error",
    });

    return res.status(503).json({
      success: false,
      message: "Metrics are unavailable.",
    });
  }
};

export const adminDashboardController = async (req: Request, res: Response) => {
  noStore(res);
  try {
    await requireSession(req);
    const [metrics, keys] = await Promise.allSettled([getSysadminMetrics(), listApiKeys()]);
    if (metrics.status === "rejected") logError("admin_metrics_error", metrics.reason);
    if (keys.status === "rejected") logError("admin_api_key_error", keys.reason);
    if (metrics.status === "fulfilled" && keys.status === "fulfilled") markRoutineAdminSuccess(res);
    if (metrics.status === "rejected" && keys.status === "rejected") {
      setMetricErrorCode(res, "admin_dashboard_unavailable", "Dashboard is unavailable.");
      return res.status(503).json({ success: false, message: "Dashboard is unavailable." });
    }
    return res.json({
      success: true,
      data: {
        metrics: metrics.status === "fulfilled" ? metrics.value : null,
        keys: keys.status === "fulfilled" ? keys.value : null,
      },
    });
  } catch (error) {
    if (error instanceof AdminAuthError) return sendAuthError(res, error);
    setMetricErrorCode(res, "admin_dashboard_unavailable", "Dashboard is unavailable.");
    logError("admin_dashboard_unavailable", error);
    return res.status(503).json({ success: false, message: "Dashboard is unavailable." });
  }
};

export const adminMetricsRefreshController = async (req: Request, res: Response) => {
  noStore(res);
  try {
    await requireCsrfSession(req);
    if (env.METRICS_MODE !== "stream") {
      return res.status(409).json({ success: false, message: "Stream metrics are disabled." });
    }

    await checkRedisHeadroom().catch(() => {});
    const result = await runMetricsMaintenance({ streamOnly: true });
    if (result.deferred) {
      return res.status(409).json({
        success: false,
        message: hasRedisHeadroom()
          ? "A metrics refresh is already running. Try again shortly."
          : "Metrics refresh is paused while Redis is unavailable or low on quota.",
      });
    }

    return res.json({ success: true, data: { ...result, metrics: await getSysadminMetrics() } });
  } catch (error) {
    if (error instanceof AdminAuthError) return sendAuthError(res, error);
    setMetricErrorCode(res, "admin_metrics_refresh_error", "Unable to refresh metrics.");
    logError("admin_metrics_refresh_error", error, { errorCode: "admin_metrics_refresh_error" });
    return res.status(503).json({ success: false, message: "Unable to refresh metrics. Try again shortly." });
  }
};

export const adminMonthlyMetricsController = async (req: Request, res: Response) => {
  noStore(res);

  try {
    await requireSession(req);
    const month = req.query.month;
    const now = new Date();
    if (month !== undefined && (typeof month !== "string" ||
        !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) || month > now.toISOString().slice(0, 7))) {
      return res.status(400).json({ success: false, message: "Choose a current or past month in YYYY-MM format." });
    }

    const data = await getMonthlyMetrics(month, now);
    markRoutineAdminSuccess(res);
    return res.json({ success: true, data });
  } catch (error) {
    if (error instanceof AdminAuthError) {
      return sendAuthError(res, error);
    }
    setMetricErrorCode(res, "admin_monthly_metrics_error", "Monthly metrics are unavailable.");
    logError("admin_monthly_metrics_error", error, { errorCode: "admin_monthly_metrics_error" });
    return res.status(503).json({ success: false, message: "Monthly metrics are unavailable." });
  }
};

export const adminProviderUsageController = async (req: Request, res: Response) => {
  noStore(res);
  const controller = new AbortController();
  const abort = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", abort);

  try {
    await requireCsrfSession(req);
    if (controller.signal.aborted) return;
    const data = await getProviderUsage(controller.signal);
    if (!controller.signal.aborted) {
      markRoutineAdminSuccess(res);
      return res.json({ success: true, data });
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof AdminAuthError) return sendAuthError(res, error);
    setMetricErrorCode(res, "admin_provider_usage_error", "Provider usage is unavailable.");
    logError("admin_provider_usage_error", error, { errorCode: "admin_provider_usage_error" });
    return res.status(503).json({ success: false, message: "Provider usage is unavailable." });
  } finally {
    res.removeListener("close", abort);
  }
};

export const adminBenchmarkReportController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  /*
   * Benchmark reports are a development-only sysadmin feature. Production
   * answers exactly like an unknown route, without revealing the schema or
   * whether a report exists.
   */
  if (env.isProduction) {
    return res.status(404).json({
      success: false,
      message: "Not found",
    });
  }

  try {
    await requireSession(req);
    const report = await getLatestTestReport();

    return res.status(200).json({
      success: true,
      data: report,
    });
  } catch (error) {
    if (error instanceof AdminAuthError) {
      return sendAuthError(res, error);
    }

    setMetricErrorCode(
      res,
      "admin_benchmark_report_error",
      "Benchmark report is unavailable."
    );
    logError("admin_benchmark_report_error", error, {
      errorCode: "admin_benchmark_report_error",
    });

    return res.status(503).json({
      success: false,
      message: "Benchmark report is unavailable.",
    });
  }
};

export const adminErrorsController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    await requireSession(req);
    const limit = Number(req.query.limit ?? 100);
    const errors = await listErrors(
      Number.isInteger(limit) ? limit : 100
    );

    return res.status(200).json({
      success: true,
      data: errors,
    });
  } catch (error) {
    if (error instanceof AdminAuthError) {
      return sendAuthError(res, error);
    }

    setMetricErrorCode(
      res,
      "admin_errors_error",
      "Errors are unavailable."
    );
    logError("admin_errors_error", error, {
      errorCode: "admin_errors_error",
    });

    return res.status(503).json({
      success: false,
      message: "Errors are unavailable.",
    });
  }
};

export const adminApiKeysController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    await requireSession(req);
    const keys = await listApiKeys();
    markRoutineAdminSuccess(res);

    return res.status(200).json({
      success: true,
      data: { keys },
    });
  } catch (error) {
    return handleAdminApiKeyError(res, error);
  }
};

export const adminCreateApiKeyController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    await requireSession(req);
    const rawLabel = req.body?.label;

    if (typeof rawLabel !== "string") {
      throw new ApiKeyError(
        "A key name is required.",
        400,
        "admin_api_key_invalid_label"
      );
    }

    const label = rawLabel.trim();

    if (!label) {
      throw new ApiKeyError(
        "A key name is required.",
        400,
        "admin_api_key_invalid_label"
      );
    }

    if (label.length > 64) {
      throw new ApiKeyError(
        "Label must be 64 characters or fewer.",
        400,
        "admin_api_key_invalid_label"
      );
    }

    const result = await withAdminMutation(req, (session) => provisionApiKey({ label }, session));

    return res.status(201).json({
      success: true,
      data: {
        ...result,
        apiBaseUrl: env.PUBLIC_URL.replace(/\/$/, ""),
      },
    });
  } catch (error) {
    return handleAdminApiKeyError(res, error);
  }
};

export const adminResetApiKeyUsageController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    const key = await withAdminMutation(req, (session) => resetApiKeyUsage(parseApiKeyId(req.params.id), session));

    if (!key) {
      throw new ApiKeyError(
        "API key not found.",
        404,
        "admin_api_key_not_found"
      );
    }

    return res.status(200).json({
      success: true,
      data: { key },
    });
  } catch (error) {
    return handleAdminApiKeyError(res, error);
  }
};

const setApiKeyStatusController = (
  status: "active" | "disabled"
) => async (req: Request, res: Response) => {
  noStore(res);

  try {
    const key = await withAdminMutation(req, (session) => setApiKeyStatus(parseApiKeyId(req.params.id), status, session));

    if (!key) {
      throw new ApiKeyError(
        "API key not found.",
        404,
        "admin_api_key_not_found"
      );
    }

    return res.status(200).json({
      success: true,
      data: { key },
    });
  } catch (error) {
    return handleAdminApiKeyError(res, error);
  }
};

export const adminDisableApiKeyController =
  setApiKeyStatusController("disabled");

export const adminEnableApiKeyController =
  setApiKeyStatusController("active");

export const adminDeleteApiKeyController = async (
  req: Request,
  res: Response
) => {
  noStore(res);

  try {
    const key = await withAdminMutation(req, (session) => deleteApiKey(parseApiKeyId(req.params.id), session));

    if (!key) {
      throw new ApiKeyError(
        "API key not found.",
        404,
        "admin_api_key_not_found"
      );
    }

    return res.status(200).json({
      success: true,
      data: { key },
    });
  } catch (error) {
    return handleAdminApiKeyError(res, error);
  }
};

/** Permanently reserve both unique hashes, discarding destination and TTL data. */
export const adminDisableLinkController = async (req: Request, res: Response) => {
  noStore(res);
  try {
    await requireCsrfSession(req);
    const code: unknown = req.body?.code;
    if (typeof code !== "string" || !isValidCode(code)) {
      return res.status(400).json({ success: false, message: "Enter a valid short code." });
    }
    const digest = hashCode(code);
    const result = await withAdminMutation(req, (session) => Link.updateOne(
      linkCodeHashFilter(digest),
      {
        $set: { disabledAt: new Date() },
        $unset: { expiresAt: 1, originalUrl: 1, codeSalt: 1, code: 1 },
      },
      { session }
    ).exec());
    if (!result.matchedCount) {
      return res.status(404).json({ success: false, message: "Short code not found." });
    }
    logInfo("admin_link_disabled", { codeHash: digest });
    // Purge only after the transaction commits. A repeated request can retry a failed purge.
    const results = await Promise.allSettled([
      invalidateLinkCache(code, { throwOnError: true }),
      invalidateRuntimeRedirectHash(digest, true),
    ]);
    const pending = results.some((item) => item.status === "rejected");
    if (pending) logWarn("admin_link_purge_pending", { codeHash: digest });
    return res.status(pending ? 202 : 200).json({ success: true, data: { pending } });
  } catch (error) {
    if (error instanceof AdminAuthError) return sendAuthError(res, error);
    logError("admin_link_disable_failed", error);
    return res.status(503).json({ success: false, message: "Unable to disable the link." });
  }
};

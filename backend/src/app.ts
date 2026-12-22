import express from "express";
import type {
  NextFunction,
  Request,
  Response,
} from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { corsMiddleware } from "../middleware/cors.middleware.js";
import { jsonMiddleware } from "../middleware/json.middleware.js";
import { databaseConnectionMiddleware } from "../middleware/database.middleware.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.middleware.js";
import { proxyAuthMiddleware } from "../middleware/proxy-auth.middleware.js";
import { requestContextMiddleware } from "../middleware/request-context.middleware.js";
import { metricsMiddleware, setMetricErrorCode } from "../service/metrics.service.js";
import { setRedirectResponseHeaders } from "./utils/http-cache.js";
import { env } from "./config/env.js";
import { logError } from "../service/logger.js";
import {
  getPublicErrorMessage,
  LINK_TOO_LARGE_MESSAGE,
} from "../service/public-error.service.js";
import { getRequestContext } from "../service/request-context.service.js";
import healthRoutes from "../routes/health.routes.js";

import metricsMaintenanceRoutes from "../routes/metrics-maintenance.routes.js";
import pingRoutes from "../routes/ping.routes.js";
import urlRoutes from "../routes/url.routes.js";
import externalApiRoutes from "../routes/external-api.routes.js";
import mcpRoutes from "../routes/mcp.routes.js";
import statusRoutes from "../routes/status.routes.js";
import redirectRoutes from "../routes/redirect.routes.js";
import tempMetricsRoutes from "../routes/temp-metrics.routes.js";

const app = express();

// Trust the first proxy (Vercel / trusted frontend proxy) when running in
// production or behind INTERNAL_PROXY_SECRET so `req.ip` and rate limiting
// resolve the real client address. In direct local dev, trusting the proxy
// would let clients spoof `X-Forwarded-For`.
app.set(
  "trust proxy",
  env.isProduction || env.INTERNAL_PROXY_SECRET ? 1 : false
);

app.disable("x-powered-by");

/* -------------------------------------------------------------------------- */
/*  Global middleware                                                          */
/* -------------------------------------------------------------------------- */

app.use(
  helmet({
    // The API is consumed cross-origin by the frontend.
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(requestContextMiddleware);
// The scheduled route authenticates QStash against its own original body.
app.use(metricsMaintenanceRoutes);
// Set response policy before proxy authentication, JSON parsing and throttling.
app.use("/api/v1/r", (_req, res, next) => {
  setRedirectResponseHeaders(res);
  next();
});
// Authenticate the proxy before parsing bodies or recording Redis metrics.
app.use(proxyAuthMiddleware);
app.use(corsMiddleware);
app.use(metricsMiddleware);
// Reserve scoped capacity before malformed JSON or a rejected request can
// incur Redis metrics writes.
app.use(rateLimitMiddleware);
app.use(jsonMiddleware);

/* -------------------------------------------------------------------------- */
/*  Routes                                                                     */
/* -------------------------------------------------------------------------- */

// Resolve short links before traversing unrelated routers.
app.use("/api/v1", redirectRoutes);

// Liveness and readiness stay database-independent.
app.use("/", healthRoutes);

// Compatibility ping.
app.use("/api/v1", pingRoutes);

if (!env.isProduction) {
  app.use("/api/v1", tempMetricsRoutes);
}

// Public cached status/stats. These connect to Mongo only on a cache miss.
app.use("/api/v1", statusRoutes);

// Sysadmin API (Mongo-backed sessions; no Redis dependency for login).
app.use(
  "/sysadmin/api",
  cookieParser(),
  databaseConnectionMiddleware,
  async (req, res, next) => {
    // Keep the WebAuthn implementation out of public cold starts.
    const { default: adminRoutes } = await import("../routes/admin.routes.js");
    adminRoutes(req, res, next);
  }
);

// Apply the frontend checks and MongoDB connection only on web creation.
app.use("/api/v1", urlRoutes);

// Authenticated external API (scripts, iPhone Shortcuts).
app.use(
  "/api/v1/api",
  databaseConnectionMiddleware,
  externalApiRoutes
);

// Stateless Streamable HTTP MCP endpoint for AI agents.
app.use("/api/v1/mcp", mcpRoutes);

/* -------------------------------------------------------------------------- */
/*  Centralised 404 + error handling                                           */
/* -------------------------------------------------------------------------- */

app.use((_req: Request, res: Response) => {
  return res.status(404).json({
    success: false,
    message: "Not found",
  });
});

app.use(
  (
    error: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    // Let Express close the connection if a response is already streaming.
    if (res.headersSent) {
      return _next(error);
    }

    const candidate =
      typeof error === "object" &&
      error !== null &&
      "status" in error
        ? (error as { status?: unknown }).status
        : undefined;

    const status =
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
        ? candidate
        : 500;

    if (status >= 500) {
      setMetricErrorCode(res, "request_error");
      logError("request_error", error, {
        errorCode: "request_error",
        operation: "errorHandler",
        status,
      });
    } else if (status === 413) {
      setMetricErrorCode(res, "request_body_too_large");
    }

    return res.status(status).json({
      success: false,
      message:
        status >= 500
          ? getPublicErrorMessage(
              error,
              "Internal server error"
            )
          : status === 413
            ? LINK_TOO_LARGE_MESSAGE
            : "Invalid request",
      requestId: getRequestContext()?.requestId ?? null,
    });
  }
);

export default app;

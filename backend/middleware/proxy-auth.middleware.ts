import crypto from "node:crypto";
import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";
import { env } from "../src/config/env.js";

const PROXY_EXEMPT_PATHS = new Set(["/health", "/ready"]);

export const getClientIp = (req: Request): string =>
  req.lynkyClientIp || req.ip || req.socket.remoteAddress || "unknown";

declare global {
  namespace Express {
    interface Request {
      lynkyClientIp?: string;
    }
  }
}

/**
 * Enforce that API/application traffic arrives only from the trusted frontend
 * proxy when `INTERNAL_PROXY_SECRET` is configured. Direct external client
 * calls without the shared proxy header are rejected with 403.
 */
export const proxyAuthMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const secret = env.INTERNAL_PROXY_SECRET;

  if (PROXY_EXEMPT_PATHS.has(req.path) || (!secret && !env.isProduction)) {
    next();
    return;
  }

  if (!secret) {
    res.status(503).json({ success: false, message: "Frontend proxy is unavailable." });
    return;
  }

  const provided = req.header("x-lynky-proxy");

  if (!provided) {
    res.status(403).json({
      success: false,
      message: "Direct backend access is not allowed.",
    });
    return;
  }

  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(secret).digest();

  if (!crypto.timingSafeEqual(a, b)) {
    res.status(403).json({
      success: false,
      message: "Direct backend access is not allowed.",
    });
    return;
  }

  res.locals.trustedFrontendProxy = true;
  const clientIp = req.header("x-lynky-client-ip");
  if (clientIp && isIP(clientIp)) req.lynkyClientIp = clientIp;
  next();
};

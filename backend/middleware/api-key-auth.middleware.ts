import type { NextFunction, Request, Response } from "express";
import type mongoose from "mongoose";
import { ApiKeyError, findAndRolloverApiKey } from "../service/api-key.service.js";
import { extractBearerSecret } from "../src/utils/http.js";
import { logError } from "../service/logger.js";
import { markRequestMetric, setMetricErrorCode } from "../service/metrics.service.js";

declare global {
  namespace Express {
    interface Request {
      apiKey?: { id: mongoose.Types.ObjectId };
    }
  }
}

/** Authenticate all API-key routes. The shared shortening pipeline reserves quota. */
export const apiKeyAuthMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const secret = extractBearerSecret(req);
    if (!secret) {
      throw new ApiKeyError("Missing API secret. Provide it in the Authorization header.", 401);
    }

    const key = await findAndRolloverApiKey(secret);
    req.apiKey = { id: key._id };
    next();
  } catch (error) {
    if (error instanceof ApiKeyError) {
      markRequestMetric(res, "authFailures");
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }

    setMetricErrorCode(res, "request_error", "Internal server error");
    logError("request_error", error, { errorCode: "request_error", operation: "apiKeyAuthMiddleware" });
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

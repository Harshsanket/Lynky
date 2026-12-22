import { env } from "../src/config/env.js";
import { Router, urlencoded } from "express";
import { redirectToOriginalUrl } from "../controller/redirect.controller.js";
import { validateShortCode } from "../middleware/redirect-code.middleware.js";
import { verifyRedirect } from "../middleware/redirect-verification.middleware.js";
import { setRedirectResponseHeaders } from "../src/utils/http-cache.js";

const router = Router();

router.all("/r/:code", (req, res, next) => {
  setRedirectResponseHeaders(res);
  if (req.method === "POST" || (!env.TURNSTILE_REDIRECT_ENABLED && ["GET", "HEAD"].includes(req.method))) {
    if (req.method !== "POST") res.locals.redirectStatus = 302;
    else if (req.is("application/x-www-form-urlencoded")) res.locals.redirectStatus = 303;
    next();
    return;
  }

  res.setHeader("Allow", env.TURNSTILE_REDIRECT_ENABLED ? "POST" : "GET, HEAD, POST");
  res.status(405).json({ success: false, message: "Use POST to resolve a short link." });
});
router.get("/r/:code", validateShortCode, verifyRedirect, redirectToOriginalUrl);
router.post("/r/:code", urlencoded({ extended: false, limit: "8kb", parameterLimit: 2 }),
  validateShortCode, verifyRedirect, redirectToOriginalUrl);

export default router;

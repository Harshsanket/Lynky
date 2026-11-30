import { Router } from "express";
import { redirectToOriginalUrl } from "../controller/redirect.controller.js";
import { validateShortCode } from "../middleware/redirect-code.middleware.js";
import { verifyRedirect } from "../middleware/redirect-verification.middleware.js";
import { setRedirectResponseHeaders } from "../src/utils/http-cache.js";

const router = Router();

router.all("/r/:code", (req, res, next) => {
  setRedirectResponseHeaders(res);
  if (req.method === "POST") {
    next();
    return;
  }

  res.setHeader("Allow", "POST");
  res.status(405).json({ success: false, message: "Use POST to resolve a short link." });
});
router.post("/r/:code", validateShortCode, verifyRedirect, redirectToOriginalUrl);

export default router;

import { Router } from "express";
import {
  adminApiKeysController,
  adminBenchmarkReportController,
  adminCreateApiKeyController,
  adminDashboardController,
  adminDeleteApiKeyController,
  adminDisableApiKeyController,
  adminDisableLinkController,
  adminEnableApiKeyController,
  adminErrorsController,
  adminLogoutController,
  adminMetricsController,
  adminMetricsRefreshController,
  adminMonthlyMetricsController,
  adminProviderUsageController,
  adminResetApiKeyUsageController,
  adminSessionController,
} from "../controller/admin.controller.js";
import {
  authStatus, beginRecovery, beginSetup, registerOptions, sessionActivity, signInOptions,
  signInVerify, verifyActivation, verifyActivationOptions, verifyRegistration,
} from "../controller/sysadmin-auth.controller.js";
import { getAdminOrigin } from "../service/admin-auth.service.js";

const router = Router();

router.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && req.method !== "HEAD" && req.get("origin") !== getAdminOrigin()) {
    res.status(403).json({ success: false, message: "Invalid request origin." });
    return;
  }
  next();
});
router.get("/auth/status", authStatus);
router.post("/auth/setup", beginSetup);
router.post("/auth/recovery", beginRecovery);
router.post("/auth/enroll/options", registerOptions);
router.post("/auth/enroll/verify", verifyRegistration);
router.post("/auth/activate/options", verifyActivationOptions);
router.post("/auth/activate/verify", verifyActivation);
router.post("/auth/passkey/options", signInOptions);
router.post("/auth/passkey/verify", signInVerify);
router.post("/logout", adminLogoutController);
router.get("/session", adminSessionController);
router.post("/session/activity", sessionActivity);
router.get("/dashboard", adminDashboardController);
router.get("/metrics", adminMetricsController);
router.post("/metrics/refresh", adminMetricsRefreshController);
router.get("/metrics/monthly", adminMonthlyMetricsController);
router.post("/metrics/providers", adminProviderUsageController);
router.get("/errors", adminErrorsController);
router.get("/benchmark-report", adminBenchmarkReportController);
router.post("/links/disable", adminDisableLinkController);
router.get("/api-keys", adminApiKeysController);
router.post("/api-keys", adminCreateApiKeyController);
router.post(
  "/api-keys/:id/reset-usage",
  adminResetApiKeyUsageController
);
router.post("/api-keys/:id/disable", adminDisableApiKeyController);
router.post("/api-keys/:id/enable", adminEnableApiKeyController);
router.delete("/api-keys/:id", adminDeleteApiKeyController);

export default router;

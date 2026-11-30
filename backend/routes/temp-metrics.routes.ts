import { Router } from "express";
import { env } from "../src/config/env.js";
import {
  getTempMetricsSnapshot,
  recordTempClientRedirectMetric,
  resetTempMetrics,
} from "../service/temp-metrics.service.js";

const router = Router();

router.get("/temp-metrics", (_req, res) => {
  if (!env.TEMP_METRICS_ENABLED) {
    return res.status(404).json({ success: false, message: "Not found" });
  }

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({
    success: true,
    data: getTempMetricsSnapshot(),
  });
});

router.post("/temp-metrics/reset", (_req, res) => {
  if (!env.TEMP_METRICS_ENABLED) {
    return res.status(404).json({ success: false, message: "Not found" });
  }

  resetTempMetrics();
  return res.status(200).json({ success: true });
});

router.post("/temp-metrics/client-redirect", (req, res) => {
  if (!env.TEMP_METRICS_ENABLED) {
    return res.status(404).json({ success: false, message: "Not found" });
  }

  const totalMs = Number(req.body?.totalMs);
  if (Number.isFinite(totalMs)) {
    recordTempClientRedirectMetric(totalMs);
  }
  return res.status(204).end();
});

export default router;

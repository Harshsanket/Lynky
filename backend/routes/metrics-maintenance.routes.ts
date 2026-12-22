import express from "express";
import { Receiver } from "@upstash/qstash";
import { sampleProductionRuntime } from "../service/telemetry.service.js";
import { env } from "../src/config/env.js";
import { logWarn } from "../service/logger.js";
import { runMetricsMaintenance } from "../service/metric-drain.service.js";
import { checkRedisHeadroom } from "../service/redis-quota.service.js";

const router = express.Router();

if (env.QSTASH_METRICS) {
  const { currentKey, nextKey, url } = env.QSTASH_METRICS;
  const receiver = new Receiver({ currentSigningKey: currentKey, nextSigningKey: nextKey });

  router.post("/internal/metrics/drain", express.raw({ type: () => true, limit: "1kb" }), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const signature = req.get("Upstash-Signature");
    try {
      if (!signature || !await receiver.verify({
        signature,
        url,
        body: Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "",
      })) {
        res.sendStatus(401);
        return;
      }
    } catch {
      res.sendStatus(401);
      return;
    }

    await sampleProductionRuntime();
    await checkRedisHeadroom().catch(() => logWarn("redis_quota_meter_unavailable"));
    try {
      const result = await runMetricsMaintenance();
      // Without a publisher, let the signed delivery retry instead of silently
      // waiting an hour. A quota pause is intentional and should not spin.
      if (result.busy || (result.mayHaveMore && !result.continuationScheduled)) {
        res.setHeader("Retry-After", "30");
        res.status(503).json(result);
        return;
      }
      res.json(result);
    } catch {
      logWarn("metrics_maintenance_failed");
      res.setHeader("Retry-After", "30");
      res.status(503).json({ success: false });
    }
  });
}

export default router;

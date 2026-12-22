import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { runInBackground } from "../src/utils/background.js";
import { connectDatabase } from "../database/index.database.js";
import { env } from "../src/config/env.js";
import { MetricsMinute } from "../models/metrics.models.js";
import { logWarn } from "./logger.js";
import { recordMonthlyMetrics } from "./monthly-metrics.service.js";

/**
 * Continuous process telemetry for development load runs.
 *
 * `monitorEventLoopDelay` is enabled only when `SERVER_STAGE_TIMINGS=1`, so production
 * samples use short windows during traffic or signed maintenance.
 */
const histogram = env.SERVER_STAGE_TIMINGS
  ? monitorEventLoopDelay({ resolution: 5 })
  : null;

if (histogram) {
  histogram.enable();
}

export interface RuntimeTelemetry {
  rssMb: number;
  heapUsedMb: number;
  eventLoopLagP50Ms: number;
  eventLoopLagP99Ms: number;
  eventLoopLagMaxMs: number;
}

const round = (value: number): number =>
  Math.round(value * 1000) / 1000;

const nanosecondsToMs = (value: number): number =>
  round(value / 1_000_000);

export const readRuntimeTelemetry = (
  options: { reset?: boolean } = {},
  source = histogram
): RuntimeTelemetry => {
  const memory = process.memoryUsage();
  const reset = options.reset ?? true;

  const lag = source
    ? {
        eventLoopLagP50Ms: nanosecondsToMs(source.percentile(50)),
        eventLoopLagP99Ms: nanosecondsToMs(source.percentile(99)),
        eventLoopLagMaxMs: nanosecondsToMs(source.max),
      }
    : {
        eventLoopLagP50Ms: 0,
        eventLoopLagP99Ms: 0,
        eventLoopLagMaxMs: 0,
      };

  if (source && reset) {
    source.reset();
  }

  return {
    rssMb: round(memory.rss / 1024 / 1024),
    heapUsedMb: round(memory.heapUsed / 1024 / 1024),
    ...lag,
  };
};

const MINUTE_MS = 60_000;
const TELEMETRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Persist one sample into the existing minute rollup collection. */
export const recordTelemetrySample = async (): Promise<void> => {
  if (!env.SERVER_STAGE_TIMINGS && !env.isProduction) return;
  const active = histogram ?? monitorEventLoopDelay({ resolution: 5 });
  try {
    if (!histogram) {
      active.enable();
      await delay(250);
    }
  } finally {
    if (!histogram) active.disable();
  }
  const sample = readRuntimeTelemetry({ reset: true }, active);
  const windowStart = new Date(
    Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS
  );

  try {
    if (env.isProduction) await connectDatabase();
    const peaks = {
      eventLoopLagP99Ms: sample.eventLoopLagP99Ms,
      eventLoopLagMaxMs: sample.eventLoopLagMaxMs,
      rssMb: sample.rssMb,
      heapUsedMb: sample.heapUsedMb,
    };
    await MetricsMinute.findOneAndUpdate(
      { windowStart, route: "__telemetry__" },
      {
        $max: peaks,
        $inc: { sampleCount: 1 },
        $setOnInsert: {
          expireAt: new Date(Date.now() + TELEMETRY_TTL_MS),
        },
      },
      { upsert: true }
    );
    await recordMonthlyMetrics(windowStart, "__telemetry__", peaks);
  } catch (error) {
    logWarn("telemetry_write_failed", {
      errorCode: "telemetry_write_failed",
      message: (error as Error)?.message ?? String(error),
    });
  }
};

// Serverless instances can freeze between requests. Never measure that idle time.
let sampledMinute = -1;
let pendingSample: Promise<void> | undefined;
export const scheduleRuntimeSample = (): void => {
  if (!env.isProduction || pendingSample || sampledMinute === Math.floor(Date.now() / MINUTE_MS)) return;
  runInBackground(sampleProductionRuntime, { event: "runtime_sampling_failed", maxAttempts: 1 });
};

export const sampleProductionRuntime = async (): Promise<void> => {
  if (!env.isProduction) return;
  if (pendingSample) return pendingSample;
  const minute = Math.floor(Date.now() / MINUTE_MS);
  if (sampledMinute === minute) return;
  sampledMinute = minute;
  pendingSample = recordTelemetrySample().finally(() => { pendingSample = undefined; });
  return pendingSample;
};

export const startTelemetrySampler = (): void => {
  if (!env.SERVER_STAGE_TIMINGS) {
    return;
  }

  const timer = setInterval(() => {
    void recordTelemetrySample();
  }, 10_000);

  timer.unref();
};

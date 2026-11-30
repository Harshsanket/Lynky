import { env } from "../src/config/env.js";
import { runInBackground } from "../src/utils/background.js";
import { logWarn } from "./logger.js";
import { providerSources } from "./provider-usage-sources.service.js";

const POLL_MS = 5 * 60_000;
const CIRCUIT_MS = 15_000;

let redisOfflineUntil = 0;
let nextMeterPoll = 0;
let meterPoll: Promise<void> | undefined;
let exhaustedPeriod: string | undefined;

export const canUseRedis = (): boolean => Date.now() >= redisOfflineUntil;

export const reportRedisUnavailable = (): void => {
  if (canUseRedis()) logWarn("redis_circuit_open", { retryAfterSeconds: CIRCUIT_MS / 1000 });
  redisOfflineUntil = Date.now() + CIRCUIT_MS;
};

export const hasRedisHeadroom = (): boolean =>
  canUseRedis() && exhaustedPeriod !== new Date().toISOString().slice(0, 7);

const meterConfigured = (): boolean =>
  env.isProduction && Boolean(env.PROVIDER_USAGE.redisCommandLimit) && providerSources.redis.configured();

export const checkRedisHeadroom = async (): Promise<void> => {
  if (meterPoll) return meterPoll;
  if (!meterConfigured() || Date.now() < nextMeterPoll) return;

  nextMeterPoll = Date.now() + POLL_MS;
  meterPoll = (async () => {
    const now = new Date();
    const meters = await providerSources.redis.collect(now, AbortSignal.timeout(4_000));
    const usage = meters.find((meter) => meter.id === "monthly-usage");
    const previous = exhaustedPeriod;
    if (usage?.limit) {
      const reserve = env.PROVIDER_USAGE.redisCommandReserve ?? Math.ceil(usage.limit / 10);
      exhaustedPeriod = usage.value >= usage.limit - reserve ? now.toISOString().slice(0, 7) : undefined;
    }
    if (exhaustedPeriod && previous !== exhaustedPeriod) {
      logWarn("redis_optional_work_paused", { period: exhaustedPeriod, usage: usage?.value });
    }
  })().finally(() => { meterPoll = undefined; });
  return meterPoll;
};

export const refreshRedisHeadroom = (): void => {
  if (meterPoll || !meterConfigured() || Date.now() < nextMeterPoll) return;
  runInBackground(checkRedisHeadroom, { event: "redis_quota_meter_unavailable", maxAttempts: 1 });
};

export const isMetricsPaused = (): boolean =>
  env.METRICS_MODE === "paused" || !hasRedisHeadroom();

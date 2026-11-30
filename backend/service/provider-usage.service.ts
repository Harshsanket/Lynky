import { ProviderUsageSnapshot, type CollectionStatus, type ProviderId } from "../models/provider-usage.models.js";
import { decryptProviderUsage, encryptProviderUsage } from "./encryption.service.js";
import { logWarn } from "./logger.js";
import { providerSources, type UsageMeter } from "./provider-usage-sources.service.js";

const providers = Object.keys(providerSources) as ProviderId[];
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

const saveReading = async (provider: ProviderId, checkedAt: Date, status: CollectionStatus, meters: UsageMeter[]) => {
  const id = `${provider}:${checkedAt.toISOString().slice(0, 10)}`;
  const reading = status === "ok"
    ? { observedAt: checkedAt, encryptedUsage: encryptProviderUsage(JSON.stringify(meters), id) }
    : {};

  try {
    await ProviderUsageSnapshot.updateOne(
      { _id: id, $or: [{ checkedAt: { $lte: checkedAt } }, { checkedAt: { $exists: false } }] },
      { $set: { checkedAt, status, ...reading }, $setOnInsert: { provider } },
      { upsert: true }
    );
  } catch (error) {
    // A newer collection can win the daily upsert while this one is in flight.
    if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
  }
};

const latestCheck = (provider: ProviderId) =>
  ProviderUsageSnapshot.findOne({ provider }).sort({ checkedAt: -1 }).lean();

const collectReading = async (provider: ProviderId, now: Date, signal: AbortSignal) => {
  let meters: UsageMeter[];
  try {
    meters = await providerSources[provider].collect(now, signal);
  } catch {
    if (signal.aborted) return;
    logWarn("provider_usage_unavailable", { provider });
    await saveReading(provider, now, "unavailable", []);
    return;
  }
  if (!signal.aborted) await saveReading(provider, now, meters.length ? "ok" : "no-data", meters);
};

export const getProviderUsage = async (signal: AbortSignal, now = new Date()) =>
  Promise.all(providers.map(async (provider) => {
    const configured = providerSources[provider].configured();
    let latest = await latestCheck(provider);
    if (configured && !signal.aborted &&
        (!latest || now.getTime() - latest.checkedAt.getTime() >= REFRESH_INTERVAL_MS)) {
      await collectReading(provider, now, signal);
      latest = await latestCheck(provider);
    }

    const reading = latest?.encryptedUsage
      ? latest
      : latest && await ProviderUsageSnapshot.findOne({
        provider, observedAt: { $exists: true },
      }).sort({ observedAt: -1 }).lean();
    if (reading?.observedAt && reading.encryptedUsage) {
      const { observedAt, encryptedUsage } = reading;
      try {
        return {
          provider,
          status: !configured || latest?.status !== "ok" ||
            now.getTime() - observedAt.getTime() > REFRESH_INTERVAL_MS ? "stale" : "current",
          checkedAt: latest?.checkedAt ?? null,
          observedAt,
          meters: JSON.parse(decryptProviderUsage(encryptedUsage, reading._id)) as UsageMeter[],
        };
      } catch {
        logWarn("provider_usage_snapshot_unreadable", { provider });
        return { provider, status: "unavailable", checkedAt: latest?.checkedAt ?? null, observedAt: null, meters: [] };
      }
    }

    return {
      provider,
      status: configured ? (latest?.status === "ok" ? "unavailable" : latest?.status ?? "pending") : "unconfigured",
      checkedAt: latest?.checkedAt ?? null,
      observedAt: null,
      meters: [],
    };
  }));

import { env } from "../src/config/env.js";
import { connectDatabase } from "../database/index.database.js";
import type { ProviderId } from "../models/provider-usage.models.js";

export interface UsageMeter {
  id: string;
  label: string;
  value: number;
  unit: string;
  period: string;
  limit?: number;
  scope?: string;
}

type ProviderPayload = Record<string, unknown>;

const DAY_MS = 86_400_000;
const REQUEST_OPTIONS = { redirect: "error" as const };
const providerSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(8_000)]);

const object = (value: unknown): ProviderPayload =>
  value && typeof value === "object" && !Array.isArray(value) ? value as ProviderPayload : {};

const amount = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};

type OptionalMeter = Omit<UsageMeter, "value"> & { value: number | null };

const metersWithValues = (meters: OptionalMeter[]): UsageMeter[] =>
  meters.filter((meter): meter is UsageMeter => meter.value !== null);

const isUpstashConfigured = () => {
  const { upstashEmail, upstashApiKey } = env.PROVIDER_USAGE;
  return Boolean(upstashEmail && upstashApiKey);
};

const upstashStats = async (resource: "redis" | "qstash", id: string, signal: AbortSignal): Promise<ProviderPayload> => {
  const { upstashEmail, upstashApiKey } = env.PROVIDER_USAGE;
  const url = new URL(`https://api.upstash.com/v2/${resource}/stats/${encodeURIComponent(id)}`);
  if (resource === "qstash") url.searchParams.set("period", "1d");
  const response = await fetch(url, {
    ...REQUEST_OPTIONS,
    signal: providerSignal(signal),
    headers: { authorization: `Basic ${Buffer.from(`${upstashEmail}:${upstashApiKey}`).toString("base64")}` },
  });
  if (!response.ok) throw new Error("Upstash stats were unavailable.");
  return object(await response.json());
};

const collectRedis = async (now: Date, signal: AbortSignal): Promise<UsageMeter[]> => {
  const { redisDatabaseId, redisCommandLimit } = env.PROVIDER_USAGE;
  const stats = await upstashStats("redis", redisDatabaseId, signal);
  const month = `${now.toISOString().slice(0, 7)} UTC`;
  return metersWithValues([
    {
      id: "monthly-usage",
      label: redisCommandLimit ? "Monthly commands" : "Reported monthly requests",
      value: amount(stats.total_monthly_requests),
      ...(redisCommandLimit ? { limit: redisCommandLimit } : {}),
      unit: "count", period: month,
    },
    { id: "monthly-reads", label: "Read requests", value: amount(stats.total_monthly_read_requests), unit: "count", period: month },
    { id: "monthly-writes", label: "Write requests", value: amount(stats.total_monthly_write_requests), unit: "count", period: month },
    { id: "monthly-bandwidth", label: "Monthly bandwidth", value: amount(stats.total_monthly_bandwidth), limit: 10_000_000_000, unit: "bytes", period: month },
    { id: "current-storage", label: "Stored data", value: amount(stats.current_storage), unit: "bytes", period: "At collection" },
  ]);
};

const latestForDate = (series: unknown, date: string): number | null => {
  if (!Array.isArray(series)) return null;

  let latest = "";
  let value: number | null = null;
  for (const raw of series) {
    const point = object(raw);
    if (typeof point.x !== "string" || !point.x.startsWith(date) || point.x < latest) continue;
    const next = amount(point.y);
    if (next === null) continue;
    latest = point.x;
    value = next;
  }
  return value;
};

const collectQstash = async (now: Date, signal: AbortSignal): Promise<UsageMeter[]> => {
  const stats = await upstashStats("qstash", env.PROVIDER_USAGE.qstashUserId, signal);
  const day = now.toISOString().slice(0, 10);
  const period = `${day} UTC`;
  const outcomes = Array.isArray(stats.daily_qstash_messages) ? stats.daily_qstash_messages.map(object) : [];
  return metersWithValues([
    { id: "daily-usage", label: "Daily delivery attempts", value: latestForDate(stats.daily_requests, day), limit: 1_000, unit: "count", period },
    { id: "retries", label: "Retries", value: latestForDate(outcomes.find(({ id }) => id === "retry")?.data_points, day), unit: "count", period },
    { id: "failed", label: "Failed deliveries", value: latestForDate(outcomes.find(({ id }) => id === "failed")?.data_points, day), unit: "count", period },
    { id: "dead-letter", label: "Dead-letter queue", value: amount(stats.dlq_message_count), unit: "count", period: "At collection" },
  ]);
};

const collectAtlas = async (_now: Date, signal: AbortSignal): Promise<UsageMeter[]> => {
  const mongo = await connectDatabase();
  const database = mongo.connection.db;
  if (!database) throw new Error("MongoDB connection is unavailable.");
  signal.throwIfAborted();
  const reading = await database.command({ atlasSize: 1 }, { timeoutMS: 5_000, signal });
  const bytes = amount(reading.atlasSize);
  if (bytes === null) return [];

  return [{
    id: "storage", label: "Data and indexes", value: bytes / (1024 ** 2),
    limit: 512, unit: "MiB", period: "At collection",
  }];
};

const vercelMeters = [
  ["edge-requests", "Edge requests", /edge request|cdn request/],
  ["runtime-cache-reads", "Runtime Cache reads", /runtime cache read/],
  ["runtime-cache-writes", "Runtime Cache writes", /runtime cache write/],
  ["invocations", "Function invocations", /function invocation/],
  ["active-cpu", "Active CPU", /active cpu|fluid cpu/],
  ["provisioned-memory", "Provisioned memory", /provisioned memory|fluid memory/],
  ["fast-data-transfer", "Fast data transfer", /fast data transfer/],
  ["fast-origin-transfer", "Fast origin transfer", /fast origin transfer/],
] as const;

const collectVercel = async (now: Date, signal: AbortSignal): Promise<UsageMeter[]> => {
  const { vercelToken, vercelTeamId, vercelFrontendProjectId, vercelBackendProjectId } = env.PROVIDER_USAGE;
  const start = new Date(now.getTime() - 30 * DAY_MS);
  const url = new URL("https://api.vercel.com/v1/billing/charges");
  url.searchParams.set("from", start.toISOString());
  url.searchParams.set("to", now.toISOString());
  if (vercelTeamId) url.searchParams.set("teamId", vercelTeamId);
  const response = await fetch(url, {
    ...REQUEST_OPTIONS,
    signal: providerSignal(signal),
    headers: { authorization: `Bearer ${vercelToken}` },
  });
  if (!response.ok) throw new Error("Vercel billing usage was unavailable.");

  const totals = new Map<string, UsageMeter>();
  for (const line of (await response.text()).split("\n")) {
    if (!line.trim()) continue;
    const row = object(JSON.parse(line));
    if (row.ChargeCategory !== "Usage") continue;
    const value = amount(row.ConsumedQuantity);
    const unit = typeof row.ConsumedUnit === "string" ? row.ConsumedUnit.trim().slice(0, 40) : "";
    if (value === null || !unit) continue;

    const name = [row.SkuId, row.ServiceName].filter((candidate) => typeof candidate === "string")
      .join(" ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/[-_]+/g, " ");
    const meter = vercelMeters.find(([, , pattern]) => pattern.test(name));
    if (!meter) continue;

    const tag = object(row.Tags);
    const projectId = tag.ProjectId ?? tag.projectId;
    const scoped = Boolean(vercelFrontendProjectId || vercelBackendProjectId);
    let scope = vercelTeamId ? "Team" : "Account";
    if (scoped) {
      if (projectId && projectId === vercelFrontendProjectId) scope = "Frontend";
      else if (projectId && projectId === vercelBackendProjectId) scope = "Backend";
      else if (projectId) continue;
      else scope = "Unattributed";
    }

    const [meterId, label] = meter;
    const id = `${scope}:${meterId}:${unit}`;
    const previous = totals.get(id);
    if (previous) previous.value += value;
    else totals.set(id, { id, label, value, unit, scope, period: "Last 30 days" });
  }

  return [...totals.values()];
};

export const providerSources: Record<ProviderId, {
  configured: () => boolean;
  collect: (now: Date, signal: AbortSignal) => Promise<UsageMeter[]>;
}> = {
  vercel: { configured: () => Boolean(env.PROVIDER_USAGE.vercelToken), collect: collectVercel },
  redis: { configured: () => isUpstashConfigured() && Boolean(env.PROVIDER_USAGE.redisDatabaseId), collect: collectRedis },
  qstash: { configured: () => isUpstashConfigured() && Boolean(env.PROVIDER_USAGE.qstashUserId), collect: collectQstash },
  mongodb: { configured: () => true, collect: collectAtlas },
};

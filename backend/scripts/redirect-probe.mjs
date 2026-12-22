import { setTimeout as delay } from "node:timers/promises";

export const round = (value, places = 3) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;

  const factor = 10 ** places;

  return Math.round(value * factor) / factor;
};

const percentile = (sorted, fraction) => {
  if (sorted.length === 0) return null;

  if (sorted.length === 1) return sorted[0];

  const position = (sorted.length - 1) * fraction;
  const base = Math.floor(position);
  const rest = position - base;
  const next = sorted[base + 1];

  return next === undefined
    ? sorted[base]
    : sorted[base] + rest * (next - sorted[base]);
};

export const summarize = (values) => {
  const sorted = [...values].sort((a, b) => a - b);

  return {
    count: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p90: round(percentile(sorted, 0.9)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    p999: round(percentile(sorted, 0.999)),
    max: sorted.length > 0 ? round(sorted[sorted.length - 1]) : null,
  };
};

export const runRedirectProbe = async (baseUrl, codes, destinations, { hot }) => {
  const latencies = [];
  const statuses = new Map();
  let index = 0;
  const total = hot ? 500 : Math.min(200, codes.length);

  if (!codes.length) throw new Error("No short codes available to benchmark");
  // Space out cold reads below the per-instance limit of 25/s.
  const start = performance.now();
  const workers = Array.from({ length: hot ? 32 : 8 }, async () => {
    while (index < total) {
      const current = index;
      index += 1;
      const code = codes[current % codes.length];
      if (!hot) await delay(Math.max(0, start + current * 50 - performance.now()));
      const startedAt = performance.now();

      try {
        const response = await fetch(`${baseUrl}/api/v1/r/${encodeURIComponent(code)}`, {
          headers: { accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });

        await response.text();
        const location = response.headers.get("location");
        const timing = response.headers.get("server-timing") ?? "";
        const matchedTier = timing.includes("redirect_cache;") && timing.includes("mongo_lookup;") !== hot;
        if (response.status === 302 && location && URL.canParse(location) &&
            new URL(location).href === destinations.get(code) && matchedTier) {
          latencies.push(performance.now() - startedAt);
        }
        statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
      } catch {
        statuses.set(0, (statuses.get(0) ?? 0) + 1);
      }
    }
  });

  await Promise.all(workers);

  if (!latencies.length) throw new Error("Redirect probe received no valid 302 destinations for the expected cache tier. Check resolver settings and disable Turnstile in the local benchmark.");
  const summary = summarize(latencies);
  const budget = Number(process.env.BENCH_REDIRECT_P95_MS);
  if (budget > 0 && summary.p95 > budget) throw new Error(`Redirect p95 ${summary.p95}ms exceeded ${budget}ms`);
  return {
    requests: total,
    unsuccessful: total - latencies.length,
    mode: hot ? "hot" : "cold",
    statuses: Object.fromEntries(
      [...statuses.entries()].sort((a, b) => a[0] - b[0])
    ),
    latency: summary,
  };
};

import { formatWhen, formatNumber, sectionClass } from "./display";

const cardClass = "border border-border bg-white px-4 py-3";
const Sparkline = ({ values, color = "var(--color-clean)" }) => {
  if (values?.length === 1) return <span className="font-mono">{values[0]}</span>;
  if (!Array.isArray(values) || values.length < 2) {
    return <span className="font-mono text-xs text-ink-soft">not enough samples</span>;
  }

  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 100;
      const y = 24 - ((value - min) / span) * 20;

      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");

  return (
    <svg viewBox="0 0 100 28" className="h-8 w-full" preserveAspectRatio="none">
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
};

const MetricCard = ({ label, value, hint }) => (
  <div className={cardClass}>
    <p className="font-mono text-xs text-ink-soft">{label}</p>
    <p className="mt-1 font-display text-2xl">{value}</p>
    {hint ? (
      <p className="mt-1 text-xs text-ink-soft">{hint}</p>
    ) : null}
  </div>
);

export default function TrafficOverview({ metrics }) {
  const stats = metrics?.stats ?? {};
  const cache = metrics?.cache ?? {};
  const shortCodeExhausted = metrics?.shortCodeExhausted;
  const metricsTelemetry = Array.isArray(metrics?.telemetry)
    ? metrics.telemetry
    : [];
  const queue = metrics?.queue;
  const oldestMinutes = queue?.oldestAt ? Math.max(0, Math.floor((Date.parse(queue.checkedAt) - Date.parse(queue.oldestAt)) / 60000)) : 0;
  const lastSample = metricsTelemetry.at(-1)?.windowStart;
  const sampleCount = metricsTelemetry.reduce((sum, row) => sum + (row.sampleCount ?? 1), 0);
  const metricLagValues = metricsTelemetry.map((sample) => sample.eventLoopLagP99Ms).filter(Number.isFinite);
  const metricRssValues = metricsTelemetry.map((sample) => sample.rssMb).filter(Number.isFinite);

  return (
    <>
      <section className={sectionClass}>
        <h2 className="font-display text-2xl">Traffic overview</h2>
        {queue && queue.pending >= queue.capacity * 0.8 && (
          <p role="alert" className="text-sm text-dirty">
            The metrics queue is nearly full. At capacity, new batches will be rejected. Refresh metrics to process queued data.
          </p>
        )}
        {metrics?.paused && <p role="status">Request counters are paused. Totals may be incomplete.</p>}
        {metrics?.mode === "stream" && !metrics.paused && (
          <p className="text-sm text-ink-soft" role="status">
            {queue ? (queue.pending === 0 ? "No batches waiting to be processed." :
              `${formatNumber(queue.pending)} of ${formatNumber(queue.capacity)} queue slots in use. Oldest batch was ${oldestMinutes < 1 ? "under a minute" : oldestMinutes + " min"} old at ${formatWhen(queue.checkedAt)}. Totals may be delayed.`)
              : "Queue status unavailable."}
          </p>
        )}
        {stats.metricsRolledUpAt && (
          <p className="mb-3 text-sm text-ink-soft">
            Last rollup {new Date(stats.metricsRolledUpAt).toLocaleString()}.
          </p>
        )}
        {stats.metricsIncompleteMonths?.length > 0 && (
          <p role="status" className="mb-3 text-sm text-ink-soft">
            Some request counters were skipped or failed to queue for {stats.metricsIncompleteMonths.join(", ")} (UTC).
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="total links created"
            value={formatNumber(stats.totalLinks)}
          />
          <MetricCard
            label="successful redirects"
            value={formatNumber(stats.totalRedirects)}
          />
          <MetricCard
            label="short-code exhaustion (24h)"
            value={formatNumber(shortCodeExhausted)}
            hint="real 503s after all attempts"
          />
          <MetricCard
            label="redirect cache hits (24h)"
            value={formatNumber(cache.cacheHit)}
          />
        </div>
        <h3 className="font-display text-xl">Redirect sources (24h)</h3>
        <p className="text-sm text-ink-soft">
          Rates count hits among successful redirects that used each tier. HEAD requests are excluded.
          Fallbacks overlap with the source counts. Tier tracking starts at deployment.
        </p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {["runtime", "redis"].map(tier => {
            const hits = cache[tier + "Hits"];
            const lookups = cache[tier + "Lookups"];
            return <MetricCard key={tier} label={tier === "runtime" ? "Runtime cache" : "Redis"}
              value={lookups ? ((hits / lookups) * 100).toFixed(1) + "%" : "—"}
              hint={lookups ? `${formatNumber(hits)} hits in ${formatNumber(lookups)} lookups` : "No recorded lookups"} />;
          })}
          <MetricCard label="MongoDB resolutions" value={formatNumber(cache.mongoResolutions)} />
          <MetricCard label="Cache fallbacks" value={formatNumber(cache.cacheFallbacks)} hint="Preferred cache unavailable or bypassed" />
        </div>
      </section>

      <section className={sectionClass}>
        <div>
          <h2 className="font-display text-2xl">Runtime telemetry (24h)</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Event-loop lag p99 is the delay that 99% of samples stayed at or below.
            RSS shows the RAM in use by the Node.js process. Samples are taken during traffic and scheduled maintenance.
          </p>
        </div>
        {metrics?.database && (
          <p className="text-sm text-ink-soft">
            MongoDB round trip from {metrics.database.region} · {metrics.database.pingMs == null ? "unavailable" : `${metrics.database.pingMs} ms`}
          </p>
        )}
        {lastSample && <p className="text-sm text-ink-soft">
          {formatNumber(sampleCount)} samples across {metricsTelemetry.length} of 1,440 minutes · Last sampled {formatWhen(lastSample)}
        </p>}
        {!metrics ? <p>Waiting for runtime data.</p> : metricsTelemetry.length === 0 ? (
          <p className="text-sm text-ink-soft">No runtime samples were recorded in the last 24 hours.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className={cardClass}>
              <p className="font-mono text-xs text-ink-soft">Event-loop lag p99 (ms)</p>
              <Sparkline values={metricLagValues} color="var(--color-dirty)" />
            </div>
            <div className={cardClass}>
              <p className="font-mono text-xs text-ink-soft">Resident memory (MiB)</p>
              <Sparkline values={metricRssValues} color="var(--color-clean)" />
            </div>
          </div>
        )}
      </section>

    </>
  );
}

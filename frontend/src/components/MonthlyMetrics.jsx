import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { getAdminMonthlyMetrics } from "../api/admin.api";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const monthFormatter = new Intl.DateTimeFormat(undefined, {
  month: "long", year: "numeric", timeZone: "UTC",
});
const dayFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
});

const format = (value, unit) => Number.isFinite(value)
  ? [number.format(value), unit].filter(Boolean).join(" ")
  : "—";
const monthName = (month) => monthFormatter.format(new Date(`${month}-01T00:00:00Z`));
const monthButton = "inline-flex items-center gap-1 border border-border bg-white px-2.5 py-2 text-sm text-ink hover:text-clean disabled:opacity-40";

const totals = [
  ["Links generated", "linksGenerated"],
  ["New links", "linksCreated"],
  ["Redirects", "redirects"],
  ["Cache hits", "cacheHit"],
];

const details = [
  ["Client errors (4xx excluding 429)", "status4xx"],
  ["Server errors (5xx)", "status5xx"],
  ["Rate limited (429)", "status429"],
  ["Authentication failures", "authFailures"],
  ["Short-code exhaustion", "shortCodeExhausted"],
  ["Peak event-loop p99", "eventLoopLagP99Ms", "ms"],
  ["Peak event-loop maximum", "eventLoopLagMaxMs", "ms"],
  ["Peak resident memory", "rssMb", "MiB"],
  ["Peak heap used", "heapUsedMb", "MiB"],
];

export default function MonthlyMetrics({ current, onExpired }) {
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(null);

  useEffect(() => () => pending.current?.abort(), []);

  const browse = async (month) => {
    if (!month || pending.current) return;

    setError("");
    if (month === current?.currentMonth) {
      setHistory(null);
      return;
    }

    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const { data } = await getAdminMonthlyMetrics(month, controller.signal);
      if (!controller.signal.aborted) setHistory(data);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure.status === 401) onExpired();
      else setError(failure.message || "Unable to load this month.");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      pending.current = null;
    }
  };

  const selected = history ?? current;
  const monthMetrics = selected?.month.metrics;
  const cacheShare = monthMetrics?.redirects > 0 && monthMetrics.cacheHit <= monthMetrics.redirects
    ? (100 * monthMetrics.cacheHit) / monthMetrics.redirects
    : null;

  return (
    <section className="flex min-w-0 flex-col gap-4 border-t border-border pt-8" aria-labelledby="monthly-metrics-title">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 id="monthly-metrics-title" className="font-display text-2xl">Link, error, and runtime metrics</h2>
          {selected && <p className="mt-1 font-mono text-xs text-ink-soft" aria-live="polite">{monthName(selected.month.month)} · UTC</p>}
        </div>
        {selected && (
          <div className="flex flex-wrap gap-2">
            <button type="button" className={monthButton} disabled={loading || !selected.previousMonth} onClick={() => browse(selected.previousMonth)}>
              <ChevronLeft className="size-4" aria-hidden="true" /> Older month
            </button>
            <button type="button" className={monthButton} disabled={loading || !selected.nextMonth} onClick={() => browse(selected.nextMonth)}>
              Newer month <ChevronRight className="size-4" aria-hidden="true" />
            </button>
            {history && (
              <button type="button" className="px-2 text-sm underline underline-offset-4" disabled={loading} onClick={() => browse(current.currentMonth)}>
                Current month
              </button>
            )}
          </div>
        )}
      </div>
      {error && <p role="alert" className="text-sm text-dirty">{error}</p>}
      {selected ? (
        <div className="min-w-0 border border-border bg-white" aria-busy={loading}>
          <dl className="grid gap-px bg-border sm:grid-cols-3 lg:grid-cols-5">
            {totals.map(([label, field]) => (
              <div className="bg-white px-4 py-3" key={field}>
                <dt className="text-xs text-ink-soft">{label}</dt>
                <dd className="mt-1 font-display text-2xl tabular-nums">
                  {format(selected.month.hasData ? selected.month.metrics[field] : null)}
                </dd>
              </div>
            ))}
            <div className="bg-white px-4 py-3">
              <dt className="text-xs text-ink-soft">Redirects served from cache</dt>
              <dd className="mt-1 font-display text-2xl tabular-nums">{cacheShare === null ? "—" : `${number.format(cacheShare)}%`}</dd>
            </div>
          </dl>
          <div className="border-t border-border p-4 sm:p-5">
            <p className="text-sm text-ink-soft">
              Monthly limit for this period: {format(selected.month.perKeyLimit)} links per API key.
            </p>
            <p className="mt-1 text-xs text-ink-soft">Links generated includes reused links. New links counts newly stored links.</p>
            <p className="mt-1 text-xs text-ink-soft">New HTTP error counts exclude confirmed missing short links. Earlier counts may include them.</p>
            {selected.month.hasLegacy && <p className="mt-2 text-xs text-ink-soft">This month contains partial history from older counters.</p>}
            {selected.month.trackedSince && (
              <p className="mt-2 text-xs text-ink-soft">
                Detailed link tracking recorded from {dayFormatter.format(new Date(selected.month.trackedSince))}.
              </p>
            )}
            {selected.month.hasData ? (
              <dl className="mt-4 grid gap-x-5 sm:grid-cols-2 lg:grid-cols-3">
                {details.map(([label, field, unit]) => (
                  <div key={field} className="flex justify-between gap-2 border-t border-border py-2 text-sm">
                    <dt className="text-ink-soft">{label}</dt>
                    <dd className="whitespace-nowrap font-mono tabular-nums">{format(selected.month.metrics[field], unit)}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="mt-4 text-sm text-ink-soft">No metrics recorded for this month.</p>
            )}
          </div>
        </div>
      ) : (
        <p className="text-sm text-ink-soft">Monthly metrics have not loaded.</p>
      )}
    </section>
  );
}

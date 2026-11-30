import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client.api";

const fmtNum = (n) =>
  typeof n === "number" && Number.isFinite(n) ? n.toLocaleString() : "—";

const fmtMs = (n) =>
  typeof n === "number" && Number.isFinite(n) ? `${n.toFixed(3)} ms` : "—";

const StatCard = ({ label, value, note }) => (
  <div className="rounded-lg border border-border bg-bg-alt px-4 py-3">
    <p className="font-mono text-xs text-ink-soft">{label}</p>
    <p className="mt-1 font-display text-2xl">{value}</p>
    {note ? <p className="mt-1 text-xs text-ink-soft">{note}</p> : null}
  </div>
);

const TimingTable = ({ title, rows }) => (
  <div className="overflow-x-auto rounded-lg border border-border bg-bg-alt">
    <div className="border-b border-border px-4 py-2.5">
      <h2 className="font-mono text-xs uppercase tracking-wider text-ink-soft">
        {title}
      </h2>
    </div>
    <table className="w-full min-w-[600px] text-left text-sm">
      <thead className="border-b border-border font-mono text-xs text-ink-soft">
        <tr>
          <th className="px-4 py-2">stage</th>
          <th className="px-4 py-2">samples</th>
          <th className="px-4 py-2">avg</th>
          <th className="px-4 py-2">p50</th>
          <th className="px-4 py-2">p95</th>
          <th className="px-4 py-2">p99</th>
          <th className="px-4 py-2">max</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, s]) => (
          <tr key={label} className="border-t border-border">
            <td className="px-4 py-2 font-medium">{label}</td>
            <td className="px-4 py-2 font-mono text-xs">{fmtNum(s?.count)}</td>
            <td className="px-4 py-2 font-mono text-xs">{fmtMs(s?.avgMs)}</td>
            <td className="px-4 py-2 font-mono text-xs">{fmtMs(s?.p50Ms)}</td>
            <td className="px-4 py-2 font-mono text-xs">{fmtMs(s?.p95Ms)}</td>
            <td className="px-4 py-2 font-mono text-xs">{fmtMs(s?.p99Ms)}</td>
            <td className="px-4 py-2 font-mono text-xs">{fmtMs(s?.maxMs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

export default function TempMetrics() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await api("/temp-metrics");
      setData(res?.data ?? null);
      setError("");
    } catch (err) {
      setError(err?.data?.message || err?.message || "Metrics unavailable.");
    }
  }, []);

  const handleReset = async () => {
    try {
      await api("/temp-metrics/reset", { method: "POST" });
      await load();
    } catch (err) {
      setError(err?.data?.message || err?.message || "Unable to reset.");
    }
  };

  useEffect(() => {
    let active = true;
    api("/temp-metrics")
      .then((res) => {
        if (!active) return;
        setData(res?.data ?? null);
        setError("");
      })
      .catch((err) => {
        if (!active) return;
        setError(err?.data?.message || err?.message || "Metrics unavailable.");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const id = setInterval(load, 2000);
    return () => clearInterval(id);
  }, [autoRefresh, load]);

  const c = data?.counts ?? {};
  const ct = data?.createTimings ?? {};
  const rt = data?.redirectTimings ?? {};
  const logs = Array.isArray(data?.recentLogs) ? data.recentLogs : [];

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-6 py-10 sm:px-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <span className="font-mono text-xs uppercase tracking-widest text-dirty">
            temp observability
          </span>
          <h1 className="mt-1 font-display text-3xl">
            Live Pipeline &amp; Stage Metrics
          </h1>
          <p className="text-xs text-ink-soft">
            Updated {data?.capturedAt ? new Date(data.capturedAt).toLocaleTimeString() : "—"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className="rounded-md border border-border px-3 py-1.5 font-mono text-xs hover:bg-bg-alt"
          >
            auto-refresh: {autoRefresh ? "on (2s)" : "off"}
          </button>
          <button
            type="button"
            onClick={load}
            className="rounded-md border border-border px-3 py-1.5 font-mono text-xs hover:bg-bg-alt"
          >
            refresh
          </button>
          <button
            type="button"
            onClick={handleReset}
            className="rounded-md border border-border px-3 py-1.5 font-mono text-xs hover:bg-bg-alt"
          >
            reset
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-dirty">
          {error}
        </p>
      ) : null}

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="total link entries"
          value={fmtNum(c.totalLinkEntries)}
          note={`public ${fmtNum(c.publicEntries)} · api ${fmtNum(c.apiEntries)}`}
        />
        <StatCard
          label="total link output"
          value={fmtNum(c.totalLinkOutput)}
          note={`new ${fmtNum(c.createdNew)} · deduped ${fmtNum(c.adoptedExisting)}`}
        />
        <StatCard
          label="api output"
          value={fmtNum(c.apiOutput)}
          note={`quota 429 ${fmtNum(c.apiQuotaRejected)} · auth 401/403 ${fmtNum(c.apiAuthRejected)}`}
        />
        <StatCard
          label="rejections / limits"
          value={`${fmtNum(c.validationRejected)} / ${fmtNum(c.rateLimited429)}`}
          note={`400 validation / 429 rate-limit · 5xx ${fmtNum(c.errors5xx)}`}
        />
        <StatCard
          label="redirect attempts"
          value={fmtNum(c.redirectAttempts)}
          note={`success ${fmtNum(c.redirectSuccess)} · 404 ${fmtNum(c.redirect404)} · 410 ${fmtNum(c.redirect410)}`}
        />
        <StatCard
          label="hot cache hits (Redis)"
          value={fmtNum(c.redirectHotCacheHits)}
          note={`cold Mongo hits ${fmtNum(c.redirectColdMongoHits)}`}
        />
        <StatCard
          label="negative cache hits"
          value={fmtNum(c.redirectNegativeCacheHits)}
          note={`invalid format ${fmtNum(c.redirectInvalidFormat)}`}
        />
        <StatCard
          label="turnstile rejected"
          value={fmtNum(c.turnstileRejected)}
          note="403 verification failures"
        />
      </section>

      <TimingTable
        title="Link Creation Stage Timings (ms)"
        rows={[
          ["1. Validation (shape + host + blocklist)", ct.validation],
          ["2. Link Cleaning (unwrap + rules + allowlist)", ct.cleaning],
          ["3. Dedupe Lookup (urlHash)", ct.dedupe],
          ["4. Short-Code Generation (salt + HMAC)", ct.codegen],
          ["5. DB Write / Adoption (Mongo)", ct.dbInsert],
          ["Total Time to User (HTTP response)", ct.totalToUser],
        ]}
      />

      <TimingTable
        title="Redirect Stage Timings (ms)"
        rows={[
          ["1. Cache Lookup (Redis / preflight)", rt.cacheLookup],
          ["2. Cold DB Lookup (Mongo)", rt.mongoLookup],
          ["3. Decrypt & Re-validate", rt.decryptValidate],
          ["4. Total Server Lookup", rt.totalLookup],
          ["5. Browser Total (Lookup -> Replace)", rt.clientRedirectToUser],
        ]}
      />

      <section className="overflow-x-auto rounded-lg border border-border bg-bg-alt">
        <div className="border-b border-border px-4 py-2.5">
          <h2 className="font-mono text-xs uppercase tracking-wider text-ink-soft">
            Recent Events (Redacted, last 50)
          </h2>
        </div>
        <table className="w-full min-w-[600px] text-left text-xs">
          <thead className="border-b border-border font-mono text-ink-soft">
            <tr>
              <th className="px-4 py-2">time</th>
              <th className="px-4 py-2">kind</th>
              <th className="px-4 py-2">source</th>
              <th className="px-4 py-2">status</th>
              <th className="px-4 py-2">outcome</th>
              <th className="px-4 py-2">timings (ms)</th>
            </tr>
          </thead>
          <tbody>
            {logs.length === 0 ? (
              <tr>
                <td className="px-4 py-3 text-ink-soft" colSpan={6}>
                  No requests recorded yet.
                </td>
              </tr>
            ) : (
              logs.map((entry, idx) => (
                <tr key={`${entry.at}-${idx}`} className="border-t border-border">
                  <td className="whitespace-nowrap px-4 py-2 font-mono">
                    {new Date(entry.at).toLocaleTimeString()}
                  </td>
                  <td className="px-4 py-2 font-mono">{entry.kind}</td>
                  <td className="px-4 py-2 font-mono">{entry.source}</td>
                  <td className="px-4 py-2 font-mono">{entry.status}</td>
                  <td className="px-4 py-2 font-mono">{entry.outcome}</td>
                  <td className="px-4 py-2 font-mono text-ink-soft">
                    {JSON.stringify(entry.timings)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </main>
  );
}

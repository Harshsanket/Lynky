import { useEffect, useRef, useState } from "react";

const HOUR_MS = 60 * 60_000;
const nextHour = (time) => (Math.floor(time / HOUR_MS) + 1) * HOUR_MS;

export default function MetricsRefresh({ hourly, onRefresh, onExpired }) {
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const refreshing = useRef(false);

  useEffect(() => {
    if (!hourly) return;

    // The clock describes the server's job. Only the button loads a snapshot.
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };

    const timer = setInterval(tick, 1_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [hourly]);

  const refresh = async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const result = await onRefresh();
      if (!result) return;
      const { drained, mayHaveMore, continuationScheduled } = result;
      if (drained === undefined) setMessage("Loaded the latest stored metrics.");
      else if (!drained) setMessage("Metrics are up to date. The queue was empty.");
      else if (continuationScheduled) setMessage("Metrics refreshed. Another batch is scheduled.");
      else if (mayHaveMore) setMessage("Metrics refreshed. More batches may be queued.");
      else setMessage("Metrics refreshed.");
    } catch (failure) {
      if (failure.status === 401) onExpired();
      else setError(failure.message || "Unable to refresh metrics.");
    } finally {
      refreshing.current = false;
      setBusy(false);
    }
  };

  const next = nextHour(now);
  const seconds = Math.ceil((next - now) / 1_000);
  const countdown = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <button
        type="button"
        disabled={busy}
        onClick={refresh}
        className="border border-border bg-white px-3 py-2 text-sm hover:text-clean disabled:opacity-60"
      >
        {busy ? "Refreshing metrics…" : "Refresh metrics now"}
      </button>
      {hourly ? (
        <p className="text-sm text-ink-soft">
          Next server rollup at{" "}
          <time dateTime={new Date(next).toISOString()}>
            {new Date(next).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </time>
          {" · "}<span role="timer" className="font-mono">{countdown}</span>
        </p>
      ) : (
        <p className="text-sm text-ink-soft">Hourly server rollups are disabled.</p>
      )}
      {message && <p role="status" className="w-full text-sm text-ink-soft">{message}</p>}
      {error && <p role="alert" className="w-full text-sm text-dirty">{error}</p>}
    </div>
  );
}

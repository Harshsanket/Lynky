import { useEffect, useRef, useState } from "react";

const HOUR_MS = 60 * 60_000;
const DELIVERY_GRACE_MS = 60_000;
const nextHour = (time) => (Math.floor(time / HOUR_MS) + 1) * HOUR_MS;

export default function MetricsRefresh({ hourly, onRefresh, onScheduledRefresh, onExpired }) {
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const refreshing = useRef(false);

  useEffect(() => {
    if (!hourly) return;

    let due = nextHour(Date.now() - DELIVERY_GRACE_MS) + DELIVERY_GRACE_MS;
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      const time = Date.now();
      setNow(time);

      if (time >= due) {
        due = nextHour(time - DELIVERY_GRACE_MS) + DELIVERY_GRACE_MS;
        if (!refreshing.current) onScheduledRefresh();
      }
    };

    const timer = setInterval(tick, 1_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [hourly, onScheduledRefresh]);

  const refresh = async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const { drained, mayHaveMore, continuationScheduled } = await onRefresh();
      if (!drained) setMessage("Metrics are up to date. The queue was empty.");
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
        disabled={busy || !hourly}
        onClick={refresh}
        className="border border-border bg-white px-3 py-2 text-sm hover:text-clean disabled:opacity-60"
      >
        {busy ? "Refreshing metrics…" : "Refresh metrics now"}
      </button>
      {hourly ? (
        <p className="text-sm text-ink-soft">
          Next scheduled refresh at{" "}
          <time dateTime={new Date(next).toISOString()}>
            {new Date(next).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </time>
          {" · "}<span role="timer" className="font-mono">{countdown}</span>
        </p>
      ) : (
        <p className="text-sm text-ink-soft">Hourly metrics refresh is disabled.</p>
      )}
      {message && <p role="status" className="w-full text-sm text-ink-soft">{message}</p>}
      {error && <p role="alert" className="w-full text-sm text-dirty">{error}</p>}
    </div>
  );
}

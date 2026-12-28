import { useCallback, useEffect, useRef, useState } from "react";
import {
  getAdminApiKeys,
  getAdminDashboard,
  getAdminMetrics,
  getAdminProviderUsage,
  refreshAdminMetrics,
} from "../../api/admin.api";
import MonthlyMetrics from "../MonthlyMetrics";
import MetricsRefresh from "../MetricsRefresh";
import BenchmarkTables from "../BenchmarkTables";
import GuideLink from "../GuideLink";
import SysadminPage from "../SysadminPage";
import ProviderUsage from "../ProviderUsage";
import DisableLink from "./DisableLink";
import ApiKeys from "./ApiKeys";
import RecentErrors from "./RecentErrors";
import TrafficOverview from "./TrafficOverview";
import { sectionClass, formatWhen } from "./display";

export default function Dashboard({ session, onExpired, onLogout }) {
  const { csrfToken } = session;
  const [metrics, setMetrics] = useState(null);
  const [readings, setReadings] = useState(null);
  const [providerError, setProviderError] = useState("");
  const [checkedAt, setCheckedAt] = useState(null);
  const [apiKeys, setApiKeys] = useState([]);
  const [keysError, setKeysError] = useState("");
  const [error, setError] = useState("");
  const metricsRequest = useRef(null);
  const loadDashboard = useCallback(async (mode = "open") => {
    metricsRequest.current?.abort();
    const controller = new AbortController();
    metricsRequest.current = controller;
    const { signal } = controller;

    const providers = getAdminProviderUsage(csrfToken, signal).then(({ data }) => {
      if (signal.aborted) return;
      setReadings(data);
      setProviderError("");
    }).catch((failure) => {
      if (signal.aborted) return;
      if (failure.status === 401) onExpired();
      else setProviderError("Unable to load provider usage.");
    });

    const { data } = await (mode === "open" ? getAdminDashboard(signal)
      : mode === "drain" ? refreshAdminMetrics(csrfToken, signal)
      : getAdminMetrics(signal));
    if (signal.aborted) return;
    if (mode === "open") {
      if (data.keys) setApiKeys(data.keys);
      setKeysError(data.keys ? "" : "Unable to load API keys.");
    }
    const snapshot = mode === "read" ? data : data.metrics;
    if (snapshot) {
      setMetrics(snapshot);
      setCheckedAt(new Date());
    }
    setError(snapshot ? "" : "Metrics are unavailable.");
    await providers;
    return data;
  }, [csrfToken, onExpired]);

  const loadKeys = useCallback(async () => {
    const { data } = await getAdminApiKeys();
    setApiKeys(Array.isArray(data?.keys) ? data.keys : []);
    setKeysError("");
  }, []);

  const handleDashboardError = useCallback((failure) => {
    if (failure.status === 401) onExpired();
    else setError(failure.message);
  }, [onExpired]);

  // Defer a hidden tab's first load. Session checks and later tab changes
  // never reload the dashboard. The microtask skips StrictMode's first mount.
  useEffect(() => {
    let active = true;
    const loadWhenVisible = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", loadWhenVisible);
      Promise.resolve().then(() => {
        if (active) return loadDashboard();
      }).catch((failure) => {
        if (active) handleDashboardError(failure);
      });
    };
    document.addEventListener("visibilitychange", loadWhenVisible);
    loadWhenVisible();
    return () => {
      active = false;
      metricsRequest.current?.abort();
      document.removeEventListener("visibilitychange", loadWhenVisible);
    };
  }, [handleDashboardError, loadDashboard]);

  return (
    <SysadminPage
      title="Sysadmin dashboard"
      wide
      intro={<>
        <p>Signed in {formatWhen(session.loggedInAt)} · Last seen {formatWhen(session.lastSeenAt)}</p>
        <p className="mt-1 text-xs">15-minute idle timeout · 2-hour session limit</p>
      </>}
      action={<button
        type="button"
        onClick={onLogout}
        className="border border-border bg-white px-4 py-2.5 text-sm font-medium hover:text-clean"
      >
        Sign out
      </button>}
    >
      {metrics && (
        <div className="grid gap-2">
          <MetricsRefresh
            hourly={metrics.hourlyRefresh}
            onRefresh={() => loadDashboard(metrics.mode === "stream" ? "drain" : "read")}
            onExpired={onExpired}
          />
          <p className="text-xs text-ink-soft">Metrics checked {formatWhen(checkedAt)} · Refresh manually for updates.</p>
        </div>
      )}
      <ProviderUsage readings={readings} error={providerError} />

      {error ? (
        <div className="flex items-center gap-3 text-sm text-dirty">
          <p role="alert">{error}</p>
          <button
            type="button"
            onClick={() => {
              setError("");
              void loadDashboard().catch(handleDashboardError);
            }}
            className="border border-border px-2 py-0.5 font-mono text-xs text-ink hover:bg-bg-alt"
          >
            retry
          </button>
        </div>
      ) : null}

      <DisableLink csrfToken={csrfToken} onExpired={onExpired} />

      <ApiKeys
        apiKeys={apiKeys}
        keysError={keysError}
        setKeysError={setKeysError}
        loadKeys={loadKeys}
        session={session}
        onExpired={onExpired}
      />

      <MonthlyMetrics current={metrics?.monthlyMetrics} onExpired={onExpired} />

      <TrafficOverview metrics={metrics} />

      <section className={sectionClass}>
        <div>
          <h2 className="font-display text-2xl">Benchmark report</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Historical production measurements from the engineering blog.
            This run predates the current redirect verification.
          </p>
        </div>
        <BenchmarkTables />
        <GuideLink to="/blog#latency" label="Read the engineering benchmark">
          See how the tests were run and what changed.
        </GuideLink>
      </section>

      <RecentErrors onExpired={onExpired} />
    </SysadminPage>
  );
}

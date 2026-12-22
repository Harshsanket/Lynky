import { useCallback, useEffect, useRef, useState } from "react";
import {
  getAdminApiKeys,
  getAdminDashboard,
  getAdminMetrics,
  refreshAdminMetrics,
} from "../../api/admin.api";
import MonthlyMetrics from "../MonthlyMetrics";
import MetricsRefresh from "../MetricsRefresh";
import BenchmarkTables from "../BenchmarkTables";
import GuideLink from "../GuideLink";
import SysadminPage from "../SysadminPage";
import ProviderUsage from "../ProviderUsage";
import ApiKeys from "./ApiKeys";
import RecentErrors from "./RecentErrors";
import TrafficOverview from "./TrafficOverview";
import { sectionClass, formatWhen } from "./display";

export default function Dashboard({ session, onExpired, onLogout }) {
  const [metrics, setMetrics] = useState(null);
  const [apiKeys, setApiKeys] = useState([]);
  const [keysError, setKeysError] = useState("");
  const [error, setError] = useState("");
  const metricsRequest = useRef(null);
  const loadMetrics = useCallback(async (includeKeys = false) => {
    metricsRequest.current?.abort();
    const controller = new AbortController();
    metricsRequest.current = controller;
    try {
      const { data } = await (includeKeys ? getAdminDashboard : getAdminMetrics)(controller.signal);
      if (controller.signal.aborted) return;
      if (includeKeys) {
        if (data.metrics) setMetrics(data.metrics);
        setError(data.metrics ? "" : "Metrics are unavailable.");
        if (data.keys) setApiKeys(data.keys);
        setKeysError(data.keys ? "" : "Unable to load API keys.");
      } else {
        setMetrics(data);
        setError("");
      }
    } catch (failure) {
      if (!controller.signal.aborted) throw failure;
    } finally {
      if (metricsRequest.current === controller) metricsRequest.current = null;
    }
  }, []);

  const loadKeys = useCallback(async () => {
    const { data } = await getAdminApiKeys();
    setApiKeys(Array.isArray(data?.keys) ? data.keys : []);
    setKeysError("");
  }, []);

  const handleDashboardError = useCallback((failure) => {
    if (failure.status === 401) onExpired();
    else setError(failure.message);
  }, [onExpired]);

  // Allow a cold instance to finish its first background write without
  // making every dashboard read wait for a sample.
  const awaitingFirstSample = metrics?.awaitingFirstSample;
  useEffect(() => {
    if (!awaitingFirstSample) return;
    const timer = setTimeout(() => {
      if (!metricsRequest.current && document.visibilityState === "visible") {
        void loadMetrics().catch(handleDashboardError);
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [awaitingFirstSample, handleDashboardError, loadMetrics]);

  const loadDashboard = useCallback(async () => {
    if (document.visibilityState !== "visible") return;
    await loadMetrics(true);
  }, [loadMetrics]);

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

  const refreshScheduledMetrics = useCallback(() => {
    void loadMetrics().catch(handleDashboardError);
  }, [handleDashboardError, loadMetrics]);

  const flushMetrics = async () => {
    metricsRequest.current?.abort();
    const { data } = await refreshAdminMetrics(session.csrfToken);
    setMetrics(data.metrics);
    setError("");
    return data;
  };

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
      <ProviderUsage csrfToken={session.csrfToken} onExpired={onExpired} />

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

      <ApiKeys
        apiKeys={apiKeys}
        keysError={keysError}
        setKeysError={setKeysError}
        loadKeys={loadKeys}
        session={session}
        onExpired={onExpired}
      />

      {metrics && (
        <MetricsRefresh
          hourly={metrics.hourlyRefresh}
          onRefresh={flushMetrics}
          onScheduledRefresh={refreshScheduledMetrics}
          onExpired={onExpired}
        />
      )}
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

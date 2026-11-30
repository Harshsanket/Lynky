import { useCallback, useEffect, useRef, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import {
  getPasskeyOptions,
  markAdminActivity,
  verifyPasskey,
  adminLogout,
  createApiKey,
  deleteApiKey,
  getAdminApiKeys,
  getAdminDashboard,
  getAdminMetrics,
  getAdminSession,
  refreshAdminMetrics,
  resetApiKeyUsage,
  setApiKeyStatus,
} from "../api/admin.api";
import { buildApiKeyMailto } from "../lib/api-key-mail";
import { SITE_URL } from "../lib/config";
import MonthlyMetrics from "../components/MonthlyMetrics";
import MetricsRefresh from "../components/MetricsRefresh";
import BenchmarkTables from "../components/BenchmarkTables";
import GuideLink from "../components/GuideLink";
import SysadminPage from "../components/SysadminPage";
import ProviderUsage from "../components/ProviderUsage";

const cardClass = "border border-border bg-white px-4 py-3";
const sectionClass = "flex min-w-0 flex-col gap-4 border-t border-border pt-8";

const formatNumber = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString()
    : "—";

const formatWhen = (value) =>
  value ? new Date(value).toLocaleString() : "—";

const Sparkline = ({ values, color = "var(--color-clean)" }) => {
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

const SysAdminDashboard = ({ session, onExpired, onLogout }) => {
  const [metrics, setMetrics] = useState(null);
  const [apiKeys, setApiKeys] = useState([]);
  const [keysError, setKeysError] = useState("");
  const [keyLabel, setKeyLabel] = useState("");
  const [generatedSecret, setGeneratedSecret] = useState(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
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

  const runKeyAction = async (action, fallback) => {
    if (keyBusy) return;

    setKeyBusy(true);
    setKeysError("");

    try {
      await action();
      await loadKeys();
    } catch (actionError) {
      if (actionError?.status === 401) {
        onExpired();
        return;
      }
      setKeysError(
        actionError?.data?.message ||
          actionError?.message ||
          fallback
      );
    } finally {
      setKeyBusy(false);
    }
  };

  const handleGenerate = async (event) => {
    event.preventDefault();

    if (keyBusy) return;

    const label = keyLabel.trim();

    if (!label) {
      setKeysError("A key name is required.");
      return;
    }

    setKeyBusy(true);
    setKeysError("");

    try {
      const response = await createApiKey(
        session?.csrfToken ?? "",
        label
      );
      const data = response?.data;

      if (!data?.secret) {
        throw new Error("Key creation returned no secret.");
      }

      setGeneratedSecret({
        secret: data.secret,
        apiBaseUrl: data.apiBaseUrl ?? "",
        monthlyLimit: data.key?.usage?.limit,
      });
      setSecretCopied(false);
      setKeyLabel("");
      await loadKeys();
    } catch (generateError) {
      if (generateError?.status === 401) {
        onExpired();
        return;
      }
      setKeysError(
        generateError?.data?.message ||
          generateError?.message ||
          "Unable to generate API key."
      );
    } finally {
      setKeyBusy(false);
    }
  };

  const handleResetUsage = (id) =>
    runKeyAction(
      () => resetApiKeyUsage(session?.csrfToken ?? "", id),
      "Unable to reset API key usage."
    );

  const handleSetStatus = (id, status) =>
    runKeyAction(
      () => setApiKeyStatus(session?.csrfToken ?? "", id, status),
      "Unable to update API key status."
    );

  const handleDelete = (id) => {
    const confirmed = window.confirm(
      "Delete this API key permanently? This cannot be undone."
    );

    if (!confirmed) return;

    return runKeyAction(
      () => deleteApiKey(session?.csrfToken ?? "", id),
      "Unable to delete API key."
    );
  };

  const handleCopySecret = async () => {
    if (!generatedSecret?.secret) return;

    try {
      await navigator.clipboard.writeText(generatedSecret.secret);
      setSecretCopied(true);
      setKeysError("");
      setTimeout(() => setSecretCopied(false), 1500);
    } catch {
      setSecretCopied(false);
      setKeysError("Unable to copy the key. Select and copy it manually.");
    }
  };

  const apiKeyMail = generatedSecret
    ? buildApiKeyMailto({
        secret: generatedSecret.secret,
        apiBaseUrl: generatedSecret.apiBaseUrl,
        apiGuideUrl: `${SITE_URL}/api`,
        monthlyLimit: generatedSecret.monthlyLimit,
      })
    : null;

  const stats = metrics?.stats ?? {};
  const cache = metrics?.cache ?? {};
  const errors = metrics?.errors ?? [];
  const shortCodeExhausted = metrics?.shortCodeExhausted ?? 0;
  const latency = metrics?.latency ?? {
    create: {},
    redirect: {},
  };
  const metricsTelemetry = Array.isArray(metrics?.telemetry)
    ? metrics.telemetry
    : [];
  const metricLagValues = metricsTelemetry.map((sample) => sample.eventLoopLagP99Ms).filter(Number.isFinite);
  const metricRssValues = metricsTelemetry.map((sample) => sample.rssMb).filter(Number.isFinite);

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

      <section className={sectionClass}>
        <h2 className="font-display text-2xl">API keys</h2>

        {keysError ? (
          <p role="alert" className="text-sm text-dirty">
            {keysError}
          </p>
        ) : null}

        <form
          onSubmit={handleGenerate}
          className="flex flex-wrap items-end gap-2"
        >
          <label className="flex w-full min-w-0 max-w-56 flex-col gap-1.5">
            <span className="font-mono text-xs text-ink-soft">
              Key name
            </span>
            <input
              value={keyLabel}
              maxLength={64}
              onChange={(event) => setKeyLabel(event.target.value)}
              placeholder="Key name (required)"
              className="border border-border bg-white px-3 py-2 text-sm outline-none focus:border-ink"
            />
          </label>
          <button
            type="submit"
            disabled={keyBusy || !keyLabel.trim()}
            className="bg-ink px-4 py-2.5 text-sm font-medium text-bg-alt transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {keyBusy ? "working…" : "Generate key"}
          </button>
        </form>

        {generatedSecret ? (
          <div
            className="border p-4"
            style={{
              borderColor: "var(--color-clean)",
              backgroundColor: "var(--color-clean-soft)",
            }}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-mono text-xs text-ink-soft">
                  New API key
                </p>
                <code
                  className="mt-2 block break-all font-mono text-xs"
                  style={{ color: "var(--color-ink)" }}
                >
                  {generatedSecret.secret}
                </code>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleCopySecret}
                  className="border border-border px-3 py-1.5 text-xs transition-colors hover:bg-bg-alt"
                >
                  {secretCopied ? "copied" : "copy"}
                </button>
                <a
                  href={apiKeyMail?.href ?? ""}
                  className="border border-border px-3 py-1.5 text-xs transition-colors hover:bg-bg-alt"
                >
                  Send by mail
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setGeneratedSecret(null);
                    setSecretCopied(false);
                  }}
                  className="border border-border px-3 py-1.5 text-xs transition-colors hover:bg-bg-alt"
                >
                  done
                </button>
              </div>
            </div>
            <p className="mt-3 text-xs text-ink-soft">
              Save this key now. Lynky shows it once.
            </p>
          </div>
        ) : null}

        {apiKeys.length === 0 ? (
          <p className="text-sm text-ink-soft">No API keys yet.</p>
        ) : (
          <div className="max-h-64 overflow-auto border border-border bg-white">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="sticky top-0 z-10 font-mono text-xs text-ink-soft">
                <tr>
                  <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">key</th>
                  <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">status</th>
                  <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">created</th>
                  <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">last used</th>
                  <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">usage</th>
                  <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">actions</th>
                </tr>
              </thead>
              <tbody>
                {apiKeys.map((key) => (
                  <tr key={key.id} className="border-t border-border">
                    <td className="px-3 py-2 text-sm">
                      <span>{key.label || "Legacy key"}</span>
                      <span className="font-mono text-xs text-[var(--color-ink-soft)]">
                        {" "}· {key.keyPrefix || "—"}
                      </span>
                    </td>
                    <td
                      className={`px-3 py-2 font-mono text-xs ${
                        key.status === "disabled"
                          ? "text-[var(--color-ink-soft)]"
                          : ""
                      }`}
                    >
                      {key.status}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">
                      {formatWhen(key.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">
                      {formatWhen(key.lastUsedAt)}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs">
                      <span className="block">
                        {formatNumber(key.usage?.current)} /{" "}
                        {formatNumber(key.usage?.limit)}
                      </span>
                      <span className="block text-ink-soft">
                        {key.usage?.month ?? "—"} · total{" "}
                        {formatNumber(key.usage?.total12m)}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-2">
                        {key.status === "active" ? (
                          <>
                            <button
                              type="button"
                              disabled={keyBusy}
                              onClick={() => handleResetUsage(key.id)}
                              className="border border-border px-2 py-1 text-xs transition-colors hover:bg-bg-alt disabled:opacity-60"
                            >
                              Reset usage
                            </button>
                            <button
                              type="button"
                              disabled={keyBusy}
                              onClick={() =>
                                handleSetStatus(key.id, "disabled")
                              }
                              className="border border-border px-2 py-1 text-xs transition-colors hover:bg-bg-alt disabled:opacity-60"
                            >
                              Disable
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={keyBusy}
                            onClick={() =>
                              handleSetStatus(key.id, "active")
                            }
                            className="border border-border px-2 py-1 text-xs transition-colors hover:bg-bg-alt disabled:opacity-60"
                          >
                            Enable
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={keyBusy}
                          onClick={() => handleDelete(key.id)}
                          className="border border-border px-2 py-1 text-xs transition-colors hover:bg-bg-alt disabled:opacity-60"
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {metrics && (
        <MetricsRefresh
          hourly={metrics.hourlyRefresh}
          onRefresh={flushMetrics}
          onScheduledRefresh={refreshScheduledMetrics}
          onExpired={onExpired}
        />
      )}
      <MonthlyMetrics current={metrics?.monthlyMetrics} onExpired={onExpired} />

      <section className={sectionClass}>
        <h2 className="font-display text-2xl">Traffic overview</h2>
        {stats.metricsRolledUpAt && (
          <p className="mb-3 text-sm text-ink-soft">
            Last rollup {new Date(stats.metricsRolledUpAt).toLocaleString()}.
          </p>
        )}
        {stats.metricsIncompleteMonths?.length > 0 && (
          <p role="status" className="mb-3 text-sm text-ink-soft">
            Some metrics are missing for {stats.metricsIncompleteMonths.join(", ")} (UTC).
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="total links created"
            value={formatNumber(stats.totalLinks)}
          />
          <MetricCard
            label="successful clicks"
            value={formatNumber(stats.totalClicksSuccess)}
          />
          <MetricCard
            label="short-link requests"
            value={formatNumber(stats.totalClicksAttempts)}
          />
          <MetricCard
            label="failed clicks"
            value={formatNumber(stats.totalClicksFailed)}
          />
          <MetricCard
            label="short-code exhaustion (24h)"
            value={formatNumber(shortCodeExhausted)}
            hint="real 503s after all attempts"
          />
          <MetricCard
            label="web and REST generation latency (24h)"
            value={`${formatNumber(latency.create?.avgMs)} ms`}
            hint={`min ${formatNumber(latency.create?.minMs)} / max ${formatNumber(latency.create?.maxMs)} ms`}
          />
          <MetricCard
            label="redirect latency (24h)"
            value={`${formatNumber(latency.redirect?.avgMs)} ms`}
            hint={`min ${formatNumber(latency.redirect?.minMs)} / max ${formatNumber(latency.redirect?.maxMs)} ms`}
          />
          <MetricCard
            label="cache hit / miss (24h)"
            value={`${formatNumber(cache.cacheHit)} / ${formatNumber(cache.cacheMiss)}`}
          />
        </div>
      </section>

      <section className={sectionClass}>
        <div>
          <h2 className="font-display text-2xl">Runtime telemetry (24h)</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Event-loop lag p99 is the delay that 99% of samples stayed at or below.
            RSS shows the RAM in use by the Node.js process.
          </p>
        </div>
        {metricsTelemetry.length === 0 ? (
          <p className="text-sm text-ink-soft">Samples are collected during development benchmark runs.</p>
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

      <section className={sectionClass}>
        <h2 className="font-display text-2xl">Recent errors (90d)</h2>

        {errors.length === 0 ? (
          <p className="text-sm text-ink-soft">No errors recorded.</p>
        ) : (
          <div className="overflow-x-auto border border-border bg-white">
            <div className="max-h-60 min-w-160 overflow-y-auto" aria-label="Recent errors" role="region" tabIndex={0}>
              <table className="w-full whitespace-nowrap text-left text-sm">
                <thead className="sticky top-0 z-10 font-mono text-xs text-ink-soft">
                  <tr className="h-10">
                    <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">time</th>
                    <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">route</th>
                    <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">status</th>
                    <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">code</th>
                    <th className="border-b border-[var(--color-border)] bg-[var(--color-bg-alt)] px-3 py-2">request</th>
                  </tr>
                </thead>
                <tbody>
                  {errors.map((entry) => (
                    <tr
                      key={`${entry._id ?? entry.at}-${entry.requestId ?? ""}`}
                      className="h-10 border-t border-border"
                    >
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">
                        {new Date(entry.at).toLocaleString()}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {entry.route}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {entry.status}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {entry.errorCode ?? "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {entry.requestId ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </SysadminPage>
  );
};

const withBrowserDeadline = (data) => ({
  ...data,
  browserDeadline: Date.now() + Math.max(0, Date.parse(data.expiresAt) - Date.parse(data.serverTime)),
});

export default function SysAdmin() {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const csrfToken = session?.csrfToken;
  const deadline = session?.browserDeadline;

  const lock = useCallback(() => {
    setSession(null);
    setError("Session ended. Sign in again.");
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(async () => {
      if (!active) return;
      const { data } = await getAdminSession();
      if (active && data?.authenticated) setSession(withBrowserDeadline(data));
    }).catch((failure) => {
      if (active) setError(failure.message);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!deadline) return undefined;
    const checkDeadline = () => { if (Date.now() >= deadline) lock(); };
    const timeout = setTimeout(checkDeadline, Math.max(0, deadline - Date.now()));
    document.addEventListener("visibilitychange", checkDeadline);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", checkDeadline);
    };
  }, [deadline, lock]);

  useEffect(() => {
    if (!csrfToken) return undefined;
    let active = true;
    let timer;
    let checking = false;
    let lastValidation = performance.now();
    let lastCheck = lastValidation;
    let lastActivity = 0;
    const scheduleCheck = () => {
      clearTimeout(timer);
      if (!active || document.visibilityState !== "visible" || checking) return;
      const nextCheck = Math.max(lastValidation, lastCheck) + 60_000;
      timer = setTimeout(check, Math.max(0, nextCheck - performance.now()));
    };
    const refresh = async (request) => {
      const startedAt = performance.now();
      try {
        const { data } = await request();
        if (!active) return;
        if (!data?.authenticated || data.csrfToken !== csrfToken) { lock(); return; }
        lastValidation = Math.max(lastValidation, startedAt);
        setSession((previous) => previous?.csrfToken === csrfToken && data.lastSeenAt >= previous.lastSeenAt
          ? withBrowserDeadline(data) : previous);
      } catch (failure) {
        if (active && failure.status === 401) lock();
      }
    };
    async function check() {
      if (document.visibilityState !== "visible" || checking) return;
      checking = true;
      lastCheck = performance.now();
      await refresh(getAdminSession);
      checking = false;
      scheduleCheck();
    }
    const visibilityChanged = () => {
      if (document.visibilityState === "visible") void check();
      else clearTimeout(timer);
    };
    const activity = () => {
      const now = Date.now();
      if (now - lastActivity < 15_000 || document.visibilityState !== "visible") return;
      lastActivity = now;
      void refresh(() => markAdminActivity(csrfToken)).then(scheduleCheck);
    };
    scheduleCheck();
    document.addEventListener("visibilitychange", visibilityChanged);
    document.addEventListener("pointerdown", activity);
    document.addEventListener("keydown", activity);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
      document.removeEventListener("pointerdown", activity);
      document.removeEventListener("keydown", activity);
    };
  }, [csrfToken, lock]);

  const signIn = async () => {
    if (pending.current) return;
    pending.current = true;
    setError("");
    setBusy(true);
    try {
      const { data } = await getPasskeyOptions("passkey");
      const credential = await startAuthentication({ optionsJSON: data.options });
      const verified = await verifyPasskey("passkey", data.challengeId, credential);
      setSession(withBrowserDeadline(verified.data));
    } catch (failure) {
      setError(failure.name === "NotAllowedError" ? "Passkey sign-in was cancelled or timed out." : failure.message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const signOut = async () => {
    try {
      await adminLogout(csrfToken);
      setSession(null);
      setError("");
    } catch (failure) {
      if (failure.status === 401) lock();
      else setError(failure.message);
    }
  };

  if (session?.authenticated) {
    return <>
      {error && <p role="alert" className="mx-auto pt-4 text-sm text-dirty">{error}</p>}
      <SysAdminDashboard session={session} onExpired={lock} onLogout={signOut} />
    </>;
  }

  return (
    <SysadminPage title="Sysadmin" intro="Sign in to manage API keys and view Lynky’s operating metrics.">
      <div className="grid max-w-xl gap-3 border-t border-border pt-8">
        <div className="flex flex-col items-start gap-4 border border-border bg-white p-5 sm:p-6">
          {error && <p role="alert" className="text-sm text-dirty">{error}</p>}
          <button
            type="button"
            disabled={busy || loading}
            onClick={signIn}
            className="bg-ink px-4 py-2.5 text-sm font-medium text-bg-alt hover:opacity-90 disabled:opacity-60"
          >
            {loading ? "Checking session…" : busy ? "Waiting for passkey…" : "Sign in with passkey"}
          </button>
        </div>
        <GuideLink to="/sysadmin/setup" label="Set up your first passkey">
          Use a one-time token from the operator.
        </GuideLink>
        <GuideLink to="/sysadmin/recover" label="Can’t sign in?">
          Use your backup code to replace the passkey.
        </GuideLink>
      </div>
    </SysadminPage>
  );
}

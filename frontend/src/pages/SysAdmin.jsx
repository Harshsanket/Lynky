import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import {
  getPasskeyOptions,
  markAdminActivity,
  verifyPasskey,
  adminLogout,
  getAdminSession,
} from "../api/admin.api";
import GuideLink from "../components/GuideLink";
import SysadminPage from "../components/SysadminPage";

const SysAdminDashboard = lazy(() => import("../components/sysadmin/Dashboard"));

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
      <Suspense fallback={<p role="status">Loading dashboard…</p>}>
        <SysAdminDashboard session={session} onExpired={lock} onLogout={signOut} />
      </Suspense>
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

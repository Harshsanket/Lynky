import { api } from "../api/client.api.js";
import { loadTurnstileScript } from "../lib/turnstile.js";
import { beginMissingLinkVisit, forgetMissingLink, checkAfterVerification, rememberConfirmedMiss } from "../lib/missing-links.js";
import "./redirect.css";

const siteKey = (import.meta.env.VITE_TURNSTILE_REDIRECT_SITE_KEY ?? "").trim();
const verificationUnavailable = import.meta.env.PROD && !siteKey;
const mark = (stage) => performance.mark(`lynky.redirect.${stage}`);
const verificationFailed = "Verification failed. Please try again.";

export function mountRedirect(root, code) {
  if (!code) {
    root.innerHTML = `<main class="redirect-card" aria-label="Lynky">
      <h1>This link went missing.</h1><p>The short link is unavailable or expired.</p>
      <a href="/">Back to Lynky</a>
    </main>`;
    return () => { root.replaceChildren(); };
  }

  root.innerHTML = `<main class="redirect-card" aria-label="Lynky">
    <span class="redirect-mark" aria-hidden="true">✓</span>
    <div role="status" aria-live="polite">
      <h1>Checking this link</h1>
      <p hidden></p>
    </div>
    <div class="redirect-widget"></div>
    <span class="redirect-spinner" aria-hidden="true"></span>
    <button type="button" hidden>Try again</button>
    <a href="/" hidden>Back to Lynky</a>
  </main>`;

  const heading = root.querySelector("h1");
  const description = root.querySelector("p");
  const widget = root.querySelector(".redirect-widget");
  const spinner = root.querySelector(".redirect-spinner");
  const retry = root.querySelector("button");
  const home = root.querySelector("a");
  let stopAttempt = () => {};

  function show(title, message = "", state = "waiting") {
    heading.textContent = title;
    description.textContent = message;
    description.hidden = !message;
    spinner.hidden = state !== "waiting";
    widget.hidden = state === "error" || state === "missing";
    retry.hidden = state !== "error" || verificationUnavailable;
    home.hidden = state !== "missing";
  }

  const showMissing = () => show("This link went missing.", "The short link is unavailable or expired.", "missing");

  async function verify() {
    stopAttempt();
    const controller = new AbortController();
    const { signal } = controller;
    mark("attempt");
    const startedAt = performance.now();
    let settled = false;
    let turnstile;
    let widgetId;

    stopAttempt = () => {
      controller.abort();
      if (widgetId !== undefined) turnstile.remove(widgetId);
    };
    function showCooldown(deadline) {
      const retryTime = new Date(deadline).toLocaleTimeString();
      show("This link is on cooldown", `You can check this link again at ${retryTime}.`, "missing");
      const timer = setTimeout(() => {
        show("You can retry this link", "Check whether the link is available now.", "missing");
        retry.hidden = false;
      }, Math.max(0, deadline - Date.now()));
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }

    const { cached, challenge, cooldownUntil } = await beginMissingLinkVisit(code);
    if (signal.aborted) return;
    mark("visit-checked");
    if (cooldownUntil) {
      showCooldown(cooldownUntil);
      return;
    }
    if (cached && !challenge) {
      showMissing();
      return;
    }
    if (verificationUnavailable || (challenge && !siteKey)) {
      show("Could not open this link", "Verification is temporarily unavailable.", "error");
      return;
    }
    if (challenge) show("Verify to continue", "Complete the check to retry this link.", "challenge");
    else show("Checking this link");

    const fail = (message) => {
      if (signal.aborted || settled) return;
      settled = true;
      show("Could not open this link", message, "error");
    };
    let challenged = challenge;
    const resolve = async (turnstileToken) => {
      if (signal.aborted || settled) return;
      settled = true;
      // A challenge on a cached miss can finish locally. A destination still
      // requires a verified POST once the miss expires.
      if (turnstileToken) mark("token");
      const passedChallenge = challenged && Boolean(turnstileToken);
      const current = await checkAfterVerification(code, passedChallenge);
      if (signal.aborted) return;
      if (current.cooldownUntil) {
        showCooldown(current.cooldownUntil);
        return;
      }
      if (current.cached) {
        showMissing();
        return;
      }
      show("Checking this link");
      mark("post-start");
      const requestStart = performance.now();
      try {
        const response = await api(`/r/${encodeURIComponent(code)}`, {
          method: "POST",
          body: JSON.stringify({ turnstileToken }),
          signal,
        }).finally(() => mark("post-end"));
        if (signal.aborted) return;

        const destination = new URL(response?.data?.url);
        if (destination.protocol !== "https:" && destination.protocol !== "http:") {
          throw new Error("Invalid redirect destination");
        }

        if (import.meta.env.DEV && navigator.sendBeacon) {
          try {
            const payload = JSON.stringify({ totalMs: performance.now() - startedAt });
            navigator.sendBeacon(`${import.meta.env.VITE_API_URL}/temp-metrics/client-redirect`,
              new Blob([payload], { type: "application/json" }));
          } catch {
            // Local diagnostics cannot block navigation.
          }
        }
        mark("cleanup-start");
        await forgetMissingLink(code);
        if (!signal.aborted) {
          mark("handoff");
          window.location.replace(destination.href);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error?.status === 404 || error?.status === 410) {
          if (error.status === 404 && error.data?.success === false && error.data.code === "short_link_missing"
              && Number.isFinite(error.data.cacheForMs) && error.data.cacheForMs >= 0) {
            // Deduct transit time so an older server miss never gains a new TTL.
            const remaining = Math.min(10_000, error.data.cacheForMs) - (performance.now() - requestStart);
            const deadline = await rememberConfirmedMiss(code, Date.now() + Math.max(0, Math.floor(remaining)), passedChallenge);
            if (signal.aborted) return;
            if (deadline) {
              showCooldown(deadline);
              return;
            }
          }
          if (!signal.aborted) showMissing();
        } else {
          show("Could not open this link", error?.data?.message || "Unable to open this link. Please try again.", "error");
        }
      }
    };

    if (!siteKey) {
      void resolve();
      return;
    }

    loadTurnstileScript().then((instance) => {
      if (signal.aborted) return;
      mark("script-ready");
      turnstile = instance;
      mark("widget-render");
      widgetId = turnstile.render(widget, {
        sitekey: siteKey,
        action: "redirect",
        cData: code,
        appearance: challenge ? "always" : "interaction-only",
        size: "compact",
        retry: "never",
        "refresh-expired": "manual",
        "refresh-timeout": "manual",
        "before-interactive-callback": () => {
          if (signal.aborted || settled) return;
          mark("interactive");
          challenged = true;
          show("Verify to continue", "Complete the check to open this link.", "challenge");
        },
        callback: resolve,
        "expired-callback": () => fail("Verification expired. Please try again."),
        "timeout-callback": () => fail("Verification timed out. Please try again."),
        "unsupported-callback": () => fail("This browser could not verify your visit."),
        "error-callback": () => {
          fail(verificationFailed);
          return true;
        },
      });
    }).catch(() => fail(verificationFailed));
  }

  retry.addEventListener("click", verify);
  verify();
  return () => {
    retry.removeEventListener("click", verify);
    stopAttempt();
    root.replaceChildren();
  };
}

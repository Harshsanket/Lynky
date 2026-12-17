import { api } from "../api/client.api.js";
import { loadTurnstileScript } from "../lib/turnstile.js";
import { beginMissingLinkVisit, forgetMissingLink, checkAfterVerification, rememberConfirmedMiss } from "../lib/missing-links.js";
import "./redirect.css";

const verificationEnabled = import.meta.env.VITE_TURNSTILE_REDIRECT_ENABLED?.trim() === "true";
const siteKey = import.meta.env.VITE_TURNSTILE_REDIRECT_SITE_KEY?.trim();
const mark = (stage) => performance.mark(`lynky.redirect.${stage}`);
const verificationFailed = "Verification failed. Please try again.";
const checkingMessage = "You’ll be redirected automatically.";

export function mountRedirect(root, code) {
  root.innerHTML = `<div class="redirect-page">
    <main class="redirect-main">
      <div class="redirect-card" data-state="waiting">
        <span class="redirect-mark" aria-hidden="true">
          <svg width="40" height="40" viewBox="0 0 48 48" fill="none" stroke="currentColor"
            stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" focusable="false">
            <path d="M24 5c5 4 10 6 16 7v10c0 10-6.5 17-16 21-9.5-4-16-11-16-21V12c6-1 11-3 16-7Z" />
            <path class="redirect-mark-check" d="m17 24 5 5 9-10" />
            <path class="redirect-mark-alert" d="M24 17v8m0 5v.5" />
          </svg>
        </span>
        <p class="redirect-credit">Protected by <strong>lynky</strong></p>
        <div class="redirect-status" role="status" aria-atomic="true">
          <h1>Checking this link</h1>
          <p>${checkingMessage}</p>
        </div>
        ${verificationEnabled ? '<div class="redirect-widget"></div>' : ""}
        <span class="redirect-spinner" aria-hidden="true"></span>
        <div class="redirect-actions">
          <button type="button" hidden>Try again</button>
        </div>
      </div>
    </main>
  </div>`;

  const card = root.querySelector(".redirect-card");
  const heading = card.querySelector("h1");
  const description = card.querySelector(".redirect-status p");
  const widget = card.querySelector(".redirect-widget");
  const spinner = card.querySelector(".redirect-spinner");
  const retry = card.querySelector("button");
  let stopAttempt = () => {};

  function show(title, message = checkingMessage, state = "waiting") {
    heading.textContent = title;
    description.textContent = message;
    card.dataset.state = state;
    spinner.hidden = state !== "waiting";
    if (widget) widget.hidden = state === "error" || state === "missing";
    retry.hidden = state !== "error";
  }

  const showMissing = () => show("This link went missing.", "The short link is unavailable or expired.", "missing");

  if (!code) {
    showMissing();
    return () => { root.replaceChildren(); };
  }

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
      if (widgetId !== undefined) turnstile?.remove?.(widgetId);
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

    const { cached, challenge, cooldownUntil } = await beginMissingLinkVisit(code, verificationEnabled);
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
      if (verificationEnabled && current.cooldownUntil) {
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
            const until = Date.now() + Math.max(0, Math.floor(remaining));
            const deadline = await rememberConfirmedMiss(code, until, passedChallenge, verificationEnabled);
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

    if (!verificationEnabled) {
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

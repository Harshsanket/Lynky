import { useEffect, useRef, useState } from 'react';
import {
  Clipboard,
  ArrowRight,
  X,
  LoaderCircle,
  Copy,
  Check,
} from 'lucide-react';

import { createShortUrl } from '../api/url.api';
import { HOME_TURNSTILE_ENABLED, TURNSTILE_SITE_KEY } from '../lib/config';
import { loadTurnstileScript } from '../lib/turnstile';
import { validateUrlInput, MESSAGES } from '../lib/url-validation';

const COOLDOWN_MS = 2000;
const INVALID_URL_MESSAGE = MESSAGES.invalid;

/* Pre-flight preference: no local helper; `validateUrlInput` mirrors the
 * backend's cheap checks and the server remains the gate. */

/**
 * UrlCleaner — the home page's interactive cleaner.
 *
 * Type or paste a URL; on submit it calls the shorten API, shows the cleaned
 * short link, and offers copy/clear actions. A cooldown prevents rapid
 * repeat submissions (mirrors the backend's per-IP link rate limit).
 */
function UrlCleaner() {
  const [input, setInput] = useState('');
  const [result, setResult] = useState(null);

  const [error, setError] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [cooldown, setCooldown] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [verification, setVerification] = useState('pending');
  const [verificationAttempt, setVerificationAttempt] = useState(0);

  const cooldownTimer = useRef(null);
  const copyTimer = useRef(null);
  const pasteTimer = useRef(null);
  const inFlightRef = useRef(false);
  const turnstileContainerRef = useRef(null);
  const turnstileWidgetIdRef = useRef(null);

  useEffect(() => {
    if (!HOME_TURNSTILE_ENABLED || result) return undefined;

    let cancelled = false;

    loadTurnstileScript()
      .then((turnstile) => {
        if (
          cancelled ||
          !turnstile ||
          !turnstileContainerRef.current ||
          turnstileWidgetIdRef.current !== null
        ) {
          return;
        }

        turnstileWidgetIdRef.current = turnstile.render(
          turnstileContainerRef.current,
          {
            sitekey: TURNSTILE_SITE_KEY,
            action: 'shorten',
            theme: 'light',
            size: 'flexible',
            'refresh-expired': 'manual',
            callback: (token) => {
              if (!cancelled) {
                setTurnstileToken(token);
                setVerification('ready');
              }
            },
            'expired-callback': () => {
              if (!cancelled) {
                setTurnstileToken('');
                setVerification('expired');
              }
            },
            'error-callback': () => {
              if (!cancelled) {
                setTurnstileToken('');
                setVerification('failed');
              }
              return true;
            },
          },
        );
      })
      .catch(() => {
        if (!cancelled) setVerification('failed');
      });

    return () => {
      cancelled = true;
      if (
        turnstileWidgetIdRef.current !== null &&
        window.turnstile?.remove
      ) {
        window.turnstile.remove(turnstileWidgetIdRef.current);
        turnstileWidgetIdRef.current = null;
      }
    };
  }, [result, verificationAttempt]);

  useEffect(
    () => () => {
      clearTimeout(cooldownTimer.current);
      clearTimeout(copyTimer.current);
      clearTimeout(pasteTimer.current);
    },
    [],
  );

  function triggerCooldown() {
    setCooldown(true);

    clearTimeout(cooldownTimer.current);

    cooldownTimer.current = setTimeout(() => {
      setCooldown(false);
    }, COOLDOWN_MS);
  }

  async function runShortener(value) {
    const url = value.trim();

    if (cooldown) {
      setError(true);
      setErrorMessage('Please wait a moment before shortening another link.');
      return;
    }

    if (!url || inFlightRef.current || result) return;

    const check = validateUrlInput(url);

    if (!check.valid) {
      setError(true);
      setErrorMessage(check.message);
      return;
    }

    if (HOME_TURNSTILE_ENABLED && !turnstileToken) {
      setError(true);
      setErrorMessage(
        'Please complete the verification check and try again.',
      );
      return;
    }

    inFlightRef.current = true;
    setLoading(true);
    setError(false);
    setErrorMessage('');
    setCopied(false);

    try {
      const response = await createShortUrl(url, HOME_TURNSTILE_ENABLED ? turnstileToken : undefined);

      setResult(response.data.shortUrl);

      // Let the global counter refresh after a successful create.
      window.dispatchEvent(new Event('lynky:links-updated'));
    } catch (error) {
      console.error('Failed to shorten URL:', error);

      setError(true);
      setErrorMessage(
        error?.data?.message || error?.message || 'Unable to shorten this URL.',
      );
      if (HOME_TURNSTILE_ENABLED) {
        if (error?.data?.code === 'turnstile_failed') setVerification('failed');
        else retryVerification({ clearError: false });
      }
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      triggerCooldown();
      if (HOME_TURNSTILE_ENABLED) setTurnstileToken('');
    }
  }

  function retryVerification({ clearError = true } = {}) {
    setTurnstileToken('');
    setVerification('pending');
    setVerificationAttempt((attempt) => attempt + 1);
    if (clearError) setError(false);
  }

  function handleSubmit(e) {
    e.preventDefault();
    runShortener(input);
  }

  async function handlePasteButtonClick() {
    if (loading || cooldown || result) return;

    try {
      const text = await navigator.clipboard.readText();

      const value = text.trim();

      if (!value) return;

      setInput(value);

      await runShortener(value);
    } catch {
      setError(true);
      setErrorMessage('Unable to read from clipboard.');
    }
  }

  function handleInputPaste(e) {
    const pasted = e.clipboardData.getData('text').trim();

    if (!pasted) return;

    e.preventDefault();

    setInput(pasted);

    clearTimeout(pasteTimer.current);
    pasteTimer.current = setTimeout(() => {
      runShortener(pasted);
    }, 0);
  }

  function handleClear() {
    setInput('');
    if (HOME_TURNSTILE_ENABLED && result) setVerification('pending');
    setResult(null);
    setError(false);
    setErrorMessage('');
    setCopied(false);
  }

  async function handleCopy() {
    if (!result) return;

    try {
      await navigator.clipboard.writeText(result);

      setCopied(true);
      setError(false);
      setErrorMessage('');

      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => {
        setCopied(false);
      }, 1500);
    } catch {
      setCopied(false);
      setError(true);
      setErrorMessage('Unable to copy the link. Select and copy it manually.');
    }
  }

  const disabled = loading || cooldown;
  const clearDisabled = loading;

  return (
    <div
      className="w-full rounded-lg border"
      style={{
        borderColor: 'var(--color-border)',
        backgroundColor: 'var(--color-bg-alt)',
      }}
    >
      <div
        className="flex items-center gap-2 border-b px-4 py-2.5"
        style={{
          borderColor: 'var(--color-border)',
        }}
      >
        <Clipboard
          className="h-4 w-4"
          style={{
            color: 'var(--color-clean)',
            opacity: 0.5,
          }}
        />

        <span
          className="ml-2 text-xs tracking-wide"
          style={{
            fontFamily: 'var(--font-mono)',
            color: 'var(--color-ink-soft)',
          }}
        >
          paste a link to see it cleaned
        </span>
      </div>

      <div className="px-4 py-6 sm:px-6 sm:py-8">
        <form onSubmit={handleSubmit} noValidate>
          <div
            className="flex min-h-11 w-full items-center gap-2 rounded-md border px-3"
            style={{
              borderColor: 'var(--color-border)',
              backgroundColor: 'transparent',
            }}
          >
            <div className="min-w-0 flex-1 overflow-hidden">
              {!result ? (
                <input
                  type="url"
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value);
                    setError(false);
                    setErrorMessage('');
                  }}
                  onPaste={handleInputPaste}
                  placeholder="https://example.com/product?utm_source=..."
                  disabled={loading}
                  className="w-full bg-transparent py-2.5 text-sm outline-none"
                  style={{
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--color-ink)',
                  }}
                />
              ) : (
                <div
                  className="relative overflow-hidden whitespace-nowrap py-2.5 text-sm"
                  style={{
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  <span
                    className="url-result-reveal relative inline-block"
                    style={{
                      color: 'var(--color-clean)',
                    }}
                  >
                    {result}
                  </span>
                </div>
              )}
            </div>

            {result ? (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={handleCopy}
                  aria-label="Copy shortened URL"
                  className="flex h-8 w-8 items-center justify-center rounded-md"
                  style={{
                    color: copied
                      ? 'var(--color-clean)'
                      : 'var(--color-ink-soft)',
                    backgroundColor: 'var(--color-bg)',
                  }}
                >
                  {copied ? (
                    <Check className="h-4 w-4" />
                  ) : (
                    <Copy className="h-4 w-4 hover:text-black" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleClear}
                  disabled={clearDisabled}
                  aria-label="Clear URL"
                  className="flex h-8 w-8 items-center justify-center rounded-md disabled:cursor-not-allowed"
                  style={{
                    color: 'var(--color-ink-soft)',
                    backgroundColor: 'var(--color-bg)',
                    opacity: clearDisabled ? 0.4 : 1,
                  }}
                >
                  <X className="h-4 w-4 hover:text-black" />
                </button>
              </div>
            ) : (
              <button
                type={input.trim() ? 'submit' : 'button'}
                onClick={input.trim() ? undefined : handlePasteButtonClick}
                disabled={disabled}
                aria-label={
                  loading
                    ? 'Cleaning link'
                    : input.trim()
                      ? 'Submit link'
                      : 'Paste link'
                }
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md disabled:cursor-not-allowed"
                style={{
                  backgroundColor: 'var(--color-ink)',
                  color: 'var(--color-bg-alt)',
                  opacity: disabled ? 0.5 : 1,
                }}
              >
                {loading ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : input.trim() ? (
                  <ArrowRight className="h-4 w-4" />
                ) : (
                  <Clipboard className="h-4 w-4" />
                )}
              </button>
            )}
          </div>
        </form>

        {HOME_TURNSTILE_ENABLED && !result && (
          <div className="mt-3">
            <div ref={turnstileContainerRef} />
            {verification !== 'ready' && (
              <p role="status" className="text-xs">
                {verification === 'pending' && 'Waiting for verification…'}
                {verification === 'expired' && 'Verification expired.'}
                {verification === 'failed' && 'Verification failed.'}
              </p>
            )}
            {(verification === 'expired' || verification === 'failed') && (
              <button
                type="button"
                className="mt-1 text-xs underline"
                disabled={loading}
                onClick={() => retryVerification()}
              >
                Retry verification
              </button>
            )}
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="mt-3 text-xs"
            style={{
              fontFamily: 'var(--font-body)',
              color: 'var(--color-dirty)',
            }}
          >
            {errorMessage ||
              INVALID_URL_MESSAGE}
          </p>
        )}
      </div>
    </div>
  );
}

export default UrlCleaner;

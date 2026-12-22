import { useState } from "react";
import {
  createApiKey,
  deleteApiKey,
  resetApiKeyUsage,
  setApiKeyStatus,
} from "../../api/admin.api";
import { buildApiKeyMailto } from "../../lib/api-key-mail";
import { SITE_URL } from "../../lib/config";
import { formatWhen, formatNumber, sectionClass } from "./display";

export default function ApiKeys({ apiKeys, keysError, setKeysError, loadKeys, session, onExpired }) {
  const [keyLabel, setKeyLabel] = useState("");
  const [generatedSecret, setGeneratedSecret] = useState(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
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

  return (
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
  );
}

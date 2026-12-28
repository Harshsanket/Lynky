import { useState } from "react";
import { disableLink } from "../../api/admin.api";
import { sectionClass } from "./display";

export default function DisableLink({ csrfToken, onExpired }) {
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    const value = code.trim();
    if (busy || !window.confirm(`Permanently disable /${value} and block its destination from being shortened again?`)) return;
    setBusy(true);
    setMessage("");
    try {
      const { data } = await disableLink(csrfToken, value);
      setMessage(data.pending
        ? "Link disabled. Cache removal is pending. Submit the code again to retry."
        : "Link disabled and destination blocked.");
      if (!data.pending) setCode("");
    } catch (error) {
      if (error.status === 401) onExpired();
      else setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={sectionClass}>
      <h2 className="font-display text-2xl">Disable a link</h2>
      <p className="mt-1 text-sm text-ink-soft">Permanently block a reported link and its exact cleaned destination.</p>
      <form onSubmit={submit} className="mt-3 flex flex-wrap gap-2">
        <input required aria-label="Short code" placeholder="Short code" pattern="[A-Za-z0-9]{1,64}"
          maxLength={64} autoComplete="off" className="border border-border bg-bg-alt px-3 py-2 font-mono text-sm"
          disabled={busy} value={code} onChange={(event) => setCode(event.target.value)} />
        <button disabled={busy} className="border border-border px-3 py-2 text-sm hover:bg-bg-alt">
          {busy ? "Disabling…" : "Disable link"}
        </button>
      </form>
      <p role="status" className="mt-2 text-sm">{message}</p>
    </section>
  );
}

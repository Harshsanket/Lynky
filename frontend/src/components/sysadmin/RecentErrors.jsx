import { useState } from "react";
import { getAdminErrors } from "../../api/admin.api";
import { sectionClass } from "./display";

export default function RecentErrors({ onExpired }) {
  const [errors, setErrors] = useState(null);
  const [errorsBusy, setErrorsBusy] = useState(false);
  const [errorsMessage, setErrorsMessage] = useState("");
  const loadErrors = async () => {
    setErrorsBusy(true);
    setErrorsMessage("");
    try {
      const { data } = await getAdminErrors();
      setErrors(data);
    } catch (failure) {
      if (failure.status === 401) onExpired();
      else setErrorsMessage("Could not load recent errors. Try again.");
    } finally {
      setErrorsBusy(false);
    }
  };

  return (
      <section className={sectionClass}>
        <h2 className="font-display text-2xl">Recent errors (90d)</h2>

        <button type="button" className="self-start border border-border bg-white px-3 py-2 text-sm"
          disabled={errorsBusy} onClick={loadErrors}>
          {errorsBusy ? "Loading errors…" : errors ? "Refresh errors" : "Load recent errors"}
        </button>
        {errorsMessage && <p role="alert">{errorsMessage}</p>}
        {errors === null ? null : errors.length === 0 ? (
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
  );
}

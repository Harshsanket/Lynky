import { mono } from "../../lib/theme";

export default function CodeFrame({ method, path, status, request, response }) {
  return (
    <figure className="min-w-0 border border-(--color-border) bg-white" style={mono}>
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--color-border) px-4 py-3 text-xs sm:px-5">
        <span className="text-(--color-dirty)">{method}</span>
        <code className="break-all text-(--color-ink)">{path}</code>
      </figcaption>

      <div className="px-4 py-4 sm:px-5">
        <p className="text-[10px] uppercase tracking-[0.13em]">Example request</p>
        <pre className="mt-2 overflow-x-auto text-xs leading-[1.8] text-(--color-ink)"><code>{request}</code></pre>
      </div>

      <div className="border-t border-(--color-border) px-4 py-4 sm:px-5">
        <p className="text-[10px] uppercase tracking-[0.13em]">
          Example response <span className="ml-2 text-(--color-clean)">{status}</span>
        </p>
        <pre className="mt-2 overflow-x-auto text-xs leading-[1.8] text-(--color-ink)"><code>{JSON.stringify(response, null, 2)}</code></pre>
      </div>
    </figure>
  );
}

/**
 * RedirectCacheFigure — the static page and verified resolver path.
 */

import { mono, body } from "../../lib/theme";
import FigureFrame from "./FigureFrame";

const LAYERS = [
  ["CDN page", "lightweight short-link page"],
  ["Resolver", "Turnstile verification"],
  ["Runtime Cache", "encrypted link or confirmed miss"],
  ["MongoDB", "indexed lookup on a cache miss"],
  ["JSON result", "browser opens the destination"],
];

export default function RedirectCacheFigure() {
  return (
    <FigureFrame
      index="07"
      title="The resolver verifies the token before looking up the link."
      note="hot / cold"
    >
      <div className="grid gap-px sm:grid-cols-5" style={{ backgroundColor: "var(--color-border)" }}>
        {LAYERS.map(([label, note], index) => (
          <div key={label} className="bg-(--color-bg-alt) p-4 sm:p-5">
            <span className="text-[9px]" style={{ ...mono, color: "var(--color-dirty)" }}>
              {String(index + 1).padStart(2, "0")}
            </span>
            <p className="mt-2 text-xs" style={{ ...mono, color: "var(--color-ink)" }}>
              {label}
            </p>
            <p className="mt-1 text-[10px] leading-relaxed" style={{ ...body, color: "var(--color-ink-soft)" }}>
              {note}
            </p>
          </div>
        ))}
      </div>

      <div
        className="border-t px-5 py-4 text-[10px] leading-relaxed"
        style={{
          borderColor: "var(--color-border)",
          ...mono,
          color: "var(--color-ink-soft)",
        }}
      >
        The resolver response uses no-store. Click and request metrics join
        the Redis queue after the response when stream metrics are enabled.
      </div>
    </FigureFrame>
  );
}

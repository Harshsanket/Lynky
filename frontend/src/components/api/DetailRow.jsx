import { mono } from "../../lib/theme";

export default function DetailRow({ label, value, note }) {
  return (
    <div className="grid gap-1 border-t border-(--color-border) px-4 py-4 first:border-t-0 sm:grid-cols-[76px_minmax(0,1fr)_minmax(0,1.6fr)] sm:items-baseline sm:gap-4 sm:px-5">
      <span className="text-xs text-(--color-dirty)" style={mono}>{label}</span>
      <span className="text-sm font-medium text-(--color-ink)">{value}</span>
      <p className="text-sm leading-relaxed">{note}</p>
    </div>
  );
}

export const sectionClass = "flex min-w-0 flex-col gap-4 border-t border-border pt-8";

export const formatNumber = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString()
    : "—";

export const formatWhen = (value) =>
  value ? new Date(value).toLocaleString() : "—";

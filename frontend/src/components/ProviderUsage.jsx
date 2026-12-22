import { CircleArrowOutUpRightIcon } from "lucide-react";

const providers = [
  ["vercel", "Vercel", "https://vercel.com/dashboard"],
  ["redis", "Upstash Redis", "https://console.upstash.com/redis"],
  ["qstash", "Upstash QStash", "https://console.upstash.com/qstash"],
  ["mongodb", "MongoDB Atlas", "https://cloud.mongodb.com/"],
];

const formatNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const units = ["B", "KB", "MB", "GB", "TB"];
const emptyStatus = {
  unconfigured: "Provider credentials are not configured.",
  pending: "Waiting for the first collection.",
  unavailable: "No reading is available. Check the provider console.",
  "no-data": "The provider returned no matching usage meters.",
};

function MeterValue({ meter }) {
  const { value, limit, unit } = meter;
  if (unit === "bytes") {
    const largest = Math.max(value, limit ?? 0);
    const scale = largest > 0 ? Math.max(0, Math.min(4, Math.floor(Math.log10(largest) / 3))) : 0;
    const divisor = 1000 ** scale;
    const displayed = formatNumber.format(value / divisor);
    return limit == null
      ? `${displayed} ${units[scale]}`
      : `${displayed} / ${formatNumber.format(limit / divisor)} ${units[scale]}`;
  }

  const displayed = limit == null
    ? formatNumber.format(value)
    : `${formatNumber.format(value)} / ${formatNumber.format(limit)}`;
  return unit === "count" ? displayed : `${displayed} ${unit}`;
}

export default function ProviderUsage({ readings, error }) {
  return (
    <section className="flex min-w-0 flex-col gap-4 border-t border-border pt-8" aria-labelledby="provider-usage-title">
      <div>
        <h2 id="provider-usage-title" className="font-display text-2xl">Provider usage</h2>
        <p className="mt-1 text-sm text-ink-soft">Refresh metrics to check provider usage. Lynky reuses readings for up to 15 minutes.</p>
      </div>
      {error && <p role="alert" className="text-sm text-dirty">{error}</p>}
      <div className="grid gap-3 sm:grid-cols-2" aria-busy={!readings && !error}>
        {providers.map(([id, label, href]) => {
          const reading = readings?.find(({ provider }) => provider === id);
          return (
            <article key={id} className="min-w-0 border border-border bg-white px-4 py-4 sm:px-5">
              <h3 className="font-display text-lg">
                <a href={href} className="flex items-center justify-between gap-2 underline underline-offset-4 hover:text-clean">
                  {label}
                  <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
                </a>
              </h3>
              {reading?.observedAt && (
                <p className="mt-1 text-xs text-ink-soft">
                  {reading.status === "stale" ? "Last saved reading" : "Collected"}{" "}
                  <time dateTime={reading.observedAt}>{formatDate.format(new Date(reading.observedAt))}</time>
                </p>
              )}
              {reading?.meters?.length ? (
                <dl className="mt-3">
                  {reading.meters.map((meter) => (
                    <div key={meter.id} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-t border-border py-2">
                      <dt className="text-sm">
                        {meter.label}
                        <span className="block text-xs text-ink-soft">
                          {meter.scope ? `${meter.scope} · ${meter.period}` : meter.period}
                        </span>
                      </dt>
                      <dd className="font-mono text-xs leading-5 tabular-nums"><MeterValue meter={meter} /></dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="mt-3 text-sm text-ink-soft">
                  {reading ? emptyStatus[reading.status] : error ? "Usage is unavailable." : "Loading usage…"}
                </p>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

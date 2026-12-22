import { mono, body, display } from "../lib/theme";
import { SITE_URL, SHORT_URL } from "../lib/config";
import Section from "../components/Section";
import GuideLink from "../components/GuideLink";
import CodeFrame from "../components/api/CodeFrame";
import DetailRow from "../components/api/DetailRow";
import AccessPanel from "../components/api/AccessPanel";

const apiBase = new URL("/api/v1", SITE_URL).href;

const shortenRequest = [
  `curl --request POST "${apiBase}/api/urls" \\`,
  '  --header "Authorization: Bearer $LYNKY_API_KEY" \\',
  '  --header "Content-Type: application/json" \\',
  '  --data \'{"url":"https://example.com/?utm_source=newsletter"}\'',
].join("\n");

const usageRequest = [
  `curl "${apiBase}/api/stats/usage" \\`,
  '  --header "Authorization: Bearer $LYNKY_API_KEY"',
].join("\n");

const errors = [
  ["400", "Invalid URL", "Check the url field. Use a public HTTP or HTTPS address within the URL length limit."],
  ["401", "Missing or invalid API key", "Check the Authorization header. Use the key exactly as issued."],
  ["403", "Request refused", "Check that the key is active and that the request goes to the Lynky site hostname."],
  ["413", "Request body too large", "Send a JSON object with a single URL."],
  ["429", "Request limit or monthly quota", "Read the response message. Use Retry-After when present, or check usage to see whether you reached the monthly quota."],
  ["500 / 503", "Service error", "Wait before retrying. Check whether the original request succeeded to avoid spending another slot."],
];

const inlineLink = "text-(--color-ink) underline underline-offset-4 hover:text-(--color-clean)";

export default function API() {
  return (
    <main className="mx-auto w-full max-w-210 px-6 py-12 sm:px-8 sm:py-16">
      <header className="pb-16 sm:pb-20">
        <div className="flex items-center gap-3">
          <span
            className="text-[10px] uppercase tracking-[0.2em]"
            style={{ ...mono, color: "var(--color-dirty)" }}
          >
            lynky api
          </span>
          <span className="h-px w-8" style={{ backgroundColor: "var(--color-border)" }} />
          <span className="text-[10px]" style={{ ...mono, color: "var(--color-ink-soft)" }}>
            interface / v1
          </span>
        </div>
        <h1
          className="mt-6 max-w-175 text-[2.7rem] leading-[1.02] sm:text-[3.5rem]"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          Clean and shorten a link with one request.
        </h1>
        <p
          className="mt-6 max-w-xl text-base leading-relaxed sm:text-lg"
          style={{ ...body, color: "var(--color-ink-soft)" }}
        >
          Use a Lynky API key to shorten a URL or check your monthly usage.
          Send requests to the Lynky site hostname over HTTPS.
        </p>
        <nav aria-label="On this page" className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <a className={inlineLink} href="#access">Get an API key</a>
          <a className={inlineLink} href="#shorten">Shorten a URL</a>
          <a className={inlineLink} href="#usage">Check usage</a>
          <a className={inlineLink} href="#errors">Response codes</a>
        </nav>
      </header>

      <Section id="access" mark="01 / access" title="Get an API key">
        <AccessPanel />
      </Section>

      <Section id="shorten" mark="02 / shorten" title="Send a URL to Lynky">
        <p>
          Set <code>LYNKY_API_KEY</code> in your shell or secret store. Send one
          HTTP or HTTPS URL in a JSON object. Lynky cleans the URL and returns
          the short link in <code>shortUrl</code>.
        </p>
        <CodeFrame
          method="POST"
          path="/api/v1/api/urls"
          status="201 Created"
          request={shortenRequest}
          response={{ success: true, shortUrl: `${SHORT_URL}/abc1` }}
        />
        <p>
          Each successful shortening request uses one monthly slot, including
          when Lynky reuses a link. REST, the iPhone Shortcut, and MCP share the
          allowance for the same key.
        </p>
      </Section>

      <Section id="usage" mark="03 / usage" title="Read your monthly usage">
        <p>
          The usage endpoint returns the current UTC month, the number of
          slots used, the monthly limit, and the total across this month and the previous 11 UTC months.
          Checking usage takes no shortening slots and has separate hourly
          and per-IP limits. Use Refresh usage to request a new reading.
        </p>
        <CodeFrame
          method="GET"
          path="/api/v1/api/stats/usage"
          status="200 OK"
          request={usageRequest}
          response={{
            success: true,
            data: { month: "2026-11", currentUsage: 12, monthlyLimit: 10000, totalUsage12m: 84 },
          }}
        />
        <GuideLink to="/api/usage" label="Open the API usage page">
          Enter your API key to see usage in your browser.
        </GuideLink>
      </Section>

      <Section id="errors" mark="04 / errors" title="Handle a failed request">
        <p>Use the HTTP status and the response message to decide what to do next.</p>
        <div className="border border-(--color-border) bg-white">
          {errors.map(([status, meaning, action]) => (
            <DetailRow key={status} label={status} value={meaning} note={action} />
          ))}
        </div>
      </Section>

      <Section id="mcp" mark="05 / integrations" title="Set up a Shortcut or MCP client">
        <GuideLink to="/iphone-shortcut" label="Set up the iPhone Shortcut">
          Shorten a URL from the iPhone share sheet.
        </GuideLink>
        <GuideLink to="/mcp" label="Connect an agent with MCP">
          Add Lynky to a client that supports remote MCP.
        </GuideLink>
      </Section>
    </main>
  );
}

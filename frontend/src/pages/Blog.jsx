/**
 * Blog — a source-available engineering walkthrough of the Lynky request path.
 *
 * The article uses `ArticleSection` (Blog-only layout) so figures lead each
 * section before the supporting prose. Existing figures and visual tokens are
 * retained; the content follows the implementation, tests, and bench report.
 */

import { Link } from "react-router";
import { mono, body, display } from "../lib/theme";
import GuideLink from "../components/GuideLink";
import BenchmarkTables from "../components/BenchmarkTables";
import MetricTable from "../components/MetricTable";
import ArticleSection from "../components/blog/ArticleSection";
import TrailPoint from "../components/blog/TrailPoint";
import RedirectChainDiagram from "../components/blog/RedirectChainDiagram";
import TwoJobsFigure from "../components/blog/TwoJobsFigure";
import UrlTeardownFigure from "../components/blog/UrlTeardownFigure";
import ParamLedger from "../components/blog/ParamLedger";
import CleanResult from "../components/blog/CleanResult";
import PipelineFigure from "../components/blog/PipelineFigure";
import BlocklistDecisionFigure from "../components/blog/BlocklistDecisionFigure";
import CreateFlowFigure from "../components/blog/CreateFlowFigure";
import RedirectCacheFigure from "../components/blog/RedirectCacheFigure";
import CapacityFigure from "../components/blog/CapacityFigure";
import ArchitectureFigure from "../components/blog/ArchitectureFigure";
import BoundaryFigure from "../components/blog/BoundaryFigure";
import { MOTION_STYLES } from "../components/blog/constants";

const FIELD_CARD =
  "bg-(--color-bg-alt) p-5 sm:p-6";

const Field = ({ label, value, note }) => (
  <div className={FIELD_CARD}>
    <span
      className="text-[9px] uppercase tracking-[0.16em]"
      style={{ ...mono, color: "var(--color-dirty)" }}
    >
      {label}
    </span>
    <p
      className="mt-3 break-all text-sm"
      style={{ ...mono, color: "var(--color-ink)" }}
    >
      {value}
    </p>
    <p
      className="mt-2 text-xs leading-relaxed"
      style={{ ...body, color: "var(--color-ink-soft)" }}
    >
      {note}
    </p>
  </div>
);

const Blog = () => {
  return (
    <main className="mx-auto w-full max-w-210 px-6 pt-0 pb-12 sm:px-8 sm:pt-0 sm:pb-16">
      <title>Engineering notes · Lynky</title>
      <style>{MOTION_STYLES}</style>

      {/* HEADER */}
      <header className="pt-6 pb-16 sm:pt-8 sm:pb-20">
        <div className="flex items-center gap-3">
          <span
            className="text-[10px] uppercase tracking-[0.2em]"
            style={{ ...mono, color: "var(--color-dirty)" }}
          >
            how lynky works
          </span>

          <span
            className="h-px w-8"
            style={{ backgroundColor: "var(--color-border)" }}
          />

          <span
            className="text-[10px]"
            style={{ ...mono, color: "var(--color-ink-soft)" }}
          >
            engineering notes / 001
          </span>
        </div>

        <h1
          className="mt-6 max-w-175 text-[2.6rem] leading-[1.03] sm:text-[3.4rem]"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          What happens to a link before Lynky gives it back.
        </h1>

        <p
          className="mt-6 max-w-xl text-base leading-relaxed sm:text-lg"
          style={{ ...body, color: "var(--color-ink-soft)" }}
        >
          A paste passes through validation, rule-based cleaning, short-code
          derivation, encrypted storage, and a cached redirect path. This is the
          implementation story behind those steps, including the limits that
          remain.
        </p>
      </header>

      {/* 01 / ORIENTATION */}
      <ArticleSection
        id="orientation"
        mark="01 / orientation"
        eyebrow="what happens when you paste a link"
        title="A paste is validated, cleaned, shortened, and stored in that order."
        figure={<PipelineFigure />}
      >
        <p>
          A pasted link becomes a short redirect only after a sequence of checks.
          The destination must first be plausible, the URL is cleaned, a code and
          dedupe key are derived, the destination is encrypted and stored, and
          the redirect route serves it through cache and metrics.
        </p>

        <p>
          The browser does cheap pre-flight checks so obvious mistakes fail
          immediately. Those checks are disposable UX: the backend never trusts
          an “already validated” signal and re-derives every decision from the
          raw input. The frontend and backend share the URL parser, not a
          security verdict.
        </p>

        <p>
          In production, web, REST, and MCP requests enter through the frontend
          hostname. The proxy replaces any client-supplied proxy credential with
          its server credential. The backend checks this before parsing the body.
          Direct application requests fail. The root liveness and readiness
          routes stay open to monitors.
        </p>
        <p>
          Web creation also requires the frontend origin and server-side
          Cloudflare Turnstile verification. The backend checks the result,
          hostname, and action. If production verification is unavailable,
          creation stops. The form keeps the URL for a retry. REST and MCP use
          bearer authentication and receive data through the proxy without
          loading a web page.
        </p>
      </ArticleSection>

      {/* 02 / ACCEPTANCE */}
      <ArticleSection
        id="acceptance"
        mark="02 / acceptance"
        eyebrow="before cleaning"
        title="The destination has to be a public, plausible HTTP(S) address."
        figure={<BlocklistDecisionFigure />}
      >
        <p>
          Destination validation runs before cleaning and link storage. The input
          limit defaults to 640 characters because the request path has a practical
          budget: the UI, JSON body, validator, and stored URL all need a bounded
          size. The cap keeps extremely long tracker-laden links out of scope
          instead of processing an unbounded string. The protocol must be HTTP or
          HTTPS, and the raw input is checked for control characters, bidi
          overrides, backslashes, and credential syntax before parsing.
        </p>

        <p>
          After parsing, the canonical hostname must have a valid RFC 1123
          shape. Embedded credentials are rejected. Loopback, private, carrier-
          grade NAT, link-local, multicast, documentation, benchmarking, and
          obfuscated IP literals are rejected. So are localhost, internal and
          special-use suffixes, and internationalized `xn--` hostnames.
        </p>

        <p>
          Create-time blocklists add destination reputation. Six curated sources
          compile into a binary artifact covering{" "}
          <b style={{ color: "var(--color-ink)" }}>over 1.1M unique hosts</b>,
          plus a smaller exact-URL set. Lookups use a perfect-hash index with
          64-bit verification, a collision table, exact host checks,
          parent-suffix checks, and full-URL checks. The artifact exists because
          loading over a million strings into a runtime `Set` costs hundreds of
          megabytes; the compiled index is roughly 12 MB and loads in
          milliseconds in the recorded local build. The current compiler emits
          the minimal perfect hash format. An earlier version supported an
          optional sorted-hash format.
        </p>

        <p>
          Own-link detection rejects Lynky&apos;s own domains before creation, so a
          short link cannot point back into the shortener. IDN handling is
          deliberately conservative. A hostname with an `xn--`
          label is rejected rather than judged by a homoglyph heuristic, and a
          label that merely looks like a brand is not treated as that brand. The
          domain structure is what counts: `google.evil.com` belongs to
          `evil.com`, not `google.com`. Host-suffix and registrable-domain checks
          operate on labels, never on substring matches.
        </p>
        <p>
          After cleaning, Lynky repeats the destination checks. This catches an
          invalid host, blocked address, or Lynky link exposed by a wrapper. The
          server examines the URL without visiting the destination. If the
          blocklist is unavailable, the deployment setting determines whether
          creation stops or continues with the other checks.
        </p>

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <TrailPoint number="01" title="Structure">
            Length, protocol, hostname shape, control characters, bidi overrides,
            backslashes, and raw credential syntax.
          </TrailPoint>
          <TrailPoint number="02" title="Network policy">
            Credentials, loopback, private, CGNAT, link-local, multicast,
            documentation, benchmarking, and obfuscated IP literals.
          </TrailPoint>
          <TrailPoint number="03" title="Identity policy">
            Localhost, internal suffixes, special-use domains, and `xn--` IDN
            hostnames.
          </TrailPoint>
          <TrailPoint number="04" title="Reputation">
            Create-time host, suffix, and exact-URL blocklist screening. Redirects
            skip list rechecks so a later list update cannot break an old link.
          </TrailPoint>
        </div>

        <p>
          Strictness has a cost. An unusual local or development URL can be
          rejected, and any blocklist can produce a false positive. The
          compensating controls are the explicit error classes, the create-only
          blocklist check, and the ability to run the service with a different
          list set.
        </p>
      </ArticleSection>

      {/* 03 / CLEANING */}
      <ArticleSection
        id="cleaning"
        mark="03 / cleaning"
        eyebrow="remove first, shorten second"
        title="Cleaning is a compiled rules pipeline, not a list of guesses."
        figure={<RedirectChainDiagram />}
      >
        <p>
          URLs accumulate campaign tags, ad identifiers, search state, redirect
          wrappers, and site-specific query data. Some of that is useful to the
          destination; a large part is attribution or interface state that
          survives only because nobody removed it.
        </p>

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <TrailPoint number="01" title="Added by marketers">
            UTM parameters describe campaigns, sources, and mediums for
            attribution systems.
          </TrailPoint>
          <TrailPoint number="02" title="Added by ad platforms">
            Click identifiers such as `gclid` and `fbclid` connect a visit to an
            advertisement.
          </TrailPoint>
          <TrailPoint number="03" title="Added by the site">
            Shops and search engines append ranking, recommendation, and
            interface state of their own.
          </TrailPoint>
          <TrailPoint number="04" title="Added between sites">
            Redirect services introduce another request before the destination
            loads.
          </TrailPoint>
        </div>

        <p>
          Lynky compiles ClearURLs, AdGuard TrackParamFilter, Actually Legitimate
          URL Shortener, and its own tracker rules into{" "}
          <b style={{ color: "var(--color-ink)" }}>about 2,300 providers</b> and{" "}
          <b style={{ color: "var(--color-ink)" }}>roughly 7,400 rule entries</b>.
          Provider order is preserved. A host index selects candidates, a
          fallback bucket keeps unmatched patterns available, and the original
          provider regex is still the final authority. The index is a prefilter,
          never an authorization shortcut. Rules compile into exact sets, prefix
          arrays, key regexes, and value-conditioned pair patterns; excluded-host
          sets skip generic groups on listed hosts, and upstream exceptions union
          into the allowlist before every removal path. Duplicate and overlap
          reports are produced at build time.
        </p>

        <TwoJobsFigure />

        <p>
          Wrapper unwrapping happens before ordinary parameter removal. Known
          redirect parameters are unwrapped up to three times by default,
          then the cleaner returns to the final destination. Provider rules,
          referral rules, raw URL rules, global tracker groups, the upstream
          exception overlay, and value-conditioned pair rules each have a
          defined stage. The allowlist is checked before every removal path,
          because a `v` on YouTube or a `tag` on Amazon is functional data, not
          tracking noise.
        </p>
        <p>
          The cleaner preserves URLs with supported signature markers, including
          AWS, Google Cloud, CloudFront, and Azure signatures. URL policy still
          applies. When the cleaner removes fields, it keeps the order, duplicates,
          and original encoding of the remaining fields. It keeps functional
          fragments and can remove fragments that contain only tracking fields.
        </p>

        <p>
          Cleaning happens before shortening for a simple reason: the short code
          should point to the destination Lynky actually wants to preserve, not
          to a wrapper that hides the noisy URL. The result is what gets hashed,
          encrypted, and stored.
        </p>

        <h3
          className="mt-4 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          One real request: a tracked link
        </h3>

        <p>
          The teardown example contains a destination, a page route, and a large
          amount of campaign and attribution context in the same string. The
          useful identity is the route; the surrounding context is not required
          for the page to resolve.
        </p>

        <UrlTeardownFigure />

        <p>
          The parameter names come from common tracking conventions rather than
          any single platform's private schema, so the labels below describe
          what these fields generally carry.
        </p>

        <ParamLedger />

        <p>
          Remove the unnecessary context and the same destination can be
          represented much more simply:
        </p>

        <CleanResult />
      </ArticleSection>

      {/* 04 / SHORTENING */}
      <ArticleSection
        id="shortening"
        mark="04 / shortening"
        eyebrow="from a clean URL to a short code"
        title="The clean URL becomes a keyed dedupe hash and a recoverable code."
        figure={<CreateFlowFigure />}
      >
        <p>
          The cleaned destination is hashed with a keyed HMAC-SHA-256 and stored
          as a unique `urlHash`. That makes dedupe deterministic without turning
          a leaked database into an offline URL confirmation oracle. The short
          code is also hashed with HMAC-SHA-256 and stored as `codeHash`; neither
          hash is a bare digest that can be tested without the server key.
        </p>

        <div
          className="grid gap-px border sm:grid-cols-3"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <Field
            label="urlHash"
            value="HMAC-SHA-256(cleaned URL)"
            note="Unique dedupe key. Same cleaned destination maps to one row."
          />
          <Field
            label="codeSalt"
            value="16 random bytes"
            note="Per-row recovery salt. Not secret on its own; it makes each derivation unique."
          />
          <Field
            label="codeHash"
            value="HMAC-SHA-256(short code)"
            note="Only the keyed hash is stored. The plaintext code is returned once."
          />
        </div>

        <p>
          A short code is derived from the URL hash and a random per-row salt:
          the configured 4–6 character code comes from a versioned HMAC input
          built from `urlHash` and `codeSalt`. A create inserts `codeSalt` and
          `codeHash`, but never the plaintext code. A unique `codeHash` index and
          a unique `urlHash` index make the database enforce both dedupe and code
          uniqueness.
        </p>

        <p>
          The 16-byte salt is what makes per-row recovery safe. The server can
          re-derive the code from the stored salt and URL hash, but the salt
          alone does not reveal the code, and the plaintext code never needs to be
          stored. A database dump without the server key cannot reconstruct the
          derivation.
        </p>

        <p>
          A repeat shorten request finds the unexpired matching row by `urlHash`,
          re-derives the same code, and refreshes `expiresAt`. Redirecting alone
          does not renew the record. If the row has expired and been deleted, a
          new shorten operation creates a new row with a new salt and a new
          code; the old short URL is not revived.
        </p>

        <p>
          If a derived code collides on `codeHash`, the insert fails, the server
          generates a new salt, and retries up to the configured attempt limit
          of ten by default. Reserved codes also trigger a retry.
          The winning salt is stored with the row so future adoption remains
          stable even if Redis loses its cache. A row from before
          {" "}<code>codeSalt</code> can reuse its legacy code if the server can
          recover it. If the code cannot be recovered, re-creation assigns a
          new code and stores a salt.
        </p>
        <p>
          The URL deduplication hash, code lookup hash, and code derivation use
          separate derived keys. When two requests create the same destination,
          the unique index lets one insert win. The other request can adopt the
          active row. An expired row can be deleted only while it is still
          expired, so concurrent renewal can prevent deletion.
        </p>
      </ArticleSection>

      {/* 05 / STORAGE */}
      <ArticleSection
        id="storage"
        mark="05 / storage"
        eyebrow="what is kept, and what is not"
        title="The database keeps enough to redirect and delete, not a history of browsing."
      >
        <p>
          A link row contains the encrypted destination, the keyed `urlHash`, the
          `codeHash`, the per-row `codeSalt`, timestamps,
          and `expiresAt`. The destination is encrypted with AES-256-GCM; the
          redirect path decrypts it only in memory when serving the request. This
          deployment is configured for a three-day expiry.
        </p>

        <p>
          On a cache miss, the path code is hashed to `codeHash` for the MongoDB
          lookup. The resolver decrypts the destination in memory and checks its
          structure and host policy. It enforces expiry before the MongoDB TTL
          index removes the row. The backend reuses a connection within each
          warm instance and shares an in-progress connection attempt.
        </p>

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <div className={FIELD_CARD}>
            <span
              className="text-[9px] uppercase tracking-[0.16em]"
              style={{ ...mono, color: "var(--color-clean)" }}
            >
              stored
            </span>
            <ul
              className="mt-3 space-y-2 text-xs leading-relaxed sm:text-sm"
              style={{ ...body, color: "var(--color-ink-soft)" }}
            >
              <li>Encrypted destination (`AES-256-GCM`)</li>
              <li>Keyed `urlHash`, `codeHash`, and `codeSalt`</li>
              <li>Global link and successful redirect totals</li>
              <li>Route-level metrics and error records</li>
              <li>Encrypted monthly snapshots and Sysadmin state</li>
            </ul>
          </div>

          <div className={FIELD_CARD}>
            <span
              className="text-[9px] uppercase tracking-[0.16em]"
              style={{ ...mono, color: "var(--color-dirty)" }}
            >
              not stored
            </span>
            <ul
              className="mt-3 space-y-2 text-xs leading-relaxed sm:text-sm"
              style={{ ...body, color: "var(--color-ink-soft)" }}
            >
              <li>Plaintext destinations or plaintext short codes on new rows</li>
              <li>Raw URL paths, query strings, or fragments in logs/metrics</li>
              <li>Tracking cookies, advertising identifiers, or a permanent per-click history</li>
              <li>Raw IP addresses as application data</li>
              <li>Per-click records for dashboard display</li>
              <li>Per-user browsing histories</li>
            </ul>
          </div>
        </div>

        <p>
          With stream metrics enabled, Redis briefly queues request outcomes
          and successful redirect counts. A signed QStash job runs every hour, groups
          the entries, and writes the rollups to MongoDB. The batch receipt
          and the counter updates commit together. The worker removes stream
          entries after the commit, so a lost acknowledgement can be retried
          without counting the batch twice. MongoDB keeps minute rollups for
          seven days and hourly rollups and error records for 90 days. Daily
          and monthly rollups have their own retention. Sysadmin shows the next
          scheduled run and can flush the queue on demand.
        </p>
        <p>
          Sysadmin opens on the current UTC month. Older months remain available
          in MongoDB without automatic expiry. The encrypted snapshots
          contain successful generations, new records, redirects, cache hits,
          recorded HTTP errors, resource peaks, and the
          recorded per-key monthly limit. Generation includes reused links.
          Older months can have gaps where a metric was not yet collected.
        </p>

        <h3 className="text-lg sm:text-xl" style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}>
          What MongoDB stores
        </h3>
        <p>
          Lynky encrypts selected fields in the application before writing
          them to MongoDB. Indexes and operational metadata use ordinary
          database fields so MongoDB can find records and remove expired data.
        </p>
        <MetricTable
          caption="MongoDB storage inventory"
          columns={["Record", "Data stored", "Protection", "Retention"]}
          rows={[
            [
              "Links",
              "Cleaned destination, URL and code hashes, salt, timestamps, and expiry.",
              "AES-256-GCM destination and keyed lookup hashes. Legacy rows can carry an older code field.",
              "Three days by default. Re-shortening an active link can refresh its expiry.",
            ],
            [
              "API keys",
              "Secret digest, label, prefix, status, timestamps, and usage counts.",
              "SHA-256 digest for the issued secret. The prefix and usage metadata remain queryable.",
              "Keys stay until deletion. Per-key usage history keeps 12 UTC months.",
            ],
            [
              "Sysadmin account",
              "Passkey public credential, enrollment state, recovery verifier, and one active session.",
              "Encrypted account. Session and setup tokens are stored as digests.",
              "Account has no automatic expiry. Session ends after 15 idle minutes or two hours from sign-in.",
            ],
            [
              "Sysadmin challenges",
              "WebAuthn challenge, browser binding, and expiry.",
              "Encrypted challenge. The browser binding uses a digest.",
              "Consumed on use or eligible for deletion after two minutes.",
            ],
            [
              "Sysadmin cooldowns",
              "Attempt count, retry deadline, and expiry.",
              "Hashed bucket identifier. Attempt counts are numeric fields.",
              "End of the 15-minute attempt window.",
            ],
            [
              "Global stats",
              "Lifetime links created and successful redirects.",
              "Aggregate counters in a single record.",
              "No automatic expiry.",
            ],
            [
              "Minute and hour metrics",
              "HTTP error and cache counters. Confirmed missing links skip accounting. Minute data can include development runtime samples.",
              "Aggregate fields keyed by route and time window.",
              "Seven days for minute data and 90 days for hourly data.",
            ],
            [
              "Daily and monthly metrics",
              "Long-term request and link aggregates. Monthly snapshots can include resource peaks and limits.",
              "Daily counters use numeric fields. The monthly payload is encrypted. Month and route stay indexable.",
              "No automatic expiry.",
            ],
            [
              "Provider usage snapshots",
              "Latest successful reading per provider per UTC day, with the time and result of the latest check.",
              "Usage values are encrypted. Provider and collection time remain indexable.",
              "No automatic expiry.",
            ],
            [
              "Error logs",
              "Timestamp, route, status, error code, request ID, and message.",
              "Structured, redacted records.",
              "90 days.",
            ],
            [
              "Batch receipts",
              "Batch ID and expiry for counter updates.",
              "Written in the same transaction as the counters so retries can detect a completed batch.",
              "Stream receipts expire seven days after acknowledgement. Legacy counter receipts expire seven days after commit.",
            ],
            [
              "Development benchmark reports",
              "Run metadata, latency, failures, storage measurements, and runtime samples.",
              "Structured diagnostic records. The report endpoint is available in development.",
              "No automatic expiry in the test database.",
            ],
          ]}
          minWidth={920}
        />
      </ArticleSection>

      {/* 06 / REDIRECT */}
      <ArticleSection
        id="redirect"
        mark="06 / redirect"
        eyebrow="verification, hot links, and misses"
        title="A verified redirect starts on a small static page."
        figure={<RedirectCacheFigure />}
      >
        <p>
          The CDN serves a dedicated short-link page with one script and one
          stylesheet. In the local production build, those files and the
          HTML totalled about 2.0 KB gzipped. The page, its assets, and the
          resolver POST account for four requests to Lynky. Turnstile loads
          separately. The page opens the destination as soon as verification
          and resolution finish.
        </p>

        <p>
          The browser submits its Managed Turnstile token to{" "}
          <code>POST /api/v1/r/:code</code>. The backend records the request
          in the public hourly counter, checks the short-code format, and
          verifies that the token matches the short-link hostname, action, and code. With
          Runtime Cache enabled, a warm lookup reads the encrypted destination
          from that cache. The backend decrypts it in memory and checks its
          expiry and policy before returning JSON with <code>no-store</code>.
        </p>

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <TrailPoint number="01" title="First successful lookup">
            An indexed MongoDB lookup can put an encrypted destination into
            Runtime Cache on its first verified visit. The initial cache TTL
            is up to 60 seconds, capped by the link&apos;s expiry.
          </TrailPoint>
          <TrailPoint number="02" title="Confirmed misses">
            A confirmed missing code is remembered locally for 10 seconds.
            Repeat misses can enter Runtime Cache under a per-instance write
            limit. Creation and reuse clear cached entries for the code.
          </TrailPoint>
          <TrailPoint number="03" title="After the response">
            With stream metrics enabled, one append carries request metrics and marks
            successful redirects. Nearby requests on the same
            instance can share an append.
          </TrailPoint>
          <TrailPoint number="04" title="What the visitor sees">
            The short-link page shows its missing-link view for 404 or 410.
            A verification or service failure offers a retry.
          </TrailPoint>
        </div>
      </ArticleSection>

      {/* 07 / OPERATIONS */}
      <ArticleSection
        id="operations"
        mark="07 / operations"
        eyebrow="server handshake and public signals"
        title="The server publishes what it can verify."
      >
        <p>
          Startup loads the compiled rules and runs a URL-validator smoke test.
          In production, requests and readiness checks connect to MongoDB as
          needed. That lets a fresh instance serve a verified cache hit during
          a database outage. Readiness reports the compiled rules, blocklist,
          and database state.
        </p>

        <div className="overflow-x-auto border bg-white" style={{ borderColor: "var(--color-border)" }}>
          <div
            className="grid min-w-140 grid-cols-[130px_1fr_130px] border-b px-4 py-3"
            style={{ borderColor: "var(--color-border)" }}
          >
            {["endpoint", "meaning", "cache"].map((label) => (
              <span
                key={label}
                className="text-[9px] uppercase tracking-[0.16em]"
                style={{ ...mono, color: "var(--color-ink-soft)" }}
              >
                {label}
              </span>
            ))}
          </div>

          {[
            ["/health", "Process liveness. The handler does not read MongoDB.", "not cached"],
            ["/ready", "Checks compiled rules, blocklist state, and MongoDB connection state. It can stay green while writes fail.", "not cached"],
            ["/api/v1/ping", "Lightweight reachability or keep-warm check.", "not cached"],
            ["/api/v1/status", "Online flag, API key length, and lifetime count of new links.", "CDN 5s"],
            ["/api/v1/stats", "Public totals for links created and successful redirects.", "CDN 30s"],
            ["404 / 410", "Resolver error. The short-link page shows its not-found view.", "no-store"],
            ["200 resolve", "Validated destination for the short-link page.", "no-store"],
          ].map(([endpoint, meaning, cache]) => (
            <div
              key={endpoint}
              className="grid min-w-140 grid-cols-[130px_1fr_130px] border-b px-4 py-3 last:border-b-0"
              style={{ borderColor: "var(--color-border)" }}
            >
              <span className="text-xs" style={{ ...mono, color: "var(--color-ink)" }}>
                {endpoint}
              </span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink-soft)" }}>
                {meaning}
              </span>
              <span className="text-[10px]" style={{ ...mono, color: "var(--color-ink-soft)" }}>
                {cache}
              </span>
            </div>
          ))}
        </div>

        <h3
          id="homepage-status"
          className="scroll-mt-28 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          What happens on a homepage visit
        </h3>
        <p>
          The homepage loads the link counter from <code>GET /api/v1/status</code>.
          The browser reuses a fresh copy for 30 seconds and shares one request
          if a fetch is already in progress. The counter has no polling timer.
          A successful shorten can refresh it if the last fetch attempt was at
          least 30 seconds ago. If a fetch fails, the page keeps the last count
          it has and hides the counter if it has none. The count increases when
          Lynky stores a new link. Reusing an active link leaves it unchanged.
        </p>
        <p>
          When the browser sends a request, the Vercel CDN can serve the cached
          status response for five seconds. It can serve that copy for up to
          10 more seconds while it refreshes the response in the background.
          A fresh CDN hit can return the count without calling the backend.
        </p>
        <p>
          If a status request reaches the backend, it uses the shared request
          limit and reads a 30-second in-process snapshot of the committed link
          count. On a cache miss, it reads that count from MongoDB. The
          separate stats endpoint includes pending redirects when the queue
          can be read. It flags that count as stale if the read fails or
          reaches its scan limit.
        </p>

        <h3
          id="api"
          className="scroll-mt-28 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          API keys and usage
        </h3>
        <p>
          API keys are managed from the sysadmin dashboard. A key is created with
          a required name and shown once; the dashboard can copy it or compose an
          email containing the API base, usage endpoint, monthly limit, and a
          link to the `/api` guide. Only the SHA-256 hash is stored, so a lost
          secret is replaced rather than recovered. Each row exposes
          current-month usage and allows reset, disable, re-enable, or permanent
          deletion. Keys created before names were required render as
          `Legacy key`.
        </p>
        <p>
          The server generates the secret from random bytes using the Base64URL
          alphabet. The length defaults to 45 and is configurable. The
          bearer check verifies the configured format, looks up the SHA-256
          digest, and checks that the key is enabled. A key with the right
          length and no matching record receives HTTP 401. A disabled key
          receives HTTP 403.
        </p>
        <p>
          <code>POST /api/v1/api/urls</code> accepts one <code>url</code> field
          and returns HTTP 201 with <code>shortUrl</code> at the top level.
          {" "}<code>GET /api/v1/api/stats/usage</code> reads usage without
          taking a creation slot. REST and MCP use the same MongoDB quota.
          Validation happens before an atomic reservation. A successful reuse
          takes one slot. If storage fails, the server tries to refund the slot.
          A network error can leave the client unsure whether its request succeeded.
          {" "}<Link className="underline underline-offset-4" to="/api">Read the API guide</Link>.
        </p>

        <p>
          Dedicated frontend functions set CDN cache headers for public status
          and stats reads. Status stays fresh for five seconds and stats for
          30 seconds. A CDN hit can skip the proxy&apos;s backend request.
        </p>
      </ArticleSection>

      {/* 08 / CAPACITY */}
      <ArticleSection
        id="capacity"
        mark="08 / capacity"
        eyebrow="why the numbers look like this"
        title="Capacity depends on Redis commands, CDN requests, and database load."
        figure={<CapacityFigure />}
      >
        <p>
          The external API and MCP share configurable request limits. Sysadmin
          has its own budget and authentication throttles. In the local fixture,
          a warm redirect used two Redis commands with stream metrics on.
          The first incremented the shared hourly counter. The second queued
          the successful redirect and its request metrics. The counter key gets its
          expiry once per hour bucket, and the link lookup uses Runtime Cache.
        </p>

        <p>
          Upstash measures commands. Each member of a pipeline counts
          separately, and a Lua call counts alongside the Redis commands it
          executes. The earlier preflight sent three commands in one round
          trip, and the background click and metrics scripts added more
          billable operations. <a className="underline underline-offset-4" href="https://upstash.com/docs/redis/overall/billing">Upstash billing rules</a>
        </p>

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <Field
            label="compiled blocklist"
            value="over 1.1M hosts"
            note="Six curated lists compiled into one binary index, plus a smaller exact-URL set. About 12 MB."
          />
          <Field
            label="blocklist lookup"
            value="1.63 / 1.75 µs p99"
            note="Blocked / clean host lookup; local benchmark, load time about 5.6 ms."
          />
          <Field
            label="tracking rules"
            value="about 6.7k normalized"
            note="AdGuard TrackParamFilter plus Legitimate URL Shortener; parsed at build time."
          />
          <Field
            label="pair regexes"
            value="354"
            note="Value-conditioned rules evaluated only on params that survive exact, prefix, and host-scoped paths."
          />
          <Field
            label="full clean"
            value="17.5 µs p50 · 47.8 µs p99"
            note="Local full-clean orchestrator benchmark over five URLs; not end-to-end latency."
          />
          <Field
            label="boot / cold start"
            value="119 MB RSS · 177 ms"
            note="Local cold-start proxy; platform numbers require staging."
          />
        </div>

        <MetricTable
          caption="Planned application limits"
          columns={["Traffic", "Limit", "Scope"]}
          rows={[
            ["External API and MCP", "200 / UTC hour · 60 / IP / 15 min", "Both transports share the hourly and per-IP budgets"],
            ["External API and MCP Redis budget", "149,272 / UTC month", "Nine command units reserved per attempt, up to 16,585 attempts"],
            ["Sysadmin", "60 / UTC hour · 30 / 15 min", "The combined dashboard read consumes two units"],
            ["Sysadmin Redis budget", "5,000 / UTC month", "Routine session checks use one command. Manual flushes draw from this budget."],
            ["API key creation quota", "10,000 / key / UTC month", "Shared by REST, iPhone Shortcut, and MCP"],
          ]}
          minWidth={530}
        />
        <p>
          These are rollout settings configured through backend environment
          variables. When a monthly budget runs out, that scope returns{" "}
          <code>429</code> with <code>Retry-After</code> before issuing a Redis
          command. Sysadmin also has separate authentication throttles. The
          regular web form and scheduled worker draw from the shared provider
          allowance. The web form leaves the REST and MCP scope budget untouched.
        </p>

        <MetricTable
          caption="Free-tier capacity estimates"
          columns={["Budget", "Allowance", "Planning case"]}
          rows={[
            ["Upstash Redis", "500,000 commands / month · 250 MB advertised storage", "The planned public allocation covers 127,948 backend resolutions at two commands each if it goes entirely to redirects. Public shortening and other Redis work draw from the same allowance."],
            ["Vercel Functions · Hobby", "1 million invocations · 4 CPU hours · 360 GB-hours of provisioned memory / month", "Each provider meter can bind independently. Cache hits can reduce the work that reaches a function or MongoDB."],
            ["Vercel CDN", "1 million requests / month", "About 112,500–150,000 browser visits at six to eight metered requests per visit, with 10% reserved."],
            ["Vercel Runtime Cache", "1 million read units and 200,000 write units / month", "Cold links and repeat misses consume write units. Units are measured in 8 KB increments."],
            ["Vercel frontend telemetry", "50,000 Web Analytics events · 10,000 Speed Insights data points / month", "These meters track the main site. The standalone short-link page runs separately."],
            ["MongoDB Atlas Free", "100 database operations / second · 0.5 GB data and indexes", "Cold lookups, new links, quota writes, and rollups share the cluster. Atlas can throttle requests when the operation rate is exceeded."],
            ["Upstash QStash", "1,000 messages / day", "The hourly rollup starts with 24 scheduled deliveries per day. Retries and other jobs use the same allowance."],
            ["Cloudflare Turnstile", "Unlimited challenges on Free", "Web shortening and the verified resolver depend on Siteverify availability."],
          ]}
          minWidth={610}
        />
        <p>
          The 31-day Redis plan allocates 255,896 commands to public traffic,
          149,272 to the external API and MCP, 5,000 to Sysadmin, 9,672 to hourly
          rollups, and 30,160 to shared usage and fallback. That leaves a
          50,000-command reserve. These are planning allocations within one
          provider allowance. Hourly scheduling cuts scheduled runs from
          8,928 to 744 in a 31-day month. The 9,672-command estimate assumes
          250 stream entries and 13 Redis commands per run. Actual cost varies
          with the backlog and retries.
        </p>
        <p>
          The CDN visit estimate assumes six to eight metered requests per
          visit across both Vercel projects. The actual CDN requests per visit
          and Runtime Cache write rate still need a live measurement.{" "}
          <a className="underline underline-offset-4" href="https://upstash.com/pricing/redis">Redis pricing</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://vercel.com/docs/plans/hobby">Vercel Hobby limits</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://vercel.com/docs/manage-cdn-usage">CDN usage</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://vercel.com/docs/runtime-cache#pricing">Runtime Cache pricing</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/">Atlas Free limits</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://upstash.com/pricing/qstash">QStash pricing</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://developers.cloudflare.com/turnstile/plans/">Turnstile plans</a>
        </p>

        <h3 id="quota-fallbacks" className="scroll-mt-28 text-lg sm:text-xl" style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}>
          What happens when a provider reaches its limit
        </h3>
        <p>
          The CDN serves the lightweight short-link page and public status and
          stats responses. Hot destinations and admitted misses live in
          Runtime Cache. Each verified resolver response uses{" "}
          <code>no-store</code>. A Runtime Cache error can use the Redis
          link cache while there is command headroom. An ordinary cold lookup
          goes to MongoDB. Operators can disable shared negative writes as the
          cache write quota approaches.
        </p>
        <p>
          With the confirmed command meter enabled, a reading of 450,000
          pauses metric ingestion and Redis link-cache fallback. Verified Runtime
          Cache hits can still resolve while Redis is unavailable. The public
          hourly counter runs in the background and batches overlapping requests.
          If its increment fails, Lynky logs the error and keeps serving traffic.
          REST, MCP and Sysadmin still enforce their quotas.
        </p>
        <p>
          Each instance admits up to 25 new cold lookups per second and 12 at
          a time. Requests for the same code share a lookup. During degraded
          operation the ceiling falls to two concurrent reads and at most 12
          per minute. Verified web creates have four separate slots per instance.
          When those slots fill, Lynky returns a busy <code>503</code> with
          <code> Retry-After</code>. A client timeout can still leave a committed
          link if MongoDB already received the write.{" "}
          <a className="underline underline-offset-4" href="https://upstash.com/docs/redis/troubleshooting/max_requests_limit">Upstash command limit</a>
        </p>
        <p>
          Once Redis accepts commands and the reserve guard clears, one
          scheduled run can process up to 384 queued stream entries. Events
          skipped during the pause leave a gap in the dashboard. A QStash
          delivery gap delays the drain until the next delivery or an
          on-demand flush. Vercel can pause Runtime Cache for the rest of its
          usage period. If a hosting limit prevents requests from reaching
          the function, the application fallback cannot run. The Docker
          lab exercised cache errors and command rejection. Live CDN
          exhaustion and a hosting pause remain unverified.{" "}
          <a className="underline underline-offset-4" href="https://vercel.com/docs/runtime-cache#pricing">Runtime Cache overages</a>
        </p>

        <p>
          In the local load audit before this change, 245 of 420 cold redirects
          returned 503 at 600 mixed requests per second. Every warm redirect and
          create in that phase succeeded. After the Redis circuit opened, 485
          of the next 500 requests failed. Of those, 465 carried a 15-second
          retry delay. The final 7,638 warm redirects succeeded while traffic
          continued. The run traced the spread of the failure but did not
          isolate the cause of the first timeout.
        </p>

        <MetricTable
          caption="Docker failure tests and recovery before the public admission change"
          columns={["Scenario", "Observed behavior", "Recovery"]}
          rows={[
            ["Redis command quota", "At 450k, scheduled rollups deferred and verified redirects still worked. At simulated 500k, web creates and REST returned 503. A warm redirect and the emergency Sysadmin read stayed available.", "Previously queued batches can drain after the meter clears and Redis accepts commands."],
            ["Redis offline or storage full", "With eviction off, native Redis rejected writes at the memory limit while reads and deletes still worked. The worker could fail to acquire its lock. During the outage, cached public stats remained available as stale.", "Restore Redis or free disposable cache space. Preserve the unacknowledged stream entries. REST access recovered after the circuit delay cleared."],
            ["MongoDB offline or both stores offline", "Verified warm links still resolved. Cold lookups returned 503 with Retry-After. MongoDB loss made web creation return 500, and readiness took time to reflect the disconnect.", "Existing cached links work until expiry. After MongoDB reconnects, verify cold reads and writes. A retryable create error and write-aware readiness are open improvements."],
            ["Atlas storage limit, simulated", "Reads and readiness stayed available while web creation returned 500 and REST, MCP, Sysadmin, and metrics writes returned 503.", "Free storage or add capacity. In the test, creation and queued rollups resumed after write access returned."],
            ["MongoDB disk physically full", "A WiredTiger checkpoint crashed the container. The original record and all 16 acknowledged test writes were present after restart on the same volume.", "Free space, restart if needed, and verify a new durable write. The lab checkpointed a new write successfully."],
            ["Worker reconnect or slow drain", "The resident worker hit a stale MongoDB session after reconnect. A fresh process drained five retained entries in 58 ms. One drain under load ran for 54.9 seconds against a nominal 12-second loop budget.", "Rebuilding the worker connection and enforcing the deadline within a batch are open improvements. Replay tests verified that retrying did not double-count."],
            ["Cache failure or cold traffic burst", "A simulated Runtime Cache error fell through to storage. An unpaced burst returned 390 retryable 503s in 440 redirect probes. Paced probes returned all expected 200s and 404s.", "Serve cache hits while available. Pace fallback lookups to protect MongoDB capacity."],
            ["Turnstile unavailable, simulated", "Web creation and the verified resolver returned 503. A fresh proof worked after recovery, and replaying it returned 403.", "Retry with a fresh challenge when verification is available."],
          ]}
          minWidth={670}
        />
        <p>
          The storage tests used disposable MongoDB and Redis containers. A
          MongoDB failpoint modeled the managed Atlas write quota. The
          physical disk-full trial used a separate bounded volume.{" "}
          <a className="underline underline-offset-4" href="https://www.mongodb.com/docs/atlas/reference/faq/storage/">Atlas storage policy</a>
          {" · "}
          <a className="underline underline-offset-4" href="https://upstash.com/docs/redis/features/eviction">Upstash eviction policy</a>
        </p>
      </ArticleSection>

      {/* 09 / CLIENT STATE */}
      <ArticleSection
        id="client-state"
        mark="09 / client state"
        eyebrow="what the browser keeps"
        title="The browser keeps only what it needs for the next request."
      >
        <p>
          Redirect totals come from backend counters. The main site loads
          Vercel Web Analytics and Speed Insights. The standalone redirect
          page loads its own UI and Turnstile. Route components load when visited,
          including Sysadmin. Public link creation does not create an account
          session. The frontend proxies <code>/sysadmin/api</code> on
          the same origin. In production, the session cookie is host-only,
          {" "}<code>HttpOnly</code>, <code>Secure</code>, and <code>SameSite=Strict</code>.
          MongoDB stores a digest of the session token alongside the protected
          account state.
        </p>

        <div className="overflow-x-auto border bg-white" style={{ borderColor: "var(--color-border)" }}>
          {[
            ["API secret", "React memory only", "A refresh or tab restore requires re-entry."],
            ["Status/stats cache", "sessionStorage + memory", "Non-sensitive totals with a short TTL."],
            ["Admin session", "HttpOnly cookie", "Opaque ID; Mongo stores only its hash."],
          ].map(([name, where, note]) => (
            <div
              key={name}
              className="grid border-b px-4 py-4 last:border-b-0 sm:grid-cols-[170px_190px_1fr]"
              style={{ borderColor: "var(--color-border)" }}
            >
              <span className="text-sm" style={{ ...body, color: "var(--color-ink)", fontWeight: 600 }}>
                {name}
              </span>
              <span className="mt-1 text-xs sm:mt-0" style={{ ...mono, color: "var(--color-clean)" }}>
                {where}
              </span>
              <span className="mt-2 text-xs leading-relaxed sm:mt-0" style={{ ...body, color: "var(--color-ink-soft)" }}>
                {note}
              </span>
            </div>
          ))}
        </div>

        <p>
          The API secret is intentionally not persisted. It exists in React state
          while the usage page is mounted; closing or refreshing the page forces
          re-entry. The status cache is transient UX state, not identity or
          tracking data.
        </p>

        <h3
          id="sysadmin"
          className="scroll-mt-28 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          Sysadmin sign-in, sessions, and recovery
        </h3>
        <p>
          An operator provisions one account and obtains a 15-minute enrollment
          token. The setup page uses the token to register a passkey.
          WebAuthn checks the challenge, origin, relying-party ID, and user
          verification. The account signs in with a passkey. There is no public
          registration.
        </p>
        <p>
          A successful sign-in replaces the active session. The backend checks
          it against MongoDB on protected requests. The deadline is 15 idle
          minutes or two hours from sign-in, whichever comes first. Dashboard
          polling does not extend it. Session checks, origin checks, and a CSRF
          token protect dashboard changes. API key mutations check the active
          session in the same transaction as the write.
        </p>
        <p>
          Recovery requires the saved eight-character code and a Turnstile
          check. It revokes the existing session and reserves the code while
          the operator registers a replacement passkey. If setup times out,
          the operator can retry with the same code. Successful enrollment or
          recovery issues a recovery PDF once. Recovery consumes the previous
          code when the replacement passkey is verified. Temporary challenges,
          request limits, and cooldowns control repeated attempts.
        </p>

        <h3
          id="sysadmin-dashboard"
          className="scroll-mt-28 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          What the Sysadmin dashboard reads
        </h3>
        <MetricTable
          caption="Sysadmin refresh timing"
          columns={["Data", "When it refreshes"]}
          minWidth={0}
          rows={[
            ["Lynky metrics and recent errors", "On open, one minute after the scheduled hourly run while visible, and after an on-demand flush."],
            ["API keys", "On open and after changes to a key."],
            ["Monthly request history", "The current UTC month loads with the dashboard. Earlier months load when the operator selects them."],
            ["Session status", "On return to the tab and within 60 seconds of the last validation while visible. A successful activity update can satisfy the check."],
            ["Provider usage", "On open, when the tab returns to view, and about every 15 minutes while it stays visible. The backend reuses a saved result if it checked the provider in the last 15 minutes."],
          ]}
        />
        <p>
          A fresh passkey sign-in and dashboard load used seven Redis
          commands in the local test. A routine session check used one.
          The initial dashboard request combines metrics and API keys while
          consuming two rate-limit units. At ten sign-ins a day for 31 days,
          the measured path uses 2,170 commands. One extra session check per
          visit puts that example at 2,480 commands. Further activity,
          provider reads, and manual flushes add to the 5,000-command budget.
        </p>
        <p>
          The dashboard shows a countdown to the next scheduled refresh.
          {" "}<strong>Refresh metrics now</strong> requests an immediate flush
          when metrics ingestion and the worker are available.
        </p>
        <p>
          Provider usage appears at the top of the dashboard. Vercel reports
          selected meters for the last 30 days, including Runtime Cache usage
          when available. Redis reports monthly requests, bandwidth, and
          storage. QStash shows daily deliveries and Atlas reports data and
          index size. The dashboard can show the last successful reading
          when a provider check fails. With stream metrics enabled, it also
          shows the latest rollup time and flags months with interrupted
          collection.
        </p>
      </ArticleSection>

      {/* 10 / WHY */}
      <ArticleSection
        id="why"
        mark="10 / why this approach"
        eyebrow="what the architecture buys"
        title="Source-available behavior is easier to verify than a privacy promise."
        figure={<ArchitectureFigure />}
      >
        <p>
          Lynky combines cleaning and shortening in one source-available service.
          The value is not a longer feature list; it is the ability to inspect the
          rules, validation order, storage model, and cache behavior instead of
          inferring them from a marketing page.
        </p>

        <p>
          The implementation is source-available, so the rules, validation order,
          encryption, code derivation, retention, and cache behavior can be read
          directly. The service removes URL-level noise, avoids identity tracking,
          keeps records temporary, and does not build a per-click event history
          for display.
        </p>

        <p>
          The limits are part of the design. Lynky does not scan the destination
          page, does not make the browser anonymous, and cannot control what a
          destination logs or sets after the redirect. A destination that changes
          after validation can behave differently from the version that was
          checked. Those are boundaries, not bugs hidden behind copy.
        </p>

        <h3
          className="mt-4 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          Sources and dependencies
        </h3>

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <Field
            label="tldts"
            value="public-suffix checks"
            note="Registrable-domain and ICANN suffix validation."
          />
          <Field
            label="ipaddr.js"
            value="IP classification"
            note="IPv4/IPv6 range checks, including mapped and compatible forms."
          />
          <Field
            label="tracker datasets"
            value="ClearURLs + AdGuard + LUS"
            note="Community-maintained cleaning data compiled into one deduplicated provider and generic rule set."
          />
          <Field
            label="HaGeZi"
            value="domain blocklists"
            note="Light, NSFW, gambling, and URL-shortener lists."
          />
          <Field
            label="Phishing Army"
            value="phishing domains"
            note="Create-time phishing domain screening."
          />
          <Field
            label="abuse.ch URLhaus"
            value="malicious URL hostfile"
            note="Create-time malicious URL and host screening."
          />
          <Field
            label="Vercel caches"
            value="CDN + Runtime Cache"
            note="Static redirect page and public summaries at the CDN. Verified link lookups in Runtime Cache."
          />
          <Field
            label="Redis / Upstash"
            value="limiter + metrics queue"
            note="Scoped API and Sysadmin limits, queued metrics, and an alternate link cache."
          />
          <Field
            label="Upstash QStash"
            value="scheduled rollups"
            note="A signed delivery on the hour when the metrics schedule is configured."
          />
          <Field
            label="MongoDB / mongoose"
            value="durable records"
            note="Links, aggregate stats, metrics rollups, errors, and admin sessions."
          />
          <Field
            label="Vercel Firewall"
            value="selected routes"
            note="Pre-application firewall and platform edge checks where deployed."
          />
          <Field
            label="Cloudflare Turnstile"
            value="web form and recovery"
            note="Server-verified bot checks for web creation, redirects, and Sysadmin recovery."
          />
        </div>

        <p>
          These are curated sources, not a claim of total internet coverage. The
          blocklists are finite and can go stale; they are one layer of the
          acceptance path, not a complete internet filter.
        </p>

        <h3
          className="mt-4 text-lg sm:text-xl"
          style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
        >
          Decision matrix
        </h3>

        <div className="overflow-x-auto border bg-white" style={{ borderColor: "var(--color-border)" }}>
          <div className="grid min-w-180 grid-cols-[130px_1fr_1fr_1fr] border-b px-4 py-3" style={{ borderColor: "var(--color-border)" }}>
            {["area", "choice", "why", "limit"].map((label) => (
              <span key={label} className="text-[9px] uppercase tracking-[0.14em]" style={{ ...mono, color: "var(--color-ink-soft)" }}>
                {label}
              </span>
            ))}
          </div>

          {[
            [
              "blocklist lookup",
              "Minimal perfect hash + 64-bit verification + collision table",
              "Stable lookups with a small runtime index",
              "Build cost and source-list accuracy",
            ],
            [
              "provider/rules",
              "host hints + fallback + original regex; exact/prefix/regex/pair buckets",
              "Avoids scanning every provider while preserving order and correctness",
              "A missed hint falls into the fallback bucket",
            ],
            [
              "security/storage",
              "HMAC-SHA-256 hashes, 16-byte salt, AES-256-GCM ciphertext",
              "New rows store ciphertext and hashes. The server can recover the short code.",
              "Server + DB can re-derive a code; not anonymity",
            ],
            [
              "redirect cache",
              "Runtime Cache after Turnstile, with Redis available as a fallback",
              "Reuses encrypted links and confirmed misses across requests",
              "Cache quotas and expiry still govern when MongoDB is needed",
            ],
            [
              "metrics/ops",
              "Redis Stream → scheduled MongoDB rollups",
              "Batches click and request updates, with replay protection",
              "Dashboard freshness follows the schedule, and quota pressure can pause ingestion",
            ],
            [
              "limits",
              "Scoped API and Sysadmin budgets, CDN, and firewall",
              "Protects a small deployment from bursts",
              "Public redirects and scheduled metrics draw from the provider allowance.",
            ],
            [
              "creation channels",
              "Turnstile on the web. Bearer authentication on REST and MCP.",
              "Each channel applies its own authentication checks before using shared link storage.",
              "External REST and MCP share one request budget.",
            ],
            [
              "Sysadmin",
              "Passkey, one MongoDB session, and one-time recovery code",
              "A new sign-in replaces the old session and protected writes check the current session.",
              "The operator needs the recovery PDF if the passkey is lost.",
            ],
          ].map(([area, choice, why, limit]) => (
            <div
              key={area}
              className="grid min-w-180 grid-cols-[130px_1fr_1fr_1fr] border-b px-4 py-3 last:border-b-0"
              style={{ borderColor: "var(--color-border)" }}
            >
              <span className="text-xs" style={{ ...mono, color: "var(--color-ink)" }}>{area}</span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink)" }}>{choice}</span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink-soft)" }}>{why}</span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink-soft)" }}>{limit}</span>
            </div>
          ))}
        </div>

        <p>
          No probabilistic structure is used for security decisions. This
          architecture is tuned for controlled public-utility semantics, not
          anonymous transport; the boundary section states the remaining limits
          without repeating every mechanism.
        </p>
      </ArticleSection>

      {/* 11 / BOUNDARY */}
      <ArticleSection
        id="boundary"
        mark="11 / boundary"
        eyebrow="what cleaning cannot promise"
        title="A cleaner link is not an anonymous browser."
        figure={<BoundaryFigure />}
      >
        <p>
          Lynky operates on the address. If attribution or tracking state is
          carried inside that address and matches a rule, Lynky can remove it. The
          destination server still receives the request and may log or count it;
          Lynky cannot make the visitor anonymous.
        </p>

        <p>
          Cleaning rules can go stale, strict validation can reject odd but valid
          destinations, and cached responses can briefly outlive a policy change.
          Shortener infrastructure can also be abused by bad actors. Filters are
          finite: there is no complete internet filter, and Lynky relies on the
          current curated lists rather than a guarantee of total coverage.
        </p>

        <div
          className="border"
          style={{
            borderColor: "var(--color-clean)",
            backgroundColor: "var(--color-clean-soft)",
          }}
        >
          <div
            className="border-b px-5 py-3"
            style={{
              borderColor:
                "color-mix(in srgb, var(--color-clean) 28%, transparent)",
            }}
          >
            <span
              className="text-[9px] uppercase tracking-[0.18em]"
              style={{ ...mono, color: "var(--color-clean)" }}
            >
              verify it yourself
            </span>
          </div>

          <div className="px-5 py-5">
            <p
              className="text-sm leading-relaxed"
              style={{ ...body, color: "var(--color-ink-soft)" }}
            >
              The API, cleaning rules, storage logic, and expiry behavior can be
              inspected directly rather than treated as claims hidden behind a
              privacy page.
            </p>

            <a
              href="https://github.com/Harshsanket/Lynky"
              target="_blank"
              rel="noreferrer"
              className="mt-4 inline-block text-xs underline underline-offset-4"
              style={{ ...mono, color: "var(--color-clean)" }}
            >
              github.com/Harshsanket/Lynky ↗
            </a>
          </div>
        </div>
      </ArticleSection>

      {/* 12 / LATENCY */}
      <ArticleSection
        id="latency"
        mark="12 / latency"
        eyebrow="production samples and local load testing"
        title="Mumbai production timings and the 100,000-link Docker run."
      >
        <p>
          The Mumbai production run measured public curl time to first byte,
          including the network and edge. It used the earlier Redis resolver
          before the verified JSON endpoint and Runtime Cache. The later
          Docker run exercised the current frontend proxy and backend.
          Redirect timings came from a separate paced run of the verified
          resolver. The local timings cover the HTTP response and exclude
          hosted network time, browser rendering, and the redirect destination.
        </p>

        <p>
          One Docker backend created 100,000 unique short codes in
          70.6 seconds with zero first-attempt failures. The workload used
          32 concurrent requests and mixed 85,000 web creates, 7,500 REST
          creates, 7,500 MCP creates, and 40 authenticated Sysadmin sweeps.
          Short-window ceilings were raised for this load run. Separate
          tests exercised the configured rate limits. MongoDB and Redis
          ran in containers, and the fixture simulated managed services.
        </p>

        <BenchmarkTables />

        <div
          className="grid gap-px border sm:grid-cols-2"
          style={{
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-border)",
          }}
        >
          <Field
            label="local Redis workload"
            value="219,117 top-level commands"
            note="Counts commands at the fixture adapter. Provider billing also counts internal Lua commands."
          />
          <Field
            label="local database peaks"
            value="91.7 MB MongoDB · 21.2 MB Redis"
            note="MongoDB data plus indexes, and native Redis memory sampled during the run."
          />
          <Field
            label="metrics catch-up"
            value="3,401 stream entries drained"
            note="The queue reached zero. The longest drain during mixed load took 54.9 seconds."
          />
          <Field
            label="short-link page · local build"
            value="about 2.0 KB gzipped"
            note="HTML, one script, and one stylesheet. The standalone page loads Turnstile separately."
          />
        </div>

        <p>
          Docker sustained about 1,417 creates per second with local stores.
          The hosted bottleneck depends on cache hit rate, Redis commands,
          Atlas operations, and Vercel usage. See the{" "}
          <a className="underline underline-offset-4" href="#quota-fallbacks">failure and recovery results</a>.
        </p>
      </ArticleSection>

      {/* APPENDIX / VERIFICATION */}
      <ArticleSection
        id="verification"
        mark="appendix / verification"
        eyebrow="what the tests cover"
        title="Tests on Lynky: security boundaries, pipeline invariants, and degraded paths."
      >
        <p>
          The tests back the claims in this article. They are organized by layer,
          not by marketing feature, and they deliberately separate security
          boundaries from ordinary functional checks.
        </p>

        <div className="overflow-x-auto border bg-white" style={{ borderColor: "var(--color-border)" }}>
          <div className="grid min-w-200 grid-cols-[140px_1fr_1fr_1fr] border-b px-4 py-3" style={{ borderColor: "var(--color-border)" }}>
            {["layer", "what it checks", "how it runs", "why it matters"].map((label) => (
              <span key={label} className="text-[9px] uppercase tracking-[0.14em]" style={{ ...mono, color: "var(--color-ink-soft)" }}>
                {label}
              </span>
            ))}
          </div>

          {[
            [
              "backend unit",
              "Validators, cleaners, hashing, code-salt recovery, env/config, blocklist parsing, own links",
              "Node.js test runner + tsx, fixtures, boundary cases, deterministic helpers",
              "Public claims must match code behavior, not manual checks",
            ],
            [
              "backend integration",
              "Hot and cold redirects, negative caching, counter retries, encrypted metrics, REST and MCP quotas, Sysadmin sessions",
              "Node.js test runner against a dedicated test Mongo DB; memory cache fallback",
              "Concurrency and persistence break without a real database",
            ],
            [
              "frontend",
              "URL pre-flight, API-key shape, status caching, and CDN header rules for public summaries",
              "Node.js test runner for src/lib tests",
              "The browser is untrusted, but its UX boundary and config parity should be verified",
            ],
            [
              "local capacity fixtures",
              "Warm command count, shared misses, rollup retries, quota reserve, and slow database fallback",
              "Loopback MongoDB and Redis with simulated Vercel Runtime Cache and provider failures",
              "Verifies the request path and recovery behavior with real data stores",
            ],
            [
              "Docker audit",
              "100,000 unique links, redirect latency, quota boundaries, outages, storage pressure, and worker recovery",
              "Private Docker network, real MongoDB and Redis, provider simulations, and per-request timing logs",
              "Eight failure scenarios completed. The final verification runs passed 261 Docker tests and 20 frontend tests.",
            ],
            [
              "benchmarks",
              "Blocklist lookup, provider match, full clean, create/redirect/status/stats",
              "scripted load harness, dev-only report artifacts",
              "Performance work needs a regression baseline",
            ],
            [
              "static checks",
              "TypeScript, ESLint, config schemas, audits, deterministic artifact compile",
              "CI + local npm scripts, tsc --noEmit, audit",
              "Catch cross-service drift before tests with real services",
            ],
            [
              "browser integration",
              "Silent and interactive Turnstile, the separate redirect entry, passkeys, and recovery PDF",
              "Playwright, Vite, and a disposable MongoDB replica set",
              "Checks the redirect and authentication flows through the browser",
            ],
            [
              "manual",
              "Create/copy, redirect, 404, mobile UI, admin dashboard",
              "Human checklist + browser flows",
              "Some UX and staging behavior is not represented by automated tests",
            ],
          ].map(([layer, what, how, why]) => (
            <div
              key={layer}
              className="grid min-w-200 grid-cols-[140px_1fr_1fr_1fr] border-b px-4 py-3 last:border-b-0"
              style={{ borderColor: "var(--color-border)" }}
            >
              <span className="text-xs" style={{ ...mono, color: "var(--color-ink)" }}>{layer}</span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink)" }}>{what}</span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink-soft)" }}>{how}</span>
              <span className="text-xs leading-relaxed" style={{ ...body, color: "var(--color-ink-soft)" }}>{why}</span>
            </div>
          ))}
        </div>

        <p>
          Privacy and security checks are separate from functional checks on
          purpose. The tests pin the redaction boundary, the absence of raw URL
          and query data in logs/metrics, aggregate-only click accounting, and the
          rule that the frontend never becomes the security authority.
        </p>

        <p>
          Locally, <code style={mono}>npm test</code> runs the backend and
          frontend suites without production secrets or production data.
          Mongo-backed integration tests skip when the configurable test URI is
          absent. CI performs typecheck, lint, build, config validation, golden
          checks, audits, and deployment-artifact checks. The Docker workload
          used a disposable MongoDB replica set and Redis instance.
        </p>

        <p>
          The tests do not guarantee behavior against every internet destination,
          do not replace the configured abuse limits or firewall, and do not prove
          third-party or destination-server behavior. They are not a 100% coverage
          claim. The test files live in{" "}
          <a
            href="https://github.com/Harshsanket/Lynky/tree/main/backend/tests"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
            style={{ ...mono, color: "var(--color-clean)" }}
          >
            backend/tests
          </a>{" "}
          and{" "}
          <a
            href="https://github.com/Harshsanket/Lynky/tree/main/frontend/src/lib"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
            style={{ ...mono, color: "var(--color-clean)" }}
          >
            frontend/src/lib
          </a>
          .
        </p>
      </ArticleSection>

      {/* APPENDIX / SHORTCUT */}
      <ArticleSection
        id="ios-shortcut"
        mark="appendix / shortcut"
        eyebrow="optional client"
        title="Set up Lynky as an iPhone Shortcut."
      >
        <GuideLink to="/iphone-shortcut" label="Open the iPhone Shortcut setup guide">
          The iPhone Shortcut sends a shared URL to the authenticated API
          and copies the short link.
        </GuideLink>
      </ArticleSection>

      {/* APPENDIX / MCP */}
      <ArticleSection
        id="mcp"
        mark="appendix / mcp"
        eyebrow="optional client"
        title="Connect an agent to Lynky with MCP."
      >
        <GuideLink to="/mcp" label="Open the MCP setup guide">
          MCP connects an agent to the same shortening and usage services.
        </GuideLink>
      </ArticleSection>

      {/* END */}
      <footer
        className="grid border-t py-12 sm:grid-cols-[118px_1fr] sm:gap-10"
        style={{ borderColor: "var(--color-border)" }}
      >
        <span
          className="text-[10px] uppercase tracking-[0.16em]"
          style={{ ...mono, color: "var(--color-dirty)" }}
        >
          end / 001
        </span>

        <div className="mt-6 sm:mt-0">
          <p
            className="max-w-xl text-xl leading-snug sm:text-2xl"
            style={{ ...display, color: "var(--color-ink)", fontWeight: 500 }}
          >
            Keep the destination. Remove the trail. Shorten what remains.
          </p>

          <p
            className="mt-4 max-w-lg text-sm leading-relaxed"
            style={{ ...body, color: "var(--color-ink-soft)" }}
          >
            That is the whole Lynky pipeline in one sentence.
          </p>
        </div>
      </footer>
    </main>
  );
};

export default Blog;

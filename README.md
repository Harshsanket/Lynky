# Lynky
Lynky is an open-source URL cleaner and shortener designed to make shared links simpler, cleaner, and less intrusive.

## Overview

Lynky cleans known tracking parameters from a URL before it is shared, shortens the result, and redirects public short links to the cleaned destination. It provides a public web UI, an authenticated shortening API, and a sysadmin dashboard available whenever its credentials are configured. The cleaning, storage, redirect, and limit behavior is implemented in a TypeScript/Express backend with a React frontend.

## What's new

- Short links open on a standalone page with optional Turnstile verification. Vercel Runtime Cache serves hot and missing links, and public status and stats can use the CDN.
- REST, iPhone Shortcuts, and MCP share shortening limits and a monthly usage budget. API usage checks have separate short-term limits. Sysadmin uses passkeys with recovery codes.
- Request and click metrics share a Redis stream with hourly MongoDB rollups. Sysadmin shows the next server rollup and lets you refresh metrics and provider usage on demand.
- The engineering blog keeps the Mumbai production timings and records the 100,000-link Docker run, quota behavior, and recovery findings.

## Requirements

- Node.js 24+
- npm 10+
- MongoDB 7+
- Upstash Redis credentials for production (development uses the in-memory cache)
- Local `mongod` for development

## Getting Started

Start MongoDB, then install and configure the backend:

```sh
cd backend
npm install
cp .env.example .env
openssl rand -base64 32  # Set the output as ENCRYPTION_KEY in backend/.env.
# Set MONGODB_URI and PUBLIC_URL in .env before starting.
npm run blocklists:fetch
npm run config:compile
npm run dev
```

Generate a new `ENCRYPTION_KEY` for a fresh install. Preserve the existing key when upgrading an environment with stored links. Set `FRONTEND_URL` before running in production.

Install and start the frontend in a second terminal:

```sh
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

Local endpoints:

- Web UI: `http://localhost:5173`
- API: `http://localhost:5001/api/v1`
- Health/readiness: `http://localhost:5001/health`, `http://localhost:5001/ready`
- Sysadmin: `http://localhost:5173/sysadmin` (see [Sysadmin setup](#sysadmin-setup))

## Configuration

Backend values mirror `backend/.env.example`; frontend values mirror `frontend/.env.example`. All examples are placeholders.
### Core
| Variable | Example | Meaning |
|---|---|---|
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/lynky_example` | MongoDB connection string (required) |
| `PUBLIC_URL` | `http://localhost:5173` | Public HTTP(S) origin for short links at `/{code}`. Subpaths, credentials, queries and fragments are rejected |
| `ENCRYPTION_KEY` | Generate with `openssl rand -base64 32` | Destination encryption and HMAC key material, at least 32 characters |
| `EXPIRATION_DAYS` | `3` | Link lifetime in days |
| `PORT` | `5001` | Backend listen port |
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `FRONTEND_URL` | `http://localhost:5173` | Allowed frontend origin; required in production |
| `MIN_CODE_LENGTH` | `4` | Minimum generated short-code length; default generation picks a length in `[MIN, MAX]` |
| `MAX_CODE_LENGTH` | `6` | Maximum generated short-code length; the code length is derived deterministically from the same HMAC digest |
| `MAX_CODE_ATTEMPTS` | `10` | Short-code retry limit after collisions |
| `MAX_URL_LENGTH` | `640` | Maximum accepted input URL length |
| `ALLOW_PRIVATE_SUFFIXES` | `false` | Allow hosts on private public-suffix entries such as `*.eu.org` |
| `BLOCKLIST_FAILURE_MODE` | `open` | `open` continues creates with degraded readiness; `closed` rejects them |
| `CONFIG_FULL_RUNTIME_VALIDATION` | `false` | Development-only full artifact validation; ignored in production |
| `UPSTASH_REDIS_REST_URL` | `https://your-database.upstash.io` | Upstash REST URL; required in production, unused in development |
| `UPSTASH_REDIS_REST_TOKEN` | `your-token-here` | Upstash REST token; required in production, unused in development |

### Limits, caching, and clicks
| Variable | Example | Meaning |
|---|---|---|
| `API_RATE_LIMIT_PER_15_MIN` | `60` | Per IP, applied separately to usage reads and to all other REST and MCP requests combined |
| `API_RATE_LIMIT_PER_HOUR` | `200` | Per UTC hour across all IPs, with the same separate counters |
| `SYSADMIN_RATE_LIMIT_PER_15_MIN` | `30` | Shared Sysadmin units per 15-minute window, excluding session checks, activity and logout |
| `SYSADMIN_RATE_LIMIT_PER_HOUR` | `60` | Shared Sysadmin units per UTC hour, with the same exclusions |
| `SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN` | `15` | Per-instance Sysadmin allowance during a Redis outage |
| `REDIRECT_EMERGENCY_RATE_LIMIT_PER_MIN` | `30` | Per-instance degraded cold-lookup ceiling, also capped at 12/min |
| `API_REDIS_COMMAND_LIMIT_PER_MONTH` | `149272` | External API and MCP share one UTC-month Redis reservation budget |
| `SYSADMIN_REDIS_COMMAND_LIMIT_PER_MONTH` | `5000` | Sysadmin UTC-month Redis reservation budget |
| `UPSTASH_REDIS_COMMAND_RESERVE` | `50000` | Unallocated provider commands before optional Redis work is deferred |
| `SERVER_STAGE_TIMINGS` | `false` | Dev-only per-stage create timing headers; production rejects `true` |
| `HOT_VISIT_THRESHOLD` | `4` | Visits before a link is marked hot |
| `HOT_WINDOW_SECONDS` | `300` | Sliding hot-link window |
| `HOT_CACHE_TTL_SECONDS` | `900` | Maximum hot-link cache lifetime |
| `CLICK_STORAGE_MODE` | `hybrid` | `hybrid`, `exact`, or `dynamic` click accounting |
| `CLICK_EXACT_BELOW_PER_HOUR` | `2000` | Dynamic-mode threshold for write-through clicks |
| `CLICK_FLUSH_EVERY_N` | `10` | Pending click flush threshold |
| `CLICK_FLUSH_INTERVAL_MS` | `60000` | Pending click flush interval |
| `CLICK_PENDING_TTL_SECONDS` | `86400` | Pending click buffer TTL |
| `API_KEY_MONTHLY_LIMIT` | `10000` | Monthly links per API key |
| `API_KEY_LENGTH` | `45` | Generated API key length (16–512); changing it invalidates old keys |

### Sysadmin

Set the recovery pepper and provision a passkey to enable the MongoDB-backed
Sysadmin dashboard.

API keys are managed from the dashboard:

- Create a key with a required name; the secret is shown once.
- Copy it, or send it by email with the API base, usage endpoint, monthly
  limit, and a link to the `/api` guide.
- Only the SHA-256 hash is stored.
- Reset current-month usage, disable, re-enable, or permanently delete a key.
- Keys created before names were required render as `Legacy key`.

| Variable | Example | Meaning |
|---|---|---|
| `SYSADMIN_RECOVERY_PEPPER` | Generate with `openssl rand -hex 32` | Dedicated secret that protects the stored backup-code verifier |

### Frontend

| Variable | Example | Meaning |
|---|---|---|
| `VITE_API_URL` | `http://localhost:5001/api/v1` | Backend API base including `/api/v1` |
| `VITE_SITE_URL` | `http://localhost:5173` | Public site origin for canonical URLs, social previews and the sitemap. Metadata defaults to `VITE_SHORT_URL` |
| `VITE_MCP_SETUP_URL` | `/mcp.json` on `VITE_SITE_URL` | MCP setup reference link |
| `VITE_SHORT_URL` | `http://localhost:5173` | Required short-link origin for documentation examples. Match `PUBLIC_URL` |
| `VITE_API_KEY_LENGTH` | `45` | Must match backend `API_KEY_LENGTH` |
| `VITE_MAX_URL_LENGTH` | `640` | Must match backend `MAX_URL_LENGTH` |

Keep the frontend length values aligned with the backend. Vite values are compiled at build time, so changing them requires a frontend rebuild.

## How It Works

### Link cleaning flow

A create request parses and validates the input, rejects Lynky's own links, then cleans the URL in a bounded pipeline:

1. Parse the URL and reject unsupported schemes, credentials, private/special-use hosts, and unsafe syntax.
2. Unwrap known redirect wrappers, up to the configured depth.
3. Match the destination against compiled provider rules.
4. Apply the allowlist before any removal; protected parameters always survive.
5. Remove tracking parameters using global tracker groups, referral rules, raw-URL rules, and provider-specific rules.
6. Rebuild the URL, re-validate the final destination, then hash, encrypt, and store the cleaned value.

The cleaned URL is what gets deduplicated and stored. The original input is not persisted.

### Algorithms

- Static sets are compiled into a minimal perfect hash (MPHF) with 64-bit verification and exact collision checks.
- The compiler indexes each literal hostname alternative, including `youtube.com` and `youtu.be`. The original provider regex verifies candidates. Path rules such as Amazon’s `/ref=` removal leave query values and fragments intact.
- Tracker rules compile into exact sets, prefix arrays, key regexes, and value-conditioned pair patterns; excluded-host sets skip generic groups on listed hosts.
- Dedupe uses keyed HMAC-SHA-256 (`urlHash`); redirect lookup uses keyed HMAC-SHA-256 (`codeHash`).
- When a destination is shortened again, Lynky uses `urlHash` and `codeSalt` to recover the issued code and checks it against the stored `codeHash`. This preserves published links after cache loss or a change to the configured code length.
- Generated codes use a deterministic length in `[MIN_CODE_LENGTH, MAX_CODE_LENGTH]` (4–6 by default), derived from the same HMAC digest as the code body.
- Destinations are stored as AES-256-GCM ciphertext; the authentication tag detects corruption.

### Filters

Provider rules compile into exact `Set`, prefix-array, regex-array, and value-conditioned pair classes. Compilation deduplicates and merges overlapping rules, warns about overlaps, and preserves provider order. Upstream exceptions union into the allowlist overlay before any removal path, so a protected parameter is never stripped by a tracker or referral rule. Unrepresentable exceptions are converted to conservative host-wide allowlist entries instead of being dropped.

### Blocklists

Create-time screening uses HaGeZi wildcard lists (light, NSFW, gambling, URL-shortener), Phishing Army extended, and the URLhaus host file. Lists are compiled into artifacts during `blocklists:fetch` and `config:compile`. Screening checks blocked host suffixes and exact URL keys; own-link detection blocks Lynky's own origins. Redirects never re-run blocklist screening, so a list update cannot break an existing short link.

### Shortening, redirects, and limits

**P3 index footprint review — closed.** Keep the four indexes on `links`. The unique `codeHash_1` and `urlHash_1` indexes support redirect lookup and destination deduplication respectively. MongoDB uses `expiresAt_1` for TTL cleanup, and Lynky uses the built-in `_id_` index for updates and conditional deletes. Together they occupied 415.3 MiB in the one-million-link audit.

Repeated destinations reuse their `urlHash`. Code collisions retry within `MAX_CODE_ATTEMPTS`, and exhausted attempts return `503`. Verified redirects on Vercel use Runtime Cache by default. The `lynky-redirect-v2` namespace preserves the full versioned code digest in the key. Lynky checks the digest in every cached destination and missing-link marker before serving it. A mismatch is a cache miss. A cache error can fall back to Redis while it has command headroom, and cold reads use bounded MongoDB lookups. REST and MCP share a limiter. Sysadmin has its own request limits. HTTP rollups count eligible 4xx responses, 429s, and 5xx responses separately. Confirmed missing short links skip the metrics queue. Link creation and successful redirects retain their own counters. MongoDB keeps a bounded error log for eligible 5xx responses.

Older records can lack a recovery salt. If the record contains the original code, Lynky reuses it. If only the hash remains, shortening the destination again assigns a replacement code. Concurrent requests receive the same replacement.

REST and MCP shortening reserve one slot from the API key’s monthly allowance. If creation fails, Lynky refunds the original UTC month, including when the request finishes after month-end. Reservations and resets can advance the stored usage month, and a delayed reservation cannot move it backwards. REST, MCP and Sysadmin report the current UTC month and the previous 11 calendar months. Inactive months count as zero. Reading usage leaves the counters untouched.

### URL validation

Only public HTTP(S) destinations are accepted. Credentials, localhost/private/special-use networks, internal hostnames, obfuscated IP literals, control/bidi characters, backslash/raw-`@` smuggling, and IDN/`xn--` hosts are rejected on create and redirect. The frontend mirrors cheap checks for feedback, but the backend always re-derives the verdict.

### Config engine

Human-editable rules and blocklists live under `backend/config/`. `npm run config:validate` checks structure, semantics, cross-file references, and blocklist counts. `npm run config:compile` writes deterministic artifacts under `dist/config/compiled/` with source hashes and a manifest. Production loads only compiled artifacts and refuses to start when they are missing or invalid. Trackers, providers, allowlist, and policy fail closed; blocklist availability follows `BLOCKLIST_FAILURE_MODE`. `/ready` reports config, blocklist, database, and cache state. Each instance shares one in-flight MongoDB write to a single document in the `readiness` collection across concurrent polls and reuses the result for one second. A failed database probe or a three-second timeout returns HTTP 503 with `db.status: "unavailable"`. During a Redis-only outage it returns HTTP 200 with `status: "degraded"` and `cache.available: false` so fallback traffic can still reach the instance. Logs are structured JSON with request IDs and redacted context; raw URLs, queries, headers, API keys, ciphertext, and secrets are never logged.

Dataset families are standardized under `backend/config/trackers/`, `backend/config/policies/`, and `backend/config/blocklists/`, each with its own `sources.json` manifest. `npm run trackers:fetch` refreshes the AdGuard TrackParamFilter and Actually Legitimate URL Shortener text sources; `npm run config:compile` parses and normalizes them at build time. No runtime fetch or second cleaning engine is involved. Precedence is deterministic: Lynky policy allowlist, upstream exceptions, host-scoped provider rules, generic tracker groups, then value-conditioned pair rules. Duplicate exact and prefix rules are collapsed; removal/exception conflicts are reported as preserve. The build writes `dist/config/compiled/report.json` with raw/unique counts, per-source rejections, conflicts, and provenance, while runtime artifacts stay provenance-free. Machine artifacts are minified, provider runtime objects are built lazily on first candidate access, and the compiled artifact hash is still verified at boot.

## Deployment

The frontend routes `/api/v1/:path*` and `/sysadmin/api/:path*` to `BACKEND_ORIGIN` through `frontend/middleware.js`. Set `VITE_API_URL=/api/v1` and the same `INTERNAL_PROXY_SECRET` on both projects. Browser, iPhone Shortcut, and MCP client calls use the frontend hostname. Direct backend calls return `403` except for `/health` and `/ready`, which are available to operational probes. The backend returns `503` for application requests when the production proxy secret is missing. Set `VITE_SITE_URL` to the public site origin and `VITE_SHORT_URL` to the public short-link origin before building.

The frontend build gives `/`, `/about`, `/blog`, `/api`, `/mcp` and `/iphone-shortcut` separate HTML metadata and includes these URLs in `sitemap.xml`. The generated `robots.txt` points to that sitemap. Vercel serves each page’s title, description, canonical URL, social previews and structured data on the first request. React updates the same tags during navigation. Sysadmin, API usage, redirects and unknown pages use `noindex` HTML. Keep `PUBLIC_URL`, `VITE_SITE_URL` and `VITE_SHORT_URL` at the origin root.

The production web form requires a matching `INTERNAL_PROXY_SECRET` on both Vercel projects and submits through the origin configured by `FRONTEND_URL`. API keys belong on `/api/v1/api/urls` and `/api/v1/mcp`.

Set each Turnstile flag explicitly to `true` or `false` in local and deployed environments. Match the frontend and backend values for each flow. Missing or invalid flags stop the frontend build or backend startup.

| Flow | Frontend build variable | Backend runtime variable |
| --- | --- | --- |
| Homepage web shortening | `VITE_TURNSTILE_HOME_ENABLED` | `TURNSTILE_HOME_ENABLED` |
| Short-link redirects | `VITE_TURNSTILE_REDIRECT_ENABLED` | `TURNSTILE_REDIRECT_ENABLED` |
| Sysadmin recovery | `VITE_TURNSTILE_SYSADMIN_ENABLED` | `TURNSTILE_SYSADMIN_ENABLED` |

For a rollout with verification on for homepage shortening and Sysadmin recovery and off for redirects, set both homepage flags to `true`, both redirect flags to `false`, and both Sysadmin flags to `true`. Add these values to the matching Vercel projects and environments before deploying this release. Deploy the backend first, then rebuild and deploy the frontend so Vite embeds the new values.

A disabled flow skips widget loading, token submission and server verification. Sysadmin recovery still requires the backup code and passkey enrollment. When homepage or Sysadmin verification is enabled, configure their shared widget using `VITE_TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. For redirects, configure a separate Managed widget for the `PUBLIC_URL` hostname using `VITE_TURNSTILE_REDIRECT_SITE_KEY` and `TURNSTILE_REDIRECT_SECRET_KEY`. The enabled resolver checks the token's hostname, action and short code.

### HTTPS endpoints

The production defaults in [CI](.github/workflows/ci.yml) are [Lynky](https://lynky-hs.vercel.app) for client traffic and [the backend](https://short-lynky-hs.vercel.app/health) for operational probes and signed jobs. Use the frontend hostname for REST, Shortcuts and MCP. Send the issued API key in the `Authorization: Bearer <key>` header only on the authenticated endpoints below.

| Method | Frontend URL | Purpose |
| --- | --- | --- |
| GET, HEAD | `https://lynky-hs.vercel.app/{code}` | Open a short link |
| POST | `https://lynky-hs.vercel.app/api/v1/urls` | Shorten from the web form, with Turnstile when enabled |
| POST | `https://lynky-hs.vercel.app/api/v1/r/{code}` | Resolve a short link. GET and HEAD also work when redirect verification is off |
| POST | `https://lynky-hs.vercel.app/api/v1/api/urls` | Shorten via REST or Shortcuts with an API key |
| GET | `https://lynky-hs.vercel.app/api/v1/api/stats/usage` | Read usage with an API key |
| POST | `https://lynky-hs.vercel.app/api/v1/mcp` | Use Streamable HTTP with an API key. See the [setup guide](https://lynky-hs.vercel.app/mcp) and [MCP reference](https://lynky-hs.vercel.app/mcp.json) |
| GET, POST | [https://lynky-hs.vercel.app/api/v1/status](https://lynky-hs.vercel.app/api/v1/status) | Public service status and key format |
| GET | [https://lynky-hs.vercel.app/api/v1/stats](https://lynky-hs.vercel.app/api/v1/stats) | Public link and redirect totals |
| GET, POST | `https://lynky-hs.vercel.app/api/v1/ping` | Compatibility ping |
| GET | `https://lynky-hs.vercel.app/api/v1/health`, `https://lynky-hs.vercel.app/api/v1/ready` | Proxied liveness and readiness |

#### Sysadmin

The [Sysadmin page](https://lynky-hs.vercel.app/sysadmin) uses `https://lynky-hs.vercel.app/sysadmin/api` as its base URL. Protected requests use the session cookie. Dashboard writes also require the frontend origin and CSRF token.

| Method | Path relative to the Sysadmin base | Purpose |
| --- | --- | --- |
| GET | `/auth/status` | Check enrollment state |
| POST | `/auth/setup`, `/auth/recovery` | Start setup or recovery |
| POST | `/auth/{flow}/options`, `/auth/{flow}/verify` | Passkey steps for `enroll`, `activate` or `passkey` |
| GET | `/session`, `/dashboard` | Validate the session or load metrics and API keys |
| POST | `/session/activity`, `/logout` | Register user activity or sign out |
| GET | `/metrics`, `/metrics/monthly?month=YYYY-MM`, `/errors?limit=100` | Read stored metrics, monthly history or recent errors |
| POST | `/metrics/refresh`, `/metrics/providers` | Drain queued metrics or check provider usage |
| GET, POST | `/api-keys` | List or issue keys |
| POST | `/api-keys/{id}/reset-usage`, `/api-keys/{id}/disable`, `/api-keys/{id}/enable` | Manage an issued key |
| DELETE | `/api-keys/{id}` | Delete a key |

#### Operations and outbound HTTPS calls

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | [Backend health](https://short-lynky-hs.vercel.app/health), [backend readiness](https://short-lynky-hs.vercel.app/ready) | Direct deployment probes |
| GET | [Frontend build flags](https://lynky-hs.vercel.app/lynky-config.json) | Compare Turnstile settings during release verification |
| POST | `https://short-lynky-hs.vercel.app/internal/metrics/drain` | Signed QStash deliveries to the backend |
| POST | `https://qstash.upstash.io/v2/publish/{destination}` | Publish a continuation job to the configured drain URL when queued work remains and `QSTASH_TOKEN` is set |
| GET | `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit` | Load the Turnstile widget on enabled flows |
| POST | `https://challenges.cloudflare.com/turnstile/v0/siteverify` | Verify Turnstile tokens on the backend |
| POST | `UPSTASH_REDIS_REST_URL` | Run Redis commands against the configured HTTPS database endpoint |
| GET | `https://api.upstash.com/v2/redis/stats/{databaseId}` | Read Redis usage and check command headroom |
| GET | `https://api.upstash.com/v2/qstash/stats/{userId}?period=1d` | Read daily QStash usage |
| GET | `https://api.vercel.com/v1/billing/charges` | Read configured Vercel usage meters |

The [tracker](backend/config/trackers/sources.json) and [blocklist](backend/config/blocklists/sources.json) manifests list the upstream sources used during dataset refreshes.

### Redirect caching and scheduled metrics

With redirect verification disabled, the frontend proxies short-link GET and
HEAD requests directly to the resolver. Successful responses carry HTTP 302
and a Location header. With verification enabled, the browser first loads
`redirect.html` and submits a Turnstile token as a form. The resolver returns
HTTP 303 so the destination receives a GET without the token. JSON POST
clients still receive a JSON destination for compatibility.

The two public summary
GETs return explicit CDN cache headers through dedicated frontend functions.
The backend still authenticates the frontend proxy. Resolver and Sysadmin
responses use `no-store`.

When redirect verification and its frontend site key are configured, the redirect HTML
preconnects to Cloudflare and starts the asynchronous Turnstile script at
the top of the document. The widget waits for the local missing-link and
cooldown checks. Enabled homepage and recovery flows also start the script in
the document head. The backend reuses a bounded Siteverify connection pool
with the existing four-second deadline.

Browser Performance marks use the `lynky.redirect.` prefix for verification
and form submission. Resolver responses expose
`Server-Timing` durations for Siteverify, cache lookup, and
MongoDB lookup when needed. Use `X-Request-Id` to correlate a response with
backend logs. These spans cover selected operations, so remaining POST time
also includes network transit and uninstrumented work.

A December 2, 2026 preview comparison used one backend and the same existing
link for 20 sequential browser attempts, split evenly between the original
loading order and early loading. Successful navigation-handoff medians were
2.36 seconds and 2.38 seconds respectively. The original revision completed
10 of 10 attempts; early loading completed 8 of 10, with two interactive
challenges reaching the test's 20-second timeout. Early loading worked, but
this small, sequential sample established no measurable overall speedup.
Widget-render-to-token medians remained about 1.55–1.57 seconds. These results
are an initial measurement, with browser verification and resolver routing
remaining candidates for further investigation.

The Vercel backend defaults to `REDIRECT_CACHE_MODE=runtime`.
It uses Runtime Cache for encrypted destinations and repeat misses. Positive
entries start with a 60-second TTL capped by the link's expiry. Confirmed
misses use a 10-second TTL and a per-instance admission cap. A resolved link
can enter the cache after its first MongoDB read.

With verification enabled, the browser remembers a confirmed missing code for up to 10 seconds across
same-origin tabs. Repeated visits to that
code trigger Turnstile on the third attempt or after 30 seconds of repeated attempts. If verification succeeds and
the code is still missing, the browser applies a 100-second cooldown for that
code. Each backend instance keeps at most 10,000 missing codes. A new code at
capacity evicts the oldest entry. The next lookup after expiry retries storage.

Production collects 250 ms runtime samples in the background while an
instance connected to MongoDB handles traffic, and during signed maintenance.
Each instance takes at most one sample per minute. Cache-only traffic does
not open a database connection for sampling. The dashboard shows the sample
count, covered minutes, latest sample time and a MongoDB ping from the serving
region. The ping includes driver and connection-pool overhead.
The 24-hour charts and monthly peaks reflect those samples. Production keeps
development stage diagnostics disabled. Incomplete months indicate that some
request counters were skipped or failed to queue. Runtime sampling cannot
restore those historical events.

Successful resolutions count as redirects except for HEAD requests. Serving a validated cached destination
also adds one cache hit. The monthly dashboard divides cache hits by successful
redirects in the same month to show the share served from cache.

To enable stream metrics, set `QSTASH_METRICS_URL` to the exact backend URL
`https://<backend-origin>/internal/metrics/drain` and set both
`QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY`. In QStash, set the
existing metrics POST schedule to `0 * * * *` (on the hour in UTC). This can
replace the separate keep-warm ping. With all three values set, `METRICS_MODE` defaults to
`stream`; otherwise it defaults to `legacy`. The scheduled worker drains old
counter keys as well as stream entries. When deploying the drain worker separately, update it before the request handlers so it can process batches containing only link totals. Leave the schedule running through
rollout and rollback until queued work has cleared. Sysadmin shows the last
completed stream rollup and flags months with interrupted metrics.
The signed-in dashboard loads metrics and provider usage once when it first
becomes visible. The countdown tracks the server rollup. Neither the hourly
run nor returning to the tab reloads the page data. **Refresh metrics now**
checks provider usage and loads the latest metrics. With stream rollups
enabled, it first drains queued entries under the worker lock and Redis quota guard.

Set the backend secret `QSTASH_TOKEN` to enable automatic continuation jobs.
A worker reads up to four groups of 96 batches, checking a 12-second budget
between groups. If work remains, the worker publishes another signed job for
the same endpoint, deduplicated by the oldest pending stream ID. If publishing
fails or the token is absent, the scheduled endpoint returns 503 with
`Retry-After` so QStash can retry. Configure delivery retries on the schedule.
The worker also requests a retry on lock contention. Quota pauses defer work
until a later run. Receipts protect already committed totals during redelivery.

The stream holds at most 50,000 batches. A single Redis script checks length
and appends atomically. The dashboard warns at 80% capacity and reports
the age of the oldest pending batch. At capacity new events can be lost,
while existing batches are retained. A month flagged as incomplete indicates
missed events, independent of the queue backlog. Load recent errors separately
on the dashboard to inspect the last 100 retained error records.

#### Reading and retaining metrics

| Data | Freshness and retention |
| --- | --- |
| Redirect sources and runtime charts | Rolling 24 hours of stored minute buckets. Minute buckets expire after 7 days. |
| Hourly request aggregates | Expire after 90 days. |
| Eligible server error records | Loaded on demand, newest 100 first. Expire after 90 days. |
| Daily aggregates and encrypted monthly snapshots | UTC boundaries, no automatic expiry. |
| Pending legacy counters | Redis expires these after two hours. The stream uses the capacity limit above. |

MongoDB removes expired records asynchronously. The hourly stream drain can leave traffic totals about an hour behind, longer during retries or quota pauses. Check the oldest queued batch and the last successful drain before interpreting a quiet period. Refreshing can process pending events. It cannot restore dropped events or missing runtime samples. Runtime peaks come from sampled processes during traffic and scheduled work. A dash means no sample or no denominator.

Runtime Cache and Redis hit rates divide validated hits by successful redirects routed through that tier. A miss resolved by MongoDB counts in the selected tier's denominator and in MongoDB resolutions. A fallback counts a successful request that switched from its configured cache or encountered a cache outage. It can overlap with a Redis hit or MongoDB resolution. Direct MongoDB mode alone does not count as a fallback. HEAD, failures and confirmed missing links are excluded. Tier counts start when the updated handlers are deployed. Earlier aggregate hits cannot be attributed to individual tiers.

As Runtime Cache approaches its write limit, set `RUNTIME_CACHE_WRITES=positive`
to pause shared negative fills or `off` to keep serving existing entries in
read-only mode. If Runtime Cache pauses, set `REDIRECT_CACHE_MODE=redis` to explicitly switch
to the existing Redis cache, or `mongo` for bounded indexed lookups. The backend
automatically switches on a Runtime Cache error surfaced by the SDK. If the
SDK reports the pause as misses, use the mode setting to switch providers.
Automatic Redis reserve protection requires the confirmed command meter and
the Upstash management settings below. The monitor defers optional Redis work
when usage reaches the confirmed allowance minus `UPSTASH_REDIS_COMMAND_RESERVE`.
The reserve defaults to 10% of the confirmed limit. Operators can also set
`METRICS_MODE=paused` to preserve Redis capacity for rate limiting. That pauses
new metrics while keeping already queued stream entries.

Production requires both short-window settings for each scope. The API usage
page reads on demand and respects `Retry-After`. Usage reads have their own
hourly and per-IP counters and share the monthly Redis budget with REST
shortening and MCP.

Session checks, activity updates and sign-out use independent MongoDB limits
of 60, 90 and 15 requests per IP per 15-minute window, respectively.
Routine session traffic uses no Redis commands. In stream mode, recording
a session failure can use one command from the Sysadmin monthly budget.

Enable the scoped monthly budgets with stream or paused metrics. API calls
reserve nine commands to cover the maximum limiter, telemetry, and cache
invalidation attempts. Sysadmin reserves two commands for an ordinary request
and returns one when a routine success skips telemetry. Stream dashboard and metrics reads reserve three commands. A manual drain reserves
16. Hourly key expiry writes come from the shared allowance. A scoped quota
denial returns HTTP 429 before issuing a Redis command, with a `Retry-After`
header. Public traffic and the scheduled worker share the provider allowance,
so total account spend still depends on how much traffic they receive.

Verified Runtime Cache hits can resolve while the Redis circuit is open.
Public traffic increments run in the background and can batch concurrent requests.
Counter failures are logged and do not open the shared circuit. REST, MCP and
Sysadmin still enforce their scoped quotas.

Each instance admits up to 12 simultaneous new cold lookups and 25 per second.
Concurrent requests for the same code share the lookup. Degraded admission
allows two simultaneous cold lookups and at most 12 per minute. Verified web
creates have a separate four-operation limit per instance, including connection
setup. Saturation returns a busy `503` with `Retry-After` (five seconds for a
cold read, one for a create). Check the error code alongside readiness when
diagnosing a `503`. A create that has reached MongoDB can still commit after
the client times out. Cached public stats may return their last available snapshot.

A full Vercel deployment pause requires an independently hosted origin for
continued service on a custom domain. An application-level fallback can help
only while the deployment receives traffic. Configure provider usage alerts
at 80% and 90% and verify CDN hits and provider meters in a preview before
production.

The normal verified redirect uses one Redis increment and one stream append
when no other requests batch with it. In the 31-day budget, 255,896 commands
for public traffic would fund 127,948 backend resolutions if the public budget
went entirely to redirects. With 10% CDN headroom, six to eight Vercel
requests per browser visit would support about 112,500 to 150,000 browser
visits. Runtime Cache write units, CDN requests, and other traffic can lower
those totals.

### Provider usage in Sysadmin

Provider usage loads when the signed-in dashboard opens and when you select **Refresh metrics now**. The backend reuses saved data if it checked that provider in the last 15 minutes. Keep provider credentials in the backend project's server-side environment settings.

| Provider | Backend configuration |
|---|---|
| Upstash Redis | Set `UPSTASH_EMAIL`, the Developer API key in `UPSTASH_API_KEY`, and `UPSTASH_REDIS_DATABASE_ID`. Set `UPSTASH_REDIS_CONFIRMED_COMMAND_LIMIT` only after confirming the reported monthly requests match the command quota in Upstash. |
| Upstash QStash | Use the same Developer API credentials and set `UPSTASH_QSTASH_USER_ID` to the QStash user ID for the monitored region. |
| MongoDB Atlas Free | The existing MongoDB connection runs `atlasSize` for cluster data and indexes. |
| Vercel | Set `VERCEL_USAGE_TOKEN` and, when needed, `VERCEL_USAGE_TEAM_ID`. Set `VERCEL_USAGE_FRONTEND_PROJECT_ID` and `VERCEL_USAGE_BACKEND_PROJECT_ID` for project attribution. Confirm the reported meters against the Hobby usage dashboard. |

Readings use each provider's reporting window. Sysadmin saves the latest reading per day in MongoDB with the usage values encrypted and no automatic expiry. When a collection fails, Sysadmin shows the last saved reading and its time, when available. Quota comparisons use the free-tier limits for the monitored Upstash and Atlas resources.

### MCP Endpoint for AI Agents

Open `/mcp` for a setup prompt and manual configuration. Use a client that
supports Streamable HTTP and bearer authentication. Supply your issued Lynky API
key in the client's settings or use an environment variable reference where
supported.

Here is an example for clients that accept an `mcpServers` JSON configuration.
Use your client's configuration format and keep the key out of shared files.

```json
{
  "mcpServers": {
    "lynky": {
      "type": "http",
      "url": "https://lynky-hs.vercel.app/api/v1/mcp",
      "headers": {
        "Authorization": "Bearer <your-api-secret>"
      }
    }
  }
}
```

For Codex CLI, set `LYNKY_API_KEY` in the environment that runs Codex and add
the server with the environment variable name.

```sh
codex mcp add lynky --url https://lynky-hs.vercel.app/api/v1/mcp --bearer-token-env-var LYNKY_API_KEY
```

- Connect and list tools to verify setup. Call `get_api_usage` with empty arguments to read the quota without spending a shortening slot. MCP requests still count toward the shared request limits.
- Each successful `shorten_url` call spends a slot and can renew expiry, even when the short link already exists. The tool advertises `idempotentHint: false`. Check for an existing result before retrying a timeout.
- Use a string or integer request ID. Omit the ID for notifications. Both tools reject unrecognized arguments. See `/mcp.json` for the connection sequence, example messages and returned fields.
- Streamable HTTP supports `2025-11-25`, `2025-06-18`, and `2025-03-26`. Send the negotiated `MCP-Protocol-Version` header after initialization. The endpoint also accepts the historical `2024-11-05` version value from existing JSON clients.
- `GET /api/v1/mcp` and `DELETE /api/v1/mcp` return `405`. The endpoint uses stateless JSON responses and rejects JSON-RPC batch arrays with `400`.

The backend runs on any Node host:

```sh
cd backend
npm run build
npm start
```

`npm run build` typechecks, copies `config/` into `dist/`, and compiles the deterministic artifacts. `npm start` runs `node dist/src/server.js`. MongoDB is required. Upstash Redis is required in production for cache, rate limits, click buffering, and admin lockouts; development uses the in-memory store. Set `NODE_ENV=production`, `MONGODB_URI`, `PUBLIC_URL`, `FRONTEND_URL`, `ENCRYPTION_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and any `SYSADMIN_*` values. Do not set `SERVER_STAGE_TIMINGS` or other benchmark overrides in production. The benchmark report endpoint is dev-only; the sysadmin dashboard is available whenever its credentials are configured. The production Upstash REST URL must use `https://`; startup refuses `http://`.

## Sysadmin setup

Use a MongoDB replica set and set `SYSADMIN_RECOVERY_PEPPER` in the backend environment and the operator shell. Use the same `ENCRYPTION_KEY` and `FRONTEND_URL` for the operator command and the backend. Keep those secrets in the deployment's secret store. Set matching frontend and backend Turnstile flags for Sysadmin recovery.

From the repository root, with the new admin rollout gated, run:

```sh
npm --prefix backend run sysadmin:setup -- --username sysuser --origin https://lynky-hs.vercel.app
```

Use the permanent frontend origin for production. Use `http://localhost:5173` for local setup. Open `/sysadmin/setup` and enter the token within 15 minutes. Create and verify your first passkey, then save the recovery PDF somewhere you can access without your phone. Test passkey sign-in before making the new admin flow available. The legacy password and sessions have no access to the new flow. Remove the obsolete `SYSADMIN_USERNAME` and `SYSADMIN_PASSWORD_HASH` environment values at cutover.

If your passkey is unavailable, open `/sysadmin/recover`. The eight-character code is reserved during recovery and consumed when you verify the replacement passkey. A recovery attempt that times out before activation can retry with the same code. Recovery revokes the existing session and removes the old passkey after the replacement is verified. Enrollment and successful recovery issue the PDF once. Leaving the page after issuance without saving it loses that opportunity. If you lose both your passkey and the PDF, the app has no self-service recovery path.

## Release verification

The local Docker run created 100,000 unique short codes in 70.6 seconds with no first-attempt failures. It exercised web, REST, MCP, and signed-in Sysadmin traffic using disposable MongoDB and Redis. The test raised short-window caps and simulated managed services. See the engineering blog for latency distributions and the eight failure scenarios.

Before releasing, verify the frontend proxy, the web and recovery Turnstile flows, passkey enrollment, the signed hourly QStash delivery, and live provider meters in a preview. Keep the encryption key stable during the upgrade and test the deployment against a MongoDB replica set.

The fault tests exposed two release risks. MongoDB write failures can make web creation return `500`. The readiness probe now checks an acknowledged write. The resident rollup worker can fail after MongoDB reconnects, and a single batch can run past its loop budget. Confirm durable writes and a successful rollup after recovery before routing traffic back.

### Release checks

Run `npm run build` in `frontend` to build the application pages and the standalone redirect document. Gzip budgets are 110 KiB for the SPA and 7 KiB for the redirect page, including HTML and directly linked local JS, preloads and CSS. Each JS or CSS file has a 190 KiB limit and the combined limit is 385 KiB. External Turnstile downloads are outside these budgets. Edit reserved paths in `frontend/src/lib/redirect-path.js`, then run `node scripts/sync-routes.mjs` from `frontend`. Unit tests check the static Vercel matcher and rewrite order.

The CI workflow checks the production origins after successful production deployment events. Run the workflow manually to repeat the checks. Set repository variables `LYNKY_FRONTEND_URL` and `LYNKY_BACKEND_URL` to override the Lynky defaults. To check another pair from the repository root with Node 24, run

```sh
LYNKY_FRONTEND_URL=https://lynky-hs.vercel.app \
LYNKY_BACKEND_URL=https://short-lynky-hs.vercel.app \
node frontend/scripts/check-deployment.mjs
```

The check requests public liveness, direct and proxied readiness, public status, the sysadmin HTML shell and the frontend build's `/lynky-config.json`. It compares compiled artifact versions and the three public Turnstile switches. It uses no login credentials or short links. Cache degradation raises a warning. Routing, readiness and configuration failures fail CI after three attempts spaced 30 seconds apart. Both deployments must include the new configuration fields.

Dependabot checks both npm projects and GitHub Actions weekly. Minor and patch npm updates are grouped per project. Major updates stay separate for review.

## Troubleshooting

The frontend API client applies its timeout through the response body read. A stalled body raises a timeout even if the server already sent success headers.

- **413 `Link too large`**: the JSON body exceeded the limit derived from `MAX_URL_LENGTH`; shorten the URL or raise the limit.
- **429 responses** indicate a scoped API or Sysadmin limit or an authentication throttle. The `Retry-After` header gives the wait time.
- **Database is unavailable / 503**: check `MONGODB_URI` and whether MongoDB is accepting connections.
- **Blocklist degraded or closed**: check the files and hashes declared in `config/blocklists/sources.json`; `open` continues with degraded readiness, `closed` rejects creates.
- **Sysadmin cooldown**: passkey verification and recovery use separate MongoDB-backed windows. A `429` includes `Retry-After`.
- **Upstash configuration missing in production**: startup fails by design; set both `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
- **Stale compiled artifacts**: rerun `npm run blocklists:fetch` and `npm run config:compile`, or `npm run build`.

## Tests & Scripts

Backend:

- `npm run bench:redirect` uses a disposable loopback `TEST_MONGODB_URI` replica set and a local memory cache. It checks 12 paced database reads and 500 concurrent-workload cache hits, with up to 32 requests in flight. Only HTTP 302 responses with the expected Location and matching Server-Timing stages qualify. Set `BENCH_REDIRECT_P95_MS` for an optional latency ceiling. CI uses a 500 ms ceiling for each workload. Timings exclude a live edge proxy and Cloudflare verification.
- `npm test` — unit, integration, config, and failure-path tests. Set `TEST_MONGODB_URI` to a disposable MongoDB replica set to run the database tests.
- `node --import tsx --test tests/*.test.ts` — direct test-runner invocation.
- `npm run build` — typecheck, copy config, and compile artifacts.
- `npm run config:validate` — validate config sources and blocklists.
- `npm run config:compile` — emit deterministic compiled artifacts.
- `npm run blocklists:fetch` — refresh operator-supplied blocklists.
- `npm run trackers:fetch` — refresh AdGuard TrackParamFilter and Legitimate URL Shortener sources.
- `npm run sysadmin:setup` — provision the sole Sysadmin account and an enrollment token (see below).
- `npm run provision:keys` — provision API keys.

Frontend:

- `npm test` — frontend unit tests via the Node test runner.
- `npm run lint` — ESLint.
- `npm run build` — production Vite build.
- `npm run dev` — Vite development server.
- `npm run preview` — preview the production build.

## Security

Lynky derives separate HMAC keys from `ENCRYPTION_KEY` for URL dedupe, short-code lookup, and code-salt recovery, so a leaked database is not an offline URL-confirmation oracle. Unique `urlHash` and `codeHash` indexes prevent duplicate or placeholder rows, and own-link detection rejects Lynky's own origins. Destinations use AES-256-GCM with authentication tags, so corrupted ciphertext is detected rather than redirected.

Hot redirect cache entries expire on a fixed TTL. A successful resolution increments the global `totalRedirects` counter. Hybrid mode batches these increments in Redis. Link documents receive no visit updates. Request metrics coalesce before rolling up. MongoDB Atlas or a local replica set is required for transactional rollup writes. Temporary diagnostics are available only in development.

Sysadmin uses one WebAuthn passkey and one active, opaque MongoDB-backed session. User actions extend the 15-minute idle window up to a 2-hour absolute cap. The visible tab validates the session after 60 seconds without a validation and on tab return. These checks leave the idle deadline unchanged. A new sign-in replaces the prior session immediately. Production cookies are host-only, `Secure`, `HttpOnly`, and `SameSite=Strict`. Writes require the canonical frontend origin and CSRF protection. Account and challenge data use application-layer encryption, and production MongoDB connections use TLS when Sysadmin is configured.

Production errors are masked: known public validation/policy messages pass through, while internal errors collapse to the generic copy. Logs redact URLs to origins and never include raw URLs, query strings, headers, API keys, ciphertext, or secrets. Config artifacts fail closed when corrupt; blocklist screening is create-time only, so redirects remain stable when lists change.

## Languages Used

- TypeScript for the backend and tooling
- JavaScript + React for the frontend
- Tooling: Node test runner, tsx, Vite, Tailwind
- No Python in the runtime

## License

Lynky is licensed under the GNU General Public License v3. See [LICENSE](./LICENSE) for the complete license text.

## About

Proudly made in Mumbai by Harsh Sanket.

GPT 6.3 Astra by OpenAI and Gemini 4 Neon by Google were used during development.

## Acknowledgments

- Threat intelligence — blocklist sources credited in compiled artifacts
- HaGeZi — DNS blocklists
- ClearURLs — tracking-parameter rules
- AdGuard TrackParamFilter — tracking-parameter rules (GPL-3.0)
- DandelionSprout / Actually Legitimate URL Shortener — tracking-parameter rules
- Phishing Army — phishing domain list
- URLhaus — malicious URL hostfile
- Vercel — frontend hosting and deployment
- Upstash — Redis cache
- MongoDB — primary database

---

a **Harsh Sanket** production

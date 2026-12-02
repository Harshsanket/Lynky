# Docker failure lab

The lab sends real HTTP requests through the frontend proxy to the backend.
MongoDB and Redis run in disposable containers on a private network. The
fixture translates the Upstash wire protocol to Redis and simulates Turnstile,
Vercel Runtime Cache, the Upstash usage meter, and signed QStash delivery.
It uses generated credentials and synthetic links.

From the repository root:

```sh
export LAB_RESULTS_DIR="$(mktemp -d "$PWD/../lynky-lab-load.XXXXXXXX")"
LAB_SUITE=load docker compose -p lynky-lab-load -f backend/tests/failure-lab/compose.yml \
  up --build --abort-on-container-exit --exit-code-from runner
docker compose -p lynky-lab-load -f backend/tests/failure-lab/compose.yml down -v
```

The load defaults to 100,000 unique destinations, 32 concurrent requests,
85% web, 7.5% REST, and 7.5% MCP. It interleaves 40 authenticated Sysadmin
sweeps and four metrics drains. Short-window caps are raised inside the
load fixture. The monthly API and Sysadmin reservations are active.
`load-summary.json` records status counts, TTFB, full-response percentiles,
database size and connections, runtime memory, and Redis command counts.
`requests.ndjson.gz` contains every request sample and capacity snapshot.
The default redirect probes deliberately burst above the cold lookup cap.
Use `LAB_CREATES=400 LAB_CONCURRENCY=8 LAB_REDIRECT_PACE_MS=65` for a paced
redirect profile.

For the failure run:

```sh
export LAB_RESULTS_DIR="$(mktemp -d "$PWD/../lynky-lab-faults.XXXXXXXX")"
LAB_SUITE=failures docker compose -p lynky-lab-faults -f backend/tests/failure-lab/compose.yml \
  up --build --abort-on-container-exit --exit-code-from runner
docker compose -p lynky-lab-faults -f backend/tests/failure-lab/compose.yml down -v
```

`failures.json` records observed statuses, latency, recovery results, and
any assertion errors. The run includes native Redis memory pressure, real
socket interruption, simulated Atlas quota errors via a MongoDB failpoint,
managed-service simulations, backend tests, and rollup replay checks.

Run `sh backend/tests/failure-lab/mongo-disk.sh` to fill a separate MongoDB
container's bounded tmpfs. A separate driver verifies database behavior
without sharing the saturated filesystem. After freeing space, the test
verifies the original document and checkpoints a new write, restarting MongoDB
on the same temporary volume if needed. Actual managed service quotas and
public network latency require measurements on those services.

# Render Free deployment review

Use this setup for the assessment and short demos. Render Free can suspend the API and dispatch worker together. The service is deployed at [Tomato Live](https://tomato-live-api-louq.onrender.com). The owner deployed commit c129967 and confirmed the Neon migration. Prior HTTPS checks returned HTTP 200 for /health, /ready, /docs/ and /docs/openapi.json. [Render Free limits](https://render.com/docs/free)

## Render service

Create a **Free Web Service** with the **Node** runtime in **Singapore**. Use the repository root and the approved deploy branch. Leave Pre-Deploy Command blank. Use `/health` as the HTTP health check and check `/ready` separately. The liveness check avoids restarting the process on a transient database cold start. Render sets PORT. The API reads it and defaults to binding on 0.0.0.0 in production. Keep auto-deploy disabled until ready to deploy. [Render web service settings](https://render.com/docs/web-services) · [Deploy commands](https://render.com/docs/deploys) · [Node versions](https://render.com/docs/node-version)

**Build command**

```sh
npm ci --include=dev && npm run db:generate && npm run build
```

**Start command**

```sh
DATABASE_URL="${DIRECT_DATABASE_URL:?Set DIRECT_DATABASE_URL}" npm run db:deploy && exec node --enable-source-maps dist/server.js
```

Free Web Services lack the Pre-Deploy Command. The start command applies committed migrations before starting HTTP and the worker. DATABASE_URL is overridden only for the migration subprocess. The Node process retains the pooled DATABASE_URL and receives shutdown signals directly. Migrations are checked on every cold boot. Keep future migrations compatible with any older process still serving during a deploy. The migration CLI is a dev dependency, so keep dev dependencies in the deployed build. Local npm commands still use the local DATABASE_URL. [Render deploys](https://render.com/docs/deploys)

## Environment checklist

Fill secret placeholders using the provider dashboards and the original evaluator materials. Store them in Render environment variables. Never place them in Git or paste them into build commands. Both Neon URLs must point to the same database and branch. Use the generated connection strings, preserve TLS parameters, and consider a small Prisma pool such as `connection_limit=5` as a starting point. The runtime uses transaction-scoped SQL and interactive transactions, which fit transaction pooling. Pinning a direct migration URL avoids PgBouncer session restrictions for the migration CLI. [Neon connection choices](https://neon.com/docs/connect/choose-connection) · [Prisma 6 PostgreSQL URL parameters](https://www.prisma.io/docs/orm/v6/overview/databases/postgresql)

| Variable | Render value or documented default |
| --- | --- |
| NODE_VERSION | `22.x` |
| NODE_ENV | `production` |
| PORT | Render-provided. Leave unset in the dashboard unless overriding Render's default. |
| HOST | `0.0.0.0` |
| DATABASE_URL | `<Neon pooled TLS URL, hostname ending with -pooler before the provider domain>` |
| DIRECT_DATABASE_URL | `<Neon direct TLS URL>` |
| REDIS_URL | `<shared Render Key Value internal URL including authentication if enabled>` |
| REDIS_NAMESPACE | `tomato-live-prod-v1` |
| JWT_SECRET | `<random private secret of at least 32 characters>` |
| PAYMENT_WEBHOOK_SECRET | `<evaluator webhook signing value from the original materials>` |
| GEMINI_API_KEY | `<existing Gemini key with permitted free usage>`, or omit for deterministic fallback |
| GEMINI_MODEL | `gemini-3.5-flash-lite`, or a model available to the configured key |
| DEMO_ENABLED | `false` by default. Set `true` only to enable the interactive dashboard demo. Requires the private server-side payment secret. |
| EVAL_ACTORS_ENABLED | `false` normally. Set `true` during evaluation. |
| EVAL_MAX_ACTORS, EVAL_MAX_RIDER_CAPACITY | `1000`, `20` |
| LOG_LEVEL, JWT_TTL_SECONDS, PAYMENT_SIGNATURE_TOLERANCE_SECONDS | `info`, `86400`, `300` |
| RIDER_OFFLINE_THRESHOLD_SECONDS, DISPATCH_SEARCH_RADIUS_KM | `60`, `5` |
| DISPATCH_WORKER_CONCURRENCY, DISPATCH_OFFER_DURATION_MS | `10`, `30000` |
| DISPATCH_RETRY_DELAY_MS, DISPATCH_RECONCILIATION_INTERVAL_MS | `5000`, `5000` |
| TRACKING_HEARTBEAT_MS, TRACKING_REFRESH_MS | `15000`, `5000` |
| TRACKING_ROAD_MULTIPLIER, TRACKING_AVERAGE_SPEED_KMH | `1.3`, `20` |
| AI_REQUEST_TIMEOUT_MS, AI_MAX_TOOL_ROUNDS | `15000`, `3` |
| DELAY_PAYMENT_PENDING_SECONDS, DELAY_RESTAURANT_SECONDS | `300`, `1800` |
| DELAY_RIDER_UNAVAILABLE_SECONDS, DELAY_PICKUP_SECONDS, DELAY_DELIVERY_SECONDS | `60`, `600`, `300` |

Omit DEV_SEED_PASSWORD and all TEST_ and SIM_ settings. The production process does not seed accounts. Use the Neon Free plan and select PostgreSQL 16 and Singapore. Use an existing Gemini account with a free allowance for the selected model if available. No Gemini availability or free quota is assumed. Review workspace usage and avoid enabling paid capacity or billing to work around quota exhaustion.

## Shared Valkey and recovery

Connect over the internal URL from the same Render region and workspace. Keep `noeviction` and avoid any instance-wide flush, purge, or configuration change. Tomato Live uses one regular Redis connection, one BullMQ producer, the worker's command connection and its blocking connection, and one Pub/Sub connection. This is about five connections per live process, including during deploy overlap. [Render Key Value networking and settings](https://render.com/docs/key-value) · [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production)

With the default production namespace, Redis access is scoped to these names:

- BullMQ queue `rider-dispatch` under `tomato-live-prod-v1:jobs:rider-dispatch:*`, including delayed, retry, metadata, and lock keys.
- Location and freshness sets `tomato-live-prod-v1:riders:geo` and `tomato-live-prod-v1:riders:last-seen`.
- Order channels `tomato-live-prod-v1:tracking:*`. The subscriber matches only this prefix. Evaluator rollback removes only its own rider members.

BullMQ scripts operate on its namespaced keys. Redis connection setup, readiness, and BullMQ may issue keyless commands such as PING and INFO. Prefixing prevents accidental key overlap. A shared credential and shared server provide no access-control or resource isolation between projects. Confirm HookForge does not use the reserved Tomato Live prefix from its configuration before enabling this service. No shared instance inspection is required.

Valkey is Redis-compatible for the commands used here, and BullMQ documents Valkey support. Persistence is disabled on the target, so a restart can discard delayed jobs, live positions, and notifications. PostgreSQL retains lifecycle state, assignments, offer deadlines and capacity reservations. Startup and periodic reconciliation republish missing READY work and expired pending offers. Pending reservations remain held until their database deadline, then expiration releases them once under the existing locks. Orders stay retryable if no rider is currently online. New rider pings rebuild location sets; existing assignments remain intact. Tracking reconnects with an authoritative snapshot and falls back to periodic refresh when Pub/Sub messages are lost. [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production)

On SIGTERM, tracking closes open SSE streams and timers, HTTP drains, and BullMQ closes the worker and connections before the app closes its database client. Forced process death or Redis loss can interrupt work; post-commit recovery comes from PostgreSQL. Render sleep pauses dispatch, expiration and periodic refresh until the service wakes. Deadline checks still use database time.

## Free-tier and public endpoint limits

- Render Free sleeps after 15 minutes without qualifying inbound activity. Cold starts can take about a minute, and instance-hours, bandwidth and build minutes are limited. The single instance has 512 MB RAM according to the plan. An outgoing SSE heartbeat or an internal queue tick does not constitute an incoming request. Allow cold-start time before running evaluator traffic. The local simulator workload does not establish throughput on Render Free. [Render Free limits](https://render.com/docs/free) · [Render pricing](https://render.com/pricing)
- The shared Valkey instance's memory and connection usage are shared. For the Free Key Value plan, Render documents 25 MB and 50 connections. With noeviction, a full instance rejects writes, potentially affecting both apps. Stale rider members are excluded from searches but remain stored, so repeated actor provisioning can grow Valkey usage. Namespaces cannot prevent one app from consuming shared capacity. Check the actual existing plan and headroom in the dashboard before deployment. [Render Key Value plan limits](https://render.com/docs/blueprint-spec#key-value)
- Reconciliation normally performs two indexed scans every five seconds while the app is up, including when there is no work. That cadence can keep Neon from reaching its five-minute idle suspension. At 0.25 CU, 24/7 activity would consume roughly 180 CU-hours in 30 days, above the documented 100 CU-hours per Free project. Render sleeping can reduce usage, and sustained traffic or health probes may increase it. Keep the dispatch cadence for evaluation. Watch Neon usage and stop the assessment service when finished rather than using keep-alives. [Neon Free limits](https://neon.com/docs/introduction/plans) · [Neon scale to zero](https://neon.com/docs/introduction/scale-to-zero)
- Actor provisioning is disabled by default. When enabled, it is an unauthenticated evaluator route that can consume database storage and Valkey memory, and it issues customer, restaurant, and rider tokens. The JSON limit, count and capacity validation, no-admin policy, and JWT ownership checks bound individual requests and access. They do not bound repeated calls. Enable the flag only for evaluation and disable it afterward. Lower the per-request actor limit only if the evaluator's needs are known. There is no dedicated rate limiter on actor provisioning or AI support. Keep usage within free allowances. 

## Post-deployment checks

For a future authorized recheck, use the public HTTPS hostname. These commands do not invoke Gemini or create actors.

```sh
BASE_URL=https://tomato-live-api-louq.onrender.com
curl -fsS "$BASE_URL/health"
curl -fsS "$BASE_URL/ready"
curl -fsSL "$BASE_URL/docs/"
curl -fsS "$BASE_URL/docs/openapi.json"
```

Production verification completed one signed, paid order through delivery. Dispatch took 736 ms from READY to assignment. SSE delivered assignment, location, ETA and terminal events. One targeted support request returned source="ai" using get_order_status in 1.211 seconds, and fallback worked on another request. No production load test was run. Shared Valkey capacity remains an operational limit.


# Tomato Live

Tomato Live is a backend hiring assessment for order dispatch and live rider tracking. The planned backend uses Node.js, TypeScript, Express, PostgreSQL, Prisma and Redis.

## Current status

The project foundation provides environment validation, database and Redis clients, the initial database migration, structured logging, health and readiness endpoints, and Swagger UI. M1 adds JWT authentication, login, reusable role checks, evaluator actor provisioning and development seed accounts. M2 adds order creation, retrieval and status transitions. M6 adds signed payment webhooks. M3 adds rider location ingestion and internal online proximity search. M4 adds BullMQ dispatch, rider offers, acceptance and recovery. M5 adds authenticated SSE tracking and approximate ETAs. M7 adds grounded customer support and deterministic operational delay classification.

The [public assessment brief](docs/problem-statement.md) redacts the evaluator webhook signing value. Use the original evaluator materials to configure it through the deployment environment when payment support is implemented. The [specification](docs/specification.md) and [architecture](ARCHITECTURE.md) describe the planned behavior.

## Local setup

Prerequisites are Node.js 22 with npm, and Docker with Compose. From PowerShell in the repository root, run the following.

```powershell
Copy-Item .env.example .env
npm ci
docker compose up -d --wait
npm run db:deploy
# Set JWT_SECRET in .env before starting the API.
npm run dev
```

For an existing checkout, keep your local .env and review it against the example. The Compose credentials are for local development only. PostgreSQL binds to localhost port 15432 and Redis binds to localhost port 6379.

## Development accounts and evaluator setup

Set JWT_SECRET in .env to a private random value of at least 32 characters. A local value can be generated with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. To seed local accounts, set DEV_SEED_PASSWORD in .env to a private development password of at least 12 characters and at most 72 UTF-8 bytes, then run `npm run db:seed:dev`. This creates or updates customer@tomato.test, restaurant@tomato.test, rider@tomato.test and admin@tomato.test. All four use the configured development seed password. Startup never runs the seed.

With the API running, send POST /api/auth/login with the chosen account email and password. For example, after setting DEV_SEED_PASSWORD in your PowerShell environment to match .env, capture the result without printing the token.

```powershell
$login = Invoke-RestMethod http://127.0.0.1:3000/api/auth/login -Method Post -ContentType 'application/json' -Body (@{
  email = 'customer@tomato.test'
  password = $env:DEV_SEED_PASSWORD
} | ConvertTo-Json -Compress)
```

Use the returned token in an Authorization header as Bearer followed by the token. The default lifetime is 24 hours and JWT_TTL_SECONDS configures it.

Enable EVAL_ACTORS_ENABLED only in the evaluator environment. The enabled route deliberately accepts requests without a JWT and returns tokens for fresh synthetic actors. EVAL_MAX_ACTORS and EVAL_MAX_RIDER_CAPACITY default to 1000 and 20.

## Orders and payments

Use a customer Bearer token and an Idempotency-Key header to create an order with POST /api/orders. An equivalent retry with the same customer and key returns HTTP 200 with the current order summary. GET /api/orders/:id returns authorized order details. The owning restaurant accepts a paid order and moves it to READY with POST /api/orders/:id/status. The READY transition commits a scheduling timestamp, then signals the BullMQ worker.

For POST /api/payments/webhook, set PAYMENT_WEBHOOK_SECRET in the environment. Use a private local value for development and the original evaluator value for assessment deployment. Send a signed payment.succeeded event with the stored INR total. The signature covers the original Unix timestamp text, a period and the exact UTF-8 body bytes. PAYMENT_SIGNATURE_TOLERANCE_SECONDS defaults to 300.

## Rider locations

Send POST /api/riders/:id/location with the owning rider's Bearer token and a JSON body containing lat and lng. The response reports rider_id, lat, lng and last_seen_at for the observation accepted by Redis. If an older observation is ignored, the response reports the current stored coordinates and timestamp.

The location keys are tomato:riders:geo and tomato:riders:last-seen. RIDER_OFFLINE_THRESHOLD_SECONDS defaults to 60 and DISPATCH_SEARCH_RADIUS_KM defaults to 5. Proximity search is internal. Rider capacity is managed in PostgreSQL. Each accepted ping performs an additional indexed lookup of active orders assigned to the rider for tracking notifications. Older ignored pings skip that lookup.

## Dispatch and rider offers

The API process starts a BullMQ worker and a reconciler. The worker discovers nearby online riders around the restaurant and reserves capacity in PostgreSQL. The rider gets one offer at a time per order, while a rider with additional capacity can receive other offers. Accepting an offer converts its reservation to an assignment and leaves the order READY for pickup.

Use the rider's Bearer token for GET /api/riders/:id/offers, which returns {"offers":[{"offer_id","order_id"}]}. POST /api/riders/:id/offers/:offerId/accept takes no body. HTTP 200 returns offer_id, order_id, rider_id and status ACCEPTED. A winning acceptance can be replayed after delivery. New accepts at or after the deadline return 409, even before expiration has released the reservation.

The defaults are DISPATCH_WORKER_CONCURRENCY=10, DISPATCH_OFFER_DURATION_MS=30000, DISPATCH_RETRY_DELAY_MS=5000, and DISPATCH_RECONCILIATION_INTERVAL_MS=5000. Nearby search uses the M3 radius and freshness settings. Lost queue work is recovered from PostgreSQL at startup and on each reconciliation interval. The API drains HTTP requests and then closes the dispatch worker, queue and dependency connections during shutdown.

## Live order tracking

Open GET /api/orders/:id/track using the owning customer's Bearer token. The following example uses PowerShell environment variables.

```powershell
curl.exe -N -H "Authorization: Bearer $env:CUSTOMER_TOKEN" "http://127.0.0.1:3000/api/orders/$env:ORDER_ID/track"
```

Native browser EventSource cannot set Authorization headers directly. Use an authenticated fetch-based SSE client in the browser. Keep tokens out of URLs.

Every named event carries a full snapshot. For example, an initial read of a ready order awaiting assignment can look like this.

```text
event: snapshot
data: {"order_id":"00000000-0000-4000-a000-000000000001","status":"READY","payment_status":"PAID","dispatch_status":"UNASSIGNED","rider_id":null,"rider_location":null,"rider_online":null,"eta_seconds":null,"estimated_arrival_at":null,"expected_arrival_at":null,"updated_at":"2026-01-01T00:00:00.000Z"}

: heartbeat
```

Subsequent events are status, assignment and location. A delivered or cancelled order sends its final state and closes the stream. Reconnection starts with a new snapshot. Pub/Sub signals can be lost, and the API coalesces updates and refreshes open streams periodically. Clients receive current state without historical replay.

ETA uses Haversine distance in kilometers multiplied by TRACKING_ROAD_MULTIPLIER (1.3 by default), divided by TRACKING_AVERAGE_SPEED_KMH (20 by default), then converted to rounded seconds. Before pickup the legs are rider to restaurant and restaurant to destination. After pickup the calculation uses the rider-to-destination distance. It approximates distance without road routing, traffic, or restaurant wait time. The first usable assignment-time estimate, or a later fresh observation during an active order, initializes expected_arrival_at once. Live estimates continue to change independently.

TRACKING_HEARTBEAT_MS defaults to 15000 and TRACKING_REFRESH_MS to 5000. The refresh timer rotates through up to 25 open orders per tick. A larger set of active streams can take multiple ticks to cover.

## Customer support and operational delays

Send POST /api/support/ask with the owning customer's Bearer token and JSON containing order_id and question. Questions are trimmed, limited to 1,000 characters and sent to Gemini only when it is configured. Keep sensitive information out of the question. Both AI-assisted and fallback responses contain order_id, answer, delay_reason, source and tools_used. Source is ai when a validated model-selected focus follows relevant tool use, or fallback when the server answers without a usable model result. tools_used lists successfully executed tools in first-use order.

Admins can call GET /api/admin/orders/:id/delay. The response contains order_id, delay_reason and evidence with lifecycle phase, payment state, rider assignment and availability, applicable timestamp, elapsed seconds, threshold and an explanation. Classification is deterministic and uses the stable expected arrival baseline for delivery lateness. See the [specification](docs/specification.md#support-and-delay-classification) for threshold defaults and precedence.

The optional Gemini integration uses the official Node SDK and defaults to GEMINI_MODEL=gemini-3.5-flash-lite, AI_REQUEST_TIMEOUT_MS=15000 and AI_MAX_TOOL_ROUNDS=3. Configure GEMINI_API_KEY privately only if you have allowed account access and quota. Model availability and pricing depend on the account. Requests without a key, or those that encounter quota, availability, timeouts or invalid model output, still receive an authoritative answer. [Gemini model documentation](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite)

The three argument-free tools are get_order_status, get_order_tracking and get_delay_reason. Each rechecks ownership of the server-bound order. Model output selects the emphasis of the answer. The server renders all operational facts and delay reasons. Raw Gemini text never enters the response. The AI timeout starts after initial ownership and evidence retrieval. The customer-facing support endpoint requires authentication and currently has no dedicated rate limiter.

The verified default model is gemini-3.5-flash-lite. Live verification observed upstream HTTP 503 UNAVAILABLE on both the original model and Flash-Lite. The support endpoint returned HTTP 200 with a server-rendered answer, source fallback, and an empty tools_used array when no tool executed. A later Flash-Lite run returned source ai with actual tool usage for all three questions. Upstream availability can vary.

### Optional live Gemini smoke check

With the API running, a privately configured key and model with permitted quota, and the owning customer token and order ID in your shell, run the following. This makes a real provider call when the key is configured and may count against quota. A response with source ai and populated tools_used confirms the function-calling path. A fallback response does not confirm the provider path.

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/api/support/ask -ContentType application/json -Headers @{Authorization = "Bearer $env:CUSTOMER_TOKEN"} -Body (@{order_id = $env:ORDER_ID; question = "Where is my order?"} | ConvertTo-Json -Compress)
```

Automated tests use a fake provider and make no live Gemini requests.

## Simulator

Run `npm run --silent simulate` against an isolated API with `EVAL_ACTORS_ENABLED=true`. The simulator provisions fresh actors over HTTP, signs payments using the environment's `PAYMENT_WEBHOOK_SECRET`, moves riders, and drives orders through delivery. It leaves synthetic data in the isolated instance.

### Isolated local setup

Create dedicated loopback services from PowerShell. These ports are separate from development Compose. Keep the generated credentials in your shell or an ignored local file.

```powershell
$env:POSTGRES_PASSWORD = node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
docker run -d --name tomato-g2-postgres -e POSTGRES_PASSWORD -p 127.0.0.1:25432:5432 postgres:16
docker run -d --name tomato-g2-redis -p 127.0.0.1:26379:6379 redis:7 redis-server --maxmemory-policy noeviction
```

After the services are ready, start the API in the same shell. The example is for the smoke run. Use a fresh database and Redis logical database per workload. The measured runs used g2_smoke, g2_standard, g2_evaluation and g2_expiry, with Redis databases 0 through 3 respectively.

```powershell
$database = 'g2_smoke'
docker exec tomato-g2-postgres createdb -U postgres $database
$env:DATABASE_URL = "postgresql://postgres:$($env:POSTGRES_PASSWORD)@127.0.0.1:25432/$database"
$env:REDIS_URL = 'redis://127.0.0.1:26379/0'
$env:JWT_SECRET = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:PAYMENT_WEBHOOK_SECRET = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:GEMINI_API_KEY = ' '
$env:EVAL_ACTORS_ENABLED = 'true'
$env:HOST = '127.0.0.1'
$env:PORT = '3300'
npm run db:deploy
npm run build
npm start
```

In the simulator shell, load the same payment secret privately. Set `SIM_AUDIT_DATABASE_URL` to the corresponding isolated database URL to enable the final audit. The simulator also runs with that variable unset. Select one command per API instance.

```powershell
$env:SIM_BASE_URL = 'http://127.0.0.1:3300'
$env:SIM_ORDERS='10'; $env:SIM_RIDERS='5'; $env:SIM_RESTAURANTS='2'; $env:SIM_CUSTOMERS='5'; $env:SIM_EXPIRE_OFFER='false'; npm run --silent simulate
$env:SIM_ORDERS='200'; $env:SIM_RIDERS='100'; $env:SIM_RESTAURANTS='10'; $env:SIM_CUSTOMERS='50'; $env:SIM_EXPIRE_OFFER='false'; npm run --silent simulate
$env:SIM_ORDERS='300'; $env:SIM_RIDERS='100'; $env:SIM_CAPACITY='2'; $env:SIM_RESTAURANTS='10'; $env:SIM_CUSTOMERS='50'; $env:SIM_TIMEOUT_MS='120000'; $env:SIM_EXPIRE_OFFER='false'; npm run --silent simulate
$env:SIM_ORDERS='1'; $env:SIM_RIDERS='2'; $env:SIM_RESTAURANTS='1'; $env:SIM_CUSTOMERS='1'; $env:SIM_EXPIRE_OFFER='true'; npm run --silent simulate
```

### Configuration and measurements

| Variables | Defaults |
| --- | --- |
| SIM_BASE_URL | http://127.0.0.1:3000 |
| SIM_ORDERS, SIM_RIDERS, SIM_RESTAURANTS, SIM_CUSTOMERS, SIM_CAPACITY | 200, 100, 10, 50, 2 |
| SIM_LOCATION_MS, SIM_POLL_MS | 5000, 400 |
| SIM_PICKUP_MS, SIM_DELIVERY_MS | 250, 500 |
| SIM_TIMEOUT_MS, SIM_REQUEST_TIMEOUT_MS, SIM_CONCURRENCY | 120000, 8000, 30 |
| SIM_SEED, SIM_LAT, SIM_LNG | 42, 25.5941, 85.1376 |
| SIM_EXPIRE_OFFER, SIM_COMPLETION_TARGET | false, 1.0 fraction delivered |
| SIM_AUDIT_DATABASE_URL | Unset. Optional read-only audit connection. |

Stdout contains a JSON report and stderr contains a summary. Save reports outside the repository if needed. Wall time includes actor provisioning and HTTP work. It excludes server startup, migrations, and the final database audit. The exit code is nonzero for correctness failures, unexpected errors, or failure to reach the completion target.

Dispatch latency is the difference between database READY and assignment timestamps returned by the API, sampled at successful pickup. HTTP latency measures each attempt including response parsing and excludes simulator semaphore wait. Percentiles use nearest rank. Throughput includes polling and retries. Unexpected errors count operations whose final attempt failed. The seed reproduces actor selections, destinations, and movement inputs. Server-generated actors and concurrent execution order vary.

Expiry mode holds one offer, attempts acceptance after it disappears, requires a conflict, and checks that a different rider takes the order. HTTP capacity observations are based on accepted assignments and delivery acknowledgements. The optional database audit checks final reservation, assignment, and payment invariants and counts expired rows. There is no continuous database monitoring.

### Measured local runs

All runs used seed 42 and capacity 2 with the production 30-second offer deadline and 60-second offline threshold. Each delivered every requested order and passed the final audit.

| Workload | Delivered | Wall time | Dispatch p50 / p95 / p99 / max (ms) | HTTP attempts / sec | HTTP p50 / p95 / p99 / max (ms) | Successful pings |
| --- | ---: | ---: | --- | ---: | --- | ---: |
| Smoke, 5 riders | 10/10 | 2.671 s | 289 / 832 / 832 / 832 | 39.69 | 51 / 106 / 113 / 206 | 5 |
| Standard, 100 riders | 200/200 | 12.983 s | 4107 / 4782 / 4968 / 5171 | 308.17 | 46 / 198 / 346 / 525 | 300 |
| Evaluation, 100 riders | 300/300 | 17.462 s | 5211 / 6165 / 6681 / 6783 | 316.06 | 45 / 192 / 353 / 510 | 400 |
| Expiration, 2 riders | 1/1 | 31.895 s | 30392 / 30392 / 30392 / 30392 | 5.55 | 9 / 26 / 79 / 80 | 14 |

All runs recorded zero failed pings, unexpected operation failures, duplicate assignments, or capacity violations. Each payment replay returned the expected conflict with no duplicate payment event. The expiration run recorded one expired offer, one rejected late accept and a successful delivery by a different rider. All scoped database checks returned zero violations. Offer polling generated 3017 of 5519 HTTP attempts in the evaluation run, making it the largest request category. These figures are local measurements without a component-level bottleneck profile.

## Deployment

See the [Render Free deployment guide](docs/deployment.md) for build and start commands, pooled and direct Neon URLs, shared Valkey isolation, evaluator setup, and public HTTPS verification.

## Verification

```powershell
npm run typecheck
npm run build
npm test
npm run db:status
docker compose ps
```

With the app running, check `http://127.0.0.1:3000/health`, `http://127.0.0.1:3000/ready` and `http://127.0.0.1:3000/docs`. To start the production build after compiling, use `npm start`.

For the PostgreSQL and Redis integration suite, use a separate PostgreSQL schema whose name starts with tomato_test_. From a default local setup, this PowerShell example applies the existing migration in that schema and runs the full test suite.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://tomato:tomato_dev@127.0.0.1:15432/tomato?schema=tomato_test_m1'
$env:DATABASE_URL = $env:TEST_DATABASE_URL
npm run db:deploy
Remove-Item Env:DATABASE_URL
npm test
```

Set TEST_REDIS_URL if Redis differs from the local .env configuration. Integration tests use per-run Redis keys and remove their created actors by ID. Without TEST_DATABASE_URL, the suite runs HTTP foundation and middleware tests and skips the live database cases. The full suite includes concurrent order creation, status changes, payments, capacity reservation, acceptance, expiration, and the real BullMQ worker lifecycle.

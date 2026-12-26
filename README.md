# Tomato Live

Tomato Live is an order dispatch and live rider tracking API built with Node.js 22, TypeScript and Express. PostgreSQL stores orders, payments, offers and capacity. BullMQ runs dispatch and expiration asynchronously. Redis GEO tracks rider freshness, and Redis Pub/Sub triggers authenticated SSE updates.

[Live API](https://tomato-live-api-louq.onrender.com) | [Swagger UI](https://tomato-live-api-louq.onrender.com/docs/) | [OpenAPI JSON](https://tomato-live-api-louq.onrender.com/docs/openapi.json) | [Architecture](ARCHITECTURE.md)

## Feature completion

All mandatory features are implemented and verified. Dispatch race tests and the simulator are included. The project foundation provides environment validation, database and Redis clients, the initial database migration, structured logging, health and readiness endpoints, and Swagger UI. M1 adds JWT authentication, login, reusable role checks, evaluator actor provisioning and development seed accounts. M2 adds order creation, retrieval and status transitions. M6 adds signed payment webhooks. M3 adds rider location ingestion and internal online proximity search. M4 adds BullMQ dispatch, rider offers, acceptance and recovery. M5 adds authenticated SSE tracking and approximate ETAs. M7 adds grounded customer support and deterministic operational delay classification.

The [public assessment brief](docs/problem-statement.md) redacts the evaluator webhook signing value. Use the original evaluator materials to configure it through the deployment environment for assessment use. The [specification](docs/specification.md) describes the endpoint contracts. Bonus features are outside the submitted scope.

## Local setup

Prerequisites are Node.js 22.12 or later in the 22.x line, npm, and Docker with Compose. From PowerShell in the repository root, run the following.

```powershell
Copy-Item .env.example .env
npm ci
docker compose up -d --wait
npm run db:deploy
# Set JWT_SECRET in .env before starting the API.
npm run dev
```

For an existing checkout, keep your local .env and review it against the example. The Compose credentials are for local development only. PostgreSQL binds to localhost port 15432 and Redis binds to localhost port 6379.

## Interactive demo

The React dashboard is served at `/` by the same Express process as the API. Run `npm run build` to compile the API and the dashboard into `dist/` and `web/dist/` respectively. Use `npm start` with the local services and environment from setup. For frontend development, run `npm run dev` for the API on port 3000 and `npx vite web` in a second terminal for Vite's development server.

Set `DEMO_ENABLED=true` and configure `PAYMENT_WEBHOOK_SECRET` privately on the server. This flag is independent of `EVAL_ACTORS_ENABLED`. Click **Start demo** to provision one demo customer, one restaurant, and two riders with capacity two using the evaluator's actor provisioning logic. The browser then creates two real orders and simulates payment and restaurant acceptance for one. Opening or refreshing the dashboard creates no data.

Select an order to see payment and tracking details. Use **Simulate payment**, **Accept as restaurant**, and **Mark food ready** as they become available. Enable rider movement to keep the demo riders online, accept an offer as its rider, then confirm pickup and delivery. Tracking uses authenticated SSE and the map shows a coordinate schematic. Dashboard counts are for this browser session. Support calls the API only when you submit a question and displays the actual source and tools used.

Demo credentials stay in browser memory. **End demo** stops local polling, movement and SSE. Sessions last 30 minutes and reset on process restart. Per process, the server allows 12 start attempts per one-hour window. Each session allows six order creation attempts, eight payment attempts, and six support attempts. Limits are process-local, reset on restart, and an exhausted shared start quota blocks other visitors until the window resets. Session orders and actors persist for audit and are not automatically deleted. Unassigned demo orders stop dispatching after the session age limit. Existing offers can still expire normally.

The demo payment route accepts only the owning demo customer and uses the stored total, signing and verifying the event server-side. PostgreSQL-backed actor markers keep normal dispatch and separate demo sessions from sharing riders. Use the same Render service and build command as before, with `DEMO_ENABLED=true` only when the public demo is desired. No separate frontend service, browser signing credentials, or schema migration are required. See the [deployment guide](docs/deployment.md).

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

Enable EVAL_ACTORS_ENABLED during evaluation or in an isolated local simulation. The enabled route deliberately accepts requests without a JWT and returns tokens for fresh synthetic actors. EVAL_MAX_ACTORS and EVAL_MAX_RIDER_CAPACITY default to 1000 and 20.

## Orders and payments

Use a customer Bearer token and an Idempotency-Key header to create an order with POST /api/orders. An equivalent retry with the same customer and key returns HTTP 200 with the current order summary. GET /api/orders/:id returns authorized order details. The owning restaurant accepts a paid order and moves it to READY with POST /api/orders/:id/status. The READY transition commits a scheduling timestamp, then signals the BullMQ worker.

For POST /api/payments/webhook, set PAYMENT_WEBHOOK_SECRET in the environment. Use a private local value for development and the original evaluator value for assessment deployment. Send a signed payment.succeeded event with the stored INR total. The signature covers the original Unix timestamp text, a period and the exact UTF-8 body bytes. PAYMENT_SIGNATURE_TOLERANCE_SECONDS defaults to 300.

### Local lifecycle example

Run the API locally with `EVAL_ACTORS_ENABLED=true` and a private `PAYMENT_WEBHOOK_SECRET` in the ignored `.env`. Run the following from the repository root in PowerShell. It keeps tokens and signatures in memory.

```powershell
@'
const { createHmac, randomUUID } = require('node:crypto');
const base = 'http://127.0.0.1:3000';
const near = { lat: 25.5941, lng: 85.1376 };
async function post(path, data, token, headers = {}) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers,
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  if (!response.ok) throw Error(path + ' returned ' + response.status);
  return response.json();
}
async function main() {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret?.trim()) throw Error('Set PAYMENT_WEBHOOK_SECRET privately');
  const actors = await post('/api/eval/actors',
    { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 });
  const [customer] = actors.customers;
  const [restaurant] = actors.restaurants;
  const [rider] = actors.riders;
  const request = { restaurant_id: restaurant.id, delivery_location: near,
    items: [{ name: 'Example meal', quantity: 1, price: 125.50 }] };
  const headers = { 'Idempotency-Key': randomUUID() };
  const order = await post('/api/orders', request, customer.token, headers);
  const retry = await post('/api/orders', request, customer.token, headers);
  if (retry.id !== order.id) throw Error('Unexpected idempotency response');
  const body = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total } });
  const t = String(Math.floor(Date.now() / 1000));
  const mac = createHmac('sha256', secret).update(t + '.').update(body).digest('hex');
  await post('/api/payments/webhook', body, undefined, { 'X-Signature': 't=' + t + ',v1=' + mac });
  const statusPath = '/api/orders/' + order.id + '/status';
  await post(statusPath, { status: 'ACCEPTED' }, restaurant.token);
  await post(statusPath, { status: 'READY' }, restaurant.token);
  const riderPath = '/api/riders/' + rider.id;
  let offer;
  for (let attempt = 0; attempt < 10 && !offer; attempt++) {
    if (attempt % 5 === 0) await post(riderPath + '/location', near, rider.token);
    await new Promise(resolve => setTimeout(resolve, 1000));
    const response = await fetch(base + riderPath + '/offers', {
      headers: { Authorization: 'Bearer ' + rider.token },
    });
    if (!response.ok) throw Error('Offer list returned ' + response.status);
    offer = (await response.json()).offers.find(item => item.order_id === order.id);
  }
  if (!offer) throw Error('Offer did not arrive within the polling window');
  await post(riderPath + '/offers/' + offer.offer_id + '/accept', {}, rider.token);
  await post(statusPath, { status: 'PICKED_UP' }, rider.token);
  const delivered = await post(statusPath, { status: 'DELIVERED' }, rider.token);
  console.log({ id: delivered.id, status: delivered.status, total: delivered.total });
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
'@ | node -r dotenv/config
```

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

| Local workload | Delivered | Wall time |
| --- | ---: | ---: |
| 200 orders, 100 riders | 200/200 | 12.983 s |
| 300 orders, 100 riders | 300/300 | 17.462 s |

Both workloads recorded zero observed duplicate assignments or capacity violations.

## Production smoke test

One signed, paid synthetic order reached DELIVERED. Its READY-to-assignment latency was 736 ms. The authenticated SSE stream delivered assignment, location, ETA and terminal events. A targeted Gemini request returned `source: "ai"` with `get_order_status` in 1.211 seconds. Another production request exercised deterministic fallback. These are single-order and targeted API observations. The workload results above are local measurements.

## Deployment

See the [Render Free deployment guide](docs/deployment.md) for build and start commands, pooled and direct Neon URLs, shared Valkey isolation, evaluator setup, the full environment checklist, and verified HTTPS results. Render Free can sleep, and shared nonpersistent Valkey can lose queue and location state. PostgreSQL-backed reconciliation recovers dispatch work when the API is running. See the [submission review](docs/submission-review.md) for security findings and remaining limitations.

The order route in this working copy rejects arrays over 50 items before Zod validation. The installed Zod version still carries the advisory, and the guard has yet to be deployed. See the [security review](docs/submission-review.md#dependency-findings) for the scope of the mitigation.

## AI usage

ChatGPT assisted requirements planning. Codex implemented and tested the backend and simulator, prepared deployment documentation, and ran the authorized production API checks. The project owner approved requirements, reviewed the work, and managed deployment and secrets. See the [AI usage log](docs/ai-usage.md).

## Verification

The latest local run passed **137 tests across 11 suites** with PostgreSQL, Redis, and Jest open-handle detection.

```powershell
npm run typecheck
npm run typecheck:frontend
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

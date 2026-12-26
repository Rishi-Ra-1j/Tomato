# Tomato Live project specification

[Original assessment brief](problem-statement.md) governs evaluation. This document records the project owner's approved foundation and milestone rules. Sections labeled **Open** identify details still awaiting approval.

## Scope and assessment coverage

| Assessment requirement | Proposed delivery |
| --- | --- |
| M1 Auth, validation, consistent errors | Express, JWT, Zod, role and ownership checks, seed accounts and login |
| M2 Legal transitions and idempotent creation | PostgreSQL transactions, customer-scoped keys and canonical fingerprints |
| M3 Location ingestion and offline detection | Redis GEO and last-seen sorted set, 60-second freshness window |
| M4 Asynchronous nearest-rider dispatch | BullMQ, 30-second offers, PostgreSQL reservations and assignment |
| M5 Live tracking with ETA | SSE, Redis Pub/Sub, snapshot on connect and reconnect |
| M6 Signed idempotent payments | Raw-body signature verification and transactional event handling |
| M7 Grounded AI support and ops classification | Gemini function calls with backend authorization and deterministic fallback |

The project has no frontend. Prioritize mandatory scenarios and race tests. Build the good-to-have simulator after mandatory functionality. Its target is 200 orders and 100 moving riders. The assessor uses 300 orders and 100 riders over two minutes. Route batching, surge-aware assignment, and rate limiting are outside the current scope.

## API and authorization

Methods, mandatory route paths, evaluator field names, the idempotency header, webhook signature and required order fields below come from the brief. Other request and response details are project proposals. Use UUID identifiers and Bearer JWT, including via a compatible SSE streaming client. JWT role claims are CUSTOMER, RESTAURANT, RIDER and ADMIN. Check the actor-to-resource relationship server-side on every protected entry point, including support tools. Public docs and health are proposed. Actor provisioning is controlled by the evaluator environment flag. The payment webhook authenticates via signature.

| Endpoint | Body, result and authorization |
| --- | --- |
| `POST /api/orders` | CUSTOMER. Requires `Idempotency-Key`. Body has `restaurant_id`, nonempty `items` of `{name, quantity, price}`, and `delivery_location: {lat, lng}`. Returns `id`, `status`, `total`, `payment_status`, `dispatch_status`, and `rider_id` at the top level. |
| `POST /api/orders/:id/status` | Body `{"status":"READY"}` or another valid status. Actor and transition must match the matrix below. |
| `GET /api/orders/:id` | Order JSON includes top-level `id`, `status`, `total`. Read access is available to the owning customer, owning restaurant, assigned rider and admin. The response adds the restaurant ID, items, delivery coordinates and lifecycle timestamps to the creation summary. |
| `POST /api/riders/:id/location` | Owning RIDER with an existing profile. Body `{"lat":number,"lng":number}`. Returns HTTP 200 with rider_id, lat, lng and last_seen_at in ISO-8601. Missing profile returns 404, mismatched rider or role returns 403, and Redis failure returns 503. |
| `GET /api/riders/:id/offers` | Owning RIDER. HTTP 200 returns `{"offers":[{"offer_id","order_id"}]}` for pending offers whose deadline is later than the database wall clock. The empty result is `{"offers":[]}`. |
| `POST /api/riders/:id/offers/:offerId/accept` | Owning RIDER and offer owner. No request body is required. HTTP 200 returns `{"offer_id","order_id","rider_id","status":"ACCEPTED"}`. A repeat of the winning acceptance returns the same result. Ownership violations return 403, absent offers 404, offline or conflicting offers 409, and unavailable Redis for a new acceptance 503. |
| `GET /api/orders/:id/track` | Owning customer. Named SSE events are snapshot, status, assignment and location. Heartbeats are SSE comments. All named events include the full tracking snapshot. Reconnect for current state. Terminal orders send their final state before closing. |
| `POST /api/eval/actors` | Gated by env flag. Request `{"riders":n,"restaurants":n,"customers":n,"near":{"lat","lng"},"rider_capacity":2}`. Return `{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}`. Shapes use the brief's placeholders. Generate distinct actors each time and place restaurants and riders near the supplied point. |
| `POST /api/payments/webhook` | Body `{"id","type":"payment.succeeded","data":{"order_id","amount"}}`. Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Configure the signing value from the original evaluator materials via the deployment environment. The public brief redacts the literal value. |
| `POST /api/support/ask` | Owning CUSTOMER. Body `{"order_id":"uuid","question":"Where is my order?"}`. Returns `{order_id, answer, delay_reason, source, tools_used}`. |
| `GET /api/admin/orders/:id/delay` | ADMIN. Returns `{order_id, delay_reason, evidence}` from the deterministic classifier. |
| `/docs` | OpenAPI documentation. |
| `POST /api/auth/login` | Public. Accepts email and password. Returns `{"token":"jwt","user":{"id":"uuid","role":"CUSTOMER"}}` with the authenticated role. Invalid credentials and passwordless actors share the same 401 response. |
| Development seeds, health and ops classification | Seeded development accounts are available with the explicit development seed command. GET /health reports liveness and GET /ready reports dependency readiness. Development seeds are opt-in. |

Validate coordinates against supported geographic bounds, quantities as positive integers and prices as valid INR decimals. Document the Redis GEO latitude range. The approved error shape is `{"error":{"code":"...","message":"..."}}`. Use 400 for invalid input, 401 for invalid authentication or signature, 403 for forbidden operations, 404 for missing resources, and 409 for state conflicts. Creation uses 201 and a matching retry uses 200. OpenAPI should identify proposed schemas explicitly. If evaluator samples become available, verify the schemas against them and update the contract deliberately. Avoid accepting undocumented aliases or coercing arbitrary input to guess at evaluator expectations.

Use INR with at most two decimal places, DECIMAL(12,2) storage and JSON numbers in responses. Actor provisioning initializes fresh Redis locations before returning success. Database and Redis updates cannot commit atomically together. If PostgreSQL or Redis provisioning fails, return 503 without tokens. After a Redis failure, attempt to remove only the generated users, profiles and Redis location members from that request. A timeout can leave the Redis outcome uncertain, and a process crash or cleanup failure can leave orphan records. A subsequent request creates new actors.

Tokens use HS256 with a private signing secret and configurable lifetime, defaulting to 24 hours. Emails are trimmed and lowercased. Evaluator users have null password hashes. The route is public when enabled and otherwise returns 404. Provisioning returns 201, allows zero for individual categories and requires a positive combined count. The defaults are 1000 actors per request and rider capacity at most 20. Restaurant and rider positions are within 250 m of the supplied point, with latitude clipped at the Redis GEO boundary. Redis keys are tomato:riders:geo and tomato:riders:last-seen. Timestamps are server-observed Unix milliseconds.

**Open** Confirm undocumented evaluator payload details for subsequent milestones.

## Orders and payments

Orders start PLACED. Compute the total server-side with exact decimal arithmetic as the sum of quantity × price, in INR. Client-supplied prices are an assessment simplification. A production system would use a trusted restaurant catalog. The API accepts 1 to 50 item lines with trimmed names of 1 to 120 characters, integer quantities of 1 to 1000 and nonnegative INR prices with at most two significant fractional places. Totals must be positive and no greater than 9999999999.99. Delivery coordinates use the Redis GEO latitude range. Idempotency keys are 1 to 128 visible ASCII characters excluding commas. Payload property order does not affect the fingerprint. Item array order is significant. Enforce uniqueness of customer plus idempotency key in PostgreSQL. Compare a canonical fingerprint of validated input. A matching retry returns HTTP 200 with the current order summary, including any status, payment or assignment changes since creation. The original creation response is not cached. A different payload using the same key returns 409. Keep payment status separate from fulfillment and derive dispatch state from the order, assignment and offers where possible.

| From | To | Actor and conditions |
| --- | --- | --- |
| PLACED | ACCEPTED | Owning restaurant, payment PAID |
| ACCEPTED | READY | Owning restaurant, record readyAt and nextDispatchAt in the same transaction |
| READY | PICKED_UP | Assigned rider |
| PICKED_UP | DELIVERED | Assigned rider, release assigned capacity in the same transaction |
| PLACED | CANCELLED | Owning customer or restaurant |
| ACCEPTED | CANCELLED | Owning restaurant |

Reject all other transitions. CANCELLED and DELIVERED are terminal. The READY transaction writes nextDispatchAt, then the API signals the worker after commit. An enqueue failure preserves READY and leaves the order recoverable. Offer acceptance assigns the rider while the order remains READY. Delivery keeps the assigned rider for historical access and decrements assigned capacity exactly once. Cancellation of a paid order records refundRequired. Actual refunds are out of scope.

Validate signature syntax and the signed timestamp within the configured PAYMENT_SIGNATURE_TOLERANCE_SECONDS, defaulting to 300 seconds in either direction. The boundary is inclusive. Verify HMAC against the exact bytes with constant-time comparison and validate the event payload. Reject event ID replays, unknown orders and amount mismatches. Event IDs are 1 to 255 visible ASCII characters. Record event ID and update payment state atomically. Successful delivery of a webhook returns HTTP 200 with `{"received":true}`. Invalid signatures return 401, amount mismatches return 400 and unknown orders return 404. If the signing secret is absent, the webhook returns 503. A successful payment sets PAID and leaves order status unchanged.

Reject duplicate event IDs and distinct successful events for an already-paid order with 409 and no additional payment effects. A first valid payment received after cancellation is recorded and marks the payment PAID and refundRequired, with order status remaining CANCELLED.

## Locations and dispatch

Rider pings are expected every five seconds. After authentication and input parsing, assign a server timestamp in Unix milliseconds before querying the rider profile. A Redis Lua script atomically updates coordinates and last seen, ignoring observations older than the stored timestamp. Equal millisecond observations resolve in Redis execution order. The endpoint returns the accepted coordinates or the existing stored coordinates and matching timestamp when an older observation is ignored. Redis GEO quantizes stored coordinates slightly.

Read a rider's coordinates and freshness together in one Lua script. Search by radius with GEOSEARCH and filter freshness inside the same Lua invocation. This keeps both reads consistent with concurrent location updates. Candidates carry rider IDs and distances in kilometers, ordered by distance and then rider ID. Missing freshness excludes a rider. An observation is offline at or beyond RIDER_OFFLINE_THRESHOLD_SECONDS, which defaults to 60. The default search radius is DISPATCH_SEARCH_RADIUS_KM, which defaults to 5. Redis failures propagate distinctly from zero results. PostgreSQL remains authoritative for capacity. Location updates first read the rider profile in PostgreSQL. An accepted ping adds an indexed active-order lookup by assigned rider and status for tracking fan-out. An older ignored ping skips that lookup. Offline status leaves capacity and existing assignments intact.

Only unassigned READY orders can receive an offer. One order has at most one pending offer and one assigned rider. Each pending offer reserves one capacity unit. Each assigned order consumes one unit. Both counts must be nonnegative and their sum must be no greater than capacity. A single rider may carry multiple independent orders within capacity. Route-aware batching remains a bonus.

Accept only the rider's own pending offer, with eligibility and the capacity reservation still valid. After locking, use authoritative current time. The deadline is exclusive. Acceptance converts the reservation into an assignment atomically, and a repeat of the winning acceptance succeeds idempotently. Expiration releases the reservation once and makes the order immediately due in the same cycle. Skip attempted riders in the current cycle. If exhausted, increment dispatchCycle and set nextDispatchAt to the database time plus DISPATCH_RETRY_DELAY_MS, default 5000. Reconciliation recovers abandoned work.

nextDispatchAt is the earliest eligible dispatch time for a paid, unassigned READY order. It is null while an offer is pending and once the order is assigned. A paid, unassigned READY row with a null schedule and no pending offer is recoverable immediately. When READY commits or an offer expires, the schedule is due immediately. A pending offer has its own expiresAt, set from the PostgreSQL wall clock and DISPATCH_OFFER_DURATION_MS, default 30000.

BullMQ uses separate producer and worker Redis connections. The worker runs with DISPATCH_WORKER_CONCURRENCY, default 10, and each job gets up to four attempts with exponential backoff starting at 250 ms. Early jobs move themselves back to the delayed queue. Dispatch job IDs include the scheduled timestamp and expiration job IDs include the offer ID. Completed and exhausted jobs are removed so a new recovery enqueue can proceed.

Check rider freshness immediately before the acceptance transaction and reject an offline rider attempting a new acceptance. A winning acceptance retry returns the existing assignment even after delivery and never changes capacity. Offline pending offers expire normally. The approved cross-store window permits location or freshness to change between the Redis check and PostgreSQL commit, including time spent waiting for locks. Compare expiration with PostgreSQL clock_timestamp() after locking. Reconciliation runs every five seconds by default. Each pass considers up to 100 due orders and 100 expired offers, with a cursor per backlog advancing across successive passes. A large backlog or unavailable Redis can take multiple intervals to recover.

## Tracking

The owner authenticates with a Bearer header and receives text/event-stream after ownership is verified. The first named event is snapshot. Payloads contain order_id, status, payment_status, dispatch_status, rider_id, rider_location (lat, lng and last_seen_at), rider_online, eta_seconds, estimated_arrival_at, expected_arrival_at and updated_at. updated_at is the latest visible lifecycle or location observation time. An unassigned rider, a terminal order, or a Redis read failure gives null rider presence. A successful Redis read with no location or a stale location gives rider_online=false. Stale coordinates retain their original last_seen_at. Terminal snapshots omit rider location so later movements cannot leak through a completed order.

Post-commit notifications are invalidation signals. Each order has serialized refreshes and can coalesce changes. A refresh that observes a status or payment change emits status, and an observed rider change emits assignment. A change limited to location, presence, ETA or baseline emits location. If status and assignment both changed, both events carry the same latest snapshot. Heartbeats are comments, default 15000 ms. Successful payments, order transitions and assignments publish after commit. Accepted rider pings publish after Redis stores the observation. Snapshot refresh recovers failed or missed publications and subscriber reconnects. The default 5000 ms tick rotates through up to 25 active orders per pass. Pub/Sub has no durable replay. A reconnect starts from current state.

Compute rounded ETA seconds as Haversine distance (Earth radius 6371 km) times TRACKING_ROAD_MULTIPLIER (default 1.3), divided by TRACKING_AVERAGE_SPEED_KMH (default 20) and multiplied by 3600. Include rider-to-restaurant and restaurant-to-customer legs before pickup. Use rider-to-customer after pickup. A missing or stale rider location, an unassigned order, or cancellation yields null ETA. Delivery yields zero ETA and uses the delivery timestamp as estimated arrival. The estimates omit road routing, traffic and restaurant waiting time.

Initialize expectedArrivalAt after assignment commits from the first fresh estimate. If the initial estimate is unavailable, a subsequent active-order ping or snapshot can initialize it. The write requires a still-matching rider, assignment timestamp and active phase, plus a null baseline. Concurrent writers cannot replace the winning baseline. The dynamic estimated_arrival_at remains independent of that stored timestamp.

## Support and delay classification

Questions are trimmed, nonempty and at most 1000 characters. Reject extra fields. The API checks order ownership before contacting Gemini and repeats the check for each tool call. The authorized UUID is held server-side. The three functions take no arguments. The status tool returns state and lifecycle timestamps. The tracking tool uses live tracking evidence and sends rider availability, position rounded to three decimal places, ETA and expected arrival without a rider identifier. The delay tool returns the deterministic classification and evidence.

Gemini function-call turns retain complete SDK conversation content, including thought signatures and function-call IDs when present. Server code rejects unknown functions and nonempty or malformed arguments. The model receives structured tool responses and can request up to three rounds, with at most three tool calls in each round. Only a strict JSON object selecting status, tracking or delay is accepted, and the corresponding tool must have succeeded. The server uses the latest authorized evidence to render customer-facing facts and delay reason. The model chooses emphasis only. tools_used contains distinct successfully executed model-requested tools in first-use order, even when a later error causes fallback.

The AI workflow has a configurable 15000 ms time limit that excludes initial ownership and evidence retrieval. The authenticated customer support endpoint has no dedicated rate limiter. Absence of a key, provider or quota errors, timeout, invalid output, insufficient evidence, and exhausted rounds use the deterministic fallback. The client abort signal limits the local wait; a remote request already received by the provider may continue. The admin route uses the same deterministic evidence and never invokes Gemini.

The verified default model is gemini-3.5-flash-lite. Live verification observed upstream HTTP 503 UNAVAILABLE on both the original model and Flash-Lite. The support endpoint returned HTTP 200 with a server-rendered answer, source fallback, and an empty tools_used array when no tool executed. A later Flash-Lite run returned source ai with actual tool usage for all three questions. Upstream availability can vary.

| Reason | Evidence and default threshold |
| --- | --- |
| PAYMENT_PENDING | PLACED with pending payment for more than DELAY_PAYMENT_PENDING_SECONDS (300) after creation |
| RESTAURANT_DELAY | ACCEPTED for more than DELAY_RESTAURANT_SECONDS (1800) after restaurant acceptance |
| RIDER_UNAVAILABLE | READY without a rider for more than DELAY_RIDER_UNAVAILABLE_SECONDS (60) after readyAt |
| RIDER_OFFLINE | Active assigned order with a confirmed stale or missing rider position. The M3 freshness threshold applies, inclusive at RIDER_OFFLINE_THRESHOLD_SECONDS (60). |
| PICKUP_DELAY | READY with an assigned rider for more than DELAY_PICKUP_SECONDS (600) after assignedAt |
| DELIVERY_DELAY | PICKED_UP for more than DELAY_DELIVERY_SECONDS (300) beyond expectedArrivalAt |
| NO_DELAY | Terminal order, or sufficient evidence and no threshold exceeded |
| UNKNOWN | Evidence required to rule in or rule out a delay is unavailable |

Terminal orders have no active delay. For active assigned orders, confirmed offline outranks pickup or delivery delay. An unavailable Redis read leaves rider_online unknown. A proven pickup or delivery delay still takes precedence over UNKNOWN; absent sufficient independent evidence, classification is UNKNOWN. Timed thresholds are strict and equality alone does not constitute delay. The administrative evidence reports the order status, payment status, assignment and rider presence, relevant timestamp field and value, elapsed and threshold seconds, and explanatory text.

## Acceptance criteria

- Provision distinct evaluator actors with exact field names. Verify the route is disabled when its flag is off. Validate tokens, roles and cross-resource access for all protected routes and tools.
- Submit simultaneous creates with matching customer and key. Confirm one order exists and mismatched payload returns 409. Confirm exact INR totals and reject illegal or unauthorized transitions.
- Check a correctly signed payment updates PAID once, recorded replays yield no second effect, altered bytes fail validation, stale signatures fail, and amount mismatches leave state unchanged. Demonstrate ACCEPTED is gated on payment.
- Check nearest eligible selection, deterministic ties, the radius and the 60-second offline boundary. Exercise two dispatchers racing for one order and several orders competing for the same rider's last unit.
- Exercise acceptance and expiration at the exact deadline, duplicate accept and expiration work, and duplicate delivery attempts. Assert counts stay within capacity and stale expiry preserves a winning assignment.
- Simulate missed queue publication and verify reconciliation restores dispatch or expiry work without introducing duplicate pending offers. Exercise exhaustion and the next candidate cycle.
- Open an authorized SSE stream, see an initial snapshot and live changes, then reconnect and confirm the snapshot reflects current state. Check ETA changes by phase and becomes unavailable for stale location data.
- Ask both mandatory support questions with current and missing data. Verify ownership in tool calls, grounded output, ops authorization and the Gemini failure fallback.
- Verify `/docs`, health, deployment flags and public repository eligibility. Exercise the assessor's 100-rider and 300-order workload when its harness or an equivalent run is available.

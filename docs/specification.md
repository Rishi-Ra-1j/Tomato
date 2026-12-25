# Tomato Live project specification

[Original assessment brief](problem-statement.md) governs evaluation. This document records the project owner's approved rules for the foundation. Sections labeled **Open** identify details still awaiting approval.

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
| `POST /api/orders` | CUSTOMER. Requires `Idempotency-Key`. Body has `restaurant_id`, nonempty `items` of `{name, quantity, price}`, and `delivery_location: {lat, lng}`. Returns top-level order JSON including `id`, `status`, `total`. |
| `POST /api/orders/:id/status` | Body `{"status":"READY"}` or another valid status. Actor and transition must match the matrix below. |
| `GET /api/orders/:id` | Order JSON includes top-level `id`, `status`, `total`. Proposed read access is owning customer, owning restaurant, assigned rider and admin. |
| `POST /api/riders/:id/location` | Rider identified by `:id`. Body `{"lat":number,"lng":number}`. Record valid coordinates with server receipt time. |
| `GET /api/riders/:id/offers` | Rider identified by `:id`. Return `{"offers":[{"offer_id","order_id"}]}` for pending, unexpired offers. |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider identified by `:id` and owner of the offer. Suggested empty body and order JSON on success. |
| `GET /api/orders/:id/track` | Owning customer. SSE event types are snapshot, status, assignment, location and heartbeat. Include ETA in seconds in the relevant payloads. Send a fresh snapshot on reconnect and send terminal status before closing. |
| `POST /api/eval/actors` | Gated by env flag. Request `{"riders":n,"restaurants":n,"customers":n,"near":{"lat","lng"},"rider_capacity":2}`. Return `{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}`. Shapes use the brief's placeholders. Generate distinct actors each time and place restaurants and riders near the supplied point. |
| `POST /api/payments/webhook` | Body `{"id","type":"payment.succeeded","data":{"order_id","amount"}}`. Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Configure the signing value from the original evaluator materials via the deployment environment. The public brief redacts the literal value. |
| `POST /api/support/ask` | Proposed owning customer. Body `{"order_id":"uuid","question":"Where is my order?"}`. |
| `/docs` | OpenAPI documentation. |
| Development login, health and ops classification | Include seeded development accounts and login in a later phase. GET /health reports liveness and GET /ready reports dependency readiness. GET /api/admin/orders/:id/delay is ADMIN-only. Login and delay response schemas are open. |

Validate coordinates against supported geographic bounds, quantities as positive integers and prices as valid INR decimals. Document the Redis GEO latitude range. The approved error shape is `{"error":{"code":"...","message":"..."}}`. Use 400 for invalid input, 401 for invalid authentication or signature, 403 for forbidden operations, 404 for missing resources, and 409 for state conflicts. Creation uses 201 and a matching retry uses 200. OpenAPI should identify proposed schemas explicitly. If evaluator samples become available, verify the schemas against them and update the contract deliberately. Avoid accepting undocumented aliases or coercing arbitrary input to guess at evaluator expectations.

Use INR with at most two decimal places, DECIMAL(12,2) storage and JSON numbers in responses. Actor provisioning initializes fresh Redis locations before returning success. Database and Redis updates cannot commit atomically together. If Redis fails, return an error without tokens. Any database actors already committed remain inaccessible through that response. A subsequent request creates new actors.

**Open** Confirm evaluator samples, undocumented payload details, token lifetime, actor coordinate spread and the login contract.

## Orders and payments

Orders start PLACED. Compute the total server-side with exact decimal arithmetic as the sum of quantity × price, in INR. Client-supplied prices are an explicit mock-system limitation. Menu management is out of scope. Enforce uniqueness of customer plus idempotency key in PostgreSQL. Compare a canonical fingerprint of validated input. A matching retry returns the existing order. A different payload using the same key returns 409. Keep payment status separate from fulfillment and derive dispatch state from the order, assignment and offers where possible.

| From | To | Actor and conditions |
| --- | --- | --- |
| PLACED | ACCEPTED | Owning restaurant, payment PAID |
| ACCEPTED | READY | Owning restaurant, queue dispatch after commit |
| READY | PICKED_UP | Assigned rider |
| PICKED_UP | DELIVERED | Assigned rider, release assigned capacity in the same transaction |
| PLACED | CANCELLED | Owning customer or restaurant |
| ACCEPTED | CANCELLED | Owning restaurant |

Reject all other transitions. CANCELLED and DELIVERED are terminal. Offer acceptance assigns the rider while the order remains READY. Refunds are out of scope.

Validate signature syntax and the signed timestamp within five minutes of server time. Verify HMAC against the exact bytes with constant-time comparison and validate the event payload. Reject event ID replays, unknown orders and amount mismatches. Record event ID and update payment state atomically. A successful payment sets PAID and leaves order status unchanged.

Reject duplicate event IDs and distinct successful events for an already-paid order with 409 and no additional payment effects. A first valid payment received after cancellation is recorded and marks the payment PAID and refundRequired, with order status remaining CANCELLED.

## Locations and dispatch

Use Redis GEO for latest coordinates and a sorted set for last-seen timestamps. Pings are expected every five seconds. At an age of 60 seconds or more the rider is offline. Exclude offline riders from new offers and keep existing assignments intact. Start with a configurable 5 km radius around the restaurant. Sort eligible riders by distance with rider ID as the proposed tie-breaker.

Only unassigned READY orders can receive an offer. One order has at most one pending offer and one assigned rider. Each pending offer reserves one capacity unit. Each assigned order consumes one unit. Both counts must be nonnegative and their sum must be no greater than capacity. A single rider may carry multiple independent orders within capacity. Route-aware batching remains a bonus.

Accept only the rider's own pending offer, with eligibility and the capacity reservation still valid. After locking, use authoritative current time. The deadline is exclusive. Acceptance converts the reservation into an assignment atomically, and a repeat of the winning acceptance succeeds idempotently. Expiration releases the reservation once and advances to the next eligible rider. Skip attempted riders in the current cycle. If exhausted, wait a configurable five seconds before permitting a fresh cycle. Reconciliation recovers abandoned dispatch and expiration work.

Check rider freshness immediately before the acceptance transaction and reject an offline rider attempting a new acceptance. A winning acceptance retry returns the existing assignment even after delivery and never changes capacity. Offline pending offers expire normally. The approved cross-store window permits freshness to change between the Redis check and PostgreSQL commit. Compare expiration with PostgreSQL clock_timestamp() after locking. Run reconciliation every five seconds by default, with a configurable interval.

## Tracking and AI support

Send SSE snapshots and changes for order status, rider assignment, location and ETA, plus periodic heartbeats. Use Redis Pub/Sub. Reconnect with a fresh snapshot. Historical replay is outside scope. Use ordering metadata to discard stale updates where practical. Estimate driving distance as Haversine distance times a configurable 1.3, at configurable 20 km/h. Before pickup include rider-to-restaurant and restaurant-to-customer legs. After pickup use rider-to-customer. With no assignment or stale coordinates, ETA is unavailable.

Provide Gemini with read-only backend tools for order status, tracking and delay classification. Check ownership inside each call and scope tool queries to the authorized order. Verify customer-visible order facts against tool data. On provider failure use a clearly labeled deterministic answer built from the same data. Expose classifications to authorized operations users.

Use the following configurable thresholds. PAYMENT_PENDING begins at five minutes from placement while unpaid. RESTAURANT_DELAY begins 30 minutes after acceptance. RIDER_UNAVAILABLE begins 60 seconds after READY while unassigned. PICKUP_DELAY begins 10 minutes after assignment while awaiting pickup. DELIVERY_DELAY begins five minutes beyond the recorded expected arrival while in transit. RIDER_OFFLINE begins at 60 seconds since the last location ping. NO_DELAY means no detected delay. Capture a stable expected arrival baseline for lateness checks and preserve it as live ETA changes.

Proposed precedence is to evaluate the active phase and prioritize RIDER_OFFLINE within assigned active phases. Missing information needed to determine the applicable classification yields explicit unknown. For example, an absent expected-arrival baseline during delivery is unknown unless a higher-priority condition is established.

**Open** Confirm SSE payload fields and heartbeat interval, the baseline capture point, classification precedence, terminal-order classification, unknown representation and support response schema.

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

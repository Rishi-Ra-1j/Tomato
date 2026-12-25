# Tomato Live architecture

[Specification](docs/specification.md) · [Assessment brief](docs/problem-statement.md)

The brief requires queue-driven dispatch and live tracking. The proposed implementation is a modular monolith on Node.js 22, TypeScript and Express. PostgreSQL through Prisma owns durable state. Redis supports GEO, freshness, BullMQ and Pub/Sub. Docker Compose runs PostgreSQL and Redis locally. The API and worker can share a deployable with distinct module boundaries. Jest and Supertest cover behavior through the API and worker entry points, with real PostgreSQL and Redis for concurrency checks.

```mermaid
flowchart LR
    Clients["Customers, restaurants, riders and ops"] --> API["Express API · JWT and Zod"]
    Provider["Mock payment provider"] --> API
    API --> Orders["Orders and payments"]
    API --> Locations["Rider location ingestion"]
    API --> Tracking["SSE gateway"]
    API --> Support["Support and delay classification"]
    Orders --> PG[("PostgreSQL")]
    Orders -->|"After commit"| Queue["BullMQ on Redis"]
    Queue --> Worker["Dispatch and expiration worker"]
    Worker --> PG
    Worker --> GEO[("Redis GEO and last seen")]
    Locations --> GEO
    Recovery["Periodic reconciliation"] --> PG
    Recovery --> Queue
    Orders --> PubSub["Redis Pub/Sub"]
    Worker --> PubSub
    Locations --> PubSub
    PubSub --> Tracking
    PG --> Tracking
    GEO --> Tracking
    Tracking -->|"SSE"| Clients
    Support -->|"Function calling"| Gemini["Gemini"]
    Support -->|"Authorized tool reads"| PG
    Support --> GEO
```

## Proposed data model

| Model | Fields and constraints |
| --- | --- |
| User | ID, JWT role, unique email and optional password hash. |
| RestaurantProfile | User reference, restaurant coordinates. Unique user reference. |
| RiderProfile | User reference, capacity, assignedCount and reservedCount. Unique user reference. CHECK constraints enforce positive capacity, nonnegative counts and count sum no greater than capacity. |
| Order | Customer and restaurant references, nullable assigned rider, validated item JSON, delivery coordinates, DECIMAL(12,2) INR total, fulfillment and payment status, refund-required flag and stable expected arrival baseline, idempotency key and fingerprint. Record creation, payment, acceptance, ready, assignment, pickup, delivery and cancellation timestamps as applicable. Unique customer plus idempotency key. Index dispatchable orders and active orders by rider. |
| DispatchOffer | Order and rider references, lifecycle state, creation and expiration times, resolution time, and dispatch cycle identifier. Partial unique indexes for one pending and one accepted offer per order. Index pending offers by rider, expiration and order-cycle attempts. |
| PaymentEvent | Unique provider event ID, order reference, amount and receipt time. Use DECIMAL(12,2) INR amount and store refund-required on the order. |

Identity references must align across JWT subjects, published actor IDs and profile lookups. Use foreign keys and validate role relationships. Order assignment is a single rider reference. Derive dispatch status from that reference and offer state. Keep the active cycle boundary or retry eligibility durable where required, deriving attempted riders from offer history. Review the precise cycle representation before implementation so reconciliation respects cooldowns. Keep model definitions and database constraints aligned. Pin and verify the Prisma version's support for partial indexes, CHECKs and transactional row locks during implementation.

## Transaction boundaries and race handling

When a transaction touches dispatch entities, acquire row locks in **Order → Rider → Offer** order, skipping unused entity types. Read an offer's immutable order and rider identifiers to find lock targets, then reread mutable state under locks. A candidate search may use stale counts, so validate available capacity after locking. Keep Redis, BullMQ and Gemini calls outside database transactions.

| Operation | Atomic work and follow-up |
| --- | --- |
| Create order | Validate and canonicalize, calculate exact total, insert using the customer-key uniqueness constraint. Resolve a concurrent unique conflict against the committed fingerprint and existing order. |
| Mark READY | Lock order, revalidate actor and transition, and commit READY with readyAt and nextDispatchAt. The future async worker will discover scheduled READY orders. |
| Create offer | Query GEO and freshness before the transaction. Lock order and candidate rider, recheck order, candidate capacity and cycle eligibility, insert a pending offer and increment reservedCount together. After commit schedule delayed expiration. If a candidate loses its last capacity unit, consider the next candidate. |
| Accept offer | Check Redis freshness immediately before the transaction. Lock order, rider and offer. Resolve a repeat of the winning acceptance even after delivery. For new acceptance, require the observed freshness check and recheck ownership, pending state, unassigned READY order and reservation. Evaluate expiration using current time after lock acquisition. An acceptance that waits on locks past the deadline must fail. Update offer, order and both counts in one transaction. |
| Expire offer | Under the same lock order, require a pending offer at or beyond the deadline. Mark expired and decrement reservedCount in one transaction. Queue next dispatch after commit. An early job must leave expiry scheduled or recoverable. |
| Complete delivery | Lock order then assigned rider. Require PICKED_UP and the correct actor. Mark DELIVERED and decrement assignedCount once. |
| Apply payment or cancel | Serialize on the order row. In payment processing, insert the unique event and update payment status in the same transaction. A first valid payment after cancellation leaves the order CANCELLED, sets PAID and flags refundRequired. Reject duplicate event IDs and distinct successful events for a paid order. |
| Publish tracking change | Publish committed state changes after transaction success. Location writes update coordinates and freshness coherently before publishing. |

Use PostgreSQL clock_timestamp() after locking for the acceptance and expiration boundary. A transaction-start timestamp can be stale after lock contention. Prefer one candidate rider per transaction to keep lock scope small. Database checks keep counters in range. Correctness also requires all code paths to update counts with the underlying offer or assignment changes, since a row CHECK cannot validate counts across tables.

## Recovery and consistency

- Run a bounded periodic scan every five seconds by default, with a configurable interval, for unassigned READY orders due for dispatch and expired pending offers. Feed the same queue handlers used by normal operations. Make duplicate and stale jobs harmless through state checks and database constraints. Avoid queue job ID reuse that suppresses legitimate retries. Inspect both worker restart and queue publication failure in integration tests.
- Keep candidate cycles consistent across retries. Expiration advances the cycle's attempted-rider history. Exhaustion persists or derives a retry boundary so a duplicate job or reconciliation scan cannot immediately restart the cycle. Confirm how the boundary is represented and serialized.
- Redis owns ephemeral location and freshness in tomato:riders:geo and tomato:riders:last-seen. The shared Lua writer uses ZSCORE, GEOADD and ZADD, with GEOPOS for an ignored update's current position. Single-rider reads pair GEOPOS with ZSCORE in one script. Proximity reads use GEOSEARCH WITHDIST and ZSCORE in one script, so a concurrent ping cannot change the position between proximity discovery and freshness filtering. Sort filtered results by distance and rider ID. The search work scales with the area and candidate density, and large searches occupy the Redis event loop until the script returns. Keep existing assignments on Redis loss. Recover location visibility as pings resume.
- Pub/Sub provides best-effort live delivery. Subscribe and handle the snapshot boundary with ordering metadata so an older buffered event cannot overwrite newer state. Reconnect reads durable order state and current Redis location. Resolve rider-to-order visibility for active authorized streams and stop routing updates after terminal status.
- Emit structured logs for dispatch attempts, lock or invariant failures, recovery, webhook outcomes and provider failures. Keep secrets, credentials and raw customer data out of logs. Health should make dependency failures diagnosable. Define startup and shutdown behavior so work interrupted by a restart stays recoverable.

Evaluator provisioning commits distinct actors and initializes fresh Redis rider locations before returning tokens. Redis failure returns 503 before any tokens are returned. Compensation targets only newly generated user IDs and Redis members. A process crash, ambiguous acknowledgement or compensation failure can leave orphan records. A retry creates distinct actors.

SSE uses snapshot, status, assignment, location and heartbeat events. ETA is in seconds. Send final terminal status before closing the stream. The expected-arrival baseline stays stable for lateness classification. See the specification for thresholds and open precedence details.

## Trade-offs and two-day priorities

PostgreSQL holds the capacity and assignment invariants. Redis supplies candidate discovery at an observed point in time. Exact cross-store freshness at commit would add coordination. An acceptance uses the freshness observed immediately before the transaction. The project accepts the intervening consistency window. Under concurrent workers, closest eligible means closest in the candidate snapshot that survives the reservation checks. Capacity can change while candidates are examined.

Periodic recovery reduces the need for a transactional outbox in this assessment scope. A failed post-commit enqueue can delay dispatch until the next scan. Tune and test that recovery interval against the requirement to dispatch within seconds. Pub/Sub and reconnect snapshots meet the proposed tracking model with limited infrastructure. Missed messages can leave an already-open stream stale until another event or reconnection, so test disconnect handling.

Prioritize order and payment contracts, location ingestion and race-safe dispatch first. Follow with tracking, authorized support, evaluator configuration and deployment verification. Keep reconciliation focused on pending expiry and due READY orders. Add the good-to-have simulator only after mandatory paths and focused integration tests work. Revisit additional infrastructure only if a verified failure demands it.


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

Identity references must align across JWT subjects, published actor IDs and profile lookups. Use foreign keys and validate role relationships. Order assignment is a single rider reference. Derive dispatch status from that reference and offer state. Store the active cycle and retry boundary in Order.dispatchCycle and Order.nextDispatchAt. Derive attempted riders from offers in that cycle. Keep model definitions and database constraints aligned. Pin and verify the Prisma version's support for partial indexes, CHECKs and transactional row locks during implementation.

## Transaction boundaries and race handling

When a transaction touches dispatch entities, acquire row locks in **Order → Rider → Offer** order, skipping unused entity types. Read an offer's immutable order and rider identifiers to find lock targets, then reread mutable state under locks. A candidate search may use stale counts, so validate available capacity after locking. Keep Redis, BullMQ and Gemini calls outside database transactions.

| Operation | Atomic work and follow-up |
| --- | --- |
| Create order | Validate and canonicalize, calculate exact total, insert using the customer-key uniqueness constraint. Resolve a concurrent unique conflict against the committed fingerprint and existing order. |
| Mark READY | Lock order, revalidate actor and transition, and commit READY with readyAt and nextDispatchAt. Enqueue dispatch after commit. A failed enqueue leaves the committed order due for reconciliation. |
| Create offer | Query GEO and freshness before the transaction. Lock order and candidate rider, recheck order, candidate capacity and cycle eligibility, insert a pending offer and increment reservedCount together. After commit schedule delayed expiration. If a candidate loses its last capacity unit, consider the next candidate. |
| Accept offer | Check Redis freshness immediately before the transaction. Lock order, rider and offer. Resolve a repeat of the winning acceptance even after delivery. For new acceptance, require the observed freshness check and recheck ownership, pending state, unassigned READY order and reservation. Evaluate expiration using current time after lock acquisition. An acceptance that waits on locks past the deadline must fail. Update offer, order and both counts in one transaction. |
| Expire offer | Under the same lock order, require a pending offer at or beyond the deadline. Mark expired and decrement reservedCount in one transaction. Queue next dispatch after commit. An early job must leave expiry scheduled or recoverable. |
| Complete delivery | Lock order then assigned rider. Require PICKED_UP and the correct actor. Mark DELIVERED and decrement assignedCount once. |
| Apply payment or cancel | Serialize on the order row. In payment processing, insert the unique event and update payment status in the same transaction. A first valid payment after cancellation leaves the order CANCELLED, sets PAID and flags refundRequired. Reject duplicate event IDs and distinct successful events for a paid order. |
| Publish tracking change | Publish committed state changes after transaction success. Location writes update coordinates and freshness coherently before publishing. |

Use PostgreSQL clock_timestamp() after locking for the acceptance and expiration boundary. A transaction-start timestamp can be stale after lock contention. Prefer one candidate rider per transaction to keep lock scope small. Database checks keep counters in range. Correctness also requires all code paths to update counts with the underlying offer or assignment changes, since a row CHECK cannot validate counts across tables.

## Queue lifecycle

The server starts one BullMQ worker with separate producer and blocking worker connections. Producer commands fail fast during disconnection. The worker reconnects, with maxRetriesPerRequest null on the worker connection as required by BullMQ. Jobs get four attempts with exponential backoff from 250 ms. Completed and exhausted jobs are removed. Dispatch IDs key on order and scheduled timestamp, and expiration IDs key on offer. Early jobs move themselves to delayed using their active token. PostgreSQL deadlines remain authoritative.

On shutdown, stop HTTP intake, drain requests, stop the reconciliation timer and worker, then close the queue and Redis connections before closing the shared application clients. The server's shutdown deadline bounds a stuck dependency. Reconciliation starts at process startup and then runs at the configured interval. Each nonoverlapping pass per process considers up to 100 due orders and 100 expired offers. Separate in-memory keyset cursors advance in timestamp and ID order as each job is published and wrap at the end of each backlog. This lets later rows progress while earlier jobs are still queued or backing off. The cursors reset on restart. Large backlogs, slow workers, and Redis outages can extend recovery beyond the default five-second interval. Other instances may publish the same IDs. Database locks and idempotent handlers protect against duplicates and retries.

The order index on (status, assignedRiderId, nextDispatchAt) supports the READY scan. Payment status is a residual filter, and the null-first timestamp and ID ordering can require sorting. The pending-offer partial index on orderId supports the anti-join. The offer index on (status, expiresAt) supports expired scans, with ID used as a deterministic tie-breaker. No index change was needed.

## Recovery and consistency

- Run a bounded periodic scan every five seconds by default, with a configurable interval, for unassigned READY orders due for dispatch and expired pending offers. Feed the same queue handlers used by normal operations. Make duplicate and stale jobs harmless through state checks and database constraints. Avoid queue job ID reuse that suppresses legitimate retries. Inspect both worker restart and queue publication failure in integration tests.
- Keep candidate cycles consistent across retries. Expiration keeps the current cycle and makes the order due now, with the expired offer retaining the attempted rider. Exhaustion advances the cycle and sets the retry boundary under the Order lock, so duplicates cannot restart the cycle early.
- Redis owns ephemeral location and freshness under REDIS_NAMESPACE. Local keys default to tomato:riders:geo and tomato:riders:last-seen. Production defaults to tomato-live-prod-v1 for locations, BullMQ and tracking channels. The shared Lua writer uses ZSCORE, GEOADD and ZADD, with GEOPOS for an ignored update's current position. Single-rider reads pair GEOPOS with ZSCORE in one script. Proximity reads use GEOSEARCH WITHDIST and ZSCORE in one script, so a concurrent ping cannot change the position between proximity discovery and freshness filtering. Sort filtered results by distance and rider ID. The search work scales with the area and candidate density, and large searches occupy the Redis event loop until the script returns. Keep existing assignments on Redis loss. Recover location visibility as pings resume.
- One dedicated Redis connection subscribes to the order-channel pattern. Publish order-specific invalidations after committed payment, status or assignment changes and accepted location writes. In addition to the rider profile lookup, each accepted ping queries active assigned orders via the rider-and-status index to determine which streams to refresh. Ignored older pings skip that lookup. Redis notifications carry no state and can be lost. A process-local registry registers each authorized SSE connection before its first read. Each order serializes reads and coalesces invalidations that arrive while a snapshot is being built.
- The refresh timer rotates up to 25 orders per tick and a separate timer writes heartbeat comments. Slow connections are closed on backpressure. Terminal snapshots are sent before closure. At shutdown, tracking closes SSE streams and timers before the HTTP drain and unsubscribes and disconnects its dedicated Redis connection.
- The tracking service reads PostgreSQL order state and Redis coordinates outside transaction locks. It conditionally writes expectedArrivalAt only when the expected rider, assignment timestamp and active phase still match and the baseline is null. Failed initial estimates can be filled by a later fresh ping or snapshot. Pub/Sub and baseline failures leave committed business writes in place.
- Emit structured logs for dispatch attempts, lock or invariant failures, recovery, webhook outcomes and provider failures. Keep secrets, credentials and raw customer data out of logs. Health should make dependency failures diagnosable. Define startup and shutdown behavior so work interrupted by a restart stays recoverable.

Evaluator provisioning commits distinct actors and initializes fresh Redis rider locations before returning tokens. Redis failure returns 503 before any tokens are returned. Compensation targets only newly generated user IDs and Redis members. A process crash, ambiguous acknowledgement or compensation failure can leave orphan records. A retry creates distinct actors.

SSE uses snapshot, status, assignment and location events, with comment heartbeats. ETA is in seconds. Send final terminal status before closing the stream. The expected-arrival baseline stays stable for lateness classification. See the specification for thresholds and precedence.

## Customer support

Both support entry points use the same PostgreSQL lifecycle and tracking evidence. The admin route returns the deterministic classifier output directly. The customer route checks ownership before calling Gemini, and its server-bound tool executor repeats that check on each read. Requests expose only three argument-free tools, with no generic execution or write interface. The tracking service can still initialize the existing expected-arrival baseline as on an SSE read.

The Node SDK adapter is optional and injected in tests. Full model turns are preserved in history, and function results use the corresponding call IDs when provided. A single application deadline bounds all AI rounds. User text and model output are untrusted. The model can select an answer focus after using a matching tool. Backend code renders factual claims, distinguishes unavailable information, and retains control of the delay classification. Failed, absent or invalid provider responses use the same evidence with a deterministic focus.

## Trade-offs and two-day priorities

PostgreSQL holds the capacity and assignment invariants. Redis supplies candidate discovery at an observed point in time. Exact cross-store freshness at commit would add coordination. Reservation and new acceptance use freshness observed before opening their PostgreSQL transaction. A rider can move, stop pinging, or cross the offline threshold before the transaction acquires its locks or commits. Expiration and capacity checks still use the locked PostgreSQL state. Under concurrent workers, closest eligible means closest in the candidate snapshot that survives the reservation checks.

Periodic recovery reduces the need for a transactional outbox in this assessment scope. A failed post-commit enqueue can delay dispatch until the next scan. Tune and test that recovery interval against the requirement to dispatch within seconds. Pub/Sub and reconnect snapshots meet the proposed tracking model with limited infrastructure. Missed messages can leave a stream stale until another event or a bounded periodic refresh reaches that order. Larger active sets can span multiple refresh ticks.

Prioritize order and payment contracts, location ingestion and race-safe dispatch first. Follow with tracking, authorized support, evaluator configuration and deployment verification. Keep reconciliation focused on pending expiry and due READY orders. The G2 simulator provisions synthetic actors through the evaluator API and drives full order lifecycles over HTTP. It shares one HTTP concurrency limit across order intake, offer polling, location writes and delivery. Rider mutations are sequenced per rider so HTTP-observed capacity counts have a defined order. The optional PostgreSQL audit uses a read-only repeatable-read transaction scoped to the run?s orders and riders. It checks final invariants independently of HTTP observations.


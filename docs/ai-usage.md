# AI usage log

This log records assistance visible in the project conversation. Update it as work happens.

| Phase | Human contribution | AI assistance and verification |
| --- | --- | --- |
| Initial planning | The project owner supplied the planned stack, modular-monolith scope, development instructions and original assessment brief. | ChatGPT-assisted planning in the conversation captured the review scope and project constraints. |
| Requirements analysis | The project owner requested preservation of the brief and analysis before implementation. | Codex saved the brief in `docs/problem-statement.md`, checked the saved content by readback, checked Git status, and identified evaluator contracts, ambiguities, concurrency risks, deployment risks and missing decisions. |
| Specification and architecture | The project owner reviewed the analysis and supplied the proposed engineering decisions in a follow-up attachment. | Codex compared the proposals with the brief and drafted the specification, architecture, development instructions and this log. Codex proposed defaults for unresolved wire details and edge cases and labeled them for review. |

Work through the specification phase was documentation and planning. No application code, dependency installation, migrations, Gemini execution, performance measurements, commits or pushes were part of this work.


## Foundation implementation

The project owner approved the architecture and supplied final currency, HTTP, dispatch, payment, tracking and delay decisions. They authorized the project foundation and initial migration. Codex updated project documentation, scaffolded the build, test and HTTP foundation, configured local services, generated the Prisma migration and added the SQL constraints. Codex selected PostgreSQL host port 15432 after Windows rejected the 5432 binding. npm installed the pinned dependencies and generated the lockfile.

Codex applied the migration and verified its indexes and constraints in PostgreSQL catalogs. Both Docker services were healthy and Redis returned PONG with noeviction. Typecheck, production build and all five Jest tests passed. The built server returned HTTP 200 for /health, /ready, /docs and /docs/openapi.json. Business modules, a dispatch worker, Git commits and pushes are outside this entry.

## Pre-commit review

Codex prepared the local setup README and reviewed first-commit candidates for credentials. At the project owner?s direction, the public assessment copy redacts only the evaluator webhook signing value. Use the original evaluator materials to configure that value through deployment environment variables. The assessment contract is preserved.

## M1 authentication and evaluator provisioning

The project owner authorized M1 and provided the login, JWT, evaluator and test requirements. Codex added HS256 Bearer authentication, role middleware, bcrypt login, explicit development seeds, and evaluator actor provisioning with Redis GEO and freshness storage. Codex chose 250 m coordinate generation, a default combined limit of 1000 actors and a default maximum rider capacity of 20. Codex documented scoped compensation and its cross-store limitations. The approved schema and migration were reused.

The full suite exercised live PostgreSQL in a separate schema and Redis with per-run keys, including a bulk 100-rider request and a Redis write failure. Codex also checked repeat seeding in a second isolated schema. No development data was reset or truncated. No commits or pushes were made.

## M2 orders and M6 payments

The project owner approved M2 and M6 and supplied the contracts and concurrency criteria. Codex implemented order creation, retrieval and transitions, exact decimal validation, raw-body payment verification and PostgreSQL transaction handling. Codex selected documented input limits, status response details and the webhook acknowledgement body. The existing Prisma schema and migration were reused. Codex wrote integration tests with isolated fixtures and exercised parallel creates, status transitions, delivery, payment replay and cancellation races. No dispatch worker or later business feature was added.

## M3 rider locations

The project owner authorized rider-owned location ingestion and internal online proximity search. Codex reused the existing Redis GEO, last-seen keys and Lua writer, implemented atomic read helpers, and documented the stale-write response and configurable search limits. Codex added integration coverage using isolated PostgreSQL rows, per-run Redis keys and controlled timestamps. No migrations or later business features were added.

## M4 asynchronous dispatch

The project owner authorized queue dispatch, rider offers, acceptance, expiration and reconciliation. Codex added BullMQ, aligned the ioredis dependency, reused the existing schema and SQL constraints, and implemented transaction paths in the approved lock order. Codex added isolated PostgreSQL and Redis tests for capacity invariants, acceptance races, retries, lost queue work and actual BullMQ delayed expiration. No migration, staging, commit or push was performed.

### M4 pre-commit verification

Codex reviewed queue IDs, capacity lock order, recovery indexes and lifecycle cleanup, and added tests for failed queue publications after commit, early expiration deferrals, backlog progress, and shutdown. Codex changed reconciliation to advance and wrap a per-process cursor so a first batch of jobs still waiting or retrying does not hide subsequent rows. No migration or M5 work was added.

## M5 tracking and ETA

Codex added the owning-customer SSE route, reusable snapshots, Haversine ETA and write-once expected arrival baseline, order-specific Redis invalidations, and subscriber lifecycle management. Integration tests used real PostgreSQL, Redis and HTTP streams in isolated namespaces. Codex documented event coalescing, periodic refresh, terminal location privacy, and the approximation. The existing schema was reused and AI support was outside this milestone.

Final verification applied the existing migration in the isolated M5 test schema and passed 99 tests in seven suites with open-handle detection. Typecheck, build and the Git whitespace check passed. Codex also stabilized the existing M4 outage fixture by holding the test TCP connection without completing the Redis handshake.

### M5 pre-commit integration verification

Codex verified that production and integration tests use the same API router, including the tracking hooks on offer acceptance and order transitions. Successful payment webhooks now publish a tracking invalidation after the payment transaction commits. Codex added regression coverage for commit visibility, replay suppression, publication and lookup failure isolation, freshness flags, terminal registry cleanup and refresh coverage beyond 25 active orders. The documentation now records the indexed active-order lookup on accepted pings. No M7 work or migration was added.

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

Codex prepared the local setup README and reviewed first-commit candidates for credentials. At the project owner's direction, the public assessment copy redacts only the evaluator webhook signing value. Use the original evaluator materials to configure that value through deployment environment variables. The assessment contract is preserved.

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

## M7 support and delays

The project owner authorized M7 and specified the customer and admin contracts. Codex used the official Gemini model and SDK documentation, implemented the classifier and read-only tool dispatcher, and made Gemini select an answer focus while backend code renders operational facts. Codex added real PostgreSQL and Redis tests with an injected fake provider, including round metadata, authorization, strict thresholds and failure cases. The installed Node SDK was pinned to @google/genai 3.12.0. No Gemini key was configured locally and no live Gemini request was made. No migration or deployment was added.

Final M7 verification passed 124 tests across nine suites with open-handle detection and isolated PostgreSQL and Redis data. Typecheck, production build and Git whitespace checks passed. The SDK loaded on Node.js 22.18.0 without making a network request.

### M7 pre-commit verification

Codex checked for a configured Gemini key without printing its value. No nonblank key was present, so account-specific model availability and live Gemini calls could not be verified. Codex added explicit ISO timestamp serialization at the tool boundary, tested all three endpoint questions in no-key fallback mode, and checked late tool calls after timeout.

The first integration run could not reach local PostgreSQL and Redis until Docker Desktop was restarted. A later run exposed a test-only dispatch backlog deadline under slower local execution. Codex increased that fixture wait while preserving the 206-item backlog and its assertions.

### M7 live Gemini verification

With the owner's configured key, Codex verified that the key loads from the ignored local environment file and that Gemini's model listing includes the configured 3.8 Flash model. The live HTTP harness used the normal API router and SDK provider with real PostgreSQL and Redis. It used an ephemeral signing secret because the local JWT_SECRET failed configuration validation. The harness created synthetic fixtures and removed them afterwards.

The original model produced one application timeout and two upstream HTTP 503 UNAVAILABLE responses before any tool ran. Gemini 3.5 Flash-Lite also returned one HTTP 503 on its first pass. On the controlled rerun all three POST /api/support/ask requests returned HTTP 200 with source ai and nonempty tools_used. The location question invoked get_order_tracking. The delay question invoked get_delay_reason. The arrival question invoked get_order_tracking, get_order_status and get_delay_reason. PostgreSQL confirmed a paid, ready and unassigned order with no expected arrival, and the admin response confirmed RIDER_UNAVAILABLE at 90 seconds against a 60-second threshold. All answers agreed with that evidence.

Codex selected gemini-3.5-flash-lite in the ignored local .env. No application code changed, so the automated suite was not rerun. Git confirmed .env is ignored and untracked. No billing changes, simulator runs, commits or pushes were made.

### M7 final local startup check

Codex updated the default to gemini-3.5-flash-lite based on the successful live verification and documented the observed upstream 503 fallback. The first startup attempt found an empty JWT_SECRET. After the owner saved the local value and the Docker services were restored, the built API started using .env without overrides and returned HTTP 200 from both health and readiness. No Gemini requests were repeated.

## G2 simulator

Codex implemented the HTTP-only lifecycle simulator, shared request limiter, seeded movement and optional scoped read-only audit. Codex ran all four workloads on separate loopback PostgreSQL and Redis containers, with a separate database and Redis logical database per scenario. The measured runs delivered 10/10 in 2.671 seconds, 200/200 in 12.983 seconds, 300/300 in 17.462 seconds and 1/1 in 31.895 seconds for the real-expiration case. The late acceptance was rejected and a different rider delivered the order. All final audits passed. No production business logic, migrations or external AI calls were added.

## Render Free readiness review

Codex reviewed the provider documentation, added a distinct production Redis namespace and production bind default, and documented the Render commands, Neon connection split, outage recovery and free-tier limits. All 134 tests passed against isolated PostgreSQL and Valkey 8.1.10. A production-configured localhost process served health, readiness and Swagger, and recovered a lost expiration job and rider location data following a restart of the disposable Valkey instance. No Render deployment, Neon connection, shared HookForge datastore connection or live Gemini request was made.

## Production verification and submission review

The owner reported deploying the service to Render and applying the Neon migration, then rotating the Gemini credential and redeploying. Codex ran the authorized public HTTPS smoke test and completed one synthetic paid order through delivery. Dispatch took 736 ms. SSE showed assignment, location, ETA and terminal closure. The support response executed a tracking tool and used deterministic fallback. After key rotation, Codex ran two targeted support requests with fresh minimal fixtures. One returned source="ai" using get_order_status in 1.211 seconds. The other returned fallback after the same tool.

For submission, Codex reviewed the previous audit findings, inspected tracked files and reachable Git history for credential patterns, and verified public GitHub repository metadata anonymously. Codex updated documentation using the recorded measurements. This review made no production requests, dependency upgrades, application code changes, commits or pushes.

## Order validation mitigation

At the owner's request, Codex added the pre-Zod 50-item limit check for order creation. Regression tests cover bypassing the array parser for oversized input, preserving existing malformed-input errors, and accepting exactly 50 valid items. Codex checked the other public request schemas for the same pattern and documented the remaining dependency advisory.

## Interactive dashboard

At the owner's request, Codex built a React and Vite dashboard served by Express. The browser uses the existing order, rider, SSE and support APIs. An opt-in server route reuses evaluator actor provisioning, and demo payments are restricted to the owning demo customer and go through the signed webhook processing path. Codex verified responsive layouts and a demo delivery in headless Chrome against the locally built application, including SSE location changes and deterministic support fallback. Separate local checks covered cross-session authorization and duplicate payment rejection. No production calls or deployment were made for the dashboard.

The full suite passed 137 tests across 11 suites. Codex updated the new Vite dependency to 7.3.8 after checking the audit results. The frontend toolchain still reports a low-severity esbuild advisory. Express serves built assets in production, and the Vite development server is used locally.

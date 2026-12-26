# Submission review

## Dependency findings

The prior full and production-only npm audits each reported nine affected packages, five high and four moderate. npm counts affected parent packages as well as packages with direct advisories. The lockfile is unchanged.

| Affected package | Severity and dependency path | Exposure and targeted remediation |
| --- | --- | --- |
| zod 3.25.76 | High, direct runtime | The order API now rejects arrays over 50 items before invoking Zod. The installed dependency is still affected. Plan migration to native Zod 4.6.6 or later and verify schemas, error responses and evaluator contracts. [Advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |
| bullmq 5.66.5 | Moderate, direct runtime, affected by dependencies | Review supported BullMQ updates and regression-test queue publication, retries, expiration and recovery. The audit proposed a major upgrade. |
| cron-parser 4.9.0 | Moderate, via BullMQ | The API exposes no user-controlled cron scheduling. A compatible BullMQ release using cron-parser 5.10.1 or later is preferable to forcing a major transitive override. [Advisory](https://github.com/advisories/GHSA-r9w7-75q6-r884) |
| semver 7.7.3 | Moderate, via BullMQ | The API exposes no user-controlled version ranges. Evaluate a narrow same-major override to 7.8.6 or later with queue integration tests. [Advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) |
| uuid 11.1.0 | Moderate, via BullMQ | The API exposes no user-controlled UUID output buffers. Evaluate a narrow same-major override to 11.1.1 or later with queue integration tests. [Advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq) |
| prisma 6.19.0 | High, development CLI also used during deployment | npm includes it in production-only results through the Prisma Client optional peer. The reviewed deployment uses it for migrations. Evaluate a supported patched CLI and matching client together. The audit proposed a major upgrade. |
| @prisma/config 6.19.0 | High, via Prisma CLI | Affected through its dependencies. Validate direct and pooled database configuration and migration startup with any update. |
| deepmerge-ts 7.1.5 | High, via Prisma configuration | No HTTP input reaches the CLI's configuration merger. Its fix crosses a major version boundary at 8. Prefer a supported Prisma upgrade. [Advisory](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) |
| effect 3.18.4 | High, via Prisma configuration | No application route invokes the affected Effect template-literal or RPC functionality. Evaluate 3.22.1 or later in the same major for both findings. Prisma pins the dependency, so test migration and startup before using an override. [First advisory](https://github.com/advisories/GHSA-38f7-945m-qr2g), [second advisory](https://github.com/advisories/GHSA-7589-6fvf-x4pw) |

The installed Zod array parser marks arrays above its maximum invalid and still validates every item. The order route now checks array length before invoking Zod. It preserves the existing HTTP 400 validation envelope and the precedence of malformed JSON and exact monetary errors. The authenticated route still parses JSON and checks raw monetary precision before the guard, with a 100 KB body cap and decompression disabled. Repeated bounded requests can still consume resources, including requests made with customer tokens minted by the evaluator route.

The order item schema was the only Zod array schema found across the public request handlers. This is a targeted application mitigation. The advisory remains applicable to the installed Zod version and would matter if another route added the same validation pattern. Dependency-level remediation still requires a patched version and compatibility testing. This change has not been deployed.

## Credentials and public abuse exposure

- A pattern-based scan of 68 tracked files and all nine locally reachable or reflog-referenced commits found no credential matches or committed secret-bearing environment files. The local environment file is ignored. The committed Compose credentials are loopback development defaults. The public brief redacts the evaluator signing value. The Gemini credential previously visible in IDE context was rotated by the owner. The scan cannot rule out unrecognized secret formats or copies outside the inspected repository.
- Evaluator actor provisioning is unauthenticated while enabled. Its per-request caps still permit repeated creation of accounts and database and Valkey records. Keep the evaluator flag available for assessment and disable it after the evaluation window. Any future aggregate quota or throttling should be validated against the evaluator contract.
- Support requires customer authentication and order ownership before provider use. The tool-round and deadline bounds apply per request, and initial evidence retrieval is outside the AI deadline. There is no dedicated request limiter or per-customer quota. Repeated requests for a customer's own order can consume API and Gemini capacity. Consider an approved per-customer and service-wide budget after assessing evaluator compatibility.

## Assignment checklist

| Requirement | Submission evidence |
| --- | --- |
| M1 roles, JWT, validation and consistent errors | Customer, restaurant, rider and admin roles, route authorization, Zod validation and the shared error handler are implemented. |
| M2 lifecycle and idempotency | `POST /api/orders` with `Idempotency-Key`, `POST /api/orders/:id/status` and `GET /api/orders/:id`. Order JSON includes `id`, `status` and `total`. State transitions and cancellation rules are documented. |
| M3 location ingestion and online proximity | `POST /api/riders/:id/location`, Redis GEO and freshness scores, with a 60-second default offline boundary. |
| M4 async dispatch and acceptance | The queue worker selects nearby online riders. Offers expire after 30 seconds and dispatch can advance to another rider. PostgreSQL locks and capacity checks guard assignment. `POST /api/riders/:id/offers/:offerId/accept` is implemented. |
| Rider offer evaluator contract | `GET /api/riders/:id/offers` returns `{"offers":[{"offer_id","order_id"}]}`. |
| Actor evaluator contract | `POST /api/eval/actors` takes `riders`, `restaurants`, `customers`, `near` with `lat` and `lng`, and `rider_capacity`. It returns `riders` with `id`, `token` and `capacity`; `restaurants` and `customers` each contain `id` and `token`. Enable with `EVAL_ACTORS_ENABLED`. |
| M5 realtime tracking and ETA | Authenticated `GET /api/orders/:id/track` uses SSE. Production smoke testing observed assignment, location, ETA and terminal events. |
| M6 signed, idempotent payments | `POST /api/payments/webhook` accepts `id`, `type` set to `payment.succeeded`, and `data` with `order_id` and `amount`. `X-Signature` is `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Use the privately supplied evaluator signing value. Payment gates restaurant acceptance. |
| M7 grounded AI and ops classification | `POST /api/support/ask` uses owned order evidence and returns server-rendered facts. Ops delay classification uses the same evidence. Production verified tool execution and deterministic fallback. |
| G1 tests and G2 simulator | Dispatch race integration tests and the local simulator are included. README records the verified 200- and 300-order runs. |
| OpenAPI, public deployment and walkthrough | Swagger is served at `/docs/`. The deployment guide records prior public HTTPS verification. Architecture covers lock ordering, late acceptance, recovery and location write scaling. |
| Public GitHub repository created after unlock | Anonymous GitHub metadata confirmed the repository is public and was created on December 25, 2026 at 08:03:55 UTC. The unlock time was unavailable, so ordering could not be verified. |
| AI usage disclosure | The AI usage log records the ChatGPT and Codex collaboration. |
| Optional frontend and bonus | No frontend or bonus features are claimed. |

The retained assessment brief contains no five-day commit-history requirement. The nine commits inspected span December 25 to December 27, 2026 IST, approximately 34 hours and 38 minutes. A separate five-day requirement, if present in submission portal instructions, would be unmet.

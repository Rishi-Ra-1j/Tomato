# Tomato Live

Tomato Live is a backend hiring assessment for order dispatch and live rider tracking. The planned backend uses Node.js, TypeScript, Express, PostgreSQL, Prisma and Redis.

## Current status

The project foundation provides environment validation, database and Redis clients, the initial database migration, structured logging, health and readiness endpoints, and Swagger UI. Authentication, order handling, payments, dispatch, tracking and AI support are pending.

The [public assessment brief](docs/problem-statement.md) redacts the evaluator webhook signing value. Use the original evaluator materials to configure it through the deployment environment when payment support is implemented. The [specification](docs/specification.md) and [architecture](ARCHITECTURE.md) describe the planned behavior.

## Local setup

Prerequisites are Node.js 22 with npm, and Docker with Compose. From PowerShell in the repository root, run the following.

```powershell
Copy-Item .env.example .env
npm ci
docker compose up -d --wait
npm run db:deploy
npm run dev
```

For an existing checkout, keep your local .env and review it against the example. The Compose credentials are for local development only. PostgreSQL binds to localhost port 15432 and Redis binds to localhost port 6379.

## Verification

```powershell
npm run typecheck
npm run build
npm test
npm run db:status
docker compose ps
```

With the app running, check `http://127.0.0.1:3000/health`, `http://127.0.0.1:3000/ready` and `http://127.0.0.1:3000/docs`. To start the production build after compiling, use `npm start`.

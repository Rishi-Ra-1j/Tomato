# Tomato Live development instructions

- Treat [the original assessment brief](docs/problem-statement.md) as the source for evaluator contracts. Preserve its mandatory paths, field names and response structures exactly.
- Use [the specification](docs/specification.md) and [architecture](ARCHITECTURE.md) for project decisions. Distinguish explicit assessment requirements from implementation proposals. Surface unresolved business rules, edge cases and risks for discussion. Obtain the user's decision before finalizing ambiguous business requirements.
- Begin application implementation only after explicit user authorization. The current phase authorizes the foundation and M1, M2 order lifecycle and idempotency, M6 payment webhooks, M3 rider location ingestion and proximity, M4 asynchronous dispatch, M5 live tracking and ETA, M7 customer support and delay classification, and G2 simulation. Later business features require further authorization.
- Work incrementally. Prioritize correctness, concurrency safety, security and simplicity. Keep dispatch outside the READY HTTP request. Follow the documented lock order when modifying dispatch entities.
- Preserve the agreed backend scope. Obtain approval before introducing any bonus feature. Prioritize mandatory paths and dispatch race integration tests before the simulator.
- Keep secrets and credentials out of Git. Configure deployment secrets through the environment. Keep sensitive values out of logs.
- Obtain explicit approval before committing or pushing. The assessment calls for a public GitHub repository created after the brief unlocks.
- Record actual AI-assisted work and engineering decisions in [the AI usage log](docs/ai-usage.md). Report files changed, decisions made, verification performed and relevant limitations after each task.


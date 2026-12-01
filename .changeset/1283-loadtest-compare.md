---
"awcms": patch
---

test(loadtest): `bun run loadtest:compare` diffs two merged load-test runs (Issue #1283). Reads each run's `merged.json` and prints per-metric deltas (rps, worst-generator p50/p90/p95/p99, 5xx rate, dropped ratio) with a better/worse/same verdict inside a 5% noise band; runs with a different scenario, profile, target rate or generator count, or a run that was not accepted, are flagged not directly comparable (exit 1). Tooling only; no application behaviour changes. The production-like baseline still waits for the environment in #1281.

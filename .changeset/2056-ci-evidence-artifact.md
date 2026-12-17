---
"awcms": patch
---

ci: per-commit CI evidence as a JSON artifact (Issue #2056). A new `evidence` job in `.github/workflows/ci.yml` (not a required check, `contents: read`, `if: always()`) runs `scripts/ci-evidence.ts` and uploads `ci-evidence.json` with 90-day retention: exact commit SHA, run id and attempt, Bun version, lockfile and workflow digests, and per-job verdicts (`not_run` is never `verified`). Deterministic, no network, schema-validated, with a `STALE` check for another commit. Nothing is committed to the repository (owner decision 2026-12-16). Refs #2056.

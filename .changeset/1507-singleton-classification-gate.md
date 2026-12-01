---
"awcms": minor
---

feat(runtime): classify module-level singletons that assume one process, with a gate against unclassified new ones (Issue #1507, ADR-0172 Decision 4).

- New `src/lib/server/process-singleton-registry.ts`: 89 process-wide mutable singletons (44 collections, 45 `let`s; the audit's "33 Maps" was a narrower grep) each classified `pure_or_derived`, `bounded_staleness` or `needs_coordination` with a reason in en and id. Four rows need coordination and name their follow-up (rate-limit buckets, burned challenge tokens, two per-process fallback secrets); the ABAC policy cache is `bounded_staleness` since #1487 (exact per-request version check).
- New gate `bun run runtime:singletons:check`, in the `check` chain: two-way (an unclassified singleton fails, and so does a stale row). Docs `docs/awcms/process-singletons(.id).md`. No runtime behaviour change.

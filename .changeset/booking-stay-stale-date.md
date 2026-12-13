---
"awcms": patch
---

test(booking): the BLOCKED-availability stay test picks its nights relative to today

`tests/integration/booking-stay.integration.test.ts` hard-coded `2026-12-10`
through `2026-12-12` for the one test that needs nights inside the default
one-year availability horizon. Those nights became the past on 2026-12-11, so
`answerAvailability` answered `STAY_DATES_INVALID` instead of `BLOCKED` and
integration shard 1 went red on `main` and on every open pull request. The test
now derives both nights from `Date.now()`, 30 and 32 days ahead, which satisfies
both constraints on any day it runs.

No production code changes. The file's other nights stay in a fixed 2031, because
the DST assertions name real 2031 dates; a comment now records that this expires.

The same shard also timed out on the `security:readiness` test that disables and
drops each risk-acknowledgement trigger. It runs eight full readiness passes, and
each pass grows with every pinned set the repo adds; it measured 3.8 s against a
local database, which left no headroom under Bun's 5 s default. It now declares
30 s, so the next pinned family does not fail it again.

---
"awcms": patch
---

test(harness): the reset between integration tests costs what a test left behind, not what the schema holds (#2227). It empties only the tables that hold rows, rebuilds their indexes that have grown, and clears the planner statistics, also the column statistics that `TRUNCATE` leaves. The migrations run once per test process, and every test file gets a copy of the migrated database, with autovacuum off for its tables (`bench:booking` turns it on again). Tests only; no runtime, API or schema change.

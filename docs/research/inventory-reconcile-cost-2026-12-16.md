🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](inventory-reconcile-cost-2026-12-16.id.md)

# Inventory balance reconciliation cost — measurement and options for #2098

## Metadata

- Version: v1.0.0
- Last updated: 2026-12-16
- Changeset: initial research note for #2098 (docs and a research script only; no behavior change, no changeset needed).
- Status: research measurement. Not an ADR. No option is chosen here; the owner decision comes after this note (see §7).
- Evidence snapshot: `main` at `1a3b5e2d` (2026-12-16), PostgreSQL 18.7 in a throwaway container (default `work_mem` 4 MB, `shared_buffers` 128 MB, 2 CPUs), real `sql/169_awcms_inventory_schema.sql`, runtime role `awcms_app` under `FORCE ROW LEVEL SECURITY`.
- Tracks: [#2098](https://github.com/ahliweb/awcms/issues/2098), a follow-up of #1989 / PR #2097 (date-range limit for procurement reconciliation). Procurement context: [procurement.md](../awcms/procurement.md) §7.

## 1. Question

`GET /api/v1/inventory/balances/reconciliation` proves `balances.on_hand == SUM(movements.quantity_delta)` per key. A date window cannot prove that, so the #1989 decision (default 31 days, maximum 92) does not apply, and the cost grows with the age of the tenant. How much does it cost, why, and which bounded alternatives keep the ability to prove a balance?

## 2. What `reconcileBalances` does per call

`src/modules/inventory/application/inventory-balance-directory.ts`, three statements in one tenant transaction (route: `workClass: "reporting"`, so the default `DATABASE_STATEMENT_TIMEOUT_MS` of 15 s applies):

1. `findDrift`: a CTE `ledger` that does `SUM(quantity_delta)` and `count(*)` over EVERY row of `awcms_inventory_movements` for the tenant (or one location when `?locationId=` is given), grouped by `(location_id, item_type, item_ref)`; a CTE `stored` that reads every balance row; a `FULL OUTER JOIN` on the key; a `WHERE` that keeps only disagreements; `ORDER BY 1,2,3 LIMIT 501`. The `LIMIT` bounds the OUTPUT, not the work: the aggregate over the whole ledger must finish before the first drift row can be emitted.
2. A distinct-key count (`UNION` of the movement keys and the balance keys) for `checkedKeys`. A second pass over the ledger index.
3. The `negativeUnderForbid` count over balances joined to locations. Reads balances only, so it scales with keys, not with ledger rows.

`rebuildBalances` calls `findDrift` first (same cost), then takes one `FOR UPDATE` per drifted key and re-sums that key only, bounded by `RECONCILE_KEY_LIMIT = 500`. Its repair step is already per-key and cheap; the scan cost is in the detection.

Schema facts that matter: the ledger is append-only (trigger plus `REVOKE`), the balance row is the per-key lock that posters take before inserting a movement, `balance_after` stores the running balance on each movement, and `balances.last_movement_id` / `movement_count` are maintained in the same transaction. Index `awcms_inventory_movements_item_idx (tenant_id, location_id, item_type, item_ref, created_at DESC, id DESC) INCLUDE (quantity_delta)` was added so the aggregate can be an index-only scan.

## 3. Method

A throwaway harness (a shell script plus a Bun script, kept out of the repository because it seeds tables directly and so is not repository tooling; this section describes it fully enough to rebuild) started one `postgres:18.7` container (digest pinned as in CI), applies the real `sql/169` (stubbing only `awcms_tenants`, `awcms_tenant_users`, `awcms_offices`), seeds N movements for one tenant over `5 locations x K keys` (about 10 rows per key at every size; every third movement is a `sale`), seeds a second tenant with N/10 rows to prove RLS keeps it out, injects 3 drifted balances so the drift path returns rows, runs `VACUUM (ANALYZE)`, then calls the REAL `reconcileBalances` three times as `awcms_app` (the table lists the three runs; the first is the coldest), and prints `EXPLAIN (ANALYZE, BUFFERS)` for each statement and each alternative. The `findDrift` and key-count SQL in the script are copies of the module's text. Each size is one command of at most about 51 s; the 1,000,000-row run was stopped by the 60 s local limit and is extrapolated, not measured. The seed takes most of the time, so the limit constrains the fixture, not the query.

Caveats: one machine, default PostgreSQL settings, warm cache after the first run (the EXPLAIN of the 500k run shows `read=16670` blocks, so it was partly cold), no concurrent load. These are shapes and orders of magnitude, not production numbers.

## 4. Results

Wall time in ms, three consecutive runs, tenant-scoped, drift = 3 keys.

| Ledger rows / keys | Fixture heap | `reconcileBalances`, all locations | Same, 1 of 5 locations | Alt: balance_after witness | Alt: last 31 days only (4% of rows) |
| ------------------ | -----------: | ---------------------------------: | ---------------------: | -------------------------: | ----------------------------------: |
| 10,000 / 1,000     |       3.4 MB |                   24.5 / 9.7 / 9.2 |        3.5 / 3.2 / 4.4 |            2.6 / 2.7 / 2.5 |                     1.7 / 1.5 / 2.1 |
| 100,000 / 10,000   |        34 MB |                 70.3 / 58.5 / 58.8 |     12.4 / 13.0 / 18.7 |         15.4 / 15.0 / 15.2 |                     4.9 / 4.9 / 4.5 |
| 500,000 / 50,000   |       171 MB |             1041.8 / 823.0 / 801.6 |  139.5 / 130.7 / 129.9 |        64.4 / 98.1 / 103.6 |                  46.7 / 21.1 / 21.8 |
| 1,000,000          |            - |              not measured (see §3) |                      - |                          - |                                   - |

Reading: the full reconciliation grows faster than linearly (about 0.9 µs per ledger row at 10k, 0.6 at 100k, 1.6 at 500k) because at 500k the aggregate no longer fits `work_mem` and spills. Extrapolating at roughly 1.6-2 µs per row gives about 1.6-2 s at 1M and about 16-20 s at 10M ledger rows for one tenant. The default 15 s `statement_timeout` is therefore reached somewhere around 5-9 million ledger rows in a single tenant on this hardware class; the real figure depends on production `work_mem`, storage, and cache state and must be re-measured there. Scoping to one location in this fixture divides the cost by about the number of locations (5x here).

## 5. Plans: where the time goes

EXPLAIN (ANALYZE, BUFFERS), 500,000 rows / 50,000 keys, whole tenant:

- `findDrift` (639 ms): `Parallel Seq Scan on awcms_inventory_movements` (16,668 blocks read), `Sort` spilling to disk (`external merge`, about 7 MB per worker, temp read/written 2.7k blocks), `Partial/Finalize GroupAggregate`, then a `Hash Full Join` against a `Seq Scan` of 50,000 balance rows. It does NOT use `awcms_inventory_movements_item_idx`.
- Distinct-key count (160 ms): `Index Only Scan using awcms_inventory_movements_item_idx` with `Heap Fetches: 0` (about 18k blocks) plus an index-only scan of the balance primary key. This is the only statement that uses the covering index at this size.
- Same `findDrift` scoped to one location (29 ms): `Index Only Scan` on `awcms_inventory_movements_item_idx`, `Heap Fetches: 0`, `GroupAggregate` in index order, no sort and no spill (5,166 shared hits).
- At 10,000 rows both full-scope statements are plain `Seq Scan`s; at 100,000 the aggregate is still a seq scan on the whole ledger.

Why: the aggregate groups by `(location_id, item_type, item_ref)` for the whole tenant, which is the index order, but with 50,000 groups the planner prices a hash aggregate over `work_mem` and picks seq scan plus sort. When the location is pinned, the index order is the cheap path. The comment in `sql/169` that the index "keeps reconciliation from reading the heap of the whole ledger" holds for the scoped case and the key count, not for the whole-tenant `findDrift` at the sizes measured. Whether a different planner setting would flip it was not measured (see §8); an index change alone cannot remove the linear term in any case, because every ledger row contributes to some sum.

RLS adds only a one-time filter (`current_setting('app.current_tenant_id')`) next to the explicit `tenant_id` predicate. On the seq scan the second tenant's rows (about 9% of the table) are read and discarded (`Rows Removed by Filter`); an index-only scan never touches them.

## 6. Options

Common baseline for correctness: today `findDrift` reads `balances` and `movements` in ONE statement, so one snapshot, and a poster commits its balance update and its movement atomically; therefore no false drift can appear from a posting in flight. Every option below must keep that property or take the per-key row lock like `rebuildBalances`.

### (a) Checkpoint snapshot plus ledger delta since the checkpoint

Store, per key, a verified `(on_hand, movement_count)` at a watermark; later checks re-sum only movements after the watermark: `checkpoint + delta == balance`. Measured delta cost for the last 31 days is the right-hand column of §4: 21.8 ms at 500k versus 823 ms, bounded by the number of movements since the checkpoint rather than by tenant age.

- Correctness trap: the watermark cannot be `created_at` or `occurred_at`. `created_at` defaults to `now()`, which is the transaction START time; a transaction that started earlier but committed (and locked the balance row) later gets a smaller `created_at` than an already-checkpointed row and would be skipped, hiding drift. `occurred_at` is business time and can be backdated. A safe watermark is per key and assigned under the balance-row lock, for example the balance row's `movement_count` copied onto the movement (a gapless per-key sequence, because posters hold the row lock), checkpointing `(key, last_seq, on_hand)`. That is a new column on an append-only table, with a backfill that has to bypass the immutability trigger as an owner-run migration: ADR territory.
- The checkpoint is itself derived data. A wrong checkpoint hides drift below it forever, so a periodic full verification (for example weekly, off-peak) is still needed to prove the ledger from zero and to mint new checkpoints; the daily proof then costs the delta.
- Posted-immutable ledger: this fits well, because rows below a checkpoint never change. Lifecycle purge or archive of old movements (the `data_lifecycle` count functions already touch this table) would change what "the whole ledger" means; a checkpoint would make a purge safe only if the checkpoint, not the purged rows, becomes the opening of the sum. This interaction needs the owner's rule.
- Costs: new RLS-forced table, migration, writer under the key lock, backfill, new audit/idempotency surface. Largest build.

### (b) Scope per location or per item

Measured: 5x cheaper for one of five locations at every size, and the plan flips to a clean index-only `GroupAggregate` (29 ms at 500k). `findDrift` already accepts `locationId`; per-item is the same shape via `item_type`/`item_ref` (the index leads with them after location, so item-only is a skip scan, not a seek, and needs checking).

- Trade-off: it bounds the cost per call by the size of the slice, not by tenant age; a single large location still grows linearly. "Prove the whole tenant" becomes a loop of calls, each in its own snapshot, which is fine because each slice is internally consistent and balances are per key (no cross-key invariant in `findDrift`).
- Cheapest to adopt: no schema change, and `rebuildBalances` already takes the same parameter. Needs a documented rule on whether an unscoped call is still allowed, and an upper bound or cursor so a caller cannot ask for all slices in one request.

### (c) Scheduled job that stores the result

Run the full (or sliced, resumable) check as a maintenance-class job and store the verdict (`checked_at`, drift keys, counts); the GET returns the latest stored result.

- Moves the cost off the request path and out of the 15 s API timeout (a maintenance statement timeout and a cursor over slices apply instead). It does not reduce the total work, so it still grows linearly; it only changes who waits.
- The stored answer is "as of the last run", not "now". For an audit proof that is acceptable if the response says so; for a fresh check after an incident a manual trigger is needed.
- Costs: result table with RLS, work-class registry entry and schedule, audit and idempotency on the trigger, retention of results. Medium build; composes well with (a) and (b).

### (d) Index-only changes

The existing covering index already makes the scoped plan index-only. Whole-tenant, the planner chose a seq scan plus spilling sort; a different index cannot fix a linear scan, and the remaining levers are query-shaping (for example forcing the per-key index order) or planner/memory settings, whose effect was not measured (§8). Expect at most a constant factor (the scoped plan is about 5x cheaper per row than the full plan at 500k), not a bound. Not recommended as the answer on its own.

### (e) Witness check from `balance_after` / `last_movement_id` (found while measuring, not in the issue)

Compare each balance to `balance_after` of the movement `last_movement_id` points at: O(keys) in principle. Measured as written, 15 ms at 100k and 64-104 ms at 500k, versus 823 ms. It is NOT yet O(keys): at 500k the planner used a `Parallel Seq Scan` of the ledger for the join, so the query would need shaping (a per-key primary-key lookup).

- It is a witness, not a proof: it trusts `balance_after`, so a corrupted historical row or a wrong `last_movement_id` (for example when `created_at` order differs from lock order) goes unnoticed, and it cannot check `movement_count` or a key with movements and no balance row without a ledger pass. It is a fast screen that triggers the full check, not a replacement for it.

## 7. Recommendation (for the owner decision)

1. Do (b) first, as the immediate bound: require or default to a location scope, with a documented slice loop for whole-tenant proof. No schema change, 5x here and larger with more locations, and it restores a plan that is index-only and spill-free.
2. Add (c) so the whole-tenant proof runs off the request path, sliced and resumable, storing the verdict. This is what actually removes the user-facing latency and the 15 s timeout risk at large tenants.
3. Treat (a) as the real bound on cost, but only after an ADR on the per-key sequence column and the lifecycle-purge rule; do not start it as a quick fix, because the obvious watermark (`created_at`) is wrong.
4. Treat (e) as an optional cheap screen once shaped; keep the full ledger sum as the only thing that is called a proof.
5. Do not ship (d) alone.

Owner decisions needed: (i) whether an unscoped call stays allowed and with what ceiling; (ii) how stale a stored verdict may be; (iii) whether the immutable ledger may gain a per-key sequence column and who runs the backfill; (iv) what lifecycle purge means for "sum of the whole ledger".

## 8. What this note did not settle

- Production `work_mem`, storage, and concurrent load. Re-run the script on the target hardware class.
- 1,000,000 rows and above: extrapolated, not measured (the local 60 s limit stopped the run). A CI-server run can cover it.
- Whether `SET LOCAL work_mem` or discouraging the seq scan makes the whole-tenant plan index-only and how much that saves; a variant run was prepared but the local wrapper refused to start another run after the 1M run timed out, so it was left out rather than shipped unmeasured.
- The witness query shaped as a per-key PK lookup.
- Rows per key much larger than 10 (long-lived hot items): cost is per ledger row, so expect the same per-row figures with fewer groups, which may make a hash aggregate fit `work_mem` and change the plan. Not measured.
- Period locks: the inventory schema has no period or close concept (checked in `sql/169`), so none interacts today; if a period close is added, it is a natural checkpoint boundary for (a).

## Changelog

- v1.0.0 (2026-12-16): first version.

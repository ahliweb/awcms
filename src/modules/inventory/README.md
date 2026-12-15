🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# `inventory`

A generic, auditable multi-location **stock ledger** (Issue #887,
[ADR-0126](../../../docs/adr/0126-generic-multi-location-stock-ledger-module-admission.md)).

The inventory AUTHORITY for any domain module — commerce, POS, storefront —
that today keeps its own stock counter on a product row. The full design pack
(PRD-lite, ERD, data dictionary, permissions/RLS matrix, consumer adapter
contract, migration path, rollback) is
[`docs/awcms/inventory-ledger.md`](../../../docs/awcms/inventory-ledger.md);
this file is the map of the code.

## The one rule

`awcms_inventory_movements` is the truth and is **append-only**.
`awcms_inventory_balances` is a read model that is always the sum of it. Nothing
writes `on_hand` except `application/inventory-ledger.ts`'s `postLegs`, in the
same transaction as the movement that changes it. **A client can never assert a
balance**: there is no endpoint that accepts one, every request body is
validated strictly, and a body naming `onHand`/`balanceAfter` is a `400`.

## Layout

| Path                                                  | What it is                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `module.ts`                                           | Descriptor: 12 permissions, 2 events, the `inventory.low_stock` projection, `dataLifecycle` + `subjectData` for every table        |
| `domain/inventory-types.ts`                           | Movement types, the sign each owns, policies — pure                                                                                |
| `domain/inventory-quantity.ts`                        | Exact decimal parsing/formatting on `BigInt` millionths — no float anywhere                                                        |
| `domain/inventory-validation.ts`                      | Strict request validators, the replay fingerprint, the credential-shape guard on opaque ids                                        |
| `domain/inventory-permissions.ts`                     | `INVENTORY_GUARDS` — literal guard objects (the enforcement-coverage gate recognises them only as literals)                        |
| `domain/inventory-events.ts`                          | Event type/version constants                                                                                                       |
| `application/inventory-ledger.ts`                     | **The posting core.** Idempotent source identity, row locks in fixed order, guarded UPDATE, transfers, reversal, low-stock signals |
| `application/inventory-location-directory.ts`         | Locations and the negative-stock policy                                                                                            |
| `application/inventory-balance-directory.ts`          | Balance reads, thresholds, reconciliation (per-location slices), rebuild                                                           |
| `application/inventory-reconcile-job.ts`              | The sliced, resumable job body behind `inventory:balances:reconcile`; calls the two `sql/950` functions, never the ledger          |
| `application/inventory-reconciliation-verdicts.ts`    | Reads the stored verdicts with their age; `never_verified` is not `consistent`                                                     |
| `application/inventory-movement-directory.ts`         | Keyset-paginated ledger reads                                                                                                      |
| `application/inventory-route-support.ts`              | Body/idempotency plumbing and the refusal -> HTTP mapping the 14 route files share                                                 |
| `application/inventory-ledger-port-adapter.ts`        | Concrete `InventoryLedgerPort` for in-process consumers                                                                            |
| `../_shared/ports/inventory-ledger-port.ts`           | The consumer adapter contract — what a consumer depends on, never this module's internals                                          |
| `../../pages/api/v1/inventory/**`                     | 14 thin route files; every one is a `defineTenantRoute` and authorizes through the ADR-0063 chokepoint                             |
| `sql/169_awcms_inventory_schema.sql`                  | Five tables, FORCE RLS, composite FKs, the immutability trigger, the deferred balanced-transfer constraint trigger                 |
| `sql/170_awcms_inventory_permissions.sql`             | The permission catalog seed (grants nothing to any role)                                                                           |
| `sql/950_awcms_inventory_reconciliation_verdicts.sql` | The verdict table and the two narrow `SECURITY DEFINER` functions of the scheduled reconciliation (Issue #2098)                    |
| `../../../scripts/inventory-balances-reconcile.ts`    | `bun run inventory:balances:reconcile` — thin worker entrypoint on the shared job runner                                           |

## Invariants and where each is enforced

| Invariant                                    | Enforced by                                                                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Movements are append-only                    | Row trigger (`55000`) **and** `REVOKE UPDATE, DELETE, TRUNCATE FROM awcms_app`                                                    |
| No reference crosses tenants or locations    | FORCE RLS **and** composite `(tenant_id, id)` foreign keys on every reference                                                     |
| A transfer is a balanced pair                | `postLegs` validates both legs before writing **and** a deferred constraint trigger refuses to COMMIT anything else               |
| The type owns the sign                       | `CHECK` on `quantity_delta` per `movement_type`                                                                                   |
| Stock cannot silently go negative            | Locked row + guarded `UPDATE … WHERE on_hand + delta >= 0` + the location/tenant policy                                           |
| Two attempts on the last unit: one wins      | The row lock; proved with 12 concurrent sales of one unit                                                                         |
| Replay returns the original                  | Unique `(tenant, source_type, source_id, source_line, operation)` + an advisory lock serialising the identity                     |
| `balance == SUM(movements)`                  | `GET …/balances/reconciliation` proves it; `POST …/balances/rebuild` repairs it from the ledger                                   |
| A stored verdict says how old it is          | `checked_at` on the verdict row, `ageSeconds` on the database clock in the read model; a location with no row is `never_verified` |
| One opening per key; a reversal at most once | Partial unique indexes                                                                                                            |

## Status: `active`

Registered `experimental` while it was API-only (like `push_delivery`,
ADR-0074), because ADR-0021 criterion 1 holds every `active` module to having
an admin screen. `/admin/inventory` (Issue #894) is that screen — balances with
low-stock signals, the movement history, adjustments with reversal (reason
panel), transfers, locations, the negative-stock policy and thresholds, and a
read-only reconciliation — and landed with its `navigation` entry, so the module
is `active`. The screen never asserts a balance: every change on it is a
movement.

## Reconciliation: per-location slices and the stored verdict (Issue #2098)

Proving `balance == SUM(movements)` costs a read of the ledger, so it grows with
the age of the tenant; run as one statement over a whole tenant it is the first
thing to reach the 15 s statement timeout at millions of ledger rows. The
measurement is in the research note `inventory-reconcile-cost-2026-12-16` (PR
#2136, under `docs/research/` once merged); the owner decision of 16 December 2026 is two parts, both here, and
**no schema change to the ledger**:

1. **Scope per location.** `reconcileBalances(tx, tenant, locationId)` proves one
   location with one bounded statement; its cost is the size of that location, and
   the planner can run it as an index-only `GroupAggregate` on
   `awcms_inventory_movements_item_idx` (measured at 500,000 ledger rows; a small
   location is as cheap as a seq scan). The location is pinned by equality,
   never `$1 IS NULL OR location_id = $1` (a unit test guards it), because the
   `OR` form is what keeps a parameterized plan off the covering index.
   **An unscoped call stays allowed** and returns what it always did, now as a
   walk over the tenant's locations in key order, one bounded statement each, with
   the same 500-key cap shared across slices (keys and policy counts stay
   whole-scope). Its ceiling is stated, not hidden: each statement is bounded by
   `DATABASE_STATEMENT_TIMEOUT_MS` and by the size of ONE location, and the
   number of statements by the number of stock locations a tenant names. A single
   location whose own ledger exceeds the timeout still cannot be proven by a
   request. `rebuildBalances` detects drift the same way.
2. **A scheduled, sliced job that stores the verdict.**
   `bun run inventory:balances:reconcile` (daily, off-peak) proves one location
   at a time for every active tenant and overwrites one row per `(tenant,
location)` of `awcms_inventory_reconciliation_verdicts`. The **cursor is the
   staleness of the stored verdicts**: each step takes the location verified
   longest ago (never-verified first) that this run has not attempted, so a run
   cut short resumes where the data says, and a failing location (reported as a
   failed slice, error class only) cannot starve the others. Per-tenant failure
   isolation, `--dry-run` (proves, stores nothing), JSON telemetry and the
   statement timeout come from the shared job runner. The job is declared
   **active**, not "review-before-first-run": its first tick does what every
   tick does (read the ledger, overwrite derived rows); nothing is published,
   deleted or repaired. Drift is a **finding, not a failure**: it is stored and
   counted, the run is still a success, and the repair is the audited
   `POST …/balances/rebuild`.

The worker holds **no privilege on the ledger or on the verdict table** (the
payroll boundary of #978/#1014 stands). Both steps go through two narrow
`SECURITY DEFINER` functions owned by the memberless role
`awcms_inventory_reconciler` (column-scoped `SELECT`, `EXECUTE` for `awcms_worker`
alone), which compute every stored figure from the ledger themselves: a caller
cannot forge a verdict. The proof function RETURNS only counts, a flag and
clocks, never an item reference or a quantity, so even a dry run gives the
worker nothing of the ledger beyond counts; the drift examples live in the
stored row. The tenant argument must equal the session context, but that
guards against a caller bug, **not a tenant boundary**: the worker sets the
context itself (as in `sql/200`); what bounds a compromised worker is what the
functions can do. A newer verdict is never overwritten by an older one.
`awcms_app` can only `SELECT` the table.

`GET /api/v1/inventory/balances/reconciliation/verdicts` (same permission as the
live reconciliation) returns every location with its stored verdict, stalest
first: `checkedAt`, `ageSeconds` on the database clock, counts, and at most 25
drift examples. A stale verdict is **shown with its age, never hidden**, there is
no threshold that turns it into "unknown", and a location the job has not reached
is `never_verified`, never `consistent`. There is no admin-screen panel for it
yet.

Out of scope, by decision: a checkpoint-plus-delta scheme or a per-key sequence
column on the append-only ledger (needs its own ADR, including what lifecycle
purge means for "the sum of the whole ledger").

## What is NOT here

A screen for `inventory.movements.create` (a consumer action; `balances.rebuild`
has a guarded screen action since Issue #901); reservations/holds; unit conversion;
costing/valuation; multi-line atomic posting; archive-then-purge and
partitioning (nothing purges the ledger, and the descriptors say so —
ADR-0126 §7).

## Tests

- `tests/inventory-validation.test.ts` — validators, quantity arithmetic, the
  "no client-asserted balance" rule, module descriptor shape (no DB).
- `tests/integration/inventory-ledger.integration.test.ts` — the posting core
  against real PostgreSQL as `awcms_app` with FORCE RLS: concurrency on the last
  unit, transfer atomicity and replay, adjustment + reversal, append-only from
  both the runtime role and the table owner, cross-tenant isolation,
  reconciliation/rebuild, low-stock signals + projection, events/outbox, the
  consumer port, query plans and a load run.
- `tests/integration/inventory-api.integration.test.ts` — the real route
  handlers: default-deny, `Idempotency-Key`, refusals, audit.
- `tests/integration/inventory-reconcile-job.integration.test.ts` — the sliced
  reconciliation and the job against real PostgreSQL: the unscoped report equals
  its slices, the shared 500-key cap, verdicts stored per location as
  `awcms_worker` (which holds no table privilege), the staleness cursor,
  failure isolation, `--dry-run`, the definer functions refusing another tenant,
  and the stored verdicts read back with their age.
- `tests/inventory-reconcile-job.test.ts` — what the migration grants and
  refuses, the job's registry wiring, the planner-critical per-location
  statement (no DB).

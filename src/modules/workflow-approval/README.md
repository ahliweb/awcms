🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Workflow Approval

Implementation of Issue 11.1 (`docs/awcms/06_github_issues_detail.md` §Issue 11.1), evolved by **Issue #747** (epic `platform-evolution` #738, Wave 2) into a managed, versioned, graph-based enterprise workflow minimum — while keeping the base's original guardrail: no domain-specific business terms/actions (base ships no POS cancel/Coretax export/warehouse transfer), no external BPMN engine, and no runtime code execution in conditions/actions (doc 21 §3 decision tree, node Q5).

## What changed from Issue 11.1

| Issue 11.1 (linear)                                | Issue #747 (managed, graph-based)                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| One `status: active/inactive` per definition       | `version` + `lifecycle_status: draft/active/retired`, full version history, immutable published/retired rows  |
| `steps` (ordered jsonb list)                       | `graph` (nodes/transitions — approval/condition/parallel/join/notify/end)                                     |
| No public create-definition endpoint               | `POST/PUT/DELETE /workflows/definitions`, `.../publish`, `.../retire`, `.../new-version`, `.../validate`      |
| `current_step_order` (single int)                  | `awcms_workflow_tasks` rows (one per activated node) — supports multiple concurrently-active nodes            |
| One implicit assignee (whoever calls the decision) | `awcms_workflow_task_assignments` — explicit assignees, quorum/any/all, delegation-resolved deciders          |
| No delegation                                      | `awcms_workflow_delegations` — effective-dated, scoped, reason, audited, revocable                            |
| No escalation/timeout                              | Per-node `escalation` config + `bun run workflow:escalations:dispatch`, idempotent via optimistic concurrency |
| No administrative recovery                         | Reassign / cancel / force-approve / force-reject, permission-gated + `Idempotency-Key` + audit                |
| `GET /workflows/tasks` (offset-free, no filters)   | Keyset-paginated, filterable (workflow key/resource type/status/overdue), safe search, action-history view    |

## Schema (migration `012` + `060`)

Same 4 core tables (`awcms_workflow_definitions`/`_instances`/`_tasks`/`_decisions`), evolved in place (migration `060`), plus 3 new tables:

- `awcms_workflow_task_assignments` — eligible deciders per task (quorum/any/all counting, delegation resolution, reassignment history — never deleted, only `reassigned`).
- `awcms_workflow_delegations` — effective-dated substitute assignments.
- `awcms_workflow_join_arrivals` — fan-in bookkeeping for `parallel`/`join` nodes (append-only, idempotent by unique constraint).

`awcms_idempotency_keys` (from migration `012`) is reused unchanged for every new high-risk action here.

## Graph model (`domain/workflow-graph.ts`)

A small, closed set of node types — never a scripting/expression engine:

- **`approval`** — one or more `assigneeTenantUserIds`; `quorumRule` (`all`/`any`/`quorum` with `quorumThreshold`) decides when the node completes. A single `reject` always completes the node as rejected, regardless of rule (a deliberate, documented conservative default — see `domain/workflow-quorum.ts`). Optional `escalation` config (`timeoutMinutes`, `escalateToTenantUserId`, `maxEscalations`).
- **`condition`** — EITHER a bounded comparison (`factKey`/`operator`/`value`, operators `eq|neq|gt|gte|lt|lte|in`) over a fact declared in the definition's `factsSchema`, OR a reference to a statically-registered `WorkflowConditionResolver` (`resolverName` — see below). Never both, never neither.
- **`parallel`**/**`join`** — fan-out into 2+ concurrent branches, fan back in once every branch has arrived at the join (`awcms_workflow_join_arrivals`). Nested parallel/join is **not supported** in this issue (see §Deferred).
- **`notify`** — fires a notification via the `WorkflowNotificationPort` capability port (ADR-0011; adapter in `email`, wraps `enqueueAnnouncement` unchanged) and advances immediately; never blocks.
- **`end`** — terminal; sets the instance's outcome.

`validateWorkflowGraph` structurally validates every node reference, quorum threshold bound, parallel/join branch-set matching, and rejects cycles (DFS) — run on every definition write and again at publish (defense in depth).

## Module-contributed condition resolvers/actions (`_shared/ports/workflow-condition-port.ts`, `infrastructure/condition-action-registry.ts`)

A static, reviewed-source-code registry — mirrors `domain-event-runtime`'s `DOMAIN_EVENT_CONSUMERS` exactly. Ships one self-contained reference resolver (`workflow_approval.reference.always_true`) and one reference action handler (`workflow_approval.reference.noop`), proving the mechanism end-to-end without inventing real business logic in this foundation-adjacent issue (matches the accepted "foundation issue ships zero real business integrations" precedent, #643/#742). **Deferred**: an `action` node type that would invoke a registered `WorkflowActionHandler` mid-graph does not exist yet in this issue's node schema — the handler registry exists and is tested, but nothing calls it yet; a follow-up issue wires a real node type to it once a real consumer needs one.

## Version pinning

`awcms_workflow_instances.workflow_definition_id` (FK, immutable once published) + denormalized `workflow_definition_version` pin every instance to the EXACT definition row active when `startWorkflowInstance` ran. Because published/active/retired rows are never edited in place (`application/workflow-definition-directory.ts` enforces `draft`-only editing), every later read/advance of that instance re-fetches the identical graph regardless of newer versions published afterward.

## Concurrency & quorum integrity

**Task-decision serialisation (Issue #140)** — `fetchTaskWithInstanceForDecision` reads the task row `FOR UPDATE OF t`, so all concurrent decisions on one task are serialised and quorum is never evaluated on a snapshot that cannot see a sibling's in-flight decision. The loser of the race blocks on the fetch and then re-reads the winner's committed row, which is what makes the route's existing `task.status !== 'pending'` check a correct 409 gate. Chosen over `pg_advisory_xact_lock` because the lock sits on the very row whose status is the invariant, and because it also interlocks with the other writers of that row (cancel/reassign/force-decision/escalation), which an advisory lock would not. `OF t` is deliberate — a bare `FOR UPDATE` would also lock the joined definition row and serialise every instance sharing that definition.

**One live seat per person per task (GHSA-9qwq-cmr5-6wfc)** — migration `018`'s partial unique index on `(workflow_task_id, tenant_user_id) WHERE status IN ('pending','decided')` is the durable invariant; both assignment INSERT paths (`createApprovalTask`, escalation) are `ON CONFLICT DO NOTHING`, and quorum counts `COUNT(DISTINCT tenant_user_id)` (people), never `COUNT(*)` (rows). Without these, a user who was both an assignee and the node's escalation target held two seats and could satisfy a 2-person quorum alone. Reassigning a task to someone who already decided it is therefore refused (`WorkflowRecoveryError`) rather than granting a second vote. `reassigned`/`skipped` rows sit outside the index predicate, so the append-only history is unaffected.

**Terminal-status guard (Issue #152)** — the `end`-node UPDATE is conditioned on `AND status = 'pending'` (same guard `cancelWorkflowInstance` uses) and rolls back if it matches nothing, so an in-flight decision can never resurrect a cancelled instance.

Covered by `tests/workflow-approval-concurrency.test.ts`, which drives real overlapping transactions against a real PostgreSQL (opt-in via `WORKFLOW_TEST_DATABASE_URL`; skipped otherwise).

## Immutability (Issue #999, `sql/252`, ADR-0144)

`awcms_workflow_decisions` is append-only, a terminal `awcms_workflow_instances` row is final, and a final `awcms_workflow_tasks` row is final, enforced twice where a privilege exists. **Privilege:** `awcms_app` holds only `SELECT, INSERT` on decisions and `SELECT, INSERT, UPDATE` on instances (no `DELETE`/`TRUNCATE`); the narrowed verbs are declared in `scripts/security-readiness.ts`. `On decisions and instances `TRUNCATE`is stopped by that`REVOKE`only, not by a trigger (the test harness and operator tooling truncate as a privileged role); tasks, seats and join arrivals have the`REVOKE`plus a`DELETE`/`TRUNCATE`trigger that exempts only the table owner and superusers (Issue #1032, below). **Trigger:** decisions refuse any`UPDATE`/`DELETE`; instances refuse `DELETE`, refuse every `UPDATE`once`approved`/`rejected`/`cancelled`, freeze identity, requester, resource, pinned version and facts, and allow the cancel stamps only together with `status = 'cancelled'`; tasks freeze their instance, node and quorum and refuse any `UPDATE`once`completed`/`skipped`/`cancelled`(the separation-of-duties lookup reaches decisions through`workflow_instance_id`, so a re-pointable task would hide a self-approval). The legal engine moves are unchanged. Test fixtures and tenant purges that must bypass the triggers use a superuser `SET LOCAL session_replication_role = replica`.

## Engine binding (Issue #1032, `sql/301`, ADR-0144 amended)

The database now refuses a forged decision and a forged verdict, not only a rewrite, but it binds ROWS TO EACH OTHER, not a row to a person. **Read `decided_by` / `on_behalf_of` as "consistent with a pending seat and an active delegation", not as proof of who acted.** Separation-of-duties consumers that need identity must also rely on the session-bound actor of the route's audit event.

Enforced. **Decision INSERT:** the task and its instance are both `pending` in the decision's tenant; an ordinary `decided_by` holds a `pending` assignment on the task, or `on_behalf_of` is the holder of one with an active, in-scope delegation to `decided_by`; `force_approve`/`force_reject`, and only they, set `is_administrative_override`, carry a reason, and are made by an ACTIVE user of the tenant who is not the requester; one ordinary decision per seat (partial unique index; the quorum counts distinct seats). **Task:** only INSERTed `pending`; `pending -> completed` only on a met quorum (the SQL twin of `evaluateQuorumOutcome`); `pending -> cancelled` only once its instance is no longer pending; `skipped` refused. **Seats:** INSERTed `pending` on a pending task of their own tenant (a composite foreign key), for an active user of that tenant who is not the requester; final once they leave `pending`; identity immutable; `decided` only with a decision for that seat; `reassigned` only with its target and, by commit, a PENDING seat for that target on the same task and tenant; `DELETE`/`TRUNCATE` on tasks, seats and join arrivals revoked from `awcms_app` and refused by a trigger for every role except the table owner and superusers. **Instance:** only INSERTed `pending`; `pending -> approved|rejected` only when a simulation of the pinned graph (start node, `condition` nodes evaluated against the frozen facts, `approval` nodes crossed only through the completed task of that node and branch, `join` passed only once every awaited branch arrived) reaches an `end` node with that outcome. `approved` also needs no pending task; `rejected` may leave sibling tasks pending, and the graph engine cancels them in the same transaction. **Definition:** `graph` and `facts_schema` are frozen once published and the lifecycle only moves forward; every role except the table owner and superusers (a login `IN ROLE awcms_app` included) can only INSERT a `draft` definition and only start an instance on the active, live definition version it pins. Publishing refuses a `parallel` branch that can reach an `approved` end without passing its join (such an instance could never be approved); a branch may leave the join only by rejecting. Every guard function pins `search_path = pg_catalog, public, pg_temp`.

Residual limits: (1) **decisions in SQL are consistent with seats, not authorized**: the permission to force a decision is not checked in SQL (it lives in the RBAC/ABAC engine; an override proves an active, non-requester tenant user made it, nothing more), and the real controls are the route's RBAC/ABAC plus binding consumers to engine-created instances; (2) `awcms_app` can still seat any active non-requester user on a pending task, and a reassignment to an already-seated user shrinks the `all` quorum exactly as the permitted administrative reassignment does; (3) **a runtime caller can author its own workflow**: it can publish any graph through `draft -> active`, start an instance on it and drive it to a verdict with no meaningful decisions (the draft rule is not a barrier), so only binding consumers to an instance the ENGINE created from an administrator-published definition protects (procurement does since #1045; a consumer matching by resource alone is exposed); (4) a `condition` with a registered `resolverName` cannot be re-run in SQL, so a path through one counts only once a completed approval follows it (a graph that auto-finishes through a resolver cannot finish); (5) pre-existing engine limits the simulation mirrors: nested `parallel`/`join` never pass, and delegation lets one person fill two seats. Fixtures that need a verdict the engine would never produce use the superuser `session_replication_role = replica` bypass described above.

## Retention (Issue #1818, ADR-0185, `sql/755`-`sql/759`, slice S1: expand, deletes nothing)

The owner decided that workflow records are kept 24 months after the instance completes. [ADR-0185](../../../docs/adr/0185-workflow-instances-are-purged-whole-24-months-after-completion-by-one-definer-function-bound-to-a-purge-role-a-referencer-catalogue-and-a-clock-no-writer-can-set.md) decides how a purge may exist without weakening #999: the unit is a whole finished instance (decisions, seats, join arrivals, tasks, then the instance), never a table slice, and nothing deletes a `pending` instance. It ships in slices; **slice S1 only adds the vocabulary, and no job and no role can delete anything yet** (the job is off by default and arrives in S3, dry-run first).

What S1 adds:

- **`completed_at`** (`sql/755`): stamped by the trigger `awcms_workflow_instances_completed_clock` with `clock_timestamp()` when an instance moves from `pending` to `approved`, `rejected` or `cancelled`. A value the caller supplies on that UPDATE is overwritten; on INSERT and on any other transition a non-NULL or changed value is refused, and a CHECK allows a value only on a finished instance. The engine never writes it, so `awcms_app` cannot back-date a verdict (it writes `updated_at` with the application clock). Instances that finished before the migration keep `completed_at` NULL (a terminal row accepts no update, so there is no backfill) and eligibility falls back to their `updated_at`, which is unverifiable now (stated limitation).
- **`awcms_workflow_resource_retention`** (`sql/756`): global floor in months per `resource_type`, migration-written, CHECK `>= 24`, no privilege for any application role. Seed: `hr_attendance_correction` and `procurement_document` 120, `omes_operation_request` and `omes_ai_egress_approval` 24; an unregistered type gets 24. `tests/workflow-resource-retention-registry.test.ts` fails when a `startWorkflowInstance(` call in `src/` names a type with no row.
- **`awcms_workflow_purge_tombstones`** (`sql/757`): the record a purged instance leaves (resource binding, final status, clock, row counts, SHA-256 digest of the decision rows; no free text, no person). Append-only (no write privilege for `awcms_app`, a trigger refuses UPDATE and DELETE for everyone), written only by the S2 definer function. Nothing writes it in S1.
- **`awcms_workflow_instance_referenced` and `awcms_workflow_instance_purge_eligible`** (`sql/759`): plain read-only functions stating who still holds an instance (HR attendance correction, procurement document with no foreign key, OMES operation request, OMES AI egress approval) and when it may go (finished, older than 24 months and than its floor, unreferenced, no active legal hold that is tenant-wide or `workflow.*`). No role may execute them yet. `tests/workflow-instance-reference-catalogue.test.ts` fails when a migration adds a column that stores an instance id and the function neither reads it nor is excused.
- Indexes (`sql/755`, `sql/758`): the partial index of the oldest-first candidate scan, one on `awcms_procurement_documents.approval_instance_id`, and the partial index of on-behalf decisions (used from S4).

Honest consequence (ADR-0185 section 5): an instance referenced by an HR correction, a procurement document or an OMES request is not purged until that row is gone, and none of those tables has a purge, so for those four types 24 months is a ceiling nothing reaches yet. Not in S1: the roles, the definer functions and the trigger exemptions (S2), the job (S3), delegations (S4) and the shrinking of the retention-ledger entries of these tables, which happens only in the slice that makes each purge real (S5). Until then the lifecycle descriptors of the workflow tables are not declared, so a legal hold can only be tenant-wide.

## Delegation (`domain/workflow-delegation.ts`)

A delegation only ever lets the delegate act using the delegator's OWN standing — never a permission grant, never wider than the delegation row's own declared `workflowKey`/`resourceType`/effective window. Self-approval denial (`identity-access/domain/access-control.ts`, unchanged) still compares the ACTING tenant user against the instance's original requester — a delegate cannot be used to approve a request the delegator themselves filed. Both create (`POST /workflows/delegations`) and revoke (`POST /workflows/delegations/{id}/revoke`) require `Idempotency-Key` and are recorded via `recordAuditEvent` (in addition to the `workflow.delegation.created`/`.revoked` domain events already published through `domain_event_runtime`'s outbox — the audit log entry and the domain event are two distinct, independently-consumed records, not the same thing). Revoke is gated on the `workflow.delegation.revoke` permission (Owner/Manager per doc 17's RBAC matrix) — `revokeWorkflowDelegation`'s ownership check (only the original delegator may revoke) remains as defense-in-depth on top of that permission gate, not instead of it (security-auditor finding, PR #778: the permission was previously seeded but never enforced by any guard).

## Escalation/timeout (`application/workflow-escalation.ts`, `scripts/workflow-escalations-dispatch.ts`)

Built on the shared worker runner (`src/lib/jobs/job-runner.ts`) — bounded batch, advisory lock, `--dry-run`. **Idempotency guard**: the escalation `UPDATE` is conditioned on `WHERE status = 'pending' AND escalation_step = <value read this pass>` — a lost race (concurrent run, or a retried pass) affects zero rows and is silently skipped, never double-escalates. The escalation-target assignment INSERT is `ON CONFLICT DO NOTHING` — if the target already holds a live seat on the task (commonly: they are also an original assignee) there is nothing to add, and adding one would hand them a second quorum vote (see §Concurrency & quorum integrity). Runs as the least-privilege `awcms_worker` role (`sql/022` grants) when `WORKER_DATABASE_URL` is configured, else the `DATABASE_URL` fallback (opt-in).

## Administrative recovery (`application/workflow-recovery.ts`)

Reassign (`POST /workflows/tasks/{id}/reassign`), cancel (`POST /workflows/instances/{id}/cancel`), and force-approve/force-reject (`POST /workflows/tasks/{id}/force-decision`) — each permission-gated (`workflow.recovery.reassign`/`.cancel`/`.force_decide`), reason-required, `Idempotency-Key`, fully audited (`recordAuditEvent`). Never overwrites/deletes a prior decision/task/assignment row — always appends a new row or a guarded status transition.

## Consolidated approval inbox (`application/workflow-inbox-directory.ts`)

`GET /workflows/tasks` — keyset pagination (`(created_at, id)`, doc 16 §Pagination keyset), filters (`workflowKey`/`resourceType`/`status`/`overdue`), safe parameterized search (ILIKE with escaped wildcards, never string concatenation). `GET /workflows/instances/{id}` — instance detail + immutable action history, built by REUSING `awcms_workflow_decisions` + `awcms_audit_events` (no new history table).

## Self-approval guard — still reused, not a new mechanism

`evaluateAccess` (`src/modules/identity-access/domain/access-control.ts`, Issue 2.4) is called unchanged; the decision route still looks up the instance's `requested_by_tenant_user_id` BEFORE the guard so the comparison has the right value.

**Relation to segregation of duties (Issue #181).** This module's self-approval guard is a specific, hand-rolled maker/checker over a workflow instance's own requester. Issue #181 adds the GENERIC SoD layer (`identity-access`, ADR-0031): registered `SoDRuleDescriptor` conflicting-permission pairs, enforced fail-closed at `authorizeInTransaction` for every high-risk action (including this module's `approve`/`force_decide`/`reassign`), plus a scope-bound/time-bound/audited exception (override) flow. The two are complementary: the workflow self-approval guard stays as-is (a same-instance creator≠approver check the SoD layer does not duplicate), while a derived application can additionally register cross-permission SoD rules that this chokepoint enforces without any change here. Note (carried from `high-risk-sod-guard.ts`'s own header): `workflows/tasks/{id}/decisions.ts` (approve) currently calls `evaluateAccess`/its own guard directly rather than routing through `authorizeInTransaction`, so a FUTURE SoD rule targeting a workflow permission would need that caller migrated onto the shared chokepoint — no active gap today (no base rule references a workflow permission; the base ships no SoD rules at all).

## Metrics (`src/lib/observability/metrics-port.ts`)

`workflow_instances_active_total`/`workflow_tasks_overdue_total` (gauges, sampled per escalation-job pass), `workflow_task_decision_duration_ms` (histogram), `workflow_escalation_total`/`workflow_recovery_action_total` (counters) — all unlabeled or labeled with a fixed, code-defined enum only (never a tenant/resource id).

## Admin UI (`/admin/approvals`)

`src/pages/admin/approvals.astro` (ADR-0051) — the consolidated approval inbox: filters (status/workflow key/resource type/overdue), safe search, keyset pagination, per-row approve/reject/reassign/force-decide, a per-instance history panel (`?instance=<id>`) carrying the cancel action, and the delegation ledger with create/revoke. Each control is gated by its own permission and is a real client-side `fetch` against the endpoints above — the UI is never the enforcement point, only a second, strictly-more-restrictive convenience layer over already-guarded server-side ABAC. Pinned by `tests/admin-approvals-page-contract.test.ts`.

Cancel lives on the instance panel rather than the task row on purpose: cancelling ends the whole instance and every pending task under it, so offering it beside a single task would misrepresent its blast radius.

Deliberately NOT built here: a definition/graph editor. `POST/PUT /workflows/definitions/**` are exercised by tests and usable directly, but authoring a node/transition graph needs a real editor — a raw-JSON textarea that accepts a malformed graph until the publish call rejects it is a worse affordance than none. The six `definition.*` permissions are therefore claimed by no screen yet, and the contract test asserts they stay off this one so the split remains a decision rather than a gap.

<!-- historis:mulai -->

> This section previously described `/admin/workflows` and `src/pages/admin/workflows/index.astro`. Neither existed in this repo — the text came over with the port. Because the module declared no `navigation`, the registry gate that catches a dangling path had nothing to check; docs are not gated the way descriptors are.

<!-- historis:selesai -->

## Deferred (explicitly out of scope for Issue #747, not silently dropped)

- **Nested `parallel`/`join`** — a branch containing its own `parallel` node is not supported; the fan-in tracking (`awcms_workflow_join_arrivals`) assumes one level of nesting. Real need would require branch-id disambiguation across nesting levels.
- **`any`-join** (proceed once ANY one branch, not all, arrives) — only `all`-join is implemented; `any`-join is more naturally modeled today by routing each branch independently to the same next node without a join at all.
- **A graph `action` node type** invoking a registered `WorkflowActionHandler` — the static registry/port exists and is tested, no node type calls it yet.
- **SoD (segregation-of-duties) hooks from Issue #746** — that issue (`identity-access` business-scope + SoD) is not yet merged; self-approval/delegation authorization here is designed so a future SoD hook could plug into `findEligibleAssignment`/`evaluateAccess` without a rewrite, but nothing SoD-specific is built here.
- **Full metrics cardinality tuning per workflowKey/nodeId** — deliberately kept unlabeled/low-cardinality per Issue #747's own guardrail; a future dashboard wanting per-workflow breakdowns would need a bounded-cardinality follow-up (e.g. capping to the tenant's top-N workflow keys), not unbounded labels.

## Idempotency

Every high-risk mutation here (`decisions`, `reassign`, `force-decision`, `publish`, `retire`, `DELETE .../definitions/{id}`, `.../instances/{id}/cancel`, `.../delegations` create, `.../delegations/{id}/revoke`) requires `Idempotency-Key`, using the same generic `awcms_idempotency_keys` store (migration `012`) — same key + same request hash replays the stored response; same key + different hash -> `409 IDEMPOTENCY_CONFLICT`.

## Security-auditor findings fixed (PR #778, before merge)

- **`force-decision` self-approval bypass (High)** — the route authorized via `workflow.recovery.force_decide` without populating `resourceAttributes.requestedByTenantUserId`, and `access-control.ts`'s self-approval-deny check was hardwired to the `"approve"` action only — so a caller who filed their own instance and held `force_decide` could force-approve their own request, bypassing quorum entirely. Fixed by looking up the task/instance before the guard (same pattern `decisions.ts` uses) and extending the self-approval-deny check to also cover `"force_decide"` (blocks both force-approve and force-reject of one's own instance).
- **Missing audit log entries (High)** — `publish`, `retire`, the definitions `DELETE` handler, and delegation create/revoke did not call `recordAuditEvent` despite being high-risk mutations; all 5 now do. `DELETE .../definitions/{id}` and both delegation endpoints were also missing `Idempotency-Key` enforcement; now added.
- **Unenforced `workflow.delegation.revoke` permission (Low)** — the revoke route gated on `workflow.delegation.read` and relied solely on the ownership check; the seeded `revoke` permission (doc 17: Owner/Manager `RCV`) was dead. Fixed to gate on `workflow.delegation.revoke`.
- **Escalation-job worker role grant (least-privilege)** — this base's `sql/022` (Issue #163) grants `awcms_worker` `SELECT`-only on `awcms_workflow_instances` (the escalation job only reads it; it writes `awcms_workflow_tasks`), verified per-write-path rather than copied from mini — avoiding the `SELECT, UPDATE` over-grant an earlier mini migration shipped before trimming.

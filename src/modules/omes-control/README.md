🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# `omes_control`

The AWCMS owner/operator API for OMES projections and safe operations (ADR-0122, Issues ahliweb/omes#196 and ahliweb/omes#198). Ships the multi-tenant host server fleet inventory, worker enrollment challenges, desired-vs-observed deployment projections, allowlisted safe-operation submission, worker job queue, health/backup snapshots, and host execution audit projections.

This module **records intent and reflects evidence**. It never executes anything on a host: `POST /api/v1/omes/operations` and `POST /api/v1/omes/backups/{id}/restore` only ever write an `awcms_omes_operation_requests` row. The only reader that turns an `approved` row into real host work is OMES's own pull worker (ahliweb/omes#199, out of scope here) — AWCMS has no channel to a host, no shell, no SSH, and never reads Hermes' private state.

## Endpoints and permissions

Every endpoint uses `defineTenantRoute` (`withTenant` + `authorizeInTransaction` + canonical response envelope). Default-deny: a caller with no matching role grant is refused regardless of tenant ownership.

_Columns:_ Endpoint — Permission — Notes

- **`GET /api/v1/omes/overview`**
  - Permission: `servers.read`
  - Notes: Tenant-wide rollup, computed live — never sourced from the `reporting` module.
- **`GET /api/v1/omes/servers`**
  - Permission: `servers.read`
  - Notes: Keyset-paginated.
- **`POST /api/v1/omes/servers`**
  - Permission: `servers.register`
  - Notes: Idempotency-Key required, rate-limited per actor, audited.
- **`GET /api/v1/omes/servers/{id}`**
  - Permission: `servers.read`
  - Notes: Includes fingerprint-only enrollment evidence, never raw key material.
- **`DELETE /api/v1/omes/servers/{id}`**
  - Permission: `servers.delete`
  - Notes: Soft delete (`status = 'decommissioned'`). Idempotency-Key required, audited.
- **`POST /api/v1/omes/servers/{id}/enrollment-challenges`**
  - Permission: `enrollments.manage`
  - Notes: Mints a one-time challenge; the raw value is returned exactly once and never persisted (sql/158 stores only its sha256 hash). Idempotency-Key required, rate-limited, audited.
- **`POST .../enrollment-challenges/{workerId}/revoke`**
  - Permission: `enrollments.manage`
  - Notes: Idempotency-Key required, audited.
- **`GET /api/v1/omes/deployments`**
  - Permission: `deployments.read`
  - Notes: Desired and observed state are SEPARATE fields, never merged.
- **`GET /api/v1/omes/deployments/{id}`**
  - Permission: `deployments.read`
- **`GET /api/v1/omes/operations`**
  - Permission: `deployments.read`
- **`POST /api/v1/omes/operations`**
  - Permission: Per-operation — see below
  - Notes: Idempotency-Key required, rate-limited, audited.
- **`GET /api/v1/omes/operations/{id}`**
  - Permission: `deployments.read`
- **`GET /api/v1/omes/jobs`**
  - Permission: `jobs.read`
  - Notes: `target`/`payload`/`result` redacted defense-in-depth.
- **`GET /api/v1/omes/jobs/{id}`**
  - Permission: `jobs.read`
- **`POST /api/v1/omes/jobs/{id}/cancel`**
  - Permission: `jobs.cancel`
  - Notes: Only a `queued` job is cancellable. Idempotency-Key required, audited.
- **`POST /api/v1/omes/jobs/{id}/approve`**
  - Permission: `jobs.approve`
  - Notes: Requeues a `failed` job for retry — NOT a second, independent approval authority (the underlying operation request already passed the safe-operation or workflow-approval gate). Idempotency-Key required, audited.
- **`GET /api/v1/omes/health`**
  - Permission: `servers.read`
  - Notes: Latest-per-server, or keyset-paginated history for one `serverId`.
- **`GET /api/v1/omes/backups`**
  - Permission: `backups.read`
- **`GET /api/v1/omes/backups/{id}`**
  - Permission: `backups.read`
- **`POST /api/v1/omes/backups/{id}/restore`**
  - Permission: `backups.restore`
  - Notes: Always-destructive; see below. Idempotency-Key required, rate-limited, audited critical.
- **`GET /api/v1/omes/audit`**
  - Permission: `audit.read`
  - Notes: Projection of remote OMES execution/reconciliation evidence — distinct from this API's own `awcms_audit_events`.
- **`GET /api/v1/omes/mission-control/scene`**
  - Permission: `servers.read` (+ each source's own read permission)
  - Notes: Read-only, bounded (≤ 500 nodes / 1000 relations) scene composed from the existing directories for the 3D Mission Control workspace (`ahliweb/omes#265`, ADR-0031). A source the viewer may not read is reported `unavailable` with no nodes. Derived projection — no new permission, table, or action. `?as_of=<UTC instant>` (`ahliweb/omes#266`) returns the **historical** scene that instant's retained evidence proves (see "Historical replay"); it is the only accepted query parameter.
- **`GET /api/v1/omes/mission-control/replay`**
  - Permission: `servers.read` (+ each source's own read permission)
  - Notes: One bounded (≤ 500 events), keyset-paginated page of already-retained evidence for historical replay (`ahliweb/omes#266`, ADR-0031): `?from=&to=&cursor=`, window ≤ 24 h, `to` not in the future, unknown parameters rejected with 400. Read-only; no new permission, table, or action.
- **`GET /api/v1/omes/mission-control/actions`**
  - Permission: `servers.read` (+ the target source's own read permission)
  - Notes: **Advisory** availability of the existing actions for ONE selected object (`ahliweb/omes#267`, ADR-0031 rule 3): `?kind=&id=` only — any other parameter (`command`, `shell`, `target`, `url`, …) is a 400. It authorizes nothing: every action is a call to an existing endpoint that re-authorizes, rate-limits, applies the destructive workflow, audits and enforces idempotency itself. An unknown id, another tenant's id and an unreadable source all answer all-`not_found`. No new permission, operation name, table or executor.

## The safe-operation allowlist

`domain/operations.ts`'s `OMES_OPERATION_CODES` (`status`, `preflight`, `start`, `stop`, `restart`, `update`, `backup`, `rollback`) is copied **byte-for-byte** from the OMES-owned contract `contracts/control-center/v1/operation-request.schema.json`'s `operation` enum — a closed subset of the broader `deployment.request` enum, which also allows `install`/`configure`/`restore` **for direct job-runner use only**. This module never invents an operation name and never widens the enum without updating that contract fixture first.

Each operation is gated by its own permission (`OMES_OPERATION_GUARD`, a function-of-the-request-body guard per `tenant-route.ts`'s documented pattern):

- `status`/`preflight` → `deployments.read` (read/diagnostic, no host-state change).
- `start`/`stop`/`restart`/`update`/`backup` → `deployments.operate`.
- `rollback` → `backups.rollback` (the more specific permission).

## Destructive operations route through `workflow-approval`, never a second approver

`stop` and `rollback` (and `POST .../backups/{id}/restore`, which is deliberately **not** part of the safe-operation enum — the OMES contract excludes `restore` from Control-Center-facing submission) are destructive. Submitting one calls `startWorkflowInstance` against the tenant's own published `workflow` (workflow-approval) definition under key `omes_control.destructive_operation`. A tenant with no active definition under that key gets `409 APPROVAL_WORKFLOW_NOT_CONFIGURED` and **nothing is persisted** — never a silent fallback to auto-approval. The workflow's own decision is the single human-approval authority; `omes_control` never implements a second one.

**The workflow's later verdict is applied by a consumer (Issue ahliweb/awcms#1335).** A request submitted for a destructive operation (or an AI egress approval) stays `requested` (`pending` for egress) only while the workflow instance is pending; it is never auto-approved. A verdict that arrives synchronously (a zero-approver graph) is reflected at submission. A human's LATER decision is applied by the domain-event consumer `omes_control.workflow_verdict_settler` (`application/omes-workflow-settlement.ts`), which handles `awcms.workflow.instance.approved|rejected|cancelled` v1.0 on the `awcms_worker` connection (`sql/414`, column-level UPDATE only). Under a row lock, and only for a row still pending whose `workflow_instance_id` is the event's instance in the event's tenant: approved moves the operation request to `approved` (egress: `approved` with `decided_at`) and rejected or cancelled to `rejected` (egress: `denied`). `approved_by` records the **human approver** (the latest approving decision of the instance), never the requester; an approval with no human behind it, or one the requester took part in (directly or as a delegator), is NOT applied: the row stays pending, one warning audit row (`omes_control.workflow_verdict.left_pending`) names the outcome and a person resolves it. A replayed event, an already-settled row, another tenant's instance or another module's instance is a no-op. The consumer never creates a job: promoting an `approved` request stays in `worker-job-queue.ts`. Audit rows carry ids and the outcome only. `workflow` remains a soft integration (not a `dependencies` edge; the consumer reads the instance and decision rows by id and imports nothing from the workflow module); `domain_event_runtime` is a dependency, as the consumer contract requires.

## Idempotency, rate limiting, redaction

Every mutation requires `Idempotency-Key` and replays the stored response on a retry with the same key+payload (shared `awcms_idempotency_keys` store, `modules/_shared/idempotency.ts`) — `409 IDEMPOTENCY_CONFLICT` for the same key with a different payload. Registration, enrollment-challenge issuance, operation submission, and backup restore are additionally rate-limited per authenticated actor (`checkSharedRateLimit`). Every jsonb evidence field (`target`/`payload`/`result`/`parameters`/`desiredState`/`observedState`/`checks`/`manifest`/`evidence`) is passed through `redactSensitiveAttributes` before leaving this module, as defense-in-depth on top of whatever wrote it. Every mutating endpoint also records an `awcms_audit_events` row on a REPLAY (not only on the mutation that actually ran), marked `idempotencyReplay: true` in its attributes, so a second actor's replay attempt is never invisible.

**Idempotency scoping**: `awcms_idempotency_keys` is keyed `(tenant_id, request_scope, actor_key, idempotency_key)` (migration 256, ADR-0145), so another tenant user presenting the same `Idempotency-Key` holds a separate record: they can neither replay the original actor's stored response nor block their key.

## AI privacy posture and egress owner-approval (`ahliweb/omes#232`, OMES issue #217)

Consumes the OMES-owned `ai-privacy-posture-view`/`ai-egress-approval.request`/`.response` contracts (`omes:docs/control-center-contracts.md` §2.10, ADR-0029) so a tenant can see AI privacy posture evidence and govern owner-approval of `approval_required` AI egress decisions — never a second Hermes/OMES runtime, and never a place raw prompts, transcripts, or provider credentials can land.

| Endpoint                                        | Permission             | Notes                                                                                                           |
| ----------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/omes/ai-privacy/posture`           | `ai_privacy.read`      | Fleet-wide posture projection plus egress-approval history. Freshness/effective status recomputed at read time. |
| `POST /api/v1/omes/ai-privacy/egress-approvals` | `ai_privacy.approve`   | Records an owner approve/deny decision. Idempotency-Key required, rate-limited, audited critical.               |
| `POST /api/v1/omes/worker/ai-privacy-posture`   | none (worker identity) | Session-unauthenticated; same Ed25519 worker-envelope authentication as `poll`/`result`/`heartbeat`.            |

**Ingestion is the existing worker transport, not a new listener.** An enrolled OMES pull worker delivers its `ai-privacy-posture-view` projection to `POST /api/v1/omes/worker/ai-privacy-posture`, authenticated by the same `verifyWorkerEnvelope` chokepoint (`domain/worker-identity.ts`'s `WorkerRoute`, now including `"ai-privacy-posture"`) that guards `poll`/`result`/`heartbeat`. The envelope's authenticated `tenant_id`/`server_id` must agree with the posture projection's own `tenant_id`/`target.server_id`, so a worker authenticated for one tenant/server can never deliver a projection labeled for another. The inbound `posture` object is validated against the vendored `ai-privacy-posture-view.schema.json` before anything is persisted; a failed envelope or schema check answers the same neutral `{"status":"rejected"}` (never a distinguishing error), matching `worker-envelope-guard.ts`'s documented discipline. One current row per `(tenant_id, server_id, deployment_id)` target is kept (`awcms_omes_ai_privacy_posture`, sql/160) — a new projection replaces the prior one, matching the contract's own framing as a read projection, not an append-only history.

**Freshness and status are recomputed at read time, never trusted off storage.** `domain/ai-privacy.ts`'s `projectAiPrivacyPosture` reclassifies `evidenceFreshness` (`fresh`/`stale`/`unknown`) from `lastVerifiedAt` against `now` on every read, and downgrades `effectiveStatus` to `BLOCKED` whenever evidence is not `fresh`, or an unrecognized status/destination/classification value slipped through, or `reasonCodes` is empty — stale or unknown evidence is never rendered as healthy, and an empty fleet is reported as "unknown", never "healthy" (`fetchAiPrivacyPosture`'s `fleetHealthy`).

**A RESTRICTED classification resolving to a `cloud_sanitized` destination has NO approval path, structurally, at three independent layers**: (1) `domain/ai-privacy.ts`'s `authorizeAiEgressApproval` unconditionally refuses it by value, before ever touching the workflow engine; (2) `awcms_omes_ai_egress_approvals`'s own CHECK constraint (sql/160) makes storing that combination as approvable/approved impossible even if both application-layer checks were somehow bypassed; (3) the admin screen never renders an approve control for that pairing. Every other `approval_required` decision (the same three `AI_EGRESS_APPROVAL_REQUIRED_*` reason codes OMES's `egress_policy.py` already restricts approval to) is recorded via the SAME `workflow-approval` engine every other destructive `omes_control` action uses (`startWorkflowInstance` under workflow key `omes_control.ai_egress_approval`) — never a second, parallel approval authority. A tenant with no active workflow definition under that key gets `409 APPROVAL_WORKFLOW_NOT_CONFIGURED` and nothing is persisted as approved/denied-by-workflow; an explicit denial (`approve: false`) or a structurally-refused request is still recorded (`decision: "denied"`) without ever calling the workflow engine, since a denial needs no approval authority.

**No raw prompt/transcript/credential field can reach this module, structurally.** The vendored `ai-privacy-posture-view`/`ai-egress-approval.request`/`.response` schemas are `additionalProperties: false` throughout; `domain/ai-privacy.ts`'s `findDisallowedEvidenceKeys` is a second, independent runtime scan (over `latest_decision` at ingestion) for key names shaped like raw content (`prompt`, `transcript`, `response_text`, `chain_of_thought`, `raw_provider_response`, `credential`, `secret`, `password`, `token`), belt-and-suspenders against a future schema relaxation. `justification` on an approval submission is a bounded (500-character) short operator note, redacted the same as any other free-text attribute — the length bound discourages pasting a transcript, it is not itself a content filter.

## Hermes orchestration observability (`ahliweb/omes#246` part 2, OMES issue #183, ADR-0028)

Consumes the OMES-owned `hermes-orchestration-tree`/`hermes-orchestration-event` v1 contracts (already vendored by `ahliweb/omes#232`'s re-vendor, PIN commit `f200c2012273de4a0e0598c5bf144a5b0ce33eaa` — no re-vendor needed for this issue) so a tenant can watch Hermes delegated-task/subagent orchestration state. ADR-0017 boundary, restated: Hermes owns orchestration; this is a READ-ONLY observability projection an enrolled OMES pull worker reports — no control action here ever reaches a Hermes agent, and no second orchestration engine exists.

| Endpoint                                              | Permission                  | Notes                                                                                                |
| ----------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /api/v1/omes/hermes-orchestration/tree`          | `hermes_orchestration.read` | The tenant's current orchestration tree snapshots. Freshness/state rollups recomputed at read time.  |
| `GET /api/v1/omes/hermes-orchestration/events`        | `hermes_orchestration.read` | The tenant's recent activity-stream events, optionally narrowed by `?session_id=`.                   |
| `POST /api/v1/omes/worker/hermes-orchestration-tree`  | none (worker identity)      | Session-unauthenticated; same Ed25519 worker-envelope authentication as `poll`/`result`/`heartbeat`. |
| `POST /api/v1/omes/worker/hermes-orchestration-event` | none (worker identity)      | Same worker-envelope authentication; append-only, deduplicated by a natural idempotency key.         |

**One current tree snapshot per session; an append-only, deduplicated event log.** `awcms_omes_hermes_orchestration_trees` (sql/163) keeps ONE row per `(tenant_id, server_id, session_id)` — a new snapshot for the same session REPLACES the prior one, matching the wire contract's own framing as a live projection, not history. `awcms_omes_hermes_orchestration_events` is append-only, deduplicated on `(tenant_id, server_id, session_id, subagent_id, event_type, step_number)` so a redelivered event (the pull worker's outbox is at-least-once) is a no-op, never a duplicate activity-stream row.

**Freshness and node-state rollups are recomputed at read time, never trusted off storage** — the same discipline `domain/ai-privacy.ts` documents. `domain/hermes-orchestration.ts`'s `projectOrchestrationTree` reclassifies `freshness` (`live`/`stale`/`unknown`) from `generatedAt` against `now` (a 120-second window — much shorter than AI-privacy's 24-hour evidence window, since this reflects a currently-running delegation, not durable compliance evidence) and recomputes `activeCount`/`completedCount`/`failedCount`/depth from the ACTUAL node states, never the stored counts a producer sent. A stalled connection or missing terminal event therefore reconciles to stale, never invented completion (issue #183's own explicit requirement).

**No raw prompt/transcript/tool-argument field can reach this module, structurally.** Both vendored schemas are `additionalProperties: false` throughout; `findDisallowedEvidenceKeys` (reused as-is from `domain/ai-privacy.ts`) is a second, independent runtime scan at ingestion.

**A known, reported contract gap: no `planner`/step-`budget` field.** The redesign reference's "Hermes" screen shows an assigned planner/model identity and a step-count ceiling alongside goal/state/started/step-count. Neither is in either vendored v1 contract. Per an explicit coordinator decision (not this module inventing a shape), the Hermes screen ships using only the fields the contracts already carry and renders `planner`/step-budget as an explicit "not reported" state — see `src/pages/admin/omes/hermes.astro`'s own header comment.

**"Progres Hermes" now consumes a real, polled GitHub repository-progress projection (`ahliweb/omes#249`, ADR-0030).** See the dedicated section below.

## Repository progress (`ahliweb/omes#249`, split from `#246` part 2, ADR-0030 in `ahliweb/omes`)

Consumes the OMES-owned `repository-progress-view` v1 contract (vendored at `ahliweb/omes` commit `7ce1e40937dae990f59a35f0e2a00401f1a19a71`). Per ADR-0030's decision, **AWCMS itself polls the GitHub REST API** on a schedule — never an OMES host worker, never a static/hand-maintained list. GitHub remains the sole authority for repository/issue/milestone state; this module only stores a `observed_at`-stamped observation.

| Endpoint                                         | Permission                            | Notes                                                                                            |
| ------------------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /api/v1/omes/repository-progress`           | `hermes_orchestration.read` (reused)  | The tenant's projection, or an explicit `unconfigured` state. Freshness recomputed at read time. |
| `GET /api/v1/omes/repository-progress/config`    | `hermes_orchestration.read` (reused)  | The tenant's current owner/name/`usesToken` — never the resolved token value.                    |
| `PUT /api/v1/omes/repository-progress/config`    | `repository_progress.configure` (NEW) | Sets/replaces the observed repository. Requires `Idempotency-Key`, audited.                      |
| `DELETE /api/v1/omes/repository-progress/config` | `repository_progress.configure` (NEW) | Clears the configuration and any existing projection. Requires `Idempotency-Key`, audited.       |

**Why read reuses `hermes_orchestration.read` but configure is a new permission.** The projection lives on the same screen, and viewing it is the same "family of related read-only projections" precedent `servers.read`/`health` and the three `#246` part 2 screens already set (sql/167's own header). Configuring WHICH repository a tenant observes is a genuinely new write capability with nothing to reuse, so it gets `repository_progress.configure` (sql/167) — an operator with only read access sees the projection but never the configuration form.

**Configuration and secrets (`sql/166`, `application/repository-progress-config.ts`).** `awcms_omes_repository_progress_config` is a per-tenant (unique on `tenant_id`), `FORCE ROW LEVEL SECURITY` table holding `owner`/`name` (validated against the GitHub identifier charset, both client- and server-side) and an OPTIONAL `secret_ref`. A `secret_ref` NEVER holds a raw token — for v1 the ONLY accepted shape (enforced by a database `CHECK` constraint, not just application code) is `{"store": "env", "key": "OMES_REPOSITORY_PROGRESS_GITHUB_TOKEN"}`, a single, fixed, statically-scannable env var name (the same convention `tenant-domain`'s `TENANT_DOMAIN_CLOUDFLARE_*` vars use), required by `scripts/jobs-env-allowlist.ts`'s static analysis of literal `process.env.NAME` reads — a dynamic, tenant-chosen env var name could not be discovered that way. A public repository needs no token at all. This is a deliberate v1 simplification: every tenant that opts in to token-authenticated polling shares one operator-provisioned token, not a distinct credential per tenant; a future issue can add a genuinely per-tenant credential store if that becomes necessary.

**The poller (`scripts/omes-repository-progress-poll.ts`, `bun run omes:repository-progress:poll`, every 15 minutes by default).** For every active tenant with a configuration, reads it plus the previous projection's ETags/data in one short read-only transaction, then — OUTSIDE any database transaction (this repository's own "never call an external provider inside a transaction" rule) — calls the GitHub REST API (`milestones?state=all`, `issues?state=all`, pull requests excluded) via `application/repository-progress-poller.ts`, then writes the outcome in a second short transaction (`application/repository-progress-ingestion.ts`). Every HTTP call goes through `ssrfSafeFetch` (bounded timeout, response-size cap, the `User-Agent` GitHub requires) even though the host is always the literal `api.github.com`. Conditional requests (`If-None-Match` on page 1 of each resource) mean an unchanged repository's poll costs no extra GitHub rate-limit quota; a `403`/`429` with rate-limit headers records an explicit `rate_limited` error state rather than retrying in a tight loop. A poll failure NEVER discards the last successful observation — only `status`/`last_error_class`/`last_error_at` change.

**`kind` derivation (`domain/repository-progress.ts`'s `deriveIssueKind`)** mirrors ADR-0030 exactly: `type:epic` → `epic`; `type:feature`/`enhancement` → `feature`; `bug`/`type:bug` → `bug`; `documentation`/`type:documentation` → `docs`; anything else → `other`. Labels only, checked in that fixed priority order — never inferred from title/body text.

**No issue body, no comments, no assignee/author PII, structurally.** `domain/repository-progress.ts`'s mapping functions only ever read `number`/`title`/`state`/label NAMES/milestone number/`html_url`/`updated_at` off the raw GitHub response; every assembled projection is validated against the vendored, `additionalProperties: false` `repository-progress-view` schema (`assertOmesContract`, fail-closed) before it is ever stored.

**Deferred, not implemented by this issue:** the reserved `source: "github_webhook"` enum value (ADR-0030 explicitly reserves it for a later, additive freshness optimization — polling remains required for backfill regardless); a distinct GitHub credential per tenant (see above); GitHub App installation tokens (only a personal-access-token-shaped `Bearer` token is supported for v1, though the code path does not care which kind of token string it is given).

## 3D Mission Control (`ahliweb/omes#265`, epic `#263`, ADR-0031)

A single integrated workspace at `/admin/omes/mission-control` that renders the fleet's live state as a decorative 3D scene, backed by the accessible, JavaScript-free object list below it (the canonical view). Every object is a reference (`kind` + opaque source `id`) linking back to its existing canonical screen — Mission Control is a derived projection, never an authority or a new lifecycle.

**Guarded by `omes_control.servers.read`** (no new permission). Each source (`servers`, `deployments`, `jobs`, `health`, `backups`, `hermes orchestration`, `pending approvals`, `architecture`) is included only when the viewer can read it; an unreadable source is reported `unavailable` with no objects shown. The scene is polled every 15 seconds while the page is visible; stale/unknown objects are never rendered as healthy. Selecting an object in Live mode shows its **contextual actions** — shortcuts to existing endpoints only (ahliweb/omes#267, see "Contextual actions" below); the scene itself is read-only and is never changed optimistically. Historical replay is ahliweb/omes#266 (next section).

The 3D renderer is hand-written WebGL2 (no three.js/React), lazily loaded and optional — the page works with JavaScript disabled, with no WebGL support, and on every browser. Labels and summaries are rendered with `textContent` only (never `innerHTML`), so untrusted text (object names from the wider system) is always safe.

## Historical replay (`ahliweb/omes#266`, epic `#263`, OMES ADR-0031 rule 4)

The same page carries a **Live / History** switch. History replays **evidence that existing tables already retain** — it adds no event store, no audit authority, no table, no permission and no retention. Two read-only endpoints back it: `GET /api/v1/omes/mission-control/replay` (one keyset page of observed events) and `GET /api/v1/omes/mission-control/scene?as_of=` (the scene those events prove). The pure logic is `domain/mission-control-replay.ts`; the bounded reads are `application/mission-control-replay-directory.ts`.

**What is replayed, per source (`replay_basis` of the vendored source map).**

| Source / kind                                                                                | Basis                  | Evidence read                                                                                                                                                                                 | Honest limit                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hermes subagent                                                                              | `event_log`            | `awcms_omes_hermes_orchestration_events` (`event_timestamp`; recorded = `received_at`)                                                                                                        | Every retained lifecycle event is an event. Goal, summary and tool columns are never read.                                                                                                                                                                  |
| Health report                                                                                | `snapshot_series`      | `awcms_omes_health_snapshots` (`captured_at`)                                                                                                                                                 | The state between two snapshots is the earlier snapshot's, labelled as last known (freshness ages it to `stale`).                                                                                                                                           |
| Backup                                                                                       | `snapshot_series`      | `awcms_omes_backup_snapshots` (`captured_at`)                                                                                                                                                 | Backup rows are upserted in place, so the stored status is shown at its `captured_at`, not as a transition history.                                                                                                                                         |
| Job                                                                                          | `terminal_transitions` | `awcms_omes_jobs` (creation = `queued` at `created_at`; terminal state at `updated_at`) and `awcms_omes_worker_results` (`completed_at`, joined by `(tenant_id, server_id, idempotency_key)`) | Intermediate states (`leased`, `running`) are not retained: an explicit `not_retained` gap. A worker result whose job row was purged has no node to attach to. A worker-reported `rejected` has no state-map entry, so it renders `unknown`, never a guess. |
| Approval item                                                                                | `terminal_transitions` | `awcms_workflow_instances` of `omes_control.destructive_operation` (creation = `pending`; terminal status at `updated_at`)                                                                    | Same intermediate-step gap. `awaits_decision_for` is not reconstructed (it needs a present-day join).                                                                                                                                                       |
| Server, deployment, architecture plane, capability, repository milestone, AI privacy posture | `current_only`         | none                                                                                                                                                                                          | **Never back-dated.** In historical mode they appear with freshness `unknown`, source state `not_reported` (visual `unknown`) and a `not_retained` gap over the whole window; their labels are present-day anchors only.                                    |

**Ordering, de-duplication, provenance.** Events are de-duplicated by `(evidence_kind, evidence_id)` and ordered by `(at, evidence_kind, evidence_id)`. The wire `at` has whole seconds (the schema forbids fractions); ordering and the keyset cursor use the stored timestamp at **microsecond** precision, so the SQL `ORDER BY at, id` of each per-source range query and the pure sort are one total order — a page boundary cannot skip or repeat an event. The cursor is opaque base64url of `at|evidence_kind|evidence_id`, validated on input (a tampered or malformed cursor is a 400). `late_arrival` marks evidence **recorded after** a row of the same object whose `at` is later (it arrived out of order); it is judged against the rows of the same response page, so a pair straddling a page boundary reads `observed` — a floor, never a ceiling. Late evidence is labelled, never silently re-ordered into history.

**Gaps are explicit and never interpolated.** `not_retained` (current-only sources, and the intermediate steps of the two `terminal_transitions` sources), `retention_expired` (the window starts before the table's data-lifecycle horizon), `before_first_observation` (before the tenant's earliest retained row, or the source has none) and `source_unavailable` (the viewer may not read the source, or it could not be read).

**Retention — where it comes from.** Nothing here sets retention. The horizon is read from the `dataLifecycle` descriptors this module already declares in `module.ts` (`defaultRetentionDays`, the value `bun run data-lifecycle:archive-purge` applies, daily at 03:30): health snapshots 30 d (`captured_at`), jobs 60 d (`created_at`), backup snapshots 90 d (`captured_at`), Hermes events 90 d (`received_at`, not `event_timestamp`, so the boundary is approximate for late arrivals). Worker results (730 d) are bounded by their job row. **No lifecycle descriptor purges `awcms_workflow_instances`**, so approvals only ever report `before_first_observation`. `as_of` must be within the longest of those horizons (90 d, derived from the descriptors) — older is a 400 rather than an empty scene that would look like "nothing happened". A source whose own horizon already passed `as_of` is `unavailable` with a `retention_expired` gap.

**Bounds and limits.** Window ≤ 24 h, `to` not in the future, ≤ 500 events per page (the browser never receives more), ≤ 2,000 events held in the browser (a notice asks to narrow the range), at most 500 nodes / 1000 relations per scene (`truncated` says what was left out). A historical scene reads Hermes and health evidence from the **24 h before `as_of`** and the newest rows at or before `as_of` for backups, jobs and approvals (plus anything that reached a terminal state in that 24 h): an object whose latest evidence is older is **absent, not "healthy"** — absence is "no evidence", not proof it did not exist. Relations come only from fields the evidence rows themselves carry (a Hermes `parent_subagent_id`, a row's `server_id`) and from the present-day anchors' own links; they are never inferred. Every state is the latest evidence at or before `as_of`; its freshness is that evidence's age **at `as_of`** against the source's own budget, so a source silent for longer than its budget is `stale`, never `live`. The wire `as_of` has whole-second resolution: evidence within the same second is included.

**Authorization is at least the live view's.** Both routes are guarded by `servers.read`; each source is then read only if the viewer holds that source's own read permission (the live scene's guards, one `createMissionControlCan` helper shared by both routes), tenant-scoped explicitly and under `FORCE ROW LEVEL SECURITY`. A source the viewer may not read contributes nothing and is a `source_unavailable` gap. No query selects `evidence`, `error`, `checks`, `manifest`, `payload`, `target`, `result`, `facts` or any other free-form column — replay events carry no text at all, and the only text in a historical scene is the bounded label the live scene already shows (a Hermes `role`, a job/approval `operation`), still escaped and secret-scanned. History exposes **no actions**.

**UI.** A persistent banner "Historical — <as_of>" with a distinct hatched/bordered class, a workspace bar and the mode named in text; a polite `aria-live` announcement on every mode change; a bounded range (two `datetime-local` inputs, default last hour, max 24 h); Play/Pause (0.5×/1×/2×/4×, each step awaits its scene so playback never floods the API), a scrubber over event positions, Step back/forward by observed event, current replay timestamp, an evidence-gap list, and a synchronized accessible event list (`<ol>`, `aria-current="step"`, time/kind/id/state text, a `Late arrival` badge, an "Open details" deep link to Audit/Jobs/Live Orchestration/Health/Backups/Approvals per kind). Selecting an event moves the cursor. Live polling stops in History; "Return to live" restores the last live scene, resumes polling and announces. URL state `?mode=history&from=&to=&at=` is validated and restored on reload (absence = live). The camera flying between observations is decorative (and skipped under `prefers-reduced-motion`); the list, HUD and banner only ever show evidence-backed states. The replay code is a separate lazily-imported chunk (`src/lib/ui/mission-control/replay.ts`), downloaded only when History is first entered.

**Index-only migration `sql/168`.** `CREATE INDEX IF NOT EXISTS` on `(tenant_id, event_timestamp, id)` (Hermes events), partial `(tenant_id, updated_at, id)` for terminal jobs and `(tenant_id, completed_at, id)` (worker results). It deliberately adds **no** index to `awcms_workflow_instances`: that table belongs to the workflow-approval module and `omes_control` only holds the documented read exception, so approval replay relies on the workflow module's own `awcms_workflow_instances_definition_idx`, which narrows to the `omes_control.destructive_operation` instances. Health and backup replay reuse the existing `(tenant_id, captured_at)` indexes. The migration comment gives the per-index reasoning; the integration suite asserts with `enable_seqscan = off` that every replay query plans an index scan.

**Measured** (development VM, PostgreSQL 16): 6,000 retained Hermes events paged in 13 pages of ≤ 500 — mean ≈ 17 ms, worst ≈ 29 ms per page; a historical scene over the same data ≈ 35 ms. The pure builder over 5,250 input rows (5,000 unique, shuffled, 10 % recorded out of order) — mean ≈ 23 ms, worst ≈ 33 ms per page.

**Not implemented yet / limits.** Nothing is interpolated or invented between observations; a cursor/`late_arrival` judgement does not cross a page boundary; backup history is a single stored status per backup; there is no per-tenant retention override.

## Contextual actions (`ahliweb/omes#267`, epic `#263`, OMES ADR-0031 rule 3)

Selecting an object in **Live** mode shows, in the HUD, the actions that **already exist** for it. Mission Control adds **no executor, scheduler, approval authority, command language, operation name, permission, table or migration**: an action is a button that sends the **exact request the canonical screen already sends** to the **existing endpoint**, with a fresh `Idempotency-Key`. That endpoint — not Mission Control — re-authorizes, rate-limits, applies the `omes_control.destructive_operation` workflow, writes the audit event and enforces idempotency. A forged direct `POST` without the permission is still a `403` (proved in the integration suite).

**Advisory availability.** `GET /api/v1/omes/mission-control/actions?kind=&id=` (`application/mission-control-actions-directory.ts`, pure rules in `domain/mission-control-actions.ts`) returns, for exactly the kind's `candidate_actions` in the vendored, SHA-256-pinned source map, whether each is `available` and, if not, a closed `reason` (`permission_denied`, `state_not_eligible`, `not_found`, `historical_mode`). **`available` mirrors exactly what the existing endpoints enforce** — nothing narrower. Stale target, decommissioned target and unverified backup are **non-blocking `advisories`** shown as warnings in the preflight summary, because the endpoints do not enforce them; making one blocking would be a change to the canonical endpoint, which Mission Control would then follow automatically. An unknown id, another tenant's id and an object in a source the viewer may not read answer identically (every action `not_found`): the endpoint is no existence oracle, and `permission_denied` is only ever reported for an object the viewer can already see in the scene. The id the job/backup endpoints take in their path is the row's primary key (what the canonical screens send), not the scene's business `source_id`; the response carries the right path.

**Flow.** Select → the actions load (a lazily-imported chunk, `src/lib/ui/mission-control/actions.ts`; never in History mode, never fetched there) → available actions are buttons, unavailable ones are disabled **with the translated reason**, destructive ones carry an "Approval required" badge, advisories are warnings → a mutating action opens a **preflight summary** (operation, target kind + `source_id` + label, permission result, approval requirement, advisories, the existing endpoint, and the `Idempotency-Key` that will be sent) → for destructive actions (and job cancel/requeue, as the canonical screen does) the shared `ConfirmDialog` → the request. Results are never conflated: `accepted` ("Accepted — pending verification", with a link to the Operations / Jobs / Backups record), `approval_required` (a started workflow instance links to `/admin/approvals?workflowKey=omes_control.destructive_operation&instance=<id>`; `409 APPROVAL_WORKFLOW_NOT_CONFIGURED` says nothing was recorded), `rejected` (HTTP status and error code, nothing changed) and `unknown` (timeout, network error, 5xx — "Outcome unknown — check Operations", **never success**). The scene is not touched optimistically; the next poll reflects reality. The `Idempotency-Key` is generated once per intent (action + target), shown in the preflight, and **reused if the user retries the same intent** after a rejected or uncertain attempt; it is dropped once the server accepted the intent or the user backed out before sending. The path and body the server suggests are re-validated in the browser against a closed allowlist (the four existing endpoints; the body only `serverId`, `operation`, optional `deploymentId`), so no free-form field — no shell, argv, URL, SSH target, MCP or tool input — exists anywhere.

**Approval decisions are never made here.** `approval.open_in_inbox` is a link to the canonical inbox only; there is no inline approve or reject. Hermes agents, the architecture, repository progress, AI privacy and health are `open_details` only, and there is no global "kill all AI" action.

**Command palette.** The existing Ctrl/Cmd+K palette gained one opt-in hook (`src/lib/ui/admin-command-palette.ts`): elements marked `data-command-palette-item` (label from `data-command-palette-label`, else `textContent`) are listed in addition to the screens, and activating one closes the palette and calls that element's `click()`. Mission Control marks each object-list button (select + fly-to) and each Open-details link. No new dialog, syntax, fetch or free-text command execution; pages with no marked element behave exactly as before.

### Source-action matrix

Every row is the existing endpoint the action shortcuts; the "Precondition" column is what that endpoint itself enforces (and is the only thing that makes an action `state_not_eligible`). `open_details` is a `GET` of the kind's canonical screen, gated by the source's own read permission (`servers.read`, `deployments.read`, `jobs.read`, `backups.read`, `hermes_orchestration.read`, `architecture.read`, `ai_privacy.read` or `workflow.approval.read`) and offered for every kind. Kinds not listed below (health report, Hermes subagent, architecture plane, capability, repository milestone, AI privacy posture) have **only** `open_details`.

| Kind          | Action                                                                         | Existing endpoint                                                                               | Permission               | Approval                                               | Precondition (enforced by the endpoint)                                      | Advisories (non-blocking)                                    |
| ------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| server        | `operation.status`, `operation.preflight`                                      | `POST /api/v1/omes/operations` `{ serverId, operation }`                                        | `deployments.read`       | none                                                   | none (the endpoint does not check the server's state)                        | `target_decommissioned`                                      |
| deployment    | `operation.status`, `operation.preflight`                                      | `POST /api/v1/omes/operations` `{ serverId, operation, deploymentId }`                          | `deployments.read`       | none                                                   | none                                                                         | `target_decommissioned`                                      |
| deployment    | `operation.start`, `operation.restart`, `operation.update`, `operation.backup` | `POST /api/v1/omes/operations` `{ serverId, operation, deploymentId }`                          | `deployments.operate`    | none                                                   | none                                                                         | `target_stale`, `target_decommissioned`                      |
| deployment    | `operation.stop`                                                               | `POST /api/v1/omes/operations` `{ serverId, operation, deploymentId }`                          | `deployments.operate`    | `omes_control.destructive_operation` workflow          | an active destructive workflow (else `409 APPROVAL_WORKFLOW_NOT_CONFIGURED`) | `target_stale`, `target_decommissioned`                      |
| deployment    | `operation.rollback`                                                           | `POST /api/v1/omes/operations` `{ serverId, operation, deploymentId }`                          | `backups.rollback`       | `omes_control.destructive_operation` workflow          | an active destructive workflow (else `409 APPROVAL_WORKFLOW_NOT_CONFIGURED`) | `target_stale`, `target_decommissioned`                      |
| job           | `job.cancel`                                                                   | `POST /api/v1/omes/jobs/{id}/cancel` (`{id}` = the job row id)                                  | `jobs.cancel`            | none                                                   | state is `queued` (else `409 JOB_NOT_CANCELLABLE`)                           | none                                                         |
| job           | `job.requeue`                                                                  | `POST /api/v1/omes/jobs/{id}/approve` (`{id}` = the job row id)                                 | `jobs.approve`           | none (not a second approval authority)                 | state is `failed` (else `409 JOB_NOT_RETRYABLE`)                             | none                                                         |
| backup        | `backup.restore`                                                               | `POST /api/v1/omes/backups/{id}/restore` (`{id}` = the backup row id)                           | `backups.restore`        | `omes_control.destructive_operation` workflow (always) | the backup exists (else `404`); an active destructive workflow (else `409`)  | `backup_not_verified` (status is not `completed`/`verified`) |
| approval item | `approval.open_in_inbox`                                                       | `GET /admin/approvals?workflowKey=omes_control.destructive_operation&instance={id}` (link only) | `workflow.approval.read` | decisions only in the canonical inbox                  | a pending destructive-operation instance exists                              | none                                                         |

`operation.*` rows add `target_stale` only to the lifecycle operations (`start`, `stop`, `restart`, `update`, `backup`, `rollback`), never to `status` or `preflight`. The OMES-side close-out documentation (the parity matrix in the OMES docs) is tracked in ahliweb/omes#267, not in this repository.

## Admin screens (`/admin/omes/*`)

Issue ahliweb/omes#200 shipped the first five screens (Overview, Servers, Deployments, Operations, Jobs); issue ahliweb/omes#201 (parent #195) added Health, Backups, and Audit; issue ahliweb/omes#233 adds the ninth, Enrollments. This module's `status` is `active` (ADR-0021 criterion 1, the same `push_delivery` precedent). Every screen is a thin read/submit layer over the endpoints above — no screen executes SQL directly, and hiding a button is UX only: each screen's own permission is exactly the permission its endpoint independently enforces. Issue ahliweb/omes#265 adds the fifteenth screen, Mission Control (a derived, read-only 3D projection — see the section above).

- **Overview** (`servers.read`/`deployments.read`/`jobs.read`/`backups.read`/`audit.read`, any-of) — fleet rollup plus quick-links to every other screen an actor can read.
- **Servers** (`servers.read`, `servers.register`, `servers.delete`) — fleet inventory and per-server enrollment/trust evidence (public-key fingerprint only).
- **Deployments** (`deployments.read`) — desired vs observed state, always in separate columns.
- **Operations** (per-operation guard) — submits the safe-operation allowlist; destructive operations link into `/admin/approvals`.
- **Jobs** (`jobs.read`, `jobs.approve`, `jobs.cancel`) — worker dispatch queue with retry/cancel.
- **Health** (`servers.read`) — latest health snapshot per server, plus per-server history. Every snapshot is `omes-host`-attributed (the pull worker's own report); an individual `checks` entry may declare its own `source` (e.g. `hermes`, an external provider), rendered as its own badge. A `stale` flag (computed from each snapshot's own `captured_at`, `STALE_HEARTBEAT_THRESHOLD_MS`) renders ALONGSIDE `overallStatus`, never replacing it with a success variant.
- **Backups** (`backups.read`, `backups.restore`) — artifact metadata (recovery class from the manifest, sha256 checksum, size, a computed `fresh` flag) and the manifest itself, escaped, never raw backup contents. Restore is the one mutation: always destructive, excluded from the safe-operation allowlist, and routed through the SAME `workflow-approval` engine as `stop`/`rollback` — this screen never runs a second approval decision, only submits and links the resulting `workflowInstanceId` into `/admin/approvals`.
- **Audit** (`audit.read`) — TWO separate, source-labelled sections, never merged: canonical control-plane actor/action events (`awcms_audit_events` via `listAuditEvents`, narrowed to `moduleKey: "omes_control"`) and the remote OMES execution/reconciliation projection (`awcms_omes_audit_projections` via `fetchAuditProjections`). `logging.audit_trail.read`'s own `/admin/audit-trail` remains the cross-module view of the first table; this screen is a narrower, OMES-scoped read of the same data, not a second writer.
- **Enrollments** (`enrollments.manage`) — issues and revokes worker enrollment tokens, closing the gap #201 deliberately left open. Adds no new write path: both actions call the SAME `POST /api/v1/omes/servers/{id}/enrollment-challenges` and `.../revoke` endpoints #198 shipped, unmodified by this issue. The read side is a new fleet-wide query, `application/enrollment-directory.ts`'s `fetchEnrollments` — `fetchServerDetail` (Servers) only ever looked at one server's enrollments at a time. The issued token is shown exactly once, rendered via the shared `messageBox` helper's `textContent`-only `show()` (never `innerHTML`), never written to `localStorage`/`sessionStorage`, never logged, and disappears the moment the page is left or reloaded. See that screen's own header comment for the full show-once-modal-vs-clipboard-button-vs-download tradeoff analysis, including why a copy-to-clipboard button was drafted and then removed (it pushed this single screen over the repo's client asset budget) in favor of the plain in-page reveal `machine-credentials.astro` already established.
- **AI privacy** (`ai_privacy.read`, `ai_privacy.approve`) — issue ahliweb/omes#232, the tenth screen. Two sections, never merged: a posture-evidence table (`evidenceFreshness`/`effectiveStatus` always shown, stale/unknown evidence rendered with an explicit badge, never a healthy one) and an egress owner-approval request table. The approve/deny form never offers a control for a RESTRICTED classification resolving to a `cloud_sanitized` destination — UI hiding here is a courtesy on top of the three independent server-side/database refusals described above, never the enforcement boundary itself. This screen introduces no new CSS of its own — it reuses the SAME `styles/admin.css`/`styles/admin-screens.css` classes (`data-table`, `admin-status-pill`, `admin-section`, …) every other `omes_control` screen already uses, plus the `.omes-cc` scoped design system (`styles/omes-control-center.css`, ahliweb/omes#246) every other `/admin/omes/*` screen now wraps its content in. It does not edit either shared stylesheet.
- **Orkestrasi langsung / live orchestration** (`hermes_orchestration.read`) — issue ahliweb/omes#246 part 2, the eleventh screen. Renders the live Hermes manager → agent → subagent tree (depth computed by BFS from the declared root, with a client-side depth filter — pure DOM show/hide, no extra request) plus an activity stream that polls `GET /api/v1/omes/hermes-orchestration/events` every 8 seconds and re-renders from the server's current, authoritative list (never patches in place), tolerating a missed tick or transport interruption by leaving the last-known list rendered rather than clearing it.
- **Hermes** (`hermes_orchestration.read`) — issue ahliweb/omes#246 part 2, the twelfth screen. A summary of the tenant's currently active (or, absent one, most recently reported) Hermes delegated task: session, goal, status, started-at, step count, and a bounded recent log. Planner/step-budget render as an explicit "not reported" state — see the Hermes orchestration section above for why.
- **Progres Hermes / Hermes progress** (`hermes_orchestration.read`; configuration form gated by the NEW `repository_progress.configure`) — issue ahliweb/omes#246 part 2, the thirteenth screen; issue ahliweb/omes#249 (ADR-0030) replaces its former "not implemented yet" empty state with a real projection. Renders one of four explicit states — unconfigured, configured-awaiting-first-poll, configured-fresh, configured-stale/error (last successful data retained, never discarded) — plus milestones with accessible `<progress>` bars and an issues table (number/title/state/kind/milestone, each linking out to GitHub). See the Repository progress section above.
- **Arsitektur / Architecture** (`architecture.read`) — issue ahliweb/omes#246 part 3, the fourteenth and final screen. Renders planes as lanes and capabilities as cards (implementation-status badge per card), sourced from the vendored `architecture-capabilities-view` v1 contract — a PINNED release snapshot (`contracts/v1/fixtures/architecture-capabilities-view/valid-01-generated.json`, re-vendored from an OMES commit via `bun run contracts:omes:sync`, never a live host projection). The screen states this explicitly in both `id`/`en` and renders the snapshot's own `omes_version`/`omes_commit`/`generated_at` rather than letting a reader assume live data. A NEW permission, `architecture.read` (`sql/165`), guards it — deliberately not a reuse of `hermes_orchestration.read`, since this screen's subject (the cross-cutting OMES/Hermes/Omarchy/AWCMS/provider layered-architecture registry, ADR-0017) has no audience overlap with the Hermes delegated-task family the other three #246 screens share one permission for. Unlike every other `/admin/omes/*` screen, it has no database table and no tenant-scoped query — every tenant sees the identical vendored payload.
- **Mission Control / 3D Mission Control** (`servers.read`; each source's own read permission) — issue ahliweb/omes#265, the fifteenth screen. Rendered as a decorative 3D WebGL2 scene with an accessible, JavaScript-free object list below it (the canonical view). A derived projection from existing sources (servers, deployments, jobs, health, backups, Hermes orchestration, pending approvals, architecture), never a new authority. Issue ahliweb/omes#267 adds contextual, existing-endpoint actions in Live mode and command-palette entries (see "Contextual actions"). Issue ahliweb/omes#266 adds a Live/History switch to the same screen (see "Historical replay").

## Design system (`ahliweb/omes#246` part 1/3)

The 9 screens above render inside a scoped `.omes-cc` wrapper
(`src/styles/omes-control-center.css`) that brings them to visual parity with
the OMES Control Panel redesign reference (`ahliweb/omes`
`omes:redesign/redesign-omes.zip`, `omes:docs/ui-ux-design-system.md`) — the dark
palette, KPI tiles with monospace numbers and status dots, and the
Bootstrap → Check → Diff → Apply → Verify → Rollback lifecycle strip on the
overview screen. Nothing outside `/admin/omes/*` is touched: the wrapper is a
class each of the 9 pages adds around its own `<AdminLayout>` slot content,
never a change to `AdminLayout.astro`, `tokens.css`, or any shared component.

**How it composes rather than replaces.** Every component class the 9 screens
use — `.admin-stat-card`, `.admin-status-pill`, `.data-table`, `.admin-panel`,
`.quick-link`, `.empty-state`, `.btn*` (all from `admin.css`/
`admin-screens.css`) — is reused unmodified (the legacy `.stat-card`/
`.status-badge` classes these replace were retired repo-wide by Issue #866).
`.omes-cc` overrides the SAME
custom properties those files already consume (`--color-bg`, `--color-surface`,
`--color-text*`, the `--color-primary`/`-success`/`-warning`/`-danger`/`-info`
families, `--color-border*`), scoped under `.omes-cc` so no other admin screen
is affected. Public Sans and JetBrains Mono are already self-hosted for the
whole admin (ADR-0120's `tokens.css` `@font-face` rules) — this addition ships
**no new font file** and widens the CSP by no origin.

**Contrast** — every text/background and accent/background pair below is
measured against WCAG 2.1 relative luminance (the same method
`scripts/design-token-contrast-check.ts` uses for the base theme):

| Pair                                                                      | Ratio                | Result                                                                         |
| ------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------ |
| text `#E6EDF3` on canvas `#0B0F13`                                        | 16.28:1              | pass                                                                           |
| text `#E6EDF3` on panel `#151A20`                                         | 14.80:1              | pass                                                                           |
| text-muted `#C6D1DA` on canvas `#0B0F13`                                  | 12.39:1              | pass                                                                           |
| text-muted `#C6D1DA` on panel `#151A20`                                   | 11.27:1              | pass                                                                           |
| text-faint `#8B99A6` on canvas `#0B0F13`                                  | 6.60:1               | pass                                                                           |
| text-faint `#8B99A6` on panel `#151A20`                                   | 6.00:1               | pass                                                                           |
| text-faint `#8B99A6` on surface-2 `#191F26`                               | 5.69:1               | pass                                                                           |
| dim caption `#7A8894` on panel `#151A20`                                  | 4.81:1               | pass (tightest text pair)                                                      |
| dim caption `#7A8894` on surface-2 `#191F26`                              | 4.57:1               | pass                                                                           |
| cyan `#5FC8D6` (primary) on canvas/panel                                  | 9.82 / 8.93:1        | pass                                                                           |
| green `#6FD08C` (success) on canvas/panel                                 | 10.14 / 9.23:1       | pass                                                                           |
| amber `#E8B44A` (warning) on canvas/panel                                 | 10.13 / 9.21:1       | pass                                                                           |
| rose `#E9A9A0` (danger) on canvas/panel                                   | 9.75 / 8.87:1        | pass                                                                           |
| violet `#8B9CF7` (info) on canvas/panel                                   | 7.51 / 6.83:1        | pass                                                                           |
| canvas `#0B0F13` on solid cyan/green/amber/rose fill                      | 9.75–10.14:1         | pass (dark-on-light-fill, not white-on-fill)                                   |
| border-strong `#6A7683` on canvas/panel/surface-2 (WCAG 1.4.11, controls) | 4.15 / 3.78 / 3.58:1 | pass (≥3:1)                                                                    |
| border `#242C35` (decorative card/table hairline)                         | 1.24–1.36:1          | not 3:1 — deliberate, matches ADR-0120's own decorative-vs-control distinction |

The full derivation (including why the accent hues use a dark, not white,
foreground on a solid fill) is in `omes-control-center.css`'s own header
comment.

**Asset budget.** `scripts/client-asset-budget.ts`'s `APP_BUDGET_BYTES` moved
226,000 → 229,500 B — measured, +3,171 B for
`src/styles/omes-control-center.css` (the only new file), imported only by
these 9 screens. See that constant's own docblock for the full before/after
measurement. No font budget change: no new `@font-face`, no new `.woff2`.

**Scope note.** This lands part 1 of `ahliweb/omes#246` (design system only).
The 4 missing views (Hermes, Orkestrasi langsung, Arsitektur, Progres Hermes)
and any new projection they need are later, separate PRs — this change adds
no new screen, no new endpoint, and no schema/contract change.

### Design system polish (`ahliweb/omes#246` part 1b)

A screenshot review of part 1 found 5 defects, all fixed in one PR across the
same 9 screens:

1. **Multi-value tiles.** The overview screen's 4 breakdown tiles (server
   health distribution, job state summary, backup freshness, deployment
   drift) rendered every part through the same 32px mono `.admin-stat-card-
value` style as a genuine single-number KPI, wrapping onto 2-3 lines at
   1440px and worse below it. They now render as `.omes-stat-breakdown`, a
   compact wrapping list of value+label chips at body text size. Every other
   `.admin-stat-card-value` on all 9 screens is a single number and is
   unaffected.
2. **Form controls.** The 8 filter/create forms (register-a-server, and every
   list screen's filter bar) used a bare `.admin-toolbar` with sibling
   `<label>`/`<input>` markup — no card, no input/select styling, the native
   light `<select>` popup against this dark page, and labels sitting apart
   from their control. They now use `.admin-create-form`, the SAME vocabulary
   the other ~18 admin list screens use (`admin.css`), which already consumes
   the tokens `.omes-cc` overrides — so this is a markup fix, not a new
   component, and introduces **no new color pairing** (see the contrast table
   above; the pairs are the ones already measured there). `omes-control-center.css`
   adds only the states `.admin-create-form` doesn't itself define: a
   stronger focus ring (WCAG 1.4.11), placeholder color, and disabled state —
   all reusing existing tokens.
3. **Lifecycle strip wrap.** The `→` separator between lifecycle pills was an
   absolutely-positioned `::before` on the FOLLOWING pill, so a flex-wrap line
   break moved the pill but orphaned the arrow at the start of the new line.
   Fixed by making each pill + its trailing arrow one atomic flex item, with
   the arrow as a plain `::after` inside it — the pair always wraps together.
   Verified at 360/390/1440px.
4. **Panel edge/gutter at 1440px.** `.omes-cc`'s negative margin (which bleeds
   the dark background into `.admin-page-body`'s padding) had two bugs: (a)
   the horizontal `clamp()` was negated with its min/max bounds in the wrong
   order, which resolves to a constant −16px instead of tracking the
   viewport, leaving an 18px light strip on the right edge above ~1133px
   wide; (b) `min-height: 100%` resolves against the parent's content box
   (excluding its padding), so on a short screen the panel fell 66px short of
   the parent's true bottom edge, leaving a light strip beneath it. Both
   fixed — see `omes-control-center.css`'s own comments for the exact math.
   The page title/description stays in the light admin shell rather than
   moving into the dark panel: it is shared chrome (`AdminLayout`'s
   breadcrumb/title band) used by every admin screen, and duplicating that
   rendering per-screen would fragment the pattern for a fix that is about
   the panel's own edges, not the header's placement.
5. **Sidebar clipping at 1440px**, raised by the same review: not fixed here.
   `.omes-cc` cannot be the cause architecturally — it is a class scoped to a
   `<div>` inside `.admin-page-body`, a sibling subtree of `.admin-sidebar`;
   its token overrides are custom properties, which cascade only to its own
   descendants, never sideways to the sidebar, and it touches no file the
   sidebar's own CSS (`admin.css`) or markup (`AdminLayout.astro`) is defined
   in. Interactive repro attempts against both `0d6c0dfe` (the commit
   immediately before part 1) and this branch — toggling the collapse control
   at several transition progress points, and screenshotting immediately after
   navigation before fonts/CSS settle — rendered the sidebar fully expanded
   and legible on both; the exact clipped state from the review screenshot
   could not be reproduced through normal interaction in this environment.
   Filed as its own `ahliweb/awcms` issue with the original evidence and the
   repro attempts, rather than guessed at or folded into this scoped PR (see
   that PR's description for the issue number).

`APP_BUDGET_BYTES` moved 229,500 → 230,400 B for the CSS this polish added
(the multi-value-tile chip list, the lifecycle wrap fix, and the form-control
states above) — measured +1,109 B after trimming. See
`scripts/client-asset-budget.ts`'s own docblock for the full before/after
accounting.

## Worker enrollment, poll, result, and heartbeat (`ahliweb/omes#199`)

Four routes complete the round trip #198's own header describes: `POST /api/v1/omes/worker/{enroll,poll,result,heartbeat}`. All four are **session-UNauthenticated** — the caller is an OMES host pull worker (ADR-0027's outbound-pull architecture), not an AWCMS user, so there is no session cookie/token to check. This is the highest-risk surface this module ships, and it is authenticated by asymmetric Ed25519 identity instead:

- **Enroll** redeems the single-use, short-lived challenge #198's `POST .../enrollment-challenges` minted, requiring the caller to prove possession of the presented public key's matching private key (a signature, `X-Omes-Enrollment-Signature`, over the bytes the challenge row's `signature_scheme` names: the raw challenge for `omes-worker-legacy`, the context-binding `OMES-WORKER-ENROLL-V1` string — challenge, tenant, server, key — for `omes-worker-sig-v1/v2`) before the challenge row is changed. Redemption is a genuine DB-level compare-and-set (`SELECT ... FOR UPDATE` then an `UPDATE` of the same locked row in the same transaction, in `application/worker-enrollment-exchange.ts`) — not a read-then-write race in application code.
- **Poll**/**result**/**heartbeat** (and the three projection routes) verify a signature over the canonical string of the worker's **stored `signature_scheme`** (ADR-0177, see the next section; `domain/worker-identity.ts`) against the enrolled worker's stored public key, with a persisted, atomic nonce/replay store (`awcms_omes_worker_nonces`, sql/159) and a bounded timestamp window. `application/worker-envelope-guard.ts`'s `verifyWorkerEnvelope` is the single chokepoint all three call before any other side-effecting work (ADR-0063's "authorization must run before the handler does work" discipline, applied to an identity model that has no session to gate on).
- **Poll** also promotes at most one `approved` `awcms_omes_operation_requests` row per tenant/server into a queued `awcms_omes_jobs` row (`application/worker-job-queue.ts`, `FOR UPDATE SKIP LOCKED`) — #198 left operation requests at `approved` and never itself created a job row — then leases the oldest queued job to the polling worker, also via `FOR UPDATE SKIP LOCKED` so two concurrent pollers for the same server never double-lease.
- **Result** ingestion is idempotent by `(tenant_id, server_id, idempotency_key)`. `worker-result.request` carries no `job_id` field at all (issue ahliweb/omes#221) — a worker-invented local job-store id had no relationship to anything AWCMS assigned, and the pinned schema's `additionalProperties: false` now rejects a request that still sends one. The still-required response `job_id` is instead the SERVER's own resolved `awcms_omes_jobs.id` on `recorded`/`duplicate_ignored`; the `rejected` path (including an unresolvable job, folded into the same neutral answer) emits the fixed literal `"unknown"` rather than confirming whether a matching job exists. A 2xx response is **never** "the job succeeded": every row `application/worker-result-ingestion.ts` writes is stamped `source = 'worker_reported'` / `reconciled = false` — reconciliation against independently-observed OMES evidence is out of this issue's scope and left `false` rather than silently implied.
- **Heartbeat** updates `last_heartbeat_at` and redacted, `omes-host`-attributed telemetry, and never resurrects a `decommissioned` server's status regardless of what it reports. Staleness itself stays a pure function of `now` computed on read (`domain/staleness.ts`, #198) — missing evidence never implies healthy.

A failed identity/replay/version check on poll/heartbeat answers the pinned contract's own `re-enroll_required` status (never an HTTP error), identically regardless of the actual cause — wrong tenant, expired signature window, replay, revoked identity, and unknown worker all fold to the same response, so this surface never confirms or denies which of those it was.

### Request-signature schemes, pinned per enrollment (ADR-0177 option C, `ahliweb/awcms#1630`, `#1657`)

The scheme is the `signature_scheme` column of the worker's `awcms_omes_enrollments` row (`sql/500`). It is set when the challenge is issued (operator side, `issueEnrollmentChallengeForServer`), is immutable afterwards (trigger), and is **never** read from a request header or body, so a request cannot ask for a weaker scheme. `awcms_worker` cannot read or write the column (the column-level grants of `sql/304` do not include it).

| Scheme               | Signed string                                                                                                    | Signature header          | Timestamp / nonce                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `omes-worker-legacy` | the eight lines in force before ADR-0177: METHOD, path, tenant, server, worker, timestamp, nonce, body hash      | `X-Omes-Worker-Signature` | per route as before (poll body/body; result header/header; heartbeat body ts, header nonce; projections body ts, header nonce or body nonce) |
| `omes-worker-sig-v1` | the producer's `OMES-WORKER-SIG-V1`: version line, METHOD, path, body hash, nonce, timestamp                     | `X-OMES-Signature`        | `X-OMES-Timestamp` / `X-OMES-Nonce` always; on `poll` the body values must equal them                                                        |
| `omes-worker-sig-v2` | v1's framing, its own version line `OMES-WORKER-SIG-V2`, plus explicit tenant, server, worker lines (nine lines) | `X-OMES-Signature`        | same as v1                                                                                                                                   |

Rules that hold for every scheme:

- **Body hash over the received bytes** (`#1657` LOW-1, the HMAC rule of `#1143` L-5): `application/worker-request-body.ts` reads capped bytes, hashes those, and decodes with `TextDecoder({ fatal: true, ignoreBOM: true })`; a body that is not valid UTF-8 is answered like malformed JSON and never reaches the verifier.
- **Strict parsing** (`#1657` INFO-2): the signature header is canonical base64 of 64 bytes; v1/v2 timestamps are exactly `YYYY-MM-DDTHH:MM:SSZ`. The legacy scheme additionally still accepts fractional seconds (`...SS.fffZ`, what `Date#toISOString` emits) so an already enrolled worker that stamps milliseconds keeps verifying; RFC 1123 and numeric offsets are refused there too.
- **One path rule:** the signed path is the route's own constant path (`/api/v1/omes/worker/<route>`, no scheme/host/query), i.e. the path this server serves. A reverse proxy must forward the path unchanged.
- **The three compensations of ADR-0177 for the producer form** (it does not sign tenant/server/worker): `X-OMES-Worker-Id` must equal the body `worker_id`; the identifiers come only from the body; and `tests/omes-control-worker-signature-schemes.test.ts` fails if a vendored worker request schema stops requiring `tenant_id`/`server_id`/`worker_id` (the three AWCMS-owned projection envelopes are covered by the guard refusing a missing/invalid identifier before any database read).
- **Existing workers do not break:** every row written before `sql/500` carries `omes-worker-legacy` (the column default), which is exactly the form verified before. New challenges are issued `omes-worker-sig-v2` by default (#1664): `POST /api/v1/omes/servers/{id}/enrollment-challenges` takes an OPTIONAL body `{ "signatureScheme": "omes-worker-sig-v2" | "omes-worker-sig-v1" | "omes-worker-legacy" }` for the operator holding `omes_control.enrollments.manage`; an unknown value or any other key is a 400 (never coerced to the default), the choice is part of the `Idempotency-Key` request hash (the same key with a different scheme is a 409), it is audited (`attributes.signatureScheme`, `signatureSchemeSource` = `default` | `operator`, `attributes.nonDefaultScheme`; severity `warning` for the default and `critical` for any other scheme, so alerting keys on severity — #1771), and it comes from the operator only, never from the worker. The `201` data carries the pinned `signatureScheme`. The `sql/500` column default stays `omes-worker-legacy` on purpose: it is the meaning of every row that predates the column, so the application always writes the scheme explicitly. An enrollment that already exists never changes scheme (trigger `awcms_omes_enrollments_scheme_immutable`); issuing a new challenge only supersedes (expires) the earlier pending row. **Eligibility (#1771):** a new challenge is refused (409 `SERVER_NOT_ELIGIBLE`) unless the server is `offline` AND has no `enrolled` enrollment — an enrolled worker that has not yet sent a heartbeat leaves the server `offline`, and a second worker identity must not be mintable beside it. Revoke the live enrollment first (a `revoked` row no longer blocks). Every refusal reason answers with one identical body (the state is not echoed). Decision: fail-closed; no design reason for two concurrent worker identities per server is recorded, so none is allowed. The route is covered by `tests/integration/omes-enrollment-challenges-route.integration.test.ts` (real handler, real PostgreSQL).

Operational notes (`#1657` LOW-2): request signing has no channel binding, so the deployment must terminate TLS end to end to the origin and any proxy in front must not log worker request bodies.

**Producer status:** the OMES pull worker at its `main` now generates a real Ed25519 key and signs with `OMES-WORKER-SIG-V1` (`ahliweb/omes#362`); this module verifies that form as `omes-worker-sig-v1`. The pull worker's enrollment wire shape (base64 raw key, `challenge_signature` in the body) is still not the vendored `worker-enrollment.request`, so the end-to-end enrollment of a producer-built worker needs the contract re-sync (below).

`ahliweb/omes#197`'s `domain/contracts/` (`validateOmesContract`/`validateOmesContractText`, `scanForRawSecrets`, `getOmesStateMachine`, `OMES_CONTRACT_PIN`) is what all four routes validate every inbound envelope against before doing anything else — the wiring point its own header anticipated.

## Worker contract compatibility and deploy preflight (`ahliweb/awcms#1185`)

`omes_control` consumes the OMES worker wire contract only through the vendored, pinned snapshot in `contracts/v1/` - never from `omes/main` at request time. Three layers keep a release from running against a contract it was not reviewed against:

1. **`bun run contracts:omes:sync:check`** - every vendored file still hashes to what `PIN.json` lists (drift / stray file).
2. **`domain/contracts/compatibility.ts`** - the release's own, hand-written declaration: source commit, one **aggregate SHA-256 digest** over the PIN file map, the supported **worker range**, and the capabilities this consumer acts on. `contracts:omes:sync` rewrites `PIN.json` and its hashes together, so layer 1 stays green after an unreviewed bump; this file does not. Bumping the contract is therefore a deliberate edit here plus a row in the matrix below.
3. **`bun run omes:contract:preflight`** - offline, read-only, Bun-only (no network, SSH or shell-out). Runs layer 1, checks PIN against layer 2, checks that `openapi/awcms-public-api.openapi.yaml` still declares `/api/v1/omes/worker/{enroll,poll,result,heartbeat}`, and with `-- --worker <descriptor.json> [--require-digest]` evaluates a worker's `contract_version` / `omes_version` / `contract_digest` / `capabilities`. It is part of `bun run check`; run it from a repo checkout before a deploy that changes `contracts/v1/` or upgrades the host worker (the runtime image does not ship `scripts/`).

Fail-closed rules (`evaluateWorkerCompatibility`): a missing, non-string, unknown or future `contract_version`; a digest that is not exactly the declared one; a pre-release, build-tagged, unparseable or out-of-range `omes_version`; and a non-object descriptor are all `incompatible`. A capability outside the safe-operation allowlist is `unsupported_capability`, never a guessed success. A range is a necessary condition only - SemVer compatibility of the binary is never assumed.

| Item                         | Value (this release)                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract                     | `ahliweb/omes` `control-center/v1`                                                                                                                                         |
| Source commit                | `a4026e6338ce917dbd6771c7e1bf02c14e31c38f`                                                                                                                                 |
| Aggregate digest             | see `DECLARED_CONTRACT.aggregateDigest` in `compatibility.ts`                                                                                                              |
| Declared worker range        | `>=0.6.0 <0.7.0` (**declared**; only the lower bound has release evidence, and it is schema-level)                                                                         |
| Tagged-release evidence      | `ahliweb/omes` `v0.6.0` (commit `c7c3cf9d89090071a1690d209b7b86ad8ce03d49`), see `DECLARED_WORKER_EVIDENCE`                                                                |
| Worker contract digest       | `sha256:8188160e69074d87eb658dc64a69004b0e23a8a80e97033996e5c1668ce3d3f9` (producer formula, nine files; equal at `v0.6.0`, at the vendored commit and in this repository) |
| Verification status          | **schema-identical, runtime-unverified**: the worker v0.6.0 does not sign requests, no release publishes a manifest, `verifiedBuilds` is empty                             |
| Producer compatibility files | vendored from `ahliweb/omes` commit `c9940822523996ee184a25e063f36143389669e2` under `contracts/compatibility/v1/`, own `PIN.json`                                         |

Covered by `tests/omes-control-contract-consumer-compat.test.ts` (pure, no DB): pin/digest, range and unknown-version fixtures, a synthetic Ed25519 worker for all four routes (signature bound to path/body/nonce/tenant/worker/server, stale and future timestamp), the preflight against tampered or re-synced copies, the producer-formula digest recomputed from the PIN and cross-checked against the vendored producer fixtures, and mutation tests for the producer PIN (edited, stray, missing, re-synced file). The execution boundary is `tests/omes-control-execution-boundary.test.ts`, a **tripwire, not a sandbox**: it parses every code part (`.ts`/`.js`, `.astro` frontmatter and each `<script>`) of this module, its `/api/v1/omes/**` routes, its `/admin/omes/**` screens and every `scripts/*omes*` job script (nothing under `contracts/` is skipped) with `Bun.Transpiler`, takes module specifiers from `scanImports`, bans a closed list of identifiers (`Bun`, `Deno`, `globalThis`, `Function`, `eval`, `spawn*`, `exec*`, `fork`, `sendBeacon`, `WebSocket`, `EventSource`, `XMLHttpRequest`, `new Worker`, `.constructor`, `process.binding`) and the `bun`/`child_process`/`net`/`http` family of modules, allows `fetch` only as `fetch("/api/...")`, and pins the single legitimate egress (`ssrfSafeFetch` to the literal `https://api.github.com` base, in `application/repository-progress-poller.ts`, one call) so any other use of that wrapper is a finding. It is a list of known capability names, so an exotic route to the same capability not on the list is not claimed to be caught; every shape on the list has a required-red mutant.

**Code-vs-contract drift (`tests/omes-control-contract-code-drift.test.ts`, pure, no DB):** `OMES_OPERATION_CODES` must equal, in order, the vendored `operation-request` `operation` enum and the `worker-poll.response` `job.operation` enum, and be a subset of the broader `deployment.request` / `job-status.response` / `worker-result.request` enums (`checkOperationCodesAgainstContract`, run by `bun run omes:contract:preflight`, so it is part of `bun run check`). The same file calls the real `/worker/{enroll,poll,result,heartbeat}` handlers on their unauthenticated path and validates every HTTP 200 body against the pinned `*.response` schema; this found and fixed an `enroll` rejection that echoed an empty `tenant_id`/`server_id` (the schema requires the id pattern; non-conforming input is now answered as `unknown`). Required-red mutants: one code renamed in `operations.ts`, one operation renamed in the vendored schema, and one renamed response field in a handler. HTTP 413/429 bodies of poll/heartbeat/result are deliberately bare transport errors and are not validated against the 200 schema. The `job_available` poll body needs a leased job, so it is validated against `worker-poll.response` in the database-backed `tests/integration/omes-control-worker.integration.test.ts` (a real leased job from a real poll, with a renamed-field and an unknown-operation mutant on the same validator).

**How the evidence was obtained (reproducible, no network at check time):** in a checkout of the public `ahliweb/omes`, the nine worker contract files were hashed at tag `v0.6.0`, at commit `a4026e63...` and in this repository, and the producer's digest formula (sorted `path:sha256` lines, `sha256:` prefix) gave the same value three times. The same files at later producer commits differ (additive changes), so this evidence says nothing about any worker newer than `v0.6.0`. `bun run omes:contract:preflight` recomputes it from `PIN.json` on every run, so a contract re-sync that changes any of the nine files is refused until `DECLARED_WORKER_EVIDENCE` is re-derived.

**Not covered here, still open (#1185 stays open):** a published OMES release that carries a compatibility manifest (producer `ahliweb/omes#352`: the manifest is unsigned, not attached to any release, and `installer.status` is `not_published`) and the tag after `v0.6.0`; replaying the vendored `consumer-scenarios.json` against this consumer (needs a reviewed mapping of the producer's reason codes onto `CompatibilityReason`, and the vendored scenarios use the producer digest formula, not `aggregateContractDigest`); the OMES-Web consumer gate (`ahliweb/omes-web#20`) adopting one digest definition instead of three; canary/rollback evidence; the OMES-Web subtree **merge-commit** sync. DB-backed isolation for the worker-ingestion tables is covered by `tests/integration/omes-control-worker-ingestion-rls.integration.test.ts` (`awcms_omes_servers`, `awcms_omes_enrollments`, `awcms_omes_operation_requests`, `awcms_omes_jobs`, `awcms_omes_worker_nonces`, `awcms_omes_worker_results`, run as the real `awcms_app` login: ENABLE+FORCE, foreign-tenant read/UPDATE/DELETE affect zero rows, foreign-tenant INSERT refused, no tenant context gives zero rows, and a result cannot reference another tenant's job) plus tenant-substitution tests for the worker `result` and `heartbeat` routes (`enroll` and `poll` already had them). What stays open here is ABAC on the worker routes: they are session-free and authenticated by the signed envelope, so there is no ABAC decision to assert, and this is not claimed.

### Open decisions (need a maintainer / ADR, deliberately not decided here)

- **Worker request-signature scheme: decided, partly implemented.** ADR-0177 accepted option C (a scheme pinned per enrollment); this change implements the verifier for `omes-worker-legacy`, `omes-worker-sig-v1` and `omes-worker-sig-v2`, the `signature_scheme` column, and the context-binding enrollment proof. **Still open and deliberately not done here:** (1) re-vendoring `worker-enrollment.request` from the producer (base64 raw key, `public_key_algorithm`, `challenge_signature` in the body) and the matching `DECLARED_CONTRACT`/consumer-scenario re-pin; until then the proof travels in `X-Omes-Enrollment-Signature` and `DECLARED_WORKER_RANGE.maxExclusive` is NOT raised, and the worker `v0.6.0` evidence must not be read as enrollability; (2) the scheme choice is exposed on the issuance API and OpenAPI and new challenges default to `omes-worker-sig-v2` (#1664), but the admin screen `/admin/omes/enrollments` still sends no body (so it issues the default) and offers no scheme picker, and `omes-worker-legacy` is NOT refused for new challenges yet; (3) the `omes-worker-legacy` sunset: the owner decided on 2026-12-06 that it FOLLOWS THE RELEASE OF THE PRODUCER'S OMES WORKER (no fixed number of days, no date in this change); until that release carries v2 support legacy stays accepted, and once it exists the date is set relative to it and recorded in ADR-0177, after which refusing legacy for new challenges and removing the legacy form, dual acceptance and superseded pins are one change; (4) `X-Omes-Contract-Version` still selects the vendored body schema version and is unsigned (#1657 INFO-1; the signature version itself is bound to the enrollment record, not to that header); (5) confirming the producer details against a pinned producer commit.
- **Vendored source commit reachability.** The vendored source commit `a4026e63` is reachable only from a non-default producer branch, not from the producer's `main` or its `v0.6.0` tag. The digest evidence is anchored on the tag (the same files hash to the same value there), so the claim stays reproducible if that branch is deleted; re-pinning `DECLARED_CONTRACT.sourceCommit` to a commit on the producer's `main` or tag is deferred until the next contract re-sync, because it changes `PIN.json`, the aggregate declaration and the consumer scenarios together.

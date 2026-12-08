🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0181-crm-lead-access-is-confined-by-the-business-scope-of-its-pipeline-evaluated-at-the-chokepoint-with-uniform-refusal.id.md)

# ADR-0181 — CRM lead access is confined by the business scope of its pipeline, evaluated at the chokepoint, with uniform refusal

- **Status:** Accepted
- **Date:** 2026-12-06
- **Decision maker:** ahliweb (owner). Accepted by the owner on 2026-12-07 (owner decisions below; recorded on Issue #1739). The owner split this out of #1685 on 2026-12-06 (recorded on Issue #1685); this ADR is the "ADR first" step of Issue #1739. No code and no migration in this change.
- **Related:** Issue [#1739](https://github.com/ahliweb/awcms/issues/1739) (this decision), Issue #1685 (machine-credential intake, stays there), [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md) (a pipeline belongs to a business scope; a lead belongs to exactly one pipeline), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) I1 (a business scope is the unit of access), [ADR-0060](0060-business-scope-hierarchy-provided-by-tenant-admin.md) (scope facts at the chokepoint, the `office` hierarchy), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.md) (one chokepoint per handler), [ADR-0078](0078-a-grant-carries-its-own-scope.md) and [ADR-0080](0080-a-scoped-grant-covers-only-what-its-role-confers.md) (scoped grants), the port notes of Issue #180 (`businessScopeFacts`).

## Context

`crm_leads` is tenant-wide today. Every `crm_leads.*` permission is read as "any lead of the tenant" (README, "Deferred": "no lead is confined by business scope"). A pipeline already carries an opaque `(scope_type, scope_id)` (`sql/342`, nullable, with a format `CHECK`), and a lead belongs to exactly one pipeline whose id is immutable (`sql/344`). But nothing reads that scope as an authorization fact. Result: an operator whose access the tenant confined to one brand or office (an active non-tenant `awcms_business_scope_assignments` row, or a scoped grant) can still list, read, edit, assign, merge, convert and anonymise the leads of every other brand. Lead rows carry a display name and masked contact points, so this is a confidentiality gap between brands of one tenant, not only a tidiness issue.

What exists to build on, verified in `origin/main`:

- `evaluateAccess` takes an opt-in `resourceAttributes.requiredScopeType/Id` plus `businessScopeFacts` (`identity-access/domain/access-control.ts`). Absent opt-in, nothing changes. With opt-in and no covering fact it denies (`business_scope_unresolved`). Coverage is exact, descendant, ancestor, or a tenant-wide fact; `scopeFactQualifies` (ADR-0080) can only ever remove coverage, never add it.
- `authorizeInTransaction` resolves the facts (`resolveBusinessScopeFacts`) **only when the guard opts in and a `hierarchyPort` is supplied**. The base's real port is `officeScopeHierarchyPortAdapter`, which resolves only `office` and answers `resolved: false` for every other scope type.
- Three modules already confine rows this way (`channel_accounts`, `omnichannel_inbox`, `whatsapp_delivery`): `callerIsScopeConfined`, `coveredScopesFor` (candidates capped at 200, truncation only hides rows), and "tenant-wide means not confined **and** holding the key through a tenant-wide grant" (`holdsTenantWidePermissionKey`, because ADR-0080 keeps a scoped grant's keys tenant-level at the chokepoint).
- Interaction hazard found while reading: the confinement test is **cross-module**. Any active non-tenant assignment confines the caller for every module that asks. A person confined for WhatsApp brand A who today also has `crm_leads.leads.read` would, after this change, stop seeing tenant-wide leads and the leads of every other scope. That is the intended direction, but it is a visible behaviour change and the migration section below deals with it explicitly.
- The pipeline's `scope_type/scope_id` has **no immutability guard**: no code path updates it today, but the database does not refuse an UPDATE. A lead's scope that derives from it is only as stable as that column.

## Decision

### 1. Source of the fact: the lead's pipeline scope, one source

A lead has no scope of its own. Its scope **is** `awcms_crm_pipelines.(scope_type, scope_id)` of its `pipeline_id`. No scope column is copied onto the lead (rejected option A below). A pipeline with `scope_type IS NULL` is a **tenant-wide pipeline**, so its leads are tenant-wide leads.

Because the lead's scope now depends on the pipeline column, the implementation slice must make `scope_type`/`scope_id` of a pipeline **immutable once any lead references it** (a trigger in the style of `sql/344`, for every role including the table owner), and must keep refusing a scope that the hierarchy port cannot resolve when a pipeline is created. A scope that later stops resolving (office deactivated or deleted) makes the pipeline's leads **invisible to confined callers** (fail-closed, ADR-0060), never visible to everyone.

### 2. Who sees what

| Caller                                                                                                     | Lead of a scoped pipeline                                                | Lead of a tenant-wide pipeline |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------ |
| **Tenant-wide**: not scope-confined AND holds the permission key through a tenant-wide grant               | yes                                                                      | yes                            |
| **Confined**: any active, non-tenant, not-ended assignment, **including one that has not started** (#1270) | only if a started assignment or scoped grant covers the pipeline's scope | **never**                      |
| Neither (no grant)                                                                                         | no (chokepoint denies before any of this)                                | no                             |

"Confined" and "tenant-wide" reuse the exact definitions of `channel_accounts` (`callerIsScopeConfined`, `holdsTenantWidePermissionKey`). They are not reimplemented here; the implementation moves them to a shared helper in `identity-access` if a third consumer needs them, rather than copying a fourth time.

Coverage relations for leads are **`exact` and `descendant`**: holding an office covers the leads of the offices under it. `ancestor` is **not** accepted (a person of a child office must not see the leads of the parent unit) and the strictest default (`exact` only) is widened only by `descendant`, because tenants model a region over its branches and would otherwise have to assign every branch by hand.

### 3. Precedence of deny

The scope check is a **conjunct** added to the existing decision, never an alternative to it:

1. The chokepoint's existing order is unchanged: session, tenant, module enabled, RBAC key, ABAC (an explicit `deny` policy still wins), platform-scope gate, SoD for high-risk actions.
2. Scope coverage is evaluated **in the same `authorizeInTransaction` call** (`requiredScopeType/Id` plus `hierarchyPort`), so a scope deny and an ABAC deny are both written to the decision log by the one place that writes it. No handler composes a scope decision on its own (ADR-0063).
3. Nothing in the scope layer can turn a deny into an allow: `evaluateAccess` returns `allowed: false` on an uncovered scope and `scopeFactQualifies` is subtractive only. An ownership grant (ADR-0063) widens the **permission set**, not the scope; it does not cover a lead outside the caller's scope. (Owner-only access to leads is a different axis, not decided here.)
4. A high-risk action (`anonymize`, `merge`, `conversions`) requires the **held scope to be `resolved`** (existing rule): a deleted or stale office never authorises one.

### 4. Single-lead reads and writes: one uniform refusal

For every route addressed by lead id (`GET`, `PATCH`, `move`, `assign`, `touches`, `candidates`, `conversions`, `manual-conversions`, `merge` (both leads), `restore`, `anonymize`, and the lead-keyed `contact-link-evidence` and `merges`):

- The handler loads the lead, derives its pipeline scope, then decides coverage through the chokepoint. A lead that does not exist, is deleted, anonymised, **or is outside the caller's scope** answers the **same `404`** with the same body, headers and an indistinguishable timing shape (the lookup and decision run in the same order in every case). `403` is not used for scope, so a `403` can never mean "it exists, but not for you". This is the "no existence oracle" rule that the audit set for this programme.
- The decision log still records the true reason (`business_scope_unresolved`) for the operator reading the log; only the caller's response is uniform.
- **Replay of an `Idempotency-Key`** is keyed by the caller's identity as today, and a replay of a refused request replays the same `404`. A caller cannot learn that a lead exists by replaying a key that once succeeded for someone else.
- **Merge** names two leads and is already limited to one pipeline, hence one scope: both are covered or the answer is the `404`. **Assign**: the caller must cover the lead's scope; the new owner must be eligible under the same rule `omnichannel_inbox` uses for an assignee (a tenant-wide holder, or someone whose started assignment covers the scope). A lead is never handed to a person who cannot see it.
- **Intake** (`POST /leads`) names a pipeline; the pipeline's scope must be covered by the caller. A duplicate-source answer (`duplicate: true`, which today returns the existing lead) is only allowed to return the lead when the lead is covered; when it is not, the answer is a uniform `409` that carries no lead data and no id. The residual signal ("this source event key exists") is accepted and listed under Risks.

### 5. List endpoints: covered pipelines first, then one keyset query

A confined caller's `GET /leads`, `lookup`, `candidates`, the screen loaders and the contact-link-evidence list do **not** post-filter. They:

1. Resolve the caller's covered scopes once per request (held assignments and scoped grants, plus descendants through the port, at most 200 candidates, memoised per request, truncation only hides rows, as in `coveredScopesFor`), deciding per **distinct pipeline scope**, not per lead.
2. Resolve the covered **pipeline ids** (one query over `awcms_crm_pipelines` by scope pairs; the pipeline catalogue is small and already capped at 200 on the listing path).
3. Run the existing keyset query with `AND pipeline_id = ANY($covered)` and, for a tenant-wide caller, no extra predicate. A confined caller never gets a tenant-wide pipeline's leads (`scope_type IS NULL` pipelines are excluded from the covered set by construction).

If the covered set is empty the query is not run and the page is empty (a confined caller with nothing covered sees nothing, not everything). `includeDeleted`, the cursor, counts and any "total" are computed over the **same filtered set**; no unfiltered count is ever returned to a confined caller.

### 6. Query budget and index

- Added cost for a confined list: a fixed number of statements (confined? held scopes, scoped-grant keys, hierarchy resolution per held scope up to the cap, covered pipelines) that **does not grow with the number of leads**, plus the existing page query and contact-point read. A tenant-wide caller adds only the confined-check (memoised).
- The page predicate `tenant_id = $1 AND pipeline_id = ANY($2) ORDER BY created_at DESC, id DESC` is served by the existing `awcms_crm_leads_pipeline_category_idx` only when a stage category is filtered. Without a category filter the planner would walk `awcms_crm_leads_list_idx` and discard rows of other scopes, which degrades with tenant size. The implementation slice therefore adds a partial index `(tenant_id, pipeline_id, created_at DESC, id DESC) WHERE deleted_at IS NULL` (and the deleted-list counterpart of `sql/430`) **only if** the plan test shows the need; the plan assertion measures the planner with `enable_seqscan` left on (the lesson that "no Seq Scan" under `enable_seqscan=off` is vacuous).
- Budget tests (the `*-query-budget.integration.test.ts` pattern): query count for a confined list is identical at 10 and 1000 leads, and grows only with distinct held scopes up to the cap.

### 7. Migration of existing grants and callers

- **No data migration.** Existing roles, grants and assignments are untouched; every `crm_leads` permission is tenant-wide today, so a tenant-wide caller who is not confined sees exactly what they see now.
- **The behaviour change is for confined callers**, who currently see everything and will see only their scopes. To make it a planned change and not a surprise: (a) the slice ships a read-only **impact report** (`bun run crm-leads:scope-impact:report`, dry-run only) listing, per tenant, the confined callers holding `crm_leads.*` keys and how many leads of tenant-wide or uncovered pipelines they would stop seeing; (b) the PR and the release notes name the change; (c) a **rollback switch** `CRM_LEADS_SCOPE_ENFORCED` (default `true`, read before any query so OFF costs nothing, the ADR-0080 `SCOPE_NARROWING_ENABLED` precedent) exists for one release and is then deleted. Because OFF is fail-open, the switch is reported by `security:readiness` while it is OFF and the process logs a warning at start.
- A tenant that wants a regional lead pool keeps a **tenant-wide pipeline** and grants the pool's operators a tenant-wide `crm_leads` key while leaving them unconfined; this is expressible today and is the documented answer to "shared leads".
- Tenants created before the slice need no permission backfill (no new permission). The owner kept the existing keys (Owner decision 3), so no permission is added and no backfill is needed.

### 8. What this ADR does not touch

Machine-credential intake (#1685), owner-only access, `crm_follow_up` (its consumer reads leads through `CrmLeadPort` as a system actor; whether a follow-up task inherits a lead's scope is a separate decision: it inherits, in its own ADR (Owner decision 2)), reporting buckets, and any change to the event payloads.

### 9. Test plan (what the slice must prove, by mutation)

Each control below gets a test that goes **red when the control is broken** and is shown red in the PR, per the programme's audit rule. Tests that exercise a database role log in as that role.

| Mutation (temporary)                                                                    | Must redden                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| remove the `pipeline_id = ANY(covered)` predicate from the list                         | confined-list test (lead of another scope present, must be absent) and counts                                                                                                                          |
| treat `scope_type IS NULL` pipelines as covered for a confined caller                   | tenant-wide-lead test                                                                                                                                                                                  |
| accept `ancestor` relation                                                              | parent-unit test (child-office caller must not see the parent's lead)                                                                                                                                  |
| drop the tenant-wide-grant requirement (key from a scoped grant treated as tenant-wide) | scoped-grant-only caller test                                                                                                                                                                          |
| answer `403` (or a different body) for an uncovered lead                                | uniform-refusal test over every id-addressed route, comparing status, body, headers                                                                                                                    |
| an unresolved hierarchy treated as covered / truncation reveals more                    | unresolved-office and over-cap tests                                                                                                                                                                   |
| let a started-later assignment count as unconfined                                      | not-yet-started confinement test (#1270)                                                                                                                                                               |
| drop the immutability trigger on pipeline scope                                         | UPDATE of a referenced pipeline's scope as the app role must fail                                                                                                                                      |
| skip the scope check on one route                                                       | a **static gate** (in the style of `access-chokepoint-check`) listing every `crm-leads` route that reads or writes a lead and requiring the scope helper, which also asserts its own count is not zero |

Plus: a property test over the pure coverage function (no input turns an uncovered scope covered), the query-budget and plan tests of section 6, and an independent security review (this is an access module).

## Rejected options

**A. Copy `scope_type/scope_id` onto each lead at intake.** Faster filter, no join. Rejected as the primary design: two sources of one fact. A pipeline's scope and its leads' scopes could disagree after a data fix, and a stale copy is wrong in the permitting direction. Kept as the **fallback** if the budget and plan tests of section 6 fail with the pipeline-id filter, and then only together with the immutability trigger and a constraint tying the copy to the pipeline.

**B. Database row-level security by scope (a session GUC with the caller's covered scopes).** Defence in depth, but the hierarchy is resolved by an application port with a timeout and caps, so the GUC would be application-computed and trusted anyway; RLS would add a second place to keep in step with the chokepoint, and a mis-set GUC fails open or empty without a visible decision-log row. Not adopted now. Tenant isolation RLS (`FORCE`) is unchanged; this can be revisited if a second consumer needs row confinement below the application.

**C. Post-filter after fetching a page.** Breaks keyset pagination (short or empty pages), leaks through counts and timing, and wastes work. Rejected.

**D. Decide per lead through the chokepoint on lists.** N decisions per page, N decision-log rows, and a query count that grows with the page. Rejected for lists (per distinct scope instead). Single-lead routes already decide once.

**E. Only an ABAC dynamic policy (ADR-0033) with a scope attribute on the lead.** Needs every tenant to author policies, and with no policy the default is today's tenant-wide access, so the gap stays open by default. Rejected as the primary control; a tenant may still add a `deny` policy on top, and it keeps winning.

**F. Lead scope from the channel account or source touch.** A lead can have touches from several brands, so its scope would change as touches arrive. ADR-0153 already says a lead belongs to exactly one pipeline. Rejected.

**G. Treat a lead without scope as visible to every confined caller.** Fail-open for the very rows no scope holder owns. Rejected; tenant-wide leads belong to tenant-wide callers.

## Consequences

- Positive: brand/office confinement becomes real for leads, with the same semantics operators already know from channel accounts and the inbox; default-deny and deny-overrides-allow are untouched; no new permission.
- Cost: every id-addressed route gains a load-then-decide step; a confined list gains a bounded, lead-count-independent set of statements; one trigger and possibly one index.
- Negative: confined callers lose visibility on rollout (planned, reported, switchable for one release). The rollback switch is fail-open by nature and is why it is short-lived and reported.

## Risks

- **Existence signal through intake dedupe.** A uniform `409` still tells a confined caller that a source event key exists in another scope. Accepted: it carries no lead data, and the alternative (silently creating a second lead) breaks the idempotent-intake guarantee of ADR-0153.
- **Hierarchy port coverage.** Only `office` resolves. A pipeline scoped to any other `scope_type` is confined-invisible until a resolver exists for it; tenants must scope pipelines to offices. Surfaced in the impact report.
- **Cross-module confinement.** Confinement for WhatsApp brands now also confines CRM. This is by design (one definition, not one per module) and is the migration's main communication task.
- **Truncation at 200 candidates** hides rows rather than showing more; a caller with more than 200 held scopes sees a subset. Same bound as the other modules.

## Owner decisions (2026-12-07)

The owner answered the five open questions on 2026-12-07 (recorded in Issue #1739) and chose the recommended option on each:

1. **Rollback switch**: ship `CRM_LEADS_SCOPE_ENFORCED` for one release.
2. **`crm_follow_up`**: a follow-up task or rule inherits the lead's scope for who may see it, decided in its own ADR.
3. **Permission split**: keep the existing `crm_leads.leads.*` keys with no backfill; no separate "see tenant-wide leads" key.
4. **Descendant coverage**: `exact` + `descendant`, not `exact` alone.
5. **Intake duplicate for a confined caller**: a uniform `409` without lead data.

## Implementation status (Issue #1739)

Implemented on branch `security/1739-crm-leads-business-scope`; the decisions above are unchanged. What the implementation settled, so the next reader does not have to rediscover it:

- **Where.** `crm-leads/application/lead-scope.ts` is the single place; every id-addressed route calls it before its idempotent runner, every list passes the covered pipelines into its page query, and the admin loaders reach it through the same actor (`CrmLeadsScreenContext` carries the request-shaped fields, so a screen that omits them does not compile). The two questions every row-confining module asks (confined? which scopes are held, with descendants?) moved to `identity_access/application/business-scope-confinement.ts` (the "fourth consumer" of section 2); `channel_accounts` now calls it instead of its own copy, with the same SQL.
- **Tenant-wide callers are not asked.** The evaluator denies a required scope when no fact covers it, and a tenant-wide operator typically has no assignment at all, so a tenant-wide caller (not confined AND holding the key tenant-wide) skips the scope question; every other caller asks it.
- **A pipeline's scope that does not resolve** hides its leads from confined callers (section 1) by an explicit resolve per distinct scope, because the evaluator alone would still accept the exact scope of a stale assignment for a non-high-risk action.
- **Pipeline creation** did not check the scope before this change (the ADR said "keep refusing", which assumed it did): it now answers `422 SCOPE_UNRESOLVED` for a scope the hierarchy port cannot resolve. `sql/740` is the immutability trigger of section 1.
- **No index.** The plan test (`crm-leads-scope-query-budget.integration.test.ts`) shows the existing `awcms_crm_leads_pipeline_category_idx` serves `pipeline_id = ANY(covered)` through its `(tenant_id, pipeline_id, ...)` prefix: no sequential scan, index entries read within a small multiple of the covered rows although the covered leads are the oldest. Section 6 allowed an index only if needed, so none was added.
- **Publishing a pipeline revision follows the pipeline's scope (pre-merge audit HIGH-1).** `POST /pipelines/{id}/revisions` reads the pipeline's leads (`409 STAGES_IN_USE` names the occupied stages), moves them (`stage_migrated`) and answers how many, so it is a lead surface and is NOT exempt from the gate. It decides `pipelineVisible` with the `configure` guard BEFORE the idempotent runner: a caller confined to one office gets the same `404 Pipeline` an unknown id gets for another office's pipeline AND for a tenant-wide pipeline, with no stage keys, no count and no lead moved (also on a replayed `Idempotency-Key`). A caller confined to one office therefore cannot publish a revision of a pipeline outside its scope. The first draft of the gate exempted this route ("the lead rows are not read back"), which was wrong.
- **Static gate** `bun run crm-leads:scope:check` (in `bun run check`): routes and loaders are DISCOVERED from the tree, so a new route is covered the day it lands; it asserts its own count is not zero and equals the discovered count minus the written exemptions. It accepts ONE handler shape (`export const <METHOD> =`; `export async function`, `ALL`/`OPTIONS`/`HEAD`, re-exports and default exports are findings, never exemptible) and counts a helper only when it is CALLED in code that can run (judged after `Bun.Transpiler`: not in a comment, a string, a folded `if (false)`, after a `return`, in an unused local function, or in another top-level statement). It cannot judge whether the result of the call is used; the integration tests do.
- **Mutation proof** of the nine controls of section 9 is recorded on the pull request (each control was broken, the named test went red, the control was restored).
- **Bounded, with two honest costs.** A cap of 200 bounds LISTS (truncation only hides); a single lead is decided by the chokepoint without a cap. A confined list's statement count does not grow with the number of leads but grows superlinearly with the held scopes that carry a pipeline (each scope decision is a full chokepoint call; business-scope facts are deliberately not memoised). Measured: 30 statements for one held scope, 75 for three.
- **Follow-up, not done here (Owner decision 2):** `crm_follow_up` inheriting the lead's scope is its own ADR (tracked in a separate issue).
- **One release.** `CRM_LEADS_SCOPE_ENFORCED` and its three voices (`security:readiness`, `config:validate`, a log error on first use) are deleted in the release after this ships.

## Addendum (Issue #1820, 8 December 2026): the cap is 25, and what truncation means

Owner decision of 8 December 2026 (mitigate now, memoise later). The "cap of 200" of the bullet above is **superseded by 25** (`MAX_COVERED_PIPELINES`): a confined list considers at most 200 held-scope candidates but filters on at most **25 covered pipelines** (active ones first, then by id). Measured as executed statements, a list costs about decisions x held scopes x 3.2: 401 for ten held scopes, 2,501 for thirty and 4,841 for sixty once capped; the worst case is about 16,000 (25 decisions x 200 candidates), against about 10^5 at the old cap. Semantics, so the next reader does not have to infer them:

- Truncation only HIDES leads from a list and from the per-stage counts (they share the covered set); it never shows more, and it is logged once per request (`crm_leads.scope.covered_truncated`: tenant id, cap, candidate count, no person).
- A list that NAMES a pipeline (`?pipelineId=`, and the screen's pipeline filter, and the per-stage counts of a named pipeline) decides that pipeline directly through the same chokepoint decision, so a covered pipeline beyond the cap is still listed and counted exactly. A single lead is decided by the chokepoint without a cap, as before.
- The ALLOW rows of the list's candidate probes are not written to the decision log (`recordDecision: false`); a deny always is, and the single-lead decisions still log both.
- `includeDeleted`: each row is judged by its own state. A live row follows the cover of `leads.read`; a deleted row follows the key that opened the deleted listing (`leads.restore`, else `leads.delete`). The key that opens the door never widens what `leads.read` shows and never steps over an ABAC deny of it (section 3).
- Memoising the caller's scope facts in the chokepoint (which would remove the dependence on held scopes) is a change of the chokepoint and needs its own ADR; it is NOT decided here.

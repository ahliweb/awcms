🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0194-the-lead-funnel-reporting-projection-is-an-aggregate-table-of-crm-leads-with-a-code-constant-definition-version-rebuilt-from-the-transitions-and-confined-by-pipeline-scope.id.md)

# ADR-0194 — The lead funnel reporting projection is an aggregate table of `crm_leads` with a code-constant definition version, rebuilt from the transitions and confined by pipeline scope

- **Status:** Accepted (2026-12-17)
- **Date:** 2026-12-16
- **Decision maker:** ahliweb (owner). The four decisions below were taken by the owner on 2026-12-16 through the standard choice dialog (both recommended options) and recorded on Issue #1681. This ADR is the "short ADR first" the owner asked for; the owner accepted it on 2026-12-17 through the standard choice dialog, after its implementation had landed in PR #2149 as described here (recorded on Issue #1681).
- **Builds on:** [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md) (section 4 "Metrics are provable", L10, test T-R1), [ADR-0181](0181-crm-lead-access-is-confined-by-the-business-scope-of-its-pipeline-evaluated-at-the-chokepoint-with-uniform-refusal.md) (section 5, lists; section 8 left "reporting buckets" to a later decision, which this is), [ADR-0189](0189-leads-past-their-retention-window-are-anonymised-autonomously-by-a-definer-function-floored-in-the-database-and-a-converted-lead-only-loses-its-free-text.md) (the definer-function pattern).
- **Related:** Issue [#1681](https://github.com/ahliweb/awcms/issues/1681), Issue #1166.

## Context

ADR-0153 requires that a funnel count be computed from the immutable transition events with a **definition version** attached, reproducible by a query, bucketed by the business scope's IANA time zone, and consumed downstream (awcms-one #464) without being recomputed differently. Issue #1681 builds that projection.

What the existing `reporting` projection engine can and cannot do (verified in `src/modules/reporting` and `ProjectionDescriptor`):

- It keeps ONE non-negative counter per `(tenant, projection, metric key)`, and the metric keys are fixed in the descriptor. There is no dimension: no pipeline, no pipeline revision, no day bucket, no business scope.
- So it cannot express "per pipeline revision per business-zone day", and any figure it produced would be a tenant-wide total that a caller confined by ADR-0181 must not read.
- Extending the engine with dimensions is a change to a foundation layer other modules depend on, far outside this issue.

Two more facts shaped the design:

1. `awcms_crm_lead_transitions` is append-only (a correction is a new row), carries `occurred_at` and `recorded_at`, and has no personal data of its own once the free-text `reason` is erased, so counts over it survive an erasure unchanged (ADR-0153 section 7).
2. The worker role holds no privilege on the lead tables on purpose (ADR-0187 O2, ADR-0189); anything it does must go through a narrow definer function.

## Decision

1. **A dimensioned aggregate table owned by `crm_leads`**, not a `reporting` descriptor. `awcms_crm_lead_funnel_daily` holds one count per `(tenant, pipeline, pipeline revision, business-zone day, transition kind, target category, definition version)`, plus a per-tenant state row. The `reporting` engine is not changed. Both tables are `FORCE` row level security, tenant isolated, and the request role may only read them.
2. **Metrics v1.** The count of transitions per target category (the funnel), per `kind` (`created` is leads born, `converted` is conversions, and so on), per day per pipeline revision. Nothing else; no lead, person, reason, actor, source or attribution is copied. The **holiday bucket of T-R1 is deferred**: no holiday calendar source exists, and inventing one here would be a product decision. It is on the README's Deferred list.
3. **The day is the date of `occurred_at` in the IANA zone of the transition's pipeline** (`awcms_crm_pipelines.time_zone`, never updated after creation). A zone name PostgreSQL does not know is bucketed in UTC rather than failing the refresh. `from` and `to` of a request are calendar days compared to the stored date, never converted, so a report reads the same whatever zone the viewer is in.
4. **Definition version.** An integer constant in code (`CRM_LEAD_FUNNEL_DEFINITION_VERSION`), stamped on every row and returned on every response next to `asOf`. **Raising it means a full rebuild under the new version:** the refresh sees that a tenant's state row carries another version, deletes EVERY row of the tenant (older versions included, in the same transaction) and recomputes from the transitions. No row of an older version outlives a rebuild and none is ever served: the read filters on the current version. Changing what a figure means without raising the constant is a defect. What a version 1 figure is: one count per transition row, correction rows included, bucketed as in decision 3.
5. **Rebuildable, and the rebuild is the truth.** The refresh function recounts a bucket from the transition table and OVERWRITES it (never adds a delta), so a repeated or overlapping pass cannot double count. An incremental pass recounts the buckets that transitions recorded after the watermark (minus a one hour overlap for transactions that commit late) fall in; a first run, a changed version or `--rebuild` recomputes the tenant. A test proves that the incremental figures, a forced rebuild and an independent recount in plain SQL are equal, and that a tampered projection is repaired by a rebuild.
6. **One writer, a pinned boundary.** Only `awcms_crm_lead_funnel_refresh` (SECURITY DEFINER, owned by the NOLOGIN, memberless, NOBYPASSRLS role `awcms_crm_lead_funnel_builder`) writes the projection. `awcms_worker` holds EXECUTE on it and no privilege on the three tables; the function refuses any tenant but the transaction's. The owner role reads seven transition columns (no lead id, reason or actor) and three pipeline columns, and has column privileges on the two projection tables plus table-level DELETE on the daily table (a rebuild deletes the tenant's rows). `security:readiness` pins the function body, owner and EXECUTE list, holds the role to exactly those privileges and checks the worker has none; a test turns the pin red when a privilege is added.
7. **Refresh through a scheduled job, not the `reporting` projections job.** `crm-leads:funnel:refresh` runs every 15 minutes for every ACTIVE tenant (a suspended tenant has no reader; it catches up on its first pass after reactivation, because the watermark is old and the overlap re-reads only what it missed, or a rebuild if the version changed). It follows the job pattern (descriptor with schedule, generated crontab, env allowlist, work-class registry, shared runner with advisory lock, timeout and telemetry). `--dry-run` performs the same refresh and rolls it back, so its figures are exactly what a real run would write.
8. **The read endpoint and confinement (ADR-0181).** `GET /api/v1/crm-leads/reports/funnel`, guarded by a new permission `crm_leads.reports.read` (seeded by `sql/953`, enforced by the route, tenant-scoped so a new tenant's owner receives it). The projection is per pipeline, so the safe behaviour is available and is chosen:
   - A **tenant-wide caller** (not confined AND holding the key through a tenant-wide grant) is answered from every pipeline of the tenant, tenant-wide pipelines included.
   - A **confined caller** is answered ONLY from the pipelines whose scope it covers, resolved by the same helper as the lead list (`coveredPipelineIds`, `exact` and `descendant`, truncation only hides rows). Never another scope's figures, never a tenant-wide pipeline, never a tenant-wide total, and the totals it receives are sums over its covered pipelines only.
   - A confined caller that **covers nothing**, or **names a pipeline it does not cover, a tenant-wide pipeline, or one that does not exist**, gets the uniform `404` of the lead routes (same body and headers), so it cannot tell "nothing of yours" from "no such pipeline" and learns no count. A tenant-wide caller naming a pipeline that does not exist gets an empty `200`.
   - A gate (`crm-leads:scope:check`) requires the route to name `scopedFunnelReport` and forbids a handler from calling the raw read.
9. **Bounded.** The window is at most 92 days (both ends inclusive; default the 30 days ending tomorrow in UTC so the current day of a zone ahead of UTC is included); a response carries at most 5000 cells and says `truncated` when more existed (the totals stay exact); the read runs exactly three statements whatever the tenant holds, and the incremental refresh reads the new rows' buckets through indexes (`awcms_crm_lead_transitions_recorded_idx` and `awcms_crm_lead_transitions_bucket_idx`, added by `sql/953`), not the table. Both are measured by an integration test.

## Rejected options

- **A `reporting` `ProjectionDescriptor`.** It would have given freshness and rebuild endpoints for free, but its counters have no dimension: it could only produce tenant-wide, all-time, dimensionless numbers, which cannot carry a revision, a day or a scope, and would give a confined caller a tenant-wide total.
- **Extending the reporting engine with a dimension column.** Reusable, but a foundation change (a new ADR, a module-contract bump, engine and registry changes) far larger than this issue.
- **Computing the funnel live on every request.** Reads the whole transition history per request; the cost grows with the tenant.
- **A holiday bucket now.** There is no calendar source; deferred.
- **Giving `awcms_worker` read access to the transitions and writing from TypeScript.** The worker has no privilege on the lead tables by design (ADR-0187 O2).

## Consequences

- Positive: every figure names its definition version; the projection can be rebuilt from the transition table and a test proves parity; a confined caller learns nothing outside its scope; the worker's privileges do not grow; the reporting engine is untouched.
- Cost: two small tables, two indexes on the transition table, one definer function, one job; a reporting figure here is not visible to the generic `reporting` freshness and rebuild endpoints (it has its own `asOf`, `--rebuild` and the job's telemetry).
- Negative: a projection per module is a pattern the `reporting` engine does not cover; if a second module needs dimensioned aggregates, extending the engine becomes worth its own ADR.

## Risks and open points

- **A transaction open for more than an hour** whose rows are recorded before the overlap can be missed by an incremental pass; the next `--rebuild` or version change repairs it. The overlap is a constant in the function.
- **Small counts can single out a person.** There is no minimum-count suppression: a day bucket of 1 for one pipeline, revision, kind and category is visible to anyone holding `crm_leads.reports.read`, and combined with knowledge of who acted that day it can identify them. This is an insider-only risk accepted with the per-day, per-revision design; suppression would be a definition-version change.
- **First run of a large tenant** is one aggregate pass over its transitions (indexed by tenant; no row is returned to the application).
- **`security:readiness`'s remaining failures in an empty environment** (secrets, MFA, app role) are environmental and unrelated.
- The tenant's zone cannot change a bucket after the fact because the pipeline zone is never updated; if that ever changes, a rebuild is required and this ADR must be amended.

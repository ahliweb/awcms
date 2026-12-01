🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](data-fusion-lineage-research.id.md)

# Data fusion and lineage for the intelligence foundation — fit/gap and specification proposal

- Version: 0.1.0
- Date: 2026-12-01
- Status: PROPOSED research, pre-Gate 9. It does not supersede any ADR and authorises no product implementation or deployment. Gate 9 and Gate 15 still apply.
- Issue: #1534 (research only). Neighbours that stay separate: #1535 (ledger and AI-assisted bookkeeping), #1536 (security finding contract), #1544 (module data ownership and tenant-safe referential integrity).
- Evidence snapshot: `main` at commit `7ab74de9df7d` (2026-12-01), static reading only; nothing in this document was executed against a database.
- Prior art in this repository: [independent intelligence reference](../research/independent-intelligence-reference-2026-11-28.md) (IND-03 event normalisation, IND-06 risk/evidence/case). This document refines the metadata/lineage part of it and does not repeat its licence register.
- Status vocabulary used below: **verified** (read in code or primary source in this session), **assumed** (reasoned, not confirmed), **planned** (to be done at implementation, after Gate 9), **deferred** (consciously postponed).

## 1. Independence and intellectual property

The trigger was a public description of a commercial product. Only general functional concepts (a metadata catalogue, provenance, relations between records, quality rules) and open standards are used. No vendor code, UI, assets, SDK, data, rules or reverse engineering; no new dependency; no real data; no access without permission. No formal clean-room claim. Contributor provenance for this text: written by an AI agent from the repository and the sources in section 9; the maintainer reviews it.

## 2. Verified baseline (what already exists)

| Capability                       | Evidence (file:line)                                                                                                                                                                                                         | Status   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Tenant-scoped audit trail        | `sql/007_awcms_audit_logging_schema.sql:1-16` (columns actor, module_key, action, resource_type/id, severity, attributes jsonb, correlation_id); `sql/017_awcms_enforce_rls_force.sql:52` FORCE RLS                          | verified |
| Audit append-only for app role   | `sql/408_awcms_audit_events_append_only_for_app_role.sql:1-40` (UPDATE/DELETE/TRUNCATE revoked from `awcms_app`; purge runs as `awcms_worker`)                                                                               | verified |
| Event outbox with causality      | `sql/009_awcms_domain_event_runtime_schema.sql:101-125` (`event_sequence`, `aggregate_type/id/version`, `correlation_id`, `causation_id`, `producer_module`, `schema_ref`, `occurred_at` vs `recorded_at`, payload ≤ 64 KiB) | verified |
| Consumer idempotency             | `sql/009_...:228-240` unique `(tenant_id, consumer_name, event_id)`; delivery/replay tables at `:158`, `:269`                                                                                                                | verified |
| Payload guard and redaction      | `src/modules/domain-event-runtime/domain/envelope.ts:27,100-125` (size cap, credential-shaped keys rejected); `domain/payload-redaction.ts:20`                                                                               | verified |
| Dedup by source event id         | `sql/154_awcms_omes_control_schema.sql:258-272` (`source_event_id`, unique `(tenant_id, server_id, source_event_id)`) — the existing pattern for externally sourced evidence                                                 | verified |
| Freshness computed live          | `src/modules/reporting/domain/freshness.ts:1-60` (status derived from `lastSuccessAt` and `now`, never stored; never-succeeded = stale); `module-contract.ts:578-604` (`ProjectionDescriptor`, `ProjectionFreshnessPolicy`)  | verified |
| Heartbeat staleness              | `src/modules/omes-control/domain/staleness.ts:9-26` (no heartbeat = stale)                                                                                                                                                   | verified |
| Retention and legal hold         | `sql/055_awcms_data_lifecycle_schema.sql:30` (legal holds), `:119` (archive manifests), `:176` (runs); `data-lifecycle/domain/legal-hold.ts:23-52`                                                                           | verified |
| Scoped grants / policy authoring | `sql/102_awcms_access_policies_schema.sql:65,152,162,189` (policies and events, FORCE RLS); ABAC via `authorizeInTransaction` (AGENTS.md rule)                                                                               | verified |
| Generic metadata catalogue       | none found: no table with a `classification` or `purpose` column for data sets in `sql/` (grep by name only)                                                                                                                 | verified |
| Lineage between derived records  | none found beyond `correlation_id`/`causation_id` on events and audit rows                                                                                                                                                   | verified |
| Quality rules engine             | none found                                                                                                                                                                                                                   | verified |

## 3. Fit/gap and disposition

| Need                                    | Disposition                                                                                                                                                                                        | Status   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Evidence and event record with identity | **Reuse** `domain-event-runtime` outbox/consumers and the `source_event_id` dedup pattern                                                                                                          | planned  |
| Metadata catalogue (what data exists)   | **Extend** with a small tenant-scoped registry owned by one module (candidate: `reporting`, whose projection descriptors are already registry-validated); admission needs its own ADR, not decided | planned  |
| Provenance of derived values            | **Extend**: a per-record provenance relation modelled on W3C PROV (entity, activity, agent; derived-from, generated-by) as plain PostgreSQL tables                                                 | planned  |
| Quality rules                           | **Defer**: only declarative checks (not-null, range, freshness, uniqueness per source) after the catalogue exists; no rule DSL now                                                                 | deferred |
| Cross-tenant fusion or central lake     | **Rejected**: no cross-tenant warehouse; any sharing needs an explicit, scoped, expiring grant                                                                                                     | planned  |
| Graph or vector database                | **Defer** until the PostgreSQL evaluation in section 5 fails a measured threshold                                                                                                                  | deferred |

Owner (proposed): module owner of the chosen host module plus the security reviewer for `access`. Dependencies: ADR-0013 section 6 (single writer), ADR-0011 (capability ports), the retention registry. Rollback: delete the research files (no runtime effect); for any future table, expand/backfill/reconcile/contract with the migration immutable once applied. Monitoring (planned): per-source ingest lag, quarantine count, conflict count, stale-source count, using the live-freshness pattern above.

## 4. Proposed fusion record (specification, not a schema)

Required attributes per observation: `tenant_id`, `source_id`, `source_record_id`, `observed_at` (when the source says it happened), `ingested_at` (database-assigned, never client-supplied), `classification`, `purpose`, `confidence` (0..1, bounded), `schema_version`, `evidence_digest`, `grant_id` (scope under which it was collected). Rules (all **proposed**):

1. Identity: `(tenant_id, source_id, source_record_id)` is unique; a repeat with the same digest is a no-op, a repeat with a different digest is a conflict, never an overwrite.
2. `observed_at` may not be in the future beyond a documented skew; `ingested_at >= observed_at - skew` is not required (late data is legal) but late arrival is counted.
3. Staleness is computed at read time from `observed_at` and the source's declared freshness window; unknown/never observed is `stale`, never `fresh` (same rule as `freshness.ts`).
4. Conflict between sources is resolved by a declared, deterministic precedence (source rank, then newer `observed_at`, then higher `confidence`, then lowest `source_id`); the losing observation is retained with its reason, not deleted.
5. A read requires a permission and a matching purpose; a purpose not granted returns the same "not found" as a missing record.
6. Revocation of a grant stops new use immediately; retention follows the lifecycle registry and legal hold.
7. Sensitive attribute values are masked in logs and responses; digests, not payloads, go into events.

## 5. PostgreSQL before graph or vector (evaluation plan)

Hypothesis (**assumed**): lineage depth in a business back-office is shallow and bounded, so PostgreSQL recursive queries suffice. PostgreSQL documents `WITH RECURSIVE` with a `CYCLE` clause for cycle detection and `SEARCH` for ordering ([PostgreSQL 18 queries-with](https://www.postgresql.org/docs/18/queries-with.html), opened this session; verified). Evaluation, to run after Gate 9 on synthetic data: lineage edges at 10^4, 10^5, 10^6 per tenant; depth 3, 8, 20; p95 for "all ancestors of X" and "all descendants of X" with a bounded depth; plan inspection with a tenant parameter bound like the real caller; cost of the tenant-leading composite index. Decision rule (proposed): adopt a graph store only if p95 exceeds the interactive budget set by the owner at realistic volume **and** a PostgreSQL index/materialisation change cannot recover it. Vector search is out of scope: no fusion requirement here needs similarity retrieval; revisit only with a concrete retrieval use case and an ADR.

## 6. Synthetic dataset and scenarios (specification)

Data are fictional. Example rows (not to be loaded anywhere now):

| source_id | source_record_id | observed_at | ingested_at | classification | purpose          | confidence | digest |
| --------- | ---------------- | ----------- | ----------- | -------------- | ---------------- | ---------- | ------ |
| src-a     | r1               | 10:00       | 10:01       | internal       | stock-count      | 0.9        | d1     |
| src-a     | r1               | 10:00       | 10:02       | internal       | stock-count      | 0.9        | d1     |
| src-a     | r1               | 10:00       | 10:03       | internal       | stock-count      | 0.9        | d2     |
| src-b     | r1'              | 10:05       | 10:06       | internal       | stock-count      | 0.6        | d3     |
| src-c     | r9               | 03:00       | 12:00       | restricted     | staff-attendance | 0.8        | d4     |

| ID  | Scenario                                                                 | Expected result                                                           |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| L01 | rows 1 and 2 (same digest replayed)                                      | one stored record; second call a no-op; idempotent response               |
| L02 | row 3 (same identity, different digest)                                  | conflict recorded, original unchanged, audit entry written                |
| L03 | src-a vs src-b on the same subject                                       | deterministic winner per rule 4, loser retained with reason               |
| L04 | no observation past the window                                           | status stale; never-observed source also stale                            |
| L05 | row 5 arrives nine hours late                                            | accepted, counted as late, ordering by `observed_at` not `ingested_at`    |
| L06 | tenant A reads tenant B record by guessed id (same logical id in both)   | not found, indistinguishable from missing; FORCE RLS holds as non-owner   |
| L07 | caller with read permission but without the purpose grant                | same uniform denial as L06                                                |
| L08 | grant revoked or expired between two reads                               | second read denied                                                        |
| L09 | role without ingest permission posts an observation                      | denied by default (ABAC default-deny)                                     |
| L10 | malformed record (missing source_id, confidence 1.7, future observed_at) | quarantined with counted reason; no partial write                         |
| L11 | provenance cycle A derived-from B derived-from A                         | cycle detected and rejected or flagged, query terminates                  |
| L12 | restricted value in payload                                              | masked in logs and responses; event carries digest only                   |
| L13 | retention expiry with an active legal hold                               | row retained; without the hold, purged by the worker role only            |
| L14 | high-volume tenant over the batch limit                                  | every row eventually processed; one tenant's failure does not stop others |

Each control above needs a test that goes red when the control is broken (mutation proof). This document runs none of them.

## 7. Threat and control trace (proposed)

| Requirement               | Threat                                | Control                                                | API/data/UX surface (future) | Test/evidence |
| ------------------------- | ------------------------------------- | ------------------------------------------------------ | ---------------------------- | ------------- |
| Source identity and dedup | replay inflates facts; tampering      | unique identity plus digest compare                    | ingest endpoint (idempotent) | L01, L02      |
| Tenant isolation          | cross-tenant read through guessed id  | tenant column, FORCE RLS, composite tenant FKs         | all tables                   | L06           |
| Purpose limitation        | data reused beyond collection purpose | purpose in grant and in read check                     | catalogue read screen        | L07, L08      |
| Freshness honesty         | silent staleness presented as current | status computed at read from timestamps                | freshness badge              | L04, L05      |
| Evidence integrity        | edited evidence                       | digest, append-only for the app role (pattern sql/408) | audit view                   | L02           |
| Availability              | one bad source blocks the batch       | per-source isolation, bounded sweeps                   | job                          | L10, L14      |

## 8. Open points for the owner

1. Which module hosts the catalogue (reporting vs a new module)? Needs an admission ADR; none exists.
2. Interactive latency budget for lineage queries (needed for the section 5 decision rule).
3. Whether `classification` reuses an existing vocabulary; none was found in `sql/`.
4. Legal review of purpose and retention under UU 27/2022 (page exists on peraturan.bpk.go.id; article text not read here: assumed, needs verification).

## 9. Source and licence register

All standards are cited as concepts; no text is copied. SPDX identifiers from the [SPDX License List](https://spdx.org/licenses/) (version 3.29.0, 2026-09-16, opened this session).

| Source                                                                                                | Version/date               | Licence/terms                  | Status at 2026-12-01                                                                            |
| ----------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------- |
| [W3C PROV-O](https://www.w3.org/TR/prov-o/)                                                           | Recommendation, 2013-04-30 | W3C document licence (assumed) | verified (classes Entity/Activity/Agent; wasGeneratedBy, used, wasDerivedFrom, wasAttributedTo) |
| [PostgreSQL 18 queries-with](https://www.postgresql.org/docs/18/queries-with.html)                    | 18                         | PostgreSQL Licence (assumed)   | verified (`CYCLE`, `SEARCH`)                                                                    |
| Hall and Llinas (1997), [doi:10.1109/5.554205](https://doi.org/10.1109/5.554205)                      | 1997                       | publisher                      | assumed (not opened; concept of data fusion only)                                               |
| [PostgreSQL 18 row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)                 | 18                         | PostgreSQL Licence (assumed)   | verified (integrity checks bypass row security)                                                 |
| UU 27/2022 PDP, [peraturan.bpk.go.id](https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022) | 2022                       | public law                     | assumed (existence only; articles not read)                                                     |

No software, model, dataset or SDK is admitted by this document; there is nothing to add to an SBOM.

## Changelog

### 2026-12-01 - v0.1.0

- Initial fit/gap, specification, synthetic scenarios and source register for #1534. Evidence pinned to `7ab74de9df7d`.

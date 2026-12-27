🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](security-finding-contract-research.id.md)

# Neutral security finding and remediation contract — fit/gap and specification proposal

- Version: 0.1.0
- Date: 2026-12-01
- Status: PROPOSED research, pre-Gate 9. It does not supersede any ADR, admits no module, and authorises no scanner, scan, installation or deployment. Gate 9 and Gate 15 still apply.
- Issue: #1536 (research only). Neighbours that stay separate: #1534 (data fusion and lineage), #1535 (ledger and AI bookkeeping), #1544 (module data ownership).
- Evidence snapshot: `main` at commit `f5ccee96585a` (2026-12-01), static reading only; no SQL or test below was executed for this document.
- Prior art: [independent intelligence reference](../research/independent-intelligence-reference-2026-11-28.md) (SEC-001..SEC-015 safety tests; IND-01/03/06; licence dispositions). This document specifies the generic finding contract and does not repeat that register.
- Status vocabulary: **verified** (read in code or a primary source this session), **assumed**, **planned** (after Gate 9), **deferred**.

## 1. Independence and intellectual property

Triggered by public descriptions of a commercial security product. Only generic concepts (scope grant, finding, evidence, risk decision, retest) and open standards are used. No vendor code, UI, assets, SDK, rules, templates, IOCs or data; no reverse engineering; no use of any third-party tool as an oracle; no new dependency; no real target; no scan of any system. This is **not** a scanner or SOC design: no scan runner on the application request path, no automatic blocking, no automatic fix push. No formal clean-room claim. The licence dispositions in the prior document are carried over unchanged and **not re-verified** here; no tool is approved. Written by an AI agent from the repository and the sources in section 9; maintainer review required.

## 2. Verified baseline

Negative finding first: **no finding, scope-grant, evidence or retest object exists.** A name search of `sql/` and `src/` for "finding" returned only comments and unrelated hits (for example audit-finding references in migration comments).

| Capability                               | Evidence (file:line)                                                                                                                                                                                                                                                                                                                | Status   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Audit trail with severity                | `sql/007_awcms_audit_logging_schema.sql:1-16` (`severity` in info/warning/critical, `resource_type/id`, `correlation_id`); append-only to the app role `sql/408_awcms_audit_events_append_only_for_app_role.sql:1-40`; write API `src/modules/logging/application/audit-log.ts:56`; redaction `src/modules/_shared/redaction.ts:93` | verified |
| Audit of sensitive reads                 | `sql/224_awcms_sensitive_read_windows.sql:1-20` and `src/modules/logging/application/sensitive-read-audit.ts:48-72` (once per actor, kind and window, log growth logarithmic)                                                                                                                                                       | verified |
| Lifecycle with approval                  | `sql/013_awcms_workflow_approval_schema.sql:62,119,163,212` (definition, instance and task status sets); `sql/252_...:7-71,101-120` decision log append-only, instance identity immutable; `sql/301_awcms_workflow_engine_binding.sql:1-14` verdicts bound in the database                                                          | verified |
| Segregation of duties                    | `sql/029_awcms_sod_schema.sql:54-129`; `src/modules/identity-access/domain/sod-rule-registry.ts`                                                                                                                                                                                                                                    | verified |
| Event outbox, per-consumer idempotency   | `sql/009_awcms_domain_event_runtime_schema.sql:101-125,228-240`                                                                                                                                                                                                                                                                     | verified |
| Dedup of externally sourced evidence     | `sql/154_awcms_omes_control_schema.sql:258-272` unique `(tenant_id, server_id, source_event_id)`                                                                                                                                                                                                                                    | verified |
| Worker authenticated by key, not session | `src/modules/omes-control/domain/worker-identity.ts:1-30` (Ed25519 proof, nonce and timestamp in headers; "highest-risk surface"); ADR-0122 line 31-32: no raw secrets in tables, least-privilege roles                                                                                                                             | verified |
| Lifecycle table as data                  | `src/modules/omes-control/domain/contracts/state-machine.ts:1-25` (closed state set and transitions as data, generic checker)                                                                                                                                                                                                       | verified |
| Proof-of-control for a resource          | `src/modules/tenant-domain/domain/domain-verification-challenge.ts:1-18` (ADR-0106: challenge name and value minted by the server, never accepted from the caller; a caller-chosen record proves nothing)                                                                                                                           | verified |
| Outbound destination guard               | `src/lib/auth/ssrf-guard.ts:1-30` (HTTPS only, no embedded credentials, DNS-resolve and refuse any blocked range; a residual DNS-rebinding window between resolve and connect is stated in the file and ADR-0028)                                                                                                                   | verified |
| Freshness never "fresh" by default       | `src/modules/reporting/domain/freshness.ts:1-60`                                                                                                                                                                                                                                                                                    | verified |
| Retention and hold                       | `sql/055_awcms_data_lifecycle_schema.sql:30,119,176`; `src/modules/data-lifecycle/application/legal-hold-service.ts:1-12` (create and release audited `critical`)                                                                                                                                                                   | verified |
| Runtime TLS observation, scanners        | none in this repository (by design, IND-01 lives in a consumer worker)                                                                                                                                                                                                                                                              | verified |

## 3. Fit/gap and disposition

| Need                           | Disposition                                                                                                                                                | Status   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Scope grant for an asset       | **New**, modelled on the server-minted proof pattern of ADR-0106 and the expiry/revocation of SoD exceptions; tenant-scoped, expiring, revocable           | planned  |
| Finding identity and lifecycle | **New** records with lifecycle held as data (pattern `state-machine.ts`) and approval via workflow-approval; admission ADR needed (host module not chosen) | planned  |
| Evidence storage               | **Extend** the digest-plus-redacted-evidence approach of `omes-control` and the audit module; never raw secrets or raw logs                                | planned  |
| Risk decision                  | **New** as a human decision record with inputs and expiry; no formula; reuses audit and approval                                                           | planned  |
| Events to consumers            | **Reuse** `domain-event-runtime`                                                                                                                           | planned  |
| Reports                        | **Reuse** `reporting` projections and freshness                                                                                                            | planned  |
| Scanning, TLS probing, SIEM    | **Out of scope here**; consumer-side workers with their own identity (IND-01/IND-03 direction) — not on the request path                                   | deferred |
| STIX/TAXII exchange            | **Defer** a separate adapter (section 6)                                                                                                                   | deferred |
| GitHub ticket creation         | **Defer**; contract only (section 5)                                                                                                                       | deferred |

Owner (proposed): host-module owner (to be named) and the security reviewer for `access`. Dependencies: ADR-0011, ADR-0013 section 6, ADR-0106 pattern, workflow-approval, SoD, data-lifecycle. Rollback: revert this document; a future module ships `experimental`, expand/backfill/reconcile/contract, applied migrations immutable, no auto-actions to undo. Monitoring (planned): open findings by state and age, scope grants nearing expiry, stale-feed count, replay rate, rejected out-of-scope submissions.

## 4. Proposed contract (specification, not a schema)

**Scope grant.** `tenant_id`, asset reference, kind, `proof` (server-minted challenge result, never caller-supplied), `valid_from`, `valid_to`, `status` active or revoked, granter, approval reference. Rules: expiry and revocation are checked at the moment of every use, not only at creation; a proof of control for one hostname is not permission for third-party or shared hosting; a grant never widens by itself; a revoked grant stops new submissions at once while keeping history.

**Finding identity.** `fingerprint = hash(tenant_id, asset, check_id, location_class)` computed by the server; the reporter cannot choose it. A repeat observation with the same fingerprint attaches evidence to the existing finding (dedup) and never creates a second one. Same fingerprint after `closed` reopens it with a recorded reason.

**Lifecycle (data table).** new → triaged → remediating → retest → closed; side states: accepted (risk acceptance, time-bound), false_positive (needs a reviewer), reopened. Each transition lists the permission required and the actor-separation rule: the person who remediates cannot close it, the person who accepts a risk is not the one who owns the remediation, a false-positive call needs a second person for high severity. Terminal states are final in the database, as `sql/252` does for workflow rows.

**Evidence.** Two classes kept apart: `verified` (collected under a valid grant, with digest, source, version and observed-at) and `advisory` (third-party feed, claim, unverified). Advisory evidence can never by itself close a finding or justify a risk acceptance. Evidence is immutable; corrections are new evidence.

**Risk decision.** A human record with fields: CVSS vector and version (severity only), EPSS value and feed date, KEV flag and feed date, asset impact and compensating controls, decision, decider, expiry. Facts verified this session: CVSS base scores are not risk ([FIRST FAQ](https://www.first.org/cvss/faq)); EPSS estimates the probability that a published CVE is exploited in the wild in the next 30 days, not a compromise probability for a given asset ([FIRST EPSS](https://www.first.org/epss/)); KEV lists vulnerabilities exploited in the wild and is offered as an input to prioritisation ([CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)). A missing or stale feed value is `unknown`, never zero. No automatic closure and no invented production formula.

**Retest.** A retest is a new observation under a valid grant; closure requires a verified retest by someone other than the remediator, or an explicit accepted risk.

**Retention.** Findings and evidence follow the lifecycle registry with a floor; legal hold overrides purge; purge only by the worker role.

**Incident and GRC links.** Findings can be linked to an incident record and a control reference by identifier only; the legal notification deadline (3 x 24 hours, section 8) is **not** encoded here.

## 5. Ticket export contract (GitHub, deferred)

A ticket is created only after explicit human approval, for a repository mapped and verified for the tenant, with redacted content, idempotent by finding fingerprint plus target, one ticket per finding, no automatic push of fixes, and an audit event. A failed or unknown provider outcome is reconciled, never blindly retried; the call goes through the outbox, not inside a database transaction.

## 6. STIX/TAXII evaluation

Verified: STIX 2.1 is an OASIS Standard of 2021-06-10 and defines the objects Vulnerability, Report, Observed Data, Indicator, Course of Action, Grouping, Note and Opinion, a Confidence concept and TLP marking ([STIX 2.1](https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html)). TAXII 2.1 is an OASIS Standard approved 2021-06-10, defines collections over HTTPS with JSON, does not specify channels, and leaves access control to the sharing community ([TAXII 2.1](https://docs.oasis-open.org/cti/taxii/v2.1/os/taxii-v2.1-os.html)). Proposed disposition: **defer** as a separate adapter. The internal contract above stays neutral and can be mapped (finding to Vulnerability/Report, evidence to Observed Data, risk decision to Opinion/Note, grouping by Grouping). Triggers to revisit: a named exchange partner or regulator requiring it, with a data-sharing agreement, TLP policy and a legal review; a library or server is a dependency needing licence, SBOM and ADR review.

## 7. Synthetic scenarios (specification)

Fictional assets and values. Each needs a test that goes red when its control is broken.

| ID  | Scenario                                                         | Expected result                                                          |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| F01 | same observation submitted twice                                 | one finding, evidence attached once, idempotent response                 |
| F02 | same fingerprint with new evidence after `closed`                | finding reopens with a recorded reason                                   |
| F03 | observation for an asset with no grant                           | refused uniformly; no existence leak                                     |
| F04 | observation after the grant expired or was revoked               | refused at that moment; earlier history intact                           |
| F05 | grant proof chosen by the caller                                 | rejected; only server-minted proof counts                                |
| F06 | tenant A reads or updates tenant B finding by guessed id         | not found; FORCE RLS holds as a non-owner role                           |
| F07 | remediator tries to close own finding                            | refused by role separation, audited                                      |
| F08 | advisory-only evidence used to close a finding                   | refused                                                                  |
| F09 | risk decision with stale EPSS/KEV feed                           | feed value shown as unknown; decision requires a human, not defaulted    |
| F10 | CVSS 9.8 on an asset with no exposure and a compensating control | score alone never sets the priority; decision record carries the context |
| F11 | risk acceptance past its expiry                                  | finding returns to triaged; reviewer notified                            |
| F12 | ticket export without approval, or for an unmapped repository    | refused; nothing leaves                                                  |
| F13 | ticket export retried after unknown provider outcome             | reconciled; at most one ticket                                           |
| F14 | evidence containing a secret-shaped value                        | rejected or masked; never stored raw                                     |
| F15 | submission flood from one source                                 | rate limited per source; other tenants unaffected                        |
| F16 | purge of a finding under legal hold                              | refused; without a hold, purge by the worker role only                   |

Real PostgreSQL, RLS and mutation tests are planned after Gate 9; none ran here.

## 8. Items not verified in this session

- Indonesian PDP law article numbers and notification deadlines (the issue cites UU PDP art. 46 and a "PP 33/2026"): not opened in that session. **Read since, on 27 December 2026:** written notice by the controller to the people concerned and the authority within 3 x 24 hours (UU 27/2022 Pasal 46); PP 33/2026 applies from 16 January 2027. This is the project's reading of the law, not legal advice: [`legal-basis-and-retention.md`](legal-basis-and-retention.md) section 5.3. Not encoded in the contract.
- ISO/IEC 27035-1/-2:2023, 27036-3:2023, 27037:2012 and OWASP ASVS 5.0.0 details: not re-opened here; the prior document records its own checks.
- Licence dispositions of ZAP, Nuclei, testssl.sh, Wazuh and MVT: carried over from the prior document, not re-verified.

## 9. Source and licence register

Concepts only; no text copied. SPDX identifiers per the [SPDX License List](https://spdx.org/licenses/) 3.29.0 (2026-09-16, opened this session).

| Source                                                                              | Version/date               | Terms                               | Status at 2026-12-01                       |
| ----------------------------------------------------------------------------------- | -------------------------- | ----------------------------------- | ------------------------------------------ |
| [NIST SP 800-61 Rev. 3](https://csrc.nist.gov/pubs/sp/800/61/r3/final)              | Final, April 2025          | US Government publication (assumed) | verified (supersedes Rev. 2)               |
| [NIST SP 800-115](https://csrc.nist.gov/pubs/sp/800/115/final)                      | Final, September 2008      | US Government publication (assumed) | verified                                   |
| [OASIS STIX 2.1](https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html)    | OASIS Standard, 2021-06-10 | OASIS IPR (not reviewed)            | verified (object list); remainder not read |
| [OASIS TAXII 2.1](https://docs.oasis-open.org/cti/taxii/v2.1/os/taxii-v2.1-os.html) | OASIS Standard, 2021-06-10 | OASIS IPR (not reviewed)            | verified (first 100,000 characters)        |
| [FIRST CVSS FAQ](https://www.first.org/cvss/faq)                                    | CVSS v4.0 current          | FIRST terms (not reviewed)          | verified                                   |
| [FIRST EPSS](https://www.first.org/epss/)                                           | page 2026-12-01            | FIRST terms (not reviewed)          | verified                                   |
| [CISA KEV catalog](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)    | live catalog               | feed terms not reviewed             | verified (description and fields)          |
| Jacobs et al. (2021), [doi:10.1145/3436242](https://doi.org/10.1145/3436242)        | 2021                       | publisher                           | assumed (not opened; no figure used)       |
| [OWASP ASVS](https://owasp.org/projects/asvs)                                       | 5.0.0 per prior document   | CC BY-SA (assumed)                  | assumed (carried over)                     |

No software is admitted; there is nothing to add to an SBOM. Any future feed (EPSS, KEV, a vulnerability database) needs version or snapshot date, terms, and an owner before use.

## Changelog

### 2026-12-01 - v0.1.0

- Initial fit/gap, neutral contract, STIX/TAXII evaluation, synthetic scenarios and source register for #1536. Evidence pinned to `f5ccee96585a`.

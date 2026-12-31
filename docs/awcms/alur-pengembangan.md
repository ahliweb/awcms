🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](alur-pengembangan.id.md)

# AWCMS development flow

> **Canonical process document.** It answers one question: _from intent to
> production, what must exist, in what order, and what enforces it._
>
> It does **not** repeat the content of other documents. Every step points at a
> real artifact in this repo, and when the artifact **does not exist yet**, the
> step says so — a gap that is written down is more useful than a gap that is
> disguised.

- **Flow version: v2.1.2**, amended by [ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) (21 December 2026): v2.0.0 plus the security, architecture, performance and AI-output-quality items of the internal standard, in two pull requests. **This document carries both**: PR 1 (steps 1 to 4, 9, 10 to 12, 15 and 17) and PR 2 (the gate record, the gate-15 evidence table and the emergency path). The version follows what changed here, not the upstream number. The policy numbers are set by [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md) (the RTO is provisional); only the ASVS level stays "not yet set by the owner"; legal deadlines are in [`legal-basis-and-retention.md`](legal-basis-and-retention.md) (ADR-0201; the project's reading of the law, not legal advice). See §Changelog.
- **Base version v2.0.0**, adopted by
  [ADR-0156](../adr/0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.md)
  (30 October 2026; generic source: the owner's internal cross-portfolio standard, DL-033). v2 moves
  UX/UI from step 8 to step 4 and splits step 11 into 11.1 → 11.2 → 11.3. Steps
  1–3, 9, 10, 12 and 13–18 keep their numbers. **A reference to "step 4" through
  "step 8" written before 30 October 2026 uses the v1 numbering** — translate it
  with the table in §Numbering map below.
- **Replaces** [`alur-pengembangan-mini-first.md`](alur-pengembangan-mini-first.md),
  which was revoked by [ADR-0055](../adr/0055-development-confined-to-awcms-and-awcms-astro.md)
  and is now only a historical record.
- **Complements, does not replace:** [`../../AGENTS.md`](../../AGENTS.md)
  (technical working contract) and [`../../CONTRIBUTING.md`](../../CONTRIBUTING.md)
  (mechanics of steps 10–12).

## The flow

```mermaid
flowchart TD
  S1[1 Master Blueprint] --> S2[2 User Research + PRD]
  S2 --> S3[3 Threat Model + Privacy]
  S3 --> S4[4 UX/UI + Validated Prototype]
  S4 --> S5[5 ERD + Data Dictionary]
  S5 --> S6[6 RBAC + ABAC + RLS Matrix]
  S6 --> S7[7 Domain Algorithm Specification]
  S7 --> S8[8 OpenAPI + AsyncAPI + generated mock]
  S8 --> S9[9 Cross-Spec Review / Definition of Ready]
  S9 --> S10[10 Atomic GitHub Issue per slice]
  S10 --> S111[11.1 Frontend against contract mock]
  S111 --> S112[11.2 Backend fulfils contract]
  S112 --> S113[11.3 Integration + E2E]
  S113 --> S12[12 PR + Review + CI]
  S12 --> S13[13 Deploy Staging - NOT APPLICABLE ADR-0083]
  S13 --> S14[14 Internal UAT - NOT APPLICABLE here, runs in consumer repos]
  S14 --> S15[15 Release Readiness / Go-No-Go]
  S15 --> S16[16 Deploy Production]
  S16 --> S17[17 Production Validation]
  S17 --> S18[18 Monitoring + Post-Release Review]
  S18 -->|continuous improvement| S1
  S111 -.->|contract gap| S8
```

## Two things that must be read before using this diagram

**First: not every change walks all 18 steps.** What decides is not taste, but
the CLASS of the change:

| Class of change                                       | Mandatory steps                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Docs only, chore, dependency bump                     | 10 → 12, then 16–18 at release time                                                                           |
| Bug fix without a contract/schema change              | 10 → 12                                                                                                       |
| Behaviour change in an existing module                | 3, 4 (if it touches a screen or user flow), 6 (if it touches access), 8 (if it touches the API), 10 → 12      |
| New schema / new column                               | 5, 6, 10 → 12                                                                                                 |
| **New module**                                        | full 1 → 12, plus an admission ADR ([`21_module_admission_governance.md`](21_module_admission_governance.md)) |
| Foundation-layer change (auth, access, sync, tenancy) | full 1 → 12, **ADR mandatory**                                                                                |

In the table, "10 → 12" includes 11.1, 11.2 and 11.3 **for the parts the change
actually has**: a change with no screen has no 11.1, a change with no backend has
no 11.2. The order within what exists is still frontend → backend → integration.

**Minimum Ready and Done by class (v2.1.0).** The Definition of Ready is
[`templates/definition-of-ready.md`](templates/definition-of-ready.md); the Definition of Done is in
[`../../CONTRIBUTING.md`](../../CONTRIBUTING.md). What each class owes at least:

| Class                                    | Ready (checked before code)                                                                 | Done (checked at the end)                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Docs only, chore, dependency bump        | scope and an acceptance sentence that can fail                                              | `bun run check` green; a changeset only if behaviour changes                               |
| Bug fix, no contract or schema change    | a failing test written first; DoR questions 3 and 4                                         | the test red before and green after; `bun run check` green; changeset if behaviour changes |
| Behaviour change, existing module        | DoR questions 1 to 4, the conditional rows that apply, and V1 to V9 as they apply           | the Definition of Done; the Delivery record when an interface changes (step 12)            |
| New schema or column                     | the above plus the table's RLS, FK index and retention answer                               | the above plus the migration applied from scratch, and the gates of step 5                 |
| New module, or a foundation-layer change | the full list including V1 to V9, the admission checklist (module) and the ADR (foundation) | the Definition of Done plus the admission or foundation ADR accepted and its checks green  |

**Second: steps 1–9 produce DOCUMENTS, and documents in this repo go stale.**
The rule already in force stays in force: a document that is wrong is more
dangerous than a document that does not exist, because it is trusted. If a step
produces a claim that can go stale (a number, a file list, a status), put that
claim somewhere **generated or gated**, not in prose.

## Numbering map (v1 → v2)

| v1 (13 Aug 2026)                    | v2 (ADR-0156)                                            |
| ----------------------------------- | -------------------------------------------------------- |
| 1, 3                                | 1, 3 (unchanged)                                         |
| 2 PRD                               | 2 User Research + PRD                                    |
| 8 UX/UI                             | **4** UX/UI + validated prototype                        |
| 4 ERD + Data Dictionary             | **5**                                                    |
| 5 RBAC + ABAC + RLS Matrix          | **6**                                                    |
| 6 Domain / Verification Algorithm   | **7**                                                    |
| 7 OpenAPI + AsyncAPI                | **8** (plus a mock generated from the contract)          |
| 9, 10, 12                           | 9, 10, 12 (unchanged; gate 9 gains checks)               |
| 11 Implementation + Automated Tests | 11 = **11.1 Frontend → 11.2 Backend → 11.3 Integration** |
| 13–18                               | 13–18 (unchanged; 13–14 stay NOT APPLICABLE, ADR-0083)   |

Gates 9 and 15 keep their numbers on purpose: they are the most-cited numbers in
this repo, and renumbering them would stale documents that no gate can detect.

---

## 1. Master Blueprint

**Answers:** what this product is, where its boundary lies, and what is
deliberately NOT part of it.

| Artifact                                                           | Role                                |
| ------------------------------------------------------------------ | ----------------------------------- |
| [`01_canvas_induk.md`](01_canvas_induk.md)                         | product summary & principles        |
| [`11_implementation_blueprint.md`](11_implementation_blueprint.md) | per-sprint implementation blueprint |
| [`../ARCHITECTURE.md`](../ARCHITECTURE.md)                         | current-state architecture (gated)  |
| [`../adr/`](../adr/README.md)                                      | decisions that lock the scope       |

A scope change at this level is **always** an ADR. The blueprint does not change
direction; the ADR changes it, and the blueprint follows.

**Added by v2.1.0 (ADR-0195).** The blueprint records three things that steps 3
and 9 use as their basis: the **target ASVS level** (the level is the owner's to
set; **not yet set by the owner**, so say that rather than guess), a **data-flow
diagram with trust boundaries**, and the **non-functional requirements**
(performance, availability, capacity, security, accessibility). Threat modelling
without a data-flow diagram yields a generic list. None of the three has a
template or a gate here yet; their absence is recorded where they are needed (the
second security pass at step 9), not accepted silently. An ADR that adds a vendor
or a critical dependency may carry an optional **Exit plan** section
([`../adr/0000-template.md`](../adr/0000-template.md)).

## 2. User Research + PRD

**Answers:** who the users are, what job gets done, what the evidence from real
users is, and what the acceptance criteria are. v2 makes user research a
required input: an assumption that has not been tested is written as an
assumption, not as a requirement.

[`02_prd_detail_per_modul.md`](02_prd_detail_per_modul.md). **Gap:** no separate
artifact holds user-research evidence (interviews, observation, support
tickets), so today the PRD carries it, or carries assumptions in its place.

**Requirement shape (v2.1.0).** Each requirement is **one sentence** ("The system
SHALL …", or an EARS pattern, which is optional) with **at least one
Given/When/Then scenario** that becomes a test, including one that must be denied
when access is involved. Template:
[`templates/requirement-template.md`](templates/requirement-template.md). This
repo does **not** adopt `REQ-`/`CAP-`/`ALG-`/`EXIT-` ID prefixes (§Not adopted).

## 3. Threat Model + Privacy Analysis

**Answers:** who the attacker is, what they are after, and what personal data is
touched.

| Part                        | Artifact                                                                                                 | Status                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------ |
| Threat model                | [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md)                   | exists                   |
| Control map                 | [`standar-performa-dan-keamanan.md`](standar-performa-dan-keamanan.md)                                   | exists, **living**       |
| Data retention              | [`data-lifecycle.md`](data-lifecycle.md) + the `data-lifecycle:*` gates                                  | exists, gated            |
| **Privacy analysis / DPIA** | [`privacy-analysis.md`](privacy-analysis.md)                                                             | exists                   |
| Per feature                 | [`templates/privacy-analysis-template.md`](templates/privacy-analysis-template.md)                       | exists                   |
| Processing register         | [`templates/processing-register-template.md`](templates/processing-register-template.md)                 | template, structure only |
| Data-subject requests       | [`templates/data-subject-rights-runbook-template.md`](templates/data-subject-rights-runbook-template.md) | template, structure only |

Both are mandatory and they answer different things: the threat model answers
"who is the attacker", the privacy analysis answers "whose data is in here".

The privacy analysis deliberately does **not** copy per-table retention numbers —
that copy is stale on the first day someone changes the descriptor, and a stale
number in a privacy document is more dangerous than no number at all. It points
at the gated place instead. It also states what **only the operator can answer**
(legal basis, DPO, cross-jurisdiction transfers) rather than pretending to answer
it.

**Added by v2.1.0 (ADR-0195).**

- **A threat rated High with no control and no named risk acceptor is a blocking
  defect at gate 9.** It goes back to this step and through the gate again; it is
  not waved through with a note.
- **Where a feature uses AI, the threat model has an AI section:** inputs,
  outputs, the reach of tools and data, prompt injection, and who may trigger it.
  There is **no threat-model template here yet** (a recorded gap); the entry in
  [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md)
  is what a reviewer reads.
- **Two document templates, structure only:**
  [`templates/processing-register-template.md`](templates/processing-register-template.md) and
  [`templates/data-subject-rights-runbook-template.md`](templates/data-subject-rights-runbook-template.md).
  Whatever only the operator can answer (legal basis, DPO, recipients, response
  deadline) is written "set by the operator" until the operator fills it.

## 4. UX/UI visualisation + validated prototype

**Answers:** what the product looks like and whether users can actually use it,
_before_ the data model and the contract are drawn. Moved here from step 8 in
v2: the data model and the API are shaped by what a tried screen turned out to
need, not by what the author guessed it needs.

**What v2 requires at this step:** fidelity that rises in stages (sketch →
clickable prototype → hi-fi); **usability testing with representative users**,
with findings recorded by ID and severity (`UXT-*`); **every screen state**
designed (empty, loading, error, partial, no permission, offline/slow,
destructive confirmation); **WCAG 2.2 AA** from design time; privacy in design
(masked classified data, visible consent); and a **per-screen data inventory**
(what is displayed, input, filtered, sorted), which is the direct input to steps
5 and 8.

| Part                              | Artifact                                                                                                               | Status                                                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Design rules, tokens, states      | [`14_ui_ux_design_system.md`](14_ui_ux_design_system.md), [`../../src/styles/tokens.css`](../../src/styles/tokens.css) | exists; targets **WCAG 2.2 AA** since 2026-11-20 (axe tag `wcag22aa` added)                                                |
| Frontend architecture             | [`15_frontend_architecture_integration.md`](15_frontend_architecture_integration.md)                                   | exists                                                                                                                     |
| Screen contracts (worked example) | [`omnichannel-ui-ux-screen-contracts.md`](omnichannel-ui-ux-screen-contracts.md)                                       | exists, one product area, Proposed                                                                                         |
| Prototypes                        | [`../../design/`](../../design/README.md) (`redesain-ui-ux-2026-10`)                                                   | exists, **reference-only, not usability-tested**                                                                           |
| Review of a built screen          | skills `awcms-ui-screen`, `awcms-ux-review`                                                                            | exist (they act at step 11, not as a validation of a prototype)                                                            |
| Usability test report (`UXT-*`)   | —                                                                                                                      | **does not exist**: no template, no ID scheme, no recorded test round                                                      |
| User research evidence for step 2 | —                                                                                                                      | **does not exist** as an artifact; PRD (02) carries assumptions, not evidence                                              |
| Per-screen data inventory         | —                                                                                                                      | **does not exist** as a template; `admin:screen-coverage:check` maps permissions to screens, which is a different question |

**Mandatory at this step (v2.1.0, ADR-0195):** the skill
[`aw-ai-quality-review`](../../.claude/skills/aw-ai-quality-review/SKILL.md) for
any work that creates or changes an interface, public copy, or a visual spec or
prototype. The design direction is **agreed, or the result is labelled "design
draft"** with no shippable claim. Output from a design tool or an artifact is a
**prototype with draft status** until it passes the tokens, accessibility and real
states. Backend-only work writes a reasoned N/A.

Enforcement that already exists and acts later: `design:token-contrast:check`
(contrast of the tokens), `i18n:screens:check`, `admin:screen-coverage:check`,
and the axe accessibility E2E (`tests/e2e/a11y-axe.e2e.ts`). None of them
validates a prototype with a user.

Two constraints that are often only discovered late: **CSP single-owner** (a
script must be imported and then bundled, not inlined) and every admin screen
must go through `loadAdminScreen` (`access:chokepoint:check` counts it).

**A new product surface is a step-4/9 decision, not an implementation detail**
([ADR-0146](../adr/0146-persona-apps-prefer-lynx-in-consumer-repos-astro-keeps-admin-and-public-web.md)): before building a screen or an app, classify it
with the surface table. Anything that manages the system or a person's own part
of a site is an Astro admin (`/admin/*` here, or `awcms-astro` for USER admin); a
public, crawlable page is Astro; only a **persona workflow** (customer, courier,
driver, partner, warehouse or field staff) is a candidate for a separate
**LynxJS** consumer repo, and only after the Lynx proof-of-concept gate. "App"
means persona function, not a `/app` URL, a phone-sized layout or an
Add-to-Home-Screen manifest. The questions are in
[`templates/definition-of-ready.md`](templates/definition-of-ready.md) §New
product surface.

## 5. ERD + Data Dictionary

**Answers:** which entities, how they relate, and what the columns mean. Since
v2 its inputs are three: the per-screen data inventory from step 4, the domain
rules of step 7, and the data obligations of step 3.

[`04_erd_data_dictionary.md`](04_erd_data_dictionary.md), with the real schema in
[`../../sql/`](../../sql/) and its conventions in
[`database-migrations.md`](database-migrations.md).

**What enforces this, rather than merely suggesting it:**

- an applied migration is **immutable** — editing it blocks `db:migrate` on a
  deployment that is already running;
- every `awcms_%` table must `ENABLE` **and** `FORCE ROW LEVEL SECURITY` unless
  it is registered as global with a reason (`security:readiness`);
- every foreign key column must be reachable by an index (`db:fk-index:check`);
- every table must answer the retention question
  (`data-lifecycle:table-coverage:check`).

## 6. RBAC + ABAC + RLS Matrix

**Answers:** who may do what, against which object.

| Artifact                                                       | Role                            |
| -------------------------------------------------------------- | ------------------------------- |
| [`17_default_seed_rbac_abac.md`](17_default_seed_rbac_abac.md) | default role & policy seed      |
| The `permissions` descriptor in `src/modules/*/module.ts`      | the actual permission catalogue |
| RLS policies in `sql/`                                         | the actual tenant boundary      |

**What enforces this:** `access:chokepoint:check` (every handler goes through the
gate), `access:permissions:enforcement:check`, `access:decision-log:coverage:check`,
`access:grant-readers:check`, `identity-access:sod-registry:check`, and
`security:readiness` for RLS against the real database.

The non-negotiable rules: **default-deny**, the structural gate ABOVE permission
retrieval, and every new gate is **deny-only** — not one of them may produce
`allowed: true`.

## 7. Domain Algorithm / Verification Specification

**Answers:** what the business rule is exactly, including its edge cases.

[`03_srs_detail_per_modul.md`](03_srs_detail_per_modul.md).

A rule that has applied since this repo began: **pure logic is separated from
I/O**. Whatever can be written as a pure function is written that way, because
that is what makes edge cases testable without a database — and because that is
what lets a mutation prove a gate actually guards something.

## 8. OpenAPI + AsyncAPI + generated mock

**Answers:** the contract promised to callers, and (v2) the mock that the
frontend of step 11.1 is built against.

Per-module fragments in [`../../openapi/modules/`](../../openapi/modules/), the
patterns and their rationale in [`05_openapi_asyncapi_detail.md`](05_openapi_asyncapi_detail.md)
and [`api-contribution-guide.md`](api-contribution-guide.md).

**What enforces this:** `api:spec:check`, `api:docs:check`,
`api:consumer-contract:check`, and the bundle-freshness gate — a spec that does
not match its route reddens CI rather than waiting to be discovered by a
consumer.

**What does NOT exist yet (a gap, not a decision):** nothing in this repo
**generates a mock server or a typed client from the OpenAPI contract**, and no
dependency for it is installed. v2 requires the mock to be generated from the
contract, never hand-written, so until tooling is chosen, step 11.1 against a
contract mock cannot be done as v2 describes it. Choosing the tool is its own
decision (it touches the toolchain), not something this document settles. **The
choice has since been made (owner, 2026-11-20): ADR-0167, option C′, an in-repo
generator with `ajv` and no mock server; it is accepted and not built yet.** The
nearest thing that exists is `api:consumer-contract:generate|check`, which
freezes the slice of the public API that `awcms-astro` calls; it is a
**one-sided** consumer snapshot, not a mock and not a provider verification.

## 9. Cross-Spec Review / Definition of Ready

**Answers:** whether steps 1–8 agree with each other, before anyone writes code.

v2 adds these checks to the gate: every screen has a data source mapped to a
contract operation (**a screen with no data source in the contract is a blocking
defect**, alongside an endpoint with no permission, a table with no
classification and a PII column with no retention policy); high-severity `UXT-*`
findings are closed or accepted by a named person; the design is checked against
WCAG 2.2 AA; the mock is generated from the contract and runs its examples; and a
**second** security and privacy pass over step 3 happens now that UI, data and API
have a shape. A defect sends the work back to the step that holds it and then
through this gate again, not forward with a note.

**Closed (issue #1378):** [`templates/definition-of-ready.md`](templates/definition-of-ready.md)
now carries these v2 checks (§Gate 9 checks added by flow v2), each with the
evidence a reviewer can open and an N/A rule for a change with no screen. What
the checks still cannot be satisfied with is recorded there too: no usability
report, no per-screen inventory template, no mock generator.

| Artifact                                                                                               | Role                               |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| [`templates/definition-of-ready.md`](templates/definition-of-ready.md)                                 | **general Definition of Ready**    |
| [`13_final_master_index_traceability.md`](13_final_master_index_traceability.md)                       | cross-document traceability matrix |
| [`templates/module-admission-decision-checklist.md`](templates/module-admission-decision-checklist.md) | checklist — new module             |

**Added by v2.1.0 (ADR-0195).** The Definition of Ready template carries four
more checks, V6 to V9: the target ASVS level (not yet set by the owner), every High
threat with a control or a named risk acceptor (a **blocking defect**) plus an AI
section where AI is used, requirement shape, and the step-1 data-flow and
non-functional basis for the second security and privacy pass (**its absence is
recorded in that item**, not as a new blocker).

### Gate record (gate 9)

Every run of gate 9 is written down as one **gate record**, using
[`templates/gate-record.md`](templates/gate-record.md) ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §3). The record
names the slice, the **artifact SHA or version** reviewed, the checker, the author,
the result per item (`pass`, `fail` or `N/A` with a reason), the findings accepted
knowingly (each with a named owner and a deadline), and the decision. It is kept
as a **pinned comment on a gate issue** labelled `gerbang:9` (one issue per slice;
the label is created by the owner). Four rules:

1. **Bound to the artifact.** The record is valid only for that SHA or version. A
   later change repeats the gate with a new record, it is never "already reviewed".
2. **Checker is not the author.** A sole owner marks the record `self-review` and
   does not approve it in the same session in which the artifact was written. A **session** is one agent conversation together with every sub-agent it started; the approval is the owner's own human action on GitHub in a different session, and for **gate 15** not earlier than the calendar day after the last commit of the artifact's SHA (the emergency path is exempt from that day; [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)).
3. **An agent may fill in the checklist and gather evidence, but is never the sole decider of gate 9, and never decides gate 15 or a production release** ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §5, [ADR-0196](../adr/0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md)); it does not approve its own pull request.
4. **Retention** of gate records is at least **24 months** from the release ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)); an operational value, **not a legal claim**: no text that was read sets a period for gate records ([ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md)).

The Definition of **Done** in `CONTRIBUTING.md` is checked at the end; the list
above is checked at the start, and that is the whole difference.

This repo's experience shows the cost, and the FIRST question in the Definition
of Ready exists because of it: **two consecutive waves** (ADR-0087 and ADR-0088)
wrote plans that assumed cross-tenant reads that FORCE RLS forbids, and both were
only caught during implementation.

## 10. Atomic GitHub Issue

**Answers:** the smallest unit of work that can be reviewed on its own.

The pattern is in [`06_github_issues_detail.md`](06_github_issues_detail.md),
naming/roadmap conventions in [`09_roadmap_repository_commit.md`](09_roadmap_repository_commit.md).

v2: cut work **per vertical slice** (one complete user capability), and split each
slice into issues that run **11.1 → 11.2 → 11.3**, with the dependency written
down and the IDs of the `UI`/`TBL`/`PERM`/`API` they come from linked.

One issue = one branch = one PR. If an issue cannot land without leaving the tree
in a weaker state, it is split until it can.

The mechanics (title `[Phase/SEQ] kind: summary`, one `jenis:`, one `prioritas:`
and one `ukuran:` label, **size S or M and no L**, the body sections) are in
[`../../CONTRIBUTING.md`](../../CONTRIBUTING.md) §Issue, label, dan roadmap; the
minimum Ready and Done by class is the table in the introduction.

## 11. Implementation + Automated Tests

**Answers:** the code, and the proof that the code is correct.

Standards in [`10_template_kode_coding_standard.md`](10_template_kode_coding_standard.md)
and [`../../AGENTS.md`](../../AGENTS.md).

v2 splits this step into three sub-steps that run **in order, per slice**, not
per product. Finishing every frontend before any backend is big-bang integration
and is not allowed. Backend work may start in parallel once the slice's contract
is frozen and the frontend has finished one screen against the mock without
finding a contract gap; what is forbidden is a backend that _precedes_ the
contract. A contract gap found at 11.1 goes back to step 8 and through gate 9
again. **Authorisation is never moved to the frontend:** the chokepoint, RBAC/ABAC
and FORCE RLS are enforced in the backend and database, and the frontend only
mirrors them.

### 11.1 Frontend against a contract mock

Screens are built from the design-system components and call the API only through
a client (or types) generated from the contract, pointed at the mock of step 8.
Exit: every screen of the slice runs against the mock, including the error and
no-permission states.

**What exists here, honestly:**

- Component and interaction tests: Playwright E2E under `tests/e2e/`, and an axe
  accessibility check (`tests/e2e/a11y-axe.e2e.ts`).
- `loadAdminScreen` as the single chokepoint for SYSTEM admin screens, so the
  frontend reflects the permission that the backend enforces.
- **No visual-regression tooling** is installed.
- **No mock from the contract and no generated client** (the gap under step 8).
  Without them, "against a mock" cannot be done as v2 describes.
- **Structural mismatch to be aware of:** SYSTEM admin screens here are
  server-rendered Astro pages. Their reads call the same application function
  that the JSON endpoint uses, server-side (for example `admin/offices.astro`
  calls `listOffices`), and only their writes go to `/api/v1` from the browser.
  The "frontend against a mock of the contract" model therefore fits the writes,
  the client islands and the `awcms-astro` consumer (whose repo owns its own
  11.1) better than it fits an SSR read.
- **Rule for SSR admin screens (owner decision, 2026-11-20; no longer an open
  question).** A SYSTEM admin screen is rendered against **fixtures derived from
  the contract** (its response schemas and examples) **before the handler or
  application function that will serve it exists**, in every state the slice
  names: loading, empty, error, success and no-permission. The screen therefore
  consumes the read-model shape the contract states, the later handler (11.2) has
  to fulfil what the screen already shows, and a difference goes back to step 8
  and through gate 9. Writes and client islands call `/api/v1` and run against the
  same fixtures. Rendering against a fixture shows layout and states, **not
  authorization**: `loadAdminScreen`, the backend permission checks and RLS still
  enforce access, and are tested at 11.2.
- **Until the tooling exists (ADR-0167, option C′, accepted and not built yet),
  say so in the issue.** The generator and the fixtures pack are backlog; a slice
  that reaches 11.1 before they land states that 11.1 was **not** carried out as v2
  describes, names what the screen was rendered against instead (for example test
  data under the real gate), and records it as a gap rather than as 11.1 done.

**Mandatory at 11.1 (v2.1.0):** for a screen or public copy, the skill
[`aw-ai-quality-review`](../../.claude/skills/aw-ai-quality-review/SKILL.md) applies.
**Real states** are verified (loading, error, empty, no permission, success);
**accessibility is tested** (keyboard, focus, contrast, zoom, screen reader
semantics) and never inferred from screenshots; **copy carries no invented number,
claim or testimonial**; a required control is not hidden for aesthetics. A
backend-only or API-only slice writes a reasoned N/A.

### 11.2 Backend fulfils the contract

The operations are implemented exactly as the contract states; a difference goes
back to step 8, never a silent adjustment. Exit: every contract operation passes
the provider-side checks and the cross-tenant RLS tests.

**What exists:** unit tests, the DB-gated integration suite against a real
Postgres, `security:readiness` for RLS, migration immutability and the FK index
gate, and `api:spec:check` / `api:docs:check` which fail a spec that does not
match its route. This is the strongest-covered of the three sub-steps. A
consumer-driven provider verification (a tool that replays the consumer's
expectations against the provider) is not present; `api:consumer-contract:check`
is the closest, as a frozen snapshot.

### 11.3 Integration

The frontend is switched from the mock to the real backend in a dev or preview
environment, the contract test runs on **both** sides, and the end-to-end test
covers the critical path of every Must requirement. Exit: the critical path passes
without a mock, and no contract operation is unused or unverified.

**What exists:** Playwright E2E and the DB-gated suite in CI (step 12), and
`ci:local`. **What does not:** a two-sided contract test (only the consumer-side
snapshot of `awcms-astro`'s calls exists), and a performance baseline against the
SLOs of step 1.

### Rules that hold for all three

Three rules that are peculiar to this repo and appear in no general guide:

1. **Run it, do not read it.** A migration is verified by applying it from
   scratch against a real Postgres, and a constraint is proven to **REJECT** —
   not merely to exist.
2. **A gate must be proven to FAIL.** A check that is green proves nothing until
   a mutation reddens it. Put the original defect back, watch the correct test
   go red, then restore.
3. **Claims of the form "X runs before Y" are tested at SOURCE level**, because a
   behavioural test can be satisfied by the correct arrangement _and_ by the
   mutated one — and a source assertion must be rename-proof, or it passes
   vacuously.

Also from v2: user-affecting changes ship behind a flag that is off by default,
test data is synthetic or anonymised (production data never enters a test
environment, a mock included), and the smoke cases for step 17 are written here,
not improvised after release.

**Execution rules for steps 11 and 12 (v2.1.0).** How work is divided and
verified is in [`../../AGENTS.md`](../../AGENTS.md) §Pedoman Eksekusi Wajib: item 6
(each issue and PR is an atomic unit of work), 8 (a decision or trade-off is
assessed before it is implemented), 9 (documentation equals the real state of the
repo), 10 (a strict merge gate: every required check `SUCCESS`, read from the
status), and 11 (cleanup and final integration). This document does not copy them.

## 12. PR + Review + CI

**Answers:** whether this may enter `main`. Every PR of 11.1, 11.2 and 11.3 goes
through it; there is no single large PR at the end.

The mechanics are in [`../../CONTRIBUTING.md`](../../CONTRIBUTING.md), the
template in
[`../../.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md),
branch protection in [`branch-protection.md`](branch-protection.md).

The gates: the full `bun run check` chain, the DB-gated suite, Playwright E2E,
the security job (`keamanan.yml`: OpenGrep SAST + gitleaks, ADR-0173), GitGuardian, and a mandatory changeset for behaviour changes.

**Delivery record of AI output quality (v2.1.0, ADR-0195).** A pull request that
changes an interface, public copy or a prototype carries, in its body, each item of
the skill [`aw-ai-quality-review`](../../.claude/skills/aw-ai-quality-review/SKILL.md)
as **PASS, FAIL, NOT RUN or N/A**, with the evidence (a path or a command), the
environment and the severity. FAIL or NOT RUN on a required item blocks readiness;
N/A needs a reason. A backend-only, data-pipeline, infrastructure or test-only PR
writes **one reasoned N/A line** rather than skipping it silently. The record is
reviewed by a human; it is **not** a CI check, and model self-review is never
independent approval ([`../../.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md)).

**Before you push: `bun run ci:local`** ([`ci-local.md`](ci-local.md), Issue
#1001). `bun run check` is only the `quality` job; `ci:local` also runs repo
hygiene, the changeset policy, the DB-gated integration suites against a
throwaway database, the Bun 1.4.0 floor and the Playwright smoke, with the
workflows' own commands in their order, and prints one table. A job it cannot run
here is reported `SKIPPED (reason)` and the exit code is non-zero — never a
silent pass. `tests/ci-local-parity.test.ts` keeps its job list in step with
`ci.yml` and `changesets.yml`, so a new workflow job cannot be silently missing.
**An agent on the server it works on does not run it**, nor the full
`bun run check`: it runs the light checks, leaves the rest to CI, and the PR says
what was not run ([`AGENTS.md`](../../AGENTS.md), step 7 and EKS-22).
**It does not replace the gates above:** GitHub's required checks (ruleset
`11653326`, [`branch-protection.md`](branch-protection.md)) still decide whether a
PR may merge; the local run is the verification before the push, not instead of it.

**A trap that has already bitten:** a stacked PR (base is not `main`) runs **ZERO**
gates, while `gh pr checks` still looks green because GitGuardian passes on its
own.

## 13. Deploy Staging — **NOT APPLICABLE to this repo**

> **A decision, not a gap** (13 August 2026).
> [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md) remains in
> force: this template deploys to **ONE** environment, production.

This step exists in the generic flow and is **deliberately skipped here**. The
repo owner was asked to choose between turning staging on (superseding ADR-0083)
and keeping a single environment, and chose the latter.

**What replaces it, stated so it does not have to be guessed:**

| Staging's role                       | What fills it here                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| schema applied from scratch          | the ephemeral CI database (step 12)                                            |
| the request path tested end to end   | Playwright E2E + the DB-gated suite (step 12)                                  |
| verification against a real database | `bun run security:readiness` (step 15)                                         |
| readiness before release             | [`production-preflight-runbook.md`](production-preflight-runbook.md) (step 15) |

**And what it does NOT replace, recorded plainly:** human testing against
production-like data, and verification of third-party behaviour (Cloudflare,
Varnish, Traefik) outside the production path. Both are the price of this
decision, not something lost without anyone noticing — and both are legitimate
reasons to revisit ADR-0083 later.

Turning it back on remains an ADR-level decision, not something a process
document can reverse.

### Scope and precedence of this exception

Read this step together with the generic flow, without stretching either:

- **Precedence.** The generic flow (the owner's internal cross-portfolio standard)
  is the general rule. An **accepted ADR of this repo** that decides otherwise
  for this repo is the exception, and it wins **here**. Giving `awcms` a staging
  tier therefore needs a **new architecture decision** that supersedes ADR-0083.
  It is never done by editing a process document, adding a
  `ModuleDeploymentProfile`, or standing up an environment quietly.
- **What is not applicable:** a staging tier for **this repo's reference
  deployment** (its single production deployment).
- **What is NOT forbidden:** a consumer or derived repository running its own
  pre-production environment. ADR-0083 §Consequences says such an installation
  uses `development`, or a second `production` deployment bound by the isolation
  contract in [`environments.md`](environments.md); what was removed is the
  profile **name** `staging` from this template's `ModuleDeploymentProfile`, not
  the idea of a tier. Whether a given consumer repo has one is decided in that
  repo.
- **What local and CI evidence is.** The ephemeral CI database, the DB-gated
  suite, Playwright E2E and `security:readiness` are this repo's integration
  evidence. They are **not** a staging deployment and **not** UAT, and no
  document may present them as either.

## 14. Internal UAT / Human Testing — **NOT APPLICABLE to this repo**

**Answers:** whether what was built actually gets the user's job done.

Step 14 is not a release prerequisite of this repo, for **two independent
reasons**, and either one is enough:

1. **ADR-0083.** Step 14 depends on step 13, and step 13 is a decision that it
   does not exist here. This is a consequence already decided, not a gap.
2. **Upstream repos do not run UAT** (the owner's internal cross-portfolio
   standard, DL-059). `awcms` is an upstream template/platform repo; human UAT
   runs in the **implementation or project repo** built from it, on that repo's
   environment, with its own testers and evidence. Even if this repo had a
   staging environment, UAT would still not be run here.

Gate 15 (§15) therefore runs for `awcms` **without UAT as a precondition**. This
document does not claim UAT evidence for the template, and a UAT done in a
consumer repo neither replaces this repo's CI and integration evidence nor is
replaced by it.

The closest thing to its role is production validation (step 17), with a
difference that must be read honestly: **it runs AFTER release, not before.** For
a change that affects a customer-facing path, that means the cost of a mistake is
paid in production — and if that cost feels too expensive for a particular
change, the answer is to revisit ADR-0083 for that change, not to skip step 17.

## 15. Release Readiness / Go–No-Go

**Answers:** whether this is safe to release, and who says yes.

| Artifact                                                             | Role                                   |
| -------------------------------------------------------------------- | -------------------------------------- |
| [`production-readiness.md`](production-readiness.md)                 | production readiness gate              |
| [`production-preflight-runbook.md`](production-preflight-runbook.md) | preflight checklist                    |
| `bun run security:readiness`                                         | verification against the REAL database |
| [`resilience-dr-verification.md`](resilience-dr-verification.md)     | disaster recovery verification         |

Gate 15 here is run **without a step-14 UAT as a precondition** (see §14); the
"usability findings on a real build" text of the v2 gate is met by step 17 only,
as [ADR-0156](../adr/0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.md) §5 records.

`security:readiness` is the only check on this list that runs queries against a
real database — and it is the one that catches the class of failure invisible to
pure gates, e.g. **a Postgres role that turns out to be a superuser, making FORCE
RLS inert**.

### Gate-15 evidence ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §3)

Three groups of evidence are attached to the gate-15 issue (label `gerbang:15`, one
per release) and linked from its gate record. Each row points at an artifact that
**already exists** in this repo; what is missing is written as "not yet set", not invented. The numbers come from [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md).

| Group               | What must be attached                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Where it comes from today                                                                                                                                                                                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Supply chain** | The two CycloneDX SBOMs of the release (source tree and image); the lockfile used by the pipeline; third-party CI actions pinned by commit SHA; a **green** dependency and secret scan (no Critical or High finding without a **named risk acceptor** and a deadline; a finding blocks at Critical or High; remediation deadlines are Critical 7 days, High 30, Medium 90, Low best effort; a risk acceptance is valid 90 days and is held by a human account; a secret finding is never accepted, rotate first; [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)); and the **provenance attestation** verified before the artifact runs. A secret finding means rotate first, then release.               | [`release-process.md`](release-process.md) (`sbom-source.cdx.json`, `sbom-image.cdx.json`, `gh attestation verify`, §Verification); `bun.lock` with `bun install --frozen-lockfile` in `.github/workflows/ci.yml`; `uses:` pinned by SHA in `.github/workflows/`; `bun run deps:audit:check` and `.github/workflows/keamanan.yml` |
| **B. Rollback**     | A **rollback drill record**: ISO date, who ran it (human account, or agent and model), duration, result (success or failure with the reason) and the **artifact that was drilled, which must be the same version or SHA as the one released**. A drill on another artifact does not count. At gate 15 the record is at most **30 days** old ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)).                                                                                                                                                                                                                                                                                                            | [`production-preflight-runbook.md`](production-preflight-runbook.md) §Rollback (the drill record) and [`release-process.md`](release-process.md) §Rollback / yank guidance                                                                                                                                                        |
| **C. Restore**      | The latest **restore drill result**: date, who ran it, backup source and environment, the **measured RTO** and the integrity checks. **RPO is not a drill output**: the achieved RPO (age of the restored backup against the policy interval) is an **operator input** recorded in the drill log, as [`restore-drill.md`](restore-drill.md) §3 says. The target **RPO is 24 hours** (hard floor 48), the **RTO (provisional) is 4 hours** until the first production restore drill measures it, and an accepted restore result is at most **14 days** old ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)). Do not restore personal data into an environment with weaker access control than production. | `bun run ops:restore-drill` (`scripts/restore-drill.ts`, local) and `deploy/backup/restore-drill.sh` (a real backup); [`restore-drill.md`](restore-drill.md) §3 to §5; [`resilience-dr-verification.md`](resilience-dr-verification.md)                                                                                           |

### Gate record (gate 15)

The decision of gate 15 is written as a **gate record**
([`templates/gate-record.md`](templates/gate-record.md)) pinned on the gate-15
issue. The rules are those of gate 9 above: bound to the artifact SHA, checker
not the author, an agent may fill in the checklist. **An agent never decides gate
15 or a production release**; that is the owner's own action (see "Who decides"
below). Step 13 is written `N/A` citing ADR-0083 and the record never claims
staging or UAT.

**Where the SLO comes from without staging (v2.1.0).** This repo has no staging
(ADR-0083). The SLO reference is therefore **the previous production release plus
the 11.3 integration baseline**, never a number invented for the occasion. The numerical SLOs stay as in `observability-metrics.md`; scan thresholds, RPO and RTO (provisional) are set by [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md).

**Who decides (High Approval Area, [ADR-0196](../adr/0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md)).** The owner
declared `awcms` a High Approval Area (authentication, ABAC and RLS, finance and
payroll modules). A **human decision is required and recorded** at gate 9, gate 15
and merge or deploy; an agent fills in the checklist and gathers evidence and is
never the decider. An explicit owner instruction in the session (for example
"merge this PR if CI is green"), recorded on the PR or issue under EKS-19 (who,
what, when, evidence), is the human decision for merge or deploy; the agent does
not merge on its own initiative or while a required check is not `SUCCESS`. An AI does not approve its own pull request or a production
release, gate 15 is the owner's own action, and required reviews are not bypassed.
This is a **process rule, not technical enforcement**: the ruleset on `main`
currently has `required_approving_review_count: 0` and an Admin bypass
([`branch-protection.md`](branch-protection.md)); whether to raise the review count
is the owner's open decision. Relaxing `AGENTS.md` item 10 (EKS-15) or gate 15
needs a new ADR, and the `AGENTS.md` change goes through the orchestrator-template
path.

## 16. Deploy Production

**Answers:** how the bits reach the server.

[`release-process.md`](release-process.md) (SemVer + Changesets),
[`deploy-coolify.md`](deploy-coolify.md), and `.github/workflows/release.yml`.

## 17. Production Validation

**Answers:** whether what is running there really is the intended version, and
really is healthy.

[`production-preflight-runbook.md`](production-preflight-runbook.md) holds the
post-deploy steps.

**A rule born of experience:** _a 200 on the domain ≠ production is alive._
Verify the version, the applied migrations, and the data path — not just the
status code of the front page.

**Validation window and rollback criteria are fixed in advance, from the SLO source
above** (the previous production release plus the 11.3 baseline), not improvised
after the release; the RPO and RTO (provisional) are those of [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md).

## 18. Monitoring + Post-Release Review

**Answers:** what happened afterwards, and what was learned.

| Part                      | Artifact                                                            | Status |
| ------------------------- | ------------------------------------------------------------------- | ------ |
| Observability conventions | [`observability-metrics.md`](observability-metrics.md)              | exists |
| Database capacity         | [`database-capacity-runbook.md`](database-capacity-runbook.md)      | exists |
| **Post-release review**   | [`post-release-reviews.md`](post-release-reviews.md) + its template | exists |
| Recommendation rounds     | [`../PROJECT_STATE.md`](../PROJECT_STATE.md) §4                     | exists |
| Incident and post-mortem  | [`incident-postmortem.md`](incident-postmortem.md)                  | exists |

Two registers, and the distinction is deliberate: §4 is tied to **work rounds**
and records decisions; the release register is tied to **releases** and records
what happened when that release met production. Before the second one existed, it
was silently written as the first or not written at all.

**A smooth release still gets an entry** — a register that only holds incidents
erases the baseline that makes a bad release look bad. And one line in its
template carries a special load in this repo: _"what was first seen in production
and was not seen in CI"_ is where the price of the ADR-0083 decision (step 13) is
paid, and collecting it release after release is the only way to know whether the
price is still worth it.

**A rule already in force:** recommendations must be written into §4, including
the ones that were REJECTED along with the reason. Re-deriving a recommendation
list costs a full audit; writing it down costs one paragraph.

**Release with an incident.** The incident note lives in the incident issue and its
post-mortem ([`incident-postmortem.md`](incident-postmortem.md)); the entry in the
register links to it instead of copying it, in line with
[`post-release-reviews.md`](post-release-reviews.md).

## Emergency path ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §3)

A way to repair production **during an incident** without skipping a gate in
silence. For that one change it **defers the gate-9 and gate-15 records to a human
review after the fact**; it never removes a check, and it does not loosen the gates:
the decision of gate 15 and the deploy to production stay the owner's own action
([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §5).

**When it may be used.** Only while an incident is **currently affecting
production**. A change without such an incident takes the normal path.

**What is required.**

1. An **incident issue with an ID** (label `insiden`; impact, start time and a
   person in charge) is created **before** the merge and linked from the pull
   request. If the label `insiden` has not been created yet, create the issue without
   a label and write `[insiden]` in the title. Its shape is in
   [`incident-postmortem.md`](incident-postmortem.md).
2. A **written rollback plan** is in the pull request before the merge.
3. **Required checks are not skipped, and required reviews are not bypassed.** The
   **merge and the deploy of an emergency fix are the owner's human decision.** An
   agent does not merge on its own initiative or approve its own pull request, and
   does not use a bypass (admin or otherwise) to get past a check or a review. An
   explicit owner instruction in the session, recorded on the PR or issue under
   EKS-19, is that human decision (ADR-0196). The emergency path speeds
   up the human review; it does not reduce the checks.
4. A **human review after the fact** of the merged diff and of the result of the
   rollback or fix is recorded on the incident issue (who, when, result). A sole
   owner marks it `self-review`. It is due within **2 business days** after the merge ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)).
5. A **post-mortem** follows. Its deadline is **5 business days** after the incident ends for SEV-1 and **10 business days** for SEV-2; SEV-3 has none ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)). A failure of personal-data protection also has a legal deadline: written notice by the controller to the people concerned and the authority within **3 x 24 hours** (UU 27/2022 Pasal 46). The deadlines above do not replace it.
6. A **specification change** caused by the incident goes back to the step it
   belongs to and passes gate 9 again once the incident is over; an emergency patch
   does not replace the specification.
7. An agent may prepare the emergency fix, and records every action it takes
   outside the repo on the incident issue (EKS-18 and EKS-19 in `AGENTS.md`).

**What stays as it is.** `awcms` is a High Approval Area
([ADR-0196](../adr/0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md)): the deploy of an emergency fix is the owner's own
action, the human review after the fact is recorded on the incident issue, and no
required check is skipped. Any loosening needs a superseding ADR.

```mermaid
flowchart TD
    I{Incident currently affecting production?} -->|No| N[Normal path]
    I -->|Yes| IS[Create the incident issue with an ID, link it from the PR]
    IS --> RB[Write the rollback plan in the PR]
    RB --> CK[Required checks pass, none skipped]
    CK --> MG[Owner decides the merge; the owner deploys; an agent does not merge or approve]
    MG --> TJ[Human review after the fact, on the incident issue]
    TJ --> PM[Post-mortem]
    PM --> SP[Specification change goes back to its step, then gate 9 again]
```

---

## Status of each step that was once empty

This list is here so it does not have to be re-derived. Note the last column:
**a gap and a decision are not the same thing**, and mixing them is how work that
has not been done acquires the appearance of a judgement.

| Step | Item                            | Nature                                                                        |
| ---- | ------------------------------- | ----------------------------------------------------------------------------- |
| 3    | Privacy analysis / DPIA         | **closed** 13 Aug 2026                                                        |
| 9    | General Definition of Ready     | **closed** 13 Aug 2026                                                        |
| 13   | Deploy staging                  | **decision** — ADR-0083, one environment                                      |
| 14   | Internal UAT                    | **decision** — ADR-0083 (step 13), and upstream repos do not run UAT (DL-059) |
| 18   | Per-release post-release review | **closed** 13 Aug 2026                                                        |

Added by v2 (ADR-0156, 30 Oct 2026). Every row is a **gap**, not a decision: each
needs its own issue, and none of them is closed by the ADR that names it.

| Step | Item                                                                 | Nature                                                    |
| ---- | -------------------------------------------------------------------- | --------------------------------------------------------- |
| 2    | User-research evidence as an artifact                                | **gap**                                                   |
| 4    | Usability-test report (`UXT-*`) and a prototype that has been tested | **gap**; `design/` is reference-only                      |
| 4    | Per-screen data inventory template                                   | **gap**                                                   |
| 4    | WCAG 2.2 AA for the admin                                            | **closed** (issue #1387): doc 14 and axe tags target 2.2. |
| 8    | Mock server / typed client generated from the contract               | **gap** — no tooling installed                            |
| 9    | New v2 checks in the Definition of Ready template                    | **closed** (issue #1378)                                  |
| 11.1 | Visual regression; SSR admin screens against fixtures                | **gap**; SSR rule decided 2026-11-20, tooling pending     |
| 11.3 | Two-sided contract test; performance baseline against the SLOs       | **gap** (consumer-side snapshot only)                     |

Added by v2.1.0 ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)). Every row is a **gap or an open
item**, not a closed one.

| Step | Item                                                                                                                                                                                                                                   | Nature                                                                  |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1    | Target ASVS level, data-flow diagram and non-functional requirements as artifacts                                                                                                                                                      | **gap**; the level is **not yet set by the owner**, no template or gate |
| 3    | Threat-model template with an AI section                                                                                                                                                                                               | **gap**; the entry in doc 20 is what is read                            |
| 3    | Processing register and data-subject runbook **filled in** (the templates exist; legal basis, DPO and recipients are set by the operator)                                                                                              | **gap**; operator input                                                 |
| 12   | Delivery record is review discipline, not a CI check                                                                                                                                                                                   | **decision**; ADR-0195                                                  |
| 9/15 | Gate records, gate-15 evidence (supply chain, rollback, restore test) and the emergency path with the incident standard (PR 2): **in force**; the labels `gerbang:9`, `gerbang:15` and `insiden` still have to be created by the owner | **done in text**; labels are an action outside the repo                 |
| 15   | Legal numbers are set (ADR-0201): breach notice 3 x 24 hours, retention list. The RTO is **provisional** until a first production restore drill measures it                                                                            | RTO **provisional**, ADR-0197                                           |
| 15   | Whether to raise the required review count above 0 and narrow the Admin bypass (the High Approval Area rule is a process rule, ADR-0196)                                                                                               | **open**; the owner's decision, `branch-protection.md`                  |

**Not adopted from the upstream flow, with the reason in one sentence each**
(ADR-0195 §4): DORA flow metrics and the script (measurement, not a security or
design control); `REQ-`/`CAP-`/`ALG-`/`EXIT-` ID prefixes (a numbering scheme the
repo's gated IDs do not need); the mobile profile (MASVS; persona apps live in
consumer repos, ADR-0146); the portfolio criticality profile table (portfolio
classification, this is one product); the OpenAPI 3.1 to 3.2 upgrade (a toolchain
change unrelated to the flow); the full Claude Design standard (only the
one-sentence rule in step 4 is kept).

The gaps that remain after that are **inside** the documents that closed them,
not in this table — for example a switch that restricts processing for one person
([`privacy-analysis.md`](privacy-analysis.md) §4). It is recorded there
because that is where the person who needs it will look.

## Changelog

### 2026-12-27 - text only, version unchanged

- [ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md): the legal deadline for a personal-data failure and the retention of gate records no longer wait for counsel; the texts of steps 9 and 15, the emergency path and the gap table say what the law says.

### 2026-12-21 - v2.1.2

- [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md): the owner approved the policy numbers proposed from repo data. The numbers are written where they were "not yet set by the owner": scan blocking and remediation deadlines (Critical 7, High 30, Medium 90 days; acceptance valid 90 days; a secret is never accepted), RPO 24 hours and RTO 4 hours **(provisional)**, restore result at most 14 days and rollback drill record at most 30 days, after-the-fact review 2 business days, post-mortem 5 (SEV-1) and 10 (SEV-2) business days, gate-record retention 24 months (not a legal claim), and the definition of the "same session". Open: the ASVS level and any legal deadline.

### 2026-12-21 - v2.1.1

- [ADR-0196](../adr/0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md): `awcms` is declared a **High Approval Area**, closing the open item of ADR-0195 §5. Step 15 "Who decides" and the emergency path now state a recorded human decision at gates 9 and 15 and at merge or deploy; the open item leaves the gap table and a new one (raising the required review count) replaces it. Behaviour does not change and the ruleset is not touched.

### 2026-12-21 - v2.1.0

- [ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md): adds the target ASVS level and the data-flow and non-functional basis (step 1), requirement shape (step 2), High threats with no control or named risk acceptor as a gate-9 blocking defect plus an AI section and two structure-only templates (step 3), the mandatory `aw-ai-quality-review` skill (step 4, 11.1), the Delivery record (step 12), the SLO source without staging and the open High-Approval-Area item (steps 15, 17), pointers to `CONTRIBUTING.md` and `AGENTS.md` (steps 10 to 12), and a minimum Ready and Done by class. Numbers the owner has not set are not invented.
- Same version, second pull request of the same ADR-0195: a **gate record** template and rules for gates 9 and 15 (pinned on a gate issue, bound to the artifact SHA, checker not the author), the **gate-15 evidence table** (supply chain, rollback drill record, restore drill result; each pointing at an existing artifact), the **emergency path** (incident issue, rollback plan, no skipped check, human review after the fact, post-mortem) with the new [`incident-postmortem.md`](incident-postmortem.md), and step 18 linking incident notes. Deadlines, thresholds, RPO and RTO, maximum record ages and retention stay **not yet set by the owner**; whether `awcms` is a High Approval Area stays open and the strict behaviour holds.

### 2026-10-30 - v2.0.0

- [ADR-0156](../adr/0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.md): UX/UI moves to step 4 as a validated prototype, step 11 splits into 11.1 to 11.3 per slice, and gate 9 gains checks V1 to V5.

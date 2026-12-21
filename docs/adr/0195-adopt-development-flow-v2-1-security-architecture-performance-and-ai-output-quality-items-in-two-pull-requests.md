🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)

# ADR-0195 — Adopt development flow v2.1.0: the security, architecture, performance and AI-output-quality items of the internal standard, in two pull requests

- **Status:** Accepted
- **Date:** 2026-12-21
- **Decision maker:** ahliweb (owner), decided 2026-12-21 through the standard choice dialog
- **Amends:** [ADR-0156](0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.md) (flow v2.0.0 becomes v2.1.0 in [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.md)). It does not change the numbering of ADR-0156 and it does not amend any other ADR.
- **Amended by:** [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md) (§5 only; the decision text below is unchanged).
- **Related:** [ADR-0083](0083-this-template-deploys-to-one-environment.md) (steps 13–14 stay NOT APPLICABLE), [ADR-0146](0146-persona-apps-prefer-lynx-in-consumer-repos-astro-keeps-admin-and-public-web.md), [ADR-0055](0055-development-confined-to-awcms-and-awcms-astro.md), [`docs/ai-quality-adoption.md`](../ai-quality-adoption.md) (issue #2144). Upstream: the owner's internal cross-portfolio standard, development flow v2.21.0 (the revisions v2.1 to v2.21 of the generic flow, which this repo had not adopted since v2.0.0).

**Docs and governance only.** This ADR adds no module, migration, route, OpenAPI path, AsyncAPI channel, dependency or tooling, and no CI check. It adds one skill (a written procedure), three document templates, and text in the flow, `AGENTS.md`, `CONTRIBUTING.md` and the pull request template.

## One decision, two pull requests

The owner decided one adoption. It is delivered in two pull requests so that each stays reviewable:

- **PR 1 (this ADR's PR)** carries the decision and the items listed in §2.
- **PR 2 (separate)** carries the items listed in §3. **Status note (21 December 2026): PR 2 is delivered by the pull request "adopt development flow v2.1.0 (PR 2 of 2)"; from the day it merges §3 is in force.** The decision in this ADR is unchanged; PR 2 departs from §3 nowhere. The numbers listed in §6 stay unset, and the labels `gerbang:9`, `gerbang:15` and `insiden` are created by the owner outside the repo.

This ADR is the single record for both. PR 2 does not need its own ADR unless it departs from §3.

## Context

The generic flow in the owner's internal cross-portfolio standard moved from v2.0.0 (the version ADR-0156 adopted) to v2.21.0. Most revisions are governance for product repos in general; some carry material that bears directly on security, architecture, performance and scalability of this system of record, and one (the AI output quality review) became mandatory for interface work in the portfolio on 2026-12-20.

This repo has already shown what happens when a standard lives only upstream: the flow document is the one that is read, so what is missing from it is missing in practice. Concretely, today:

- Step 1 has no place for the target security verification level or for the data-flow and non-functional basis that step 3 and the gate-9 security pass need. Threat modelling without a data-flow diagram yields a generic list.
- Step 2 does not say what shape a requirement has, so acceptance criteria are not consistently testable.
- A high-rated threat with no control and no named risk owner is not a defect at gate 9, so it can be waved through with a note.
- Step 4 has no rule for AI-generated UI and copy. `docs/ai-quality-adoption.md` (issue #2144) records the concepts as **non-binding** guidance and says any import "needs its own ADR".
- Steps 15 and 17 say nothing about where an SLO comes from in a repo that has no staging (ADR-0083).
- There is no register of personal-data processing, no runbook for data-subject requests and no requirement template, although [`privacy-analysis.md`](../awcms/privacy-analysis.md) §4 already records that a per-data-subject flow is absent.

## Decision

Adopt flow **v2.1.0** in `docs/awcms/alur-pengembangan.md` (English source and Indonesian mirror). The version number follows **what changed here**, not the upstream number: v2.1.0 is "v2.0.0 plus the §2 items", and PR 2 will raise it again only if it changes the flow text beyond what §3 names.

### 1. Selection rule

Adopt the upstream items that bear on **security, architecture, performance and scalability**. Items that are measurement, bookkeeping or portfolio governance are not adopted (§4). Where upstream states a number that the upstream standard itself has not fixed, this repo does **not** invent one (§6).

### 2. Adopted by PR 1

| Step or gate   | What is added                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1              | The **target ASVS level** is recorded in the blueprint (the value is the owner's to set; see §6), plus the **data-flow diagram with trust boundaries** and the **non-functional requirements** as the basis for steps 3 and 9. Absence is recorded, not silently accepted.                                                                                                                                                                                     |
| 2              | **Requirement shape**: one sentence "The system SHALL …", at least one Given/When/Then scenario, EARS optional; new [requirement template](../awcms/templates/requirement-template.md).                                                                                                                                                                                                                                                                        |
| 3 and gate 9   | A threat rated **High** with **no control and no named risk acceptor is a blocking defect** at gate 9. Where a feature uses AI, the threat model has an **AI section** (inputs, outputs, tool and data reach, prompt injection, who can trigger it). Registers: [processing register](../awcms/templates/processing-register-template.md) and [data-subject-rights runbook](../awcms/templates/data-subject-rights-runbook-template.md) as **structure only**. |
| 4              | The skill **`aw-ai-quality-review` is mandatory** for work that creates or changes an interface, public copy, or a visual spec or prototype: the design direction is agreed, or the result is labelled a **design draft** with no shippable claim. Output from a design tool or an artifact is a **prototype with draft status** until it passes tokens, accessibility and real states.                                                                        |
| 9 (the review) | The second security and privacy pass uses the step-1 data-flow and non-functional basis; its absence is recorded in that item.                                                                                                                                                                                                                                                                                                                                 |
| 10             | A pointer to `CONTRIBUTING.md` (title, labels, size S or M, no L) and a **minimum Definition of Ready and Done** column in the change-class table.                                                                                                                                                                                                                                                                                                             |
| 11 and 12      | Pointers to `AGENTS.md` §Pedoman Eksekusi Wajib items 6, 8, 9, 10 and 11.                                                                                                                                                                                                                                                                                                                                                                                      |
| 11.1           | Real states (loading, error, empty, no permission, success), accessibility **tested** and not inferred from screenshots, and copy with no invented numbers, claims or testimonials.                                                                                                                                                                                                                                                                            |
| 12             | A **Delivery record** of AI output quality in the pull request body (PASS, FAIL, NOT RUN or N/A per item, with evidence). A backend-only change writes one reasoned N/A line. It is reviewed by a human; it is not a CI check.                                                                                                                                                                                                                                 |
| 15 and 17      | **Without staging, the SLO source is the previous production release plus the 11.3 integration baseline** (consistent with ADR-0083). The numbers themselves stay unset (§6).                                                                                                                                                                                                                                                                                  |
| ADR template   | An optional **Exit plan** section for an ADR that adds a vendor or a critical dependency: what leaves, how data and secrets are recovered, who decides.                                                                                                                                                                                                                                                                                                        |

The skill is a **written procedure**: it grants no permission, adds no tool and imports no code. Its concepts come from the public project Anti-Slop (MIT, copyright 2026 Miqdad Badjuber), researched at revision `823aa67efe89`; **no upstream source or script is imported**, and the attribution is kept in the skill and in `docs/ai-quality-adoption.md`. This ADR is the "own ADR" that document asks for; it satisfies the pinned revision, licence record and retained notice. There is no dependency to audit because there is no code.

### 3. Delivered by PR 2 (in force once it merges)

- A **gate record** (a minute) for gates 9 and 15, its location, binding to the artifact SHA, and the separation of checker from author: [`templates/gate-record.md`](../awcms/templates/gate-record.md) and the flow §9 and §15.
- **Gate-15 evidence**: supply chain (SBOM, scan pass criteria, lockfile and pins, provenance), rollback proof, and a restore test with achieved RPO and RTO: the evidence table in the flow §15, each row pointing at an artifact that already exists. The achieved RPO is an operator input, not a drill output.
- An **emergency path** and a standard for incidents and post-mortems: the flow §Emergency path and [`incident-postmortem.md`](../awcms/incident-postmortem.md).

### 4. Not adopted, and why

| Upstream item                                         | Reason                                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Flow metrics (DORA) and the script that computes them | Measurement, not a control on security or design; adds a script and a data source nobody has asked this repo to maintain. |
| `REQ-`, `CAP-`, `ALG-`, `EXIT-` ID prefixes           | Renumbering and a traceability scheme this repo's gated IDs (`UXT-*`, ADR numbers, permission keys) do not need.          |
| Mobile profile (MASVS)                                | Persona apps live in consumer repos (ADR-0146); the questions are already in the Definition of Ready.                     |
| The portfolio criticality profile table               | A portfolio-level classification; this repo is one product and sets its own gates.                                        |
| Upgrading OpenAPI 3.1 to 3.2                          | A toolchain change with its own cost, unrelated to the flow.                                                              |
| The full Claude Design standard                       | Only the one-sentence rule in step 4 is kept; the rest governs a tool this repo does not depend on.                       |

### 5. Human approval roles: aligned with upstream, one item open

Upstream limits the rule "an agent is never the decider" to repos in a **High Approval Area**; in other product repos a gate passes when its checklist is complete and evidenced, with the agent recording it. The owner chose to align with upstream.

**Status note (21 December 2026): the open item below is resolved by [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md): the owner declared `awcms` a High Approval Area. The decision text below is kept unchanged as the record of what applied until then.**

**Open item: the owner has not yet declared whether `awcms` is a High Approval Area.** Until the owner does, **the strict behaviour in force today stays**: an AI does not approve its own pull request or a production release, gate 15 is the owner's own action, and required reviews are not bypassed. Nothing in this ADR, the flow or `AGENTS.md` loosens that. **A later owner statement that `awcms` is NOT a High Approval Area does not loosen anything by itself:** any relaxation of `AGENTS.md` item 10 (EKS-15) or of gate 15 needs a new ADR that supersedes this §5, and the `AGENTS.md` change goes through the orchestrator-template path. The orchestrator template block in `AGENTS.md` is not edited by this change.

### 6. Numbers not set by the owner

The following are **not fixed by the owner** and this ADR does not fix them: scan thresholds, RPO and RTO, the maximum age of a restore-drill record, the deadlines for after-the-fact review and post-mortem, the retention length of gate minutes, and the ASVS target level. Each is written where it belongs as **"not yet set by the owner"** and listed in the flow's gap table. A number appears in this repo only when the owner has chosen it.

## Consequences

- **Positive:** the flow text now carries the security basis (ASVS level, data-flow diagram, non-functional requirements), a blocking rule for unmitigated High threats, testable requirement shape, and a binding procedure for AI-produced interface work; the repo gets three document templates that were missing.
- **Negative / trade-off:** step 1 and step 3 ask for artifacts that do not exist as templates here (data-flow diagram, threat-model template with an AI section); they are recorded as gaps, not provided. The Delivery record is review discipline, not an automated check, so it can be skipped by a careless reviewer.
- **Neutral:** `docs/ai-quality-adoption.md` is no longer "non-binding" for this skill. Steps 13 and 14 stay NOT APPLICABLE (ADR-0083). No gate changes number.

## Alternatives considered

1. **One large pull request.** Rejected: it mixes a first-pass of the flow text and skill with the gate minutes and emergency path, which need more review.
2. **Adopt every upstream item.** Rejected: measurement and portfolio items add maintenance without a control (§4).
3. **Stay at v2.0.0.** Rejected: the gap is already visible in `docs/ai-quality-adoption.md` and in the missing data-flow basis.
4. **Declare `awcms` a High Approval Area, or not, on the owner's behalf.** Rejected: only the owner can; hence the open item in §5 and the strict default.

## References

- The owner's internal cross-portfolio standard: development flow (v2.1 to v2.21 changelog) and the AI output quality review skill.
- [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.md), [`docs/ai-quality-adoption.md`](../ai-quality-adoption.md), [`.claude/skills/aw-ai-quality-review/SKILL.md`](../../.claude/skills/aw-ai-quality-review/SKILL.md)
- [ADR-0156](0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.md), [ADR-0083](0083-this-template-deploys-to-one-environment.md), [ADR-0146](0146-persona-apps-prefer-lynx-in-consumer-repos-astro-keeps-admin-and-public-web.md)

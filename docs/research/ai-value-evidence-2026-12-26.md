🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](ai-value-evidence-2026-12-26.id.md)

# AI value evidence: cost and quality of one accepted module slice

## Metadata

- Version: v0.2.0
- Last updated: 2026-12-27
- Changeset: rewritten with an English source and an Indonesian mirror; each source got a status and its figures; no change of direction (docs only; no changeset needed).
- Status: research proposal. Not an ADR, not a Gate 9 or Gate 15 decision. The pilot described here is NOT RUN.
- Tracker: [#2349](https://github.com/ahliweb/awcms/issues/2349). Related: [#1716](https://github.com/ahliweb/awcms/issues/1716), [#1528](https://github.com/ahliweb/awcms/issues/1528), [ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md).
- Read baseline: `main` at `7ea6d2dd` (2026-12-26). This is a reading of documents, not a code or CI audit.
- Authority: the ADRs of this repo and the internal cross-portfolio standard take precedence.

Status vocabulary: `verified` (read in a primary source on 2026-12-27), `reported` (not opened directly), `proposed` (a suggestion of this document), `deferred` (out of scope here).

## Goal

Say what an AI-assisted module change really costs, and whether it was good enough to accept. The unit is one **accepted slice**: a small change to an existing module that passed every required check and a review.

This adds a cost and evidence card to the [agentic engineering loop research](agentic-engineering-loop-2026-12-02.md). It does not repeat that research and changes no rule.

## What the sources say

- `verified`: Peng et al. (2023). In a controlled experiment, developers with GitHub Copilot finished one task, an HTTP server in JavaScript, 55.8% faster than the control group.
- `verified`: Becker et al., METR (2025). For 16 experienced developers and 246 tasks in mature open-source projects, allowing AI tools made tasks take 19% longer.
- `verified`: METR update (24 February 2026). The later experiment gave an estimated speedup of 18% for returning developers (confidence interval from 38% faster to 9% slower) and 4% for new ones (15% faster to 9% slower). The authors call it very weak evidence, because developers who did not want to work without AI stayed out.
- `verified`: DORA (2025) describes AI mainly as an amplifier of the strengths and weaknesses an organization already has.
- `verified`: ILO brief on ASEAN (July 2026). About 22.9% of employment is in occupations with some potential exposure to generative AI and 3.3% in those with the highest exposure. It finds no evidence so far of large-scale job losses. Exposure measures what is technically feasible, not jobs lost.

The studies used different people, tasks and tools, so their figures cannot be compared or combined. This document therefore sets no speed, saving or staffing target.

## Candidate slice (`proposed`, not run)

One narrow change to a module that already has a contract, for example an idempotent create, with synthetic data only:

1. Two tenants, A and B, one permitted actor and one denied actor. Reads, updates and deletes across tenants, a forged tenant, a forbidden scope and an unauthenticated request must all be refused, with `FORCE ROW LEVEL SECURITY` and a role that is not a superuser.
2. The same mutation sent again, and the same idempotency key with a different body, including two requests at once.
3. OpenAPI and AsyncAPI unchanged or extended without a breaking change; migrations applied to an empty and to an existing throwaway PostgreSQL.
4. A review of security, tests, contract drift and migration ownership.

A new module is proposed only if the slice shows a gap that is generic. A need of one consumer stays in that consumer's repo.

## Evidence card (`proposed`, not a new gate)

| Field            | Content                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| Run              | Run id, task class, base and head SHA, fixture and contract version     |
| Tool             | Provider, model, version and effort, when known                         |
| Tenant isolation | Tenant A permitted, tenant B refused, denied actor refused              |
| Repeated request | Same key and body, same key and other body, two at once                 |
| Contract         | API and event regression                                                |
| Migration        | Empty and existing database                                             |
| People           | Active time for planning, review and rework, separate from elapsed time |
| Cost             | API-equivalent estimate and billed amount, never added together         |
| Decision         | Accepted or rejected, by whom, with a link to the evidence              |

Rules for filling it in:

- Each result is `PASS`, `FAIL`, `SKIPPED` or `NOT RUN`. An unknown value is written as unknown, never as zero or as a pass.
- Tenant isolation, authorization, the contract and the required checks are hard limits. One failure rejects the slice; speed or cost cannot make up for it.
- No raw prompts, secrets, personal data, customer content or assessment of individual people.

## Cost per accepted slice

Cost per accepted slice = the cost of **all** attempts, including failed ones, retries and review, divided by the number of accepted slices.

- Calculate it only when at least one slice was accepted and the cost of every attempt is known.
- Report the API-equivalent estimate and the billed amount as two figures. If currencies are converted, name the rate and its date.
- Call the duration task cycle time. Deployment lead time is only for a real deployment.

## Before a pilot can start

The owner decides the sample, budget, time limit, acceptance criteria and maximum number of attempts. Baseline and candidate use tasks of the same complexity, the same acceptance criteria and the same fixture. The reviewer should not know which method produced a slice. Selection bias and learning between runs are written down with the result.

The pilot stops on an incident or a high security risk. It never uses production. If the pilot of [#2251](https://github.com/ahliweb/awcms/issues/2251) goes ahead first, this card is filled in there instead of starting a second experiment.

`deferred`: installation of tools, runtime changes, new gates, model routing and any change of policy.

## References

Opened on 2026-12-27 unless stated otherwise.

1. Peng et al. (2023): https://arxiv.org/abs/2302.06590 (abstract)
2. Becker et al., METR (2025): https://arxiv.org/abs/2507.09089 (abstract)
3. METR update (2026): https://metr.org/blog/2026-02-24-uplift-update/
4. DORA (2025): https://dora.dev/research/2025/dora-report/ (summary page)
5. ILO brief on ASEAN (2026): https://www.ilo.org/sites/default/files/2026-07/ILO%20Brief%20ASEAN%20AI%20v11%20clean.pdf (key points)
6. ILO global index (2025): https://www.ilo.org/publications/generative-ai-and-jobs-refined-global-index-occupational-exposure (`reported`; only the page title was checked)
7. NIST SSDF: https://csrc.nist.gov/projects/ssdf (`reported`; only the page title was checked)
8. ISO/IEC 42001:2023: https://www.iso.org/standard/42001 (`reported`; the site refused the automated request)
9. Indonesia, UU 27/2022: https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022 (`reported`; only the page title was checked)

References 7 to 9 are context for controls and personal data. They are not a compliance claim.

## Rollback

Revert this document. Nothing at runtime depends on it.

## Changelog

- v0.2.0 (2026-12-27): English source and Indonesian mirror, a status and figures for each source, one table for the evidence card, index entries.
- v0.1.0 (2026-12-26): first draft.

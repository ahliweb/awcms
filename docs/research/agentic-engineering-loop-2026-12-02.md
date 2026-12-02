# Agentic Engineering Loop — AWCMS: generic module admission and tenant safety

## Metadata
- Version: `v0.1.0`
- Last updated: `2026-12-02`
- Changeset: Initial research and repo-specific pilot proposal.
- Status: DRAFT / non-binding reference; no Gate 9/15 approval, no install or deployment.
- Tracker: [#1716](https://github.com/ahliweb/awcms/issues/1716)
- Read baseline: `main` `38a731fcda1c242a4ab83c65ad64e7e9cb9d38dc` (snapshot from GitHub; not full code or CI audit).
- Authority: repo ADRs and approved internal cross-portfolio standard take precedence.

## Repository-specific disposition
Reuse modular monolith, Bun/Astro/PostgreSQL, module admission, permission catalogue, FORCE RLS and existing glossary/ADR. Extend scenario-based grilling before contract review; keep upstream ownership. No staging claim: ADR-0083 governs applicability; upstream UAT is consumer-owned.

## Candidate pilot (not run)
Synthetic module slice: same idempotency key, concurrent request, cross-tenant denial, no application superuser, contract parity, additive migration and rollback/restore evidence. Run repo checks and real PostgreSQL integration only in approved environment. No API or schema change in this PR.

## Evidence and decision status
- VERIFIED (source content): Dosen Ngoding describes a loop from requirements interview to retrospective; stack selection is the author's addition. It offers small-session execution and larger task graphs, fresh-context spec/standards review, risk-based human review, stacked diffs and deterministic feedback.
- VERIFIED (source metadata): Matt Pocock skills repository inspected at `fe3b143d813e0d9f0b22531e4e4c5f239745d643`; root LICENSE is MIT. AI Hero documents the main flow and the 2026-10-05 GLOSSARY.md change. No external source code copied or installed. Pin provenance and review third-party notices before any later adoption.
- VERIFIED (research findings): Cui et al. (2026) pooled three field experiments, 4,867 developers, +26.08% completed tasks; METR (2025) observed 19% longer completion time in 16 experienced developers/246 tasks. Different outcomes and settings, not comparable effect sizes. METR Feb 2026 reports likely changed effects and measurement limitations. Liu et al. (2024) show positional/context limitations; no universal 120–150k token threshold. Anthropic describes compaction, structured notes and subagents. DORA 2025 describes amplification of existing organizational capabilities.
- PROPOSED: adaptive context budget calibrated by model, issue and evidence, independent review dimensions, retrospective-to-guardrail workflow. No policy, benchmark result or production capability asserted.
- DEFERRED: installation, product code, dependency changes, model routing change, global rollout, automatic merge/deploy and policy changes pending applicable review.

## Lifecycle mapping and operational method
| Loop | Existing lifecycle mapping | Artifact |
| --- | --- | --- |
| Stack/ownership | 1 | Existing ADR, owner and boundaries |
| Grilling | 1–8 | Open questions, requirements, glossary, ADR, prototype |
| Spec/tickets | 9–10 | DoR record, atomic issue and dependency graph |
| Implement | 11 | TDD vertical slice, diff and tests |
| Review | 12 | Independent spec, standards, security and applicable performance review |
| Release | 13–17 | Applicable staging/UAT, Gate 15, evidence and recovery |
| Retro | 18 and after a session | Root cause, proposed guardrail, follow-up issue |

Small changes use the existing approved short path only when its criteria are met. No code before Gate 9 where applicable. No mega-PR or automatic merge in conflict with repo policy. Risk-based human review does not replace required approvals. Feature flags and stacked diffs are options only if individually testable and approved; no direct production testing as a substitute for mandatory checks. Prototype is a marked disposable spike, not automatically production code. Keep an existing repo's stack and terms; do not create a competing glossary or standard.

## Context, verification and retrospective
Suggested handoff record: schema version, repository, issue, base/head SHA, stage, approved spec/ADR refs, permitted files/actions, changed files, actual test commands/results, failures, unresolved questions, next action and approval status. Store references rather than sensitive session contents; validate live refs and scope at resume. Never infer approval from summary. Use fresh reviewer context pinned to diff and spec. Use deterministic tests, lint and CI for mechanical violations, not growing prompts; shrink-only baselines only if allowed by repo. Retro findings return to the owning lifecycle step and require re-review where relevant.

## Risk and controls
| Risk | Control | Evidence |
| --- | --- | --- |
| Untrusted content or skill | Treat as data; least privilege, pin and review | Provenance and adversarial test |
| Context loss | Adaptive budget, verified handoff | Resume scenario and stale SHA rejection |
| Scope creep | Issue boundary, isolated worktree | Diff and negative test |
| False test claim | Independent verification | Exact command, exit status, commit SHA |
| Security regression | Threat/control trace, deny by default | Negative test and CI |
| Irreversible change | Risk gate, recovery proof | Approved decision and restore/rollback |
| Data exposure | Redaction, purpose limitation and retention | Synthetic privacy test |

## Pilot measurement
Compare matched issue strata (risk, complexity, codebase familiarity, model/tool, date). Record lead time, human review time, first-pass acceptance, rework, escaped defects, security regressions, context resets, handoff failures, token/actual cost and equivalent API cost separately, change failure and recovery. Do not use LOC or issue count alone. Baseline and thresholds require owner decision; no invented gains. Report missing data and confounders. Pilot only when authorized.

## Standards and references
Applicability mapping, not certification: NIST SSDF 1.1 (secure SDLC), ISO/IEC 42001:2023 (AI governance), ISO/IEC 27001:2022 and 27002 (ISMS and controls), 27005 (risk), 27017:2026 (cloud), 27018:2025 (PII), 27034 (application security), 27701:2025 (privacy), 20000-1 (service), ISO 22301 (continuity), ISO/IEC 15408 (assurance when required), ISO/IEC/IEEE 12207:2026 (lifecycle), OWASP agentic risk. Edition-specific verification for other families and clause-level mapping deferred. Indonesia: UU 27/2022 PDP, PP 71/2019 PSE, UU 1/2024 ITE; assess sector and subsequent changes before compliance claim.

1. Dosen Ngoding, *Kuliah AI Engineering pakai mattpocock/skills*: https://dosenngoding.com/blog/ai-engineering (article retrieved 2026-12-02).
2. Video: https://www.youtube.com/watch?v=Zr6_B27mMZc (user-supplied summary/chapters, full transcript not verified).
3. Matt Pocock, skills: https://github.com/mattpocock/skills/tree/fe3b143d813e0d9f0b22531e4e4c5f239745d643 ; https://www.aihero.dev/skills (source read).
4. Cui et al., Management Science (2026): https://doi.org/10.1287/mnsc.2025.00535
5. Becker et al., METR (2025): https://arxiv.org/abs/2507.09089 ; update: https://metr.org/blog/2026-02-24-uplift-update/
6. Liu et al., TACL (2024): https://aclanthology.org/2024.tacl-1.9/
7. Anthropic: https://www.anthropic.com/research/effective-context-engineering-for-ai-agents
8. DORA: https://dora.dev/research/publications/
9. NIST: https://csrc.nist.gov/pubs/sp/800/218/final
10. ISO: https://www.iso.org/standard/42001 ; https://www.iso.org/standard/27001 ; https://www.iso.org/standard/27017 ; https://www.iso.org/standard/27701 ; https://www.iso.org/committee/45306/x/catalogue/ ; https://www.iso.org/standard/63712.html (links to 2026 edition)
11. OWASP official announcement: https://genai.owasp.org/2026/09/01/owasp-genai-security-project-unveils-2026-top-10-for-llm-applications-new-agent-control-standard-and-sponsors-as-community-tops-30000-members/
12. JDIH BPK: https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022 ; https://peraturan.bpk.go.id/Details/122030/pp-no-71-tahun-2019 ; https://peraturan.bpk.go.id/details/274494/uu-no-1-tahun-2024

## Verification and rollback
Documentation-only: reviewer checks source links, claim labels, confidentiality, metadata and repo-specific doc/CI gates; no checks executed by the author in this session. Revert this documentation PR if inconsistent. Acceptance: evidence for each proposed pilot before normative adoption. No runtime changes, migration, deployment or production evidence.

## Changelog
- v0.1.0 (2026-12-02): initial non-binding research and pilot proposal.

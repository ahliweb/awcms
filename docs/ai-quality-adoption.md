🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](ai-quality-adoption.id.md)

# AI output quality and external concept adoption

- Version: 0.2.0
- Date: 2026-12-21
- Status: **binding for the skill `aw-ai-quality-review`** ([ADR-0195](adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)); the rest of this document stays non-binding guidance
- Related issue: #2144

## Scope and status

Scope: backend and SYSTEM admin of the AWCMS family (system of record): the multi-tenant API, SYSTEM admin screens and domain modules in `src/modules/` (Bun, Astro 7, PostgreSQL with RLS). Public pages and USER admin live in `awcms-astro`.

Binding rules in this repository come only from its ADRs and `AGENTS.md`. Since [ADR-0195](adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) one procedure is binding: the skill [`aw-ai-quality-review`](../.claude/skills/aw-ai-quality-review/SKILL.md) is **mandatory** at flow steps 4, 11.1 and 12 for work that creates or changes an interface, public copy, or a visual spec or prototype, with a Delivery record in the pull request body (backend-only work writes a reasoned N/A). It is a review discipline, not a CI check. Everything else in this document is non-binding guidance: it changes no other rule, adds no required check and imports no code, dependency, script or runtime behavior. Skills under `.claude/skills/` are procedures, not permission grants; this document is a local applicability profile and neither a skill registry nor a permission grant. It complements [AI-assisted design and specification evidence](research-ai-assisted-design-evidence-2026-11-28.md).

## Applicable checks

For SYSTEM admin UI (forms, tables, role-aware navigation), test empty, error and loading states, keyboard use, mobile layout and real actions. For content, verify claims and rich-text XSS defenses. For tenant APIs, check RLS/ABAC and negative tests.

- Before work: identify the task, the evidence, the existing design and architecture, and authorization. For UI without an approved direction, label the result as a draft; do not impose generic visual rules or introduce an alternate stack.
- For applicable UI and copy: verify actual behavior, truthful content, meaningful visual hierarchy, keyboard use and accessibility, responsive layouts, and permission, error and loading states. For code comments, preserve rationale, invariants, legal notices and safety constraints; do not edit executable code in comment-only reviews.
- For applicable API and cloud work: verify the contract, input validation, authorization, data isolation, retries and timeouts, secret handling and negative tests using approved tools. No new runtime or provider without approval.
- For reference analysis, use abstract patterns and original assets; do not clone protected expression. No unapproved external data, paid compute or vendor installers.

## Suggested evidence report

For interface, public-copy and prototype work the report is **required** and is the skill's Delivery record; for the other checks it stays suggested. Report PASS, FAIL, NOT RUN or N/A per applicable check, with the requirement, the command or artifact, the environment, the severity and the remediation. N/A comes with a rationale. Run the repository's own lint, build and tests and the relevant visual, accessibility, security or contract tests; do not weaken existing checks. This document does not change any required check, gate or ADR. This docs change has not run product tests. Future implementation remains subject to the flow in [docs/awcms/alur-pengembangan.md](awcms/alur-pengembangan.md) (gate 9 and gate 15 where applicable) and the merge gate in `AGENTS.md`.

## Public references and licensing

Adoption is concept-only: no Anti-Slop code, skill file, rule or asset was imported or copied. The skill `aw-ai-quality-review` is an independently authored procedure from the owner's internal cross-portfolio standard, researched against Anti-Slop at revision `823aa67efe89` (MIT); its provenance is recorded here and in the skill, and [ADR-0195](adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) is the ADR that the last bullet below asks for.

- [Anti-Slop](https://github.com/miqdadbadjuber/anti-slop): MIT, Copyright (c) 2026 Miqdad Badjuber; seven skills read for concepts only.
- The author's [public repositories](https://github.com/davidalfasunarna?tab=repositories) were reviewed as concepts only. `3d-engineering-video-claude-skills` is GPL-3.0 and was not imported. `azure-node-js-hands-on`, `big-data-ibm-watson`, `trail-backend`, `trail-backend-mvc` and `universalcoco` carry no licence file and grant no copy rights, so nothing was reused. `social-media` (MIT) is cited only as a concept reference. `http-deep-linking` is empty.
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/) and [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/) where applicable.
- Any future import beyond this skill needs its own ADR and issue, a pinned revision, a licence and dependency audit, retained notices and recorded provenance. For this skill those conditions are met by ADR-0195 (pinned revision `823aa67efe89`, MIT notice kept, no code and therefore no dependency to audit).

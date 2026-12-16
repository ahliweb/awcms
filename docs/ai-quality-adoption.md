# AI output quality and external concept adoption

## Metadata

- Version: `v1.0.0`
- Last updated: `2026-12-16`
- Changeset: `Add task-specific evidence-first quality guidance`

## Scope and status
ERP admin, CMS content and API. Documentation proposal only; no upstream code, dependencies, scripts or runtime behavior imported. Follow repository AGENTS.md and existing ADRs. Use available internal cross-portfolio skill procedures; this document is a local applicability profile, not another canonical skill registry or permission grant.

## Applicable checks
UI forms, tables and role-aware navigation; test empty/error/loading, keyboard, mobile and real actions. For content verify claims and rich-text XSS defenses. For tenant API check RLS/ABAC and negative tests.

- Before work: identify task, evidence, existing design/architecture and authorization. For UI without approved direction, label as draft; do not impose generic visual rules or introduce an alternate stack.
- For applicable UI/copy: verify actual behavior, truthful content, meaningful visual hierarchy, keyboard and accessibility, responsive layouts, permission/error/loading states. For code comments preserve rationale, invariants, legal notices and safety constraints; do not edit executable code in comment-only reviews.
- For applicable API/cloud: verify contract, input validation, authorization, data isolation, retries/timeouts, secret handling and negative tests using approved tools. No new runtime or provider without approval.
- For reference analysis, use abstract patterns and original assets; no cloning protected expression. No unapproved external data, paid compute or vendor installers.

## Evidence gate
Report PASS / FAIL / NOT RUN / N/A per applicable check with requirement, command or artifact, environment, severity and remediation. N/A requires rationale. Required FAIL/NOT RUN blocks readiness. Run repo-native lint/build/tests and relevant visual, accessibility, security or contract tests; never weaken existing checks. Independent review and required CI precede merge; no auto-approval or production deployment. This docs change has not run product tests; future implementation remains subject to applicable AWSES gates 9/15 and repository controls.

## Public references and licensing
- [Anti-Slop](https://github.com/miqdadbadjuber/anti-slop): MIT (Miqdad Badjuber, 2026), seven skills reviewed as concepts; no files copied.
- [David Alfa Sunarna public repository list](https://github.com/davidalfasunarna?tab=repositories): historical concept references; GPL video workflow not imported; other unverified licenses do not permit copying; MIT social-media reference used only for defense. Empty http-deep-linking repo offers no implementation evidence.
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/) and [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/) where applicable. ISO/IEC 25010 and 27001/27002/27005 control mapping is guidance, not certification. Before any vendor import pin revision, audit dependencies/license, retain notices and record provenance.

## Changelog

### 2026-12-16 - v1.0.0

- Add task-specific evidence-first quality guidance.

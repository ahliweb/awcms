---
name: aw-ai-quality-review
description: Review UI, accessible responsive design, public copy, reference-based design and code comments with evidence and task-specific quality gates. Mandatory at flow steps 4, 11.1 and 12 for any work that creates or changes an interface, public copy or a visual spec or prototype; backend-only work writes a reasoned N/A.
---

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](SKILL.id.md)

# Evidence-first AI output quality

Binding since [ADR-0195](../../../docs/adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)
(flow v2.1.0). Applicability profile and provenance:
[`docs/ai-quality-adoption.md`](../../../docs/ai-quality-adoption.md).

## Scope and authority

Use when creating or reviewing user-facing UI, prose, design specs or code comments. Do not apply visual styling rules to backend logic, data pipelines, infrastructure or test-only tasks. Existing repository contracts, design tokens, security controls and approvals prevail. **No permission is granted by this skill.** It is a procedure: it adds no tool, no dependency and no CI check.

Related skills, which act on the same screens but answer different questions: `awcms-ui-screen` (build a screen to the design system) and `awcms-ux-review` (audit and raise an existing screen). This skill is the evidence discipline over both and over copy.

## Mandatory use

In the development flow ([`docs/awcms/alur-pengembangan.md`](../../../docs/awcms/alur-pengembangan.md)) this skill is required, not optional, for any work that creates or changes an interface (a SYSTEM admin screen, a public page, a persona app in a consumer repo (Lynx)), public copy, or a visual spec or prototype. Code comments are in scope only when the task itself writes or tidies comments, or the comments are in an interface file being changed.

- **Step 4** (prototype and UX/UI): the design direction is agreed, or the result is labelled **design draft**, with no shippable claim. Output from a design tool or an artifact is a **prototype with draft status** until it passes tokens, accessibility and real states.
- **Step 11.1** (frontend and screens): real states, tested accessibility, and copy without false claims.
- **Step 12** (pull request): the Delivery record below in the PR body.

Backend-only, data-pipeline, infrastructure, backend-only or API-only slice (no UI) and test-only work is **N/A with a written rationale in the PR**; it is not skipped silently, and comments that merely change along in such a PR do not trigger the requirement (one reasoned N/A line is enough). Repository contracts, design tokens, security controls and human approvals still prevail, and this requirement does not change gates 9 or 15.

## Procedure

1. Identify user, task, acceptance criteria, target platforms, the current design system (`docs/awcms/14_ui_ux_design_system.md`, `src/styles/tokens.css`) and the existing component patterns. If no agreed direction exists, label **design draft**; no shippable claim.
2. For UI: prefer semantic hierarchy and meaningful content; eliminate gratuitous nested cards, decoration, fake statistics, fake controls and dead ends. Verify real loading, error, empty, no-permission and success states. Never hide a required control for aesthetics. Hiding a control in the UI is not authorization: the backend and the database still enforce access.
3. For accessibility: test keyboard, focus order, labels, contrast, zoom and reflow, and screen reader semantics; WCAG 2.2 AA is the target; check a range of widths (example test widths: 320, 375, 768, 1024 and 1440 CSS px). **Do not infer a pass from screenshots alone.**
4. For copy: verify every material number, claim and citation; omit fabricated testimonials or claims; use the audience's language and direct calls to action with real destinations. For comments: preserve legal notices, rationale, invariants, safety warnings and public API docs; remove redundant comments without modifying executable code in comment-only tasks.
5. For reference analysis: document rights, measure spacing, typography and state behaviour only; build the original design from the approved tokens. No copying of brand, assets or distinctive protected expression without permission.
6. Run the repo-native checks that apply, and do not weaken or disable any of them (below). No arbitrary new tooling.

## Repo-native evidence

Use what exists here; do not name a check that is not in `package.json`.

- `bun run design:token-contrast:check` (contrast of the token pairs), `bun run i18n:screens:check` (screens go through the catalogue), `bun run admin:ux-rules:check` and `bun run admin:screen-coverage:check` (admin rules and screen coverage).
- `tests/e2e/a11y-axe.e2e.ts` (axe accessibility on built output, WCAG 2.2 tags). A real browser against a **built** server is needed for real interaction, focus and contrast; a static read cannot show an element that is visually non-functional.
- `bun run lint`, `bun run typecheck`, `bun run test`, `bun run build`, or the whole `bun run check`.

## Delivery record

For each applicable requirement report **PASS / FAIL / NOT RUN / N/A**, with the evidence (file path or command), the environment, the severity, the owner and the remediation. FAIL or NOT RUN on a required check blocks readiness; N/A requires a rationale. The record goes in the pull request body and is reviewed by a human; **it is not a CI check**. Model self-review is never independent approval. No automatic merge and no production release follow from it.

## Provenance

Adapted from the internal cross-portfolio standard. Concepts only from the public source below; no Anti-Slop source or script is imported. Public source (concept research at revision `823aa67efe89`):

- [Anti-Slop](https://github.com/miqdadbadjuber/anti-slop) (MIT, copyright 2026 Miqdad Badjuber).

Standards: [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/), ISO/IEC 25010 quality model. Mapping is guidance, not certification. The licence and provenance record is in [`docs/ai-quality-adoption.md`](../../../docs/ai-quality-adoption.md) §Public references and licensing.

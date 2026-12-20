🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.id.md)

# ADR-0196 — `awcms` is declared a High Approval Area, closing the open item of ADR-0195 §5

- **Status:** Accepted
- **Date:** 2026-12-21
- **Decision maker:** ahliweb (owner), decided 2026-12-21 through the standard choice dialog
- **Amends:** [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §5 only: it resolves the open item recorded there. It changes no earlier decision and supersedes nothing.
- **Related:** [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.md) (steps 9, 15, 17 and the emergency path), [`docs/awcms/templates/gate-record.md`](../awcms/templates/gate-record.md), [`docs/awcms/incident-postmortem.md`](../awcms/incident-postmortem.md), [`docs/awcms/branch-protection.md`](../awcms/branch-protection.md).

**Docs and governance only.** No module, migration, route, OpenAPI path, AsyncAPI channel, dependency, tooling or CI check is added. **Today's behaviour does not change:** this ADR records as a declared classification the strict behaviour that already applies.

## Context

[ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §5 aligned the human approval roles with the upstream standard, which limits the rule "an agent is never the decider" to repos in a **High Approval Area**. It left one item open: the owner had not said whether `awcms` is one. Until then the strict behaviour held. [ADR-0176](0176-the-ci-security-leg-gains-a-per-ecosystem-l1-layer-with-signature-verified-pinned-tools-and-a-shrink-only-baseline.md) already called this repo a high-approval area informally (its Acceptance line, 2 December 2026); the formal classification starts with this ADR.

## Decision

**`awcms` is declared a High Approval Area.** Reasons given by the owner: the repo carries authentication, ABAC and RLS (tenant isolation), and finance and payroll modules, where a wrong decision is costly.

In a High Approval Area a **human decision is required and recorded** at gate 9, at gate 15 and at merge or deploy. An agent fills in the checklist and gathers evidence; it is **never the decider**.

### Consequences per gate

| Point                       | What is required                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gate 9 (specification)      | A human records the decision in the gate record. The checker is a different human account from the author; a sole owner marks it `self-review`. An agent may fill in the checklist and gather evidence but is never the sole decider.                                                                                                                                                                                                |
| Gate 15 (release readiness) | The owner's own action. An agent assembles the evidence (supply chain, rollback drill record, restore drill result) and never decides gate 15 or a production release.                                                                                                                                                                                                                                                               |
| Merge and deploy            | A human decides, and the decision is recorded on the pull request or issue. **An explicit owner instruction in the session (for example "merge this PR if CI is green") recorded on the PR or issue under `AGENTS.md` EKS-19 (who, what, when, evidence) IS that human decision.** An agent does not merge on its own initiative, never approves its own pull request, and does not merge while any required check is not `SUCCESS`. |
| Emergency path (incident)   | An agent may prepare the emergency fix. The deploy of that fix is the owner's own action, the human review after the fact is recorded on the incident issue, and no required check is skipped.                                                                                                                                                                                                                                       |

### What does not change

- An AI does not approve its own pull request or a production release. No bypass is introduced by this ADR.
- Required checks, branch protection and the ruleset are not loosened and are not edited by this change.
- `AGENTS.md` item 10 (EKS-15) and the orchestrator template block are untouched.
- Numbers the owner has not set (scan thresholds, RPO and RTO, drill-record age, review and post-mortem deadlines, retention, the "same session" definition for `self-review`) stay **not yet set by the owner**; this ADR invents none.

### Honest limit: a process rule, not technical enforcement

The ruleset on `main` currently has `required_approving_review_count: 0` and an Admin bypass actor (see [`branch-protection.md`](../awcms/branch-protection.md)). So a pull request is mandatory but an explicit approval is not, and an admin can merge past the rules. **This classification is a process rule; GitHub does not enforce it.** The gap is recorded here as a gap. This ADR does not change the ruleset.

## Open items

1. **Whether to raise the required review count above 0 (and whether to narrow the Admin bypass) is the owner's decision**, to be taken separately and, if taken, recorded in `branch-protection.md`. Until then the human decision in this ADR is recorded by the checklist and gate record, not enforced by the platform.
2. The numbers listed under "What does not change".

## Consequences

- **Positive:** the open item is closed; every gate has a stated human decider; agents and reviewers no longer have to guess.
- **Negative / trade-off:** the rule relies on discipline until the platform enforces it (see the honest limit). A sole owner reviewing their own work is a `self-review`, weaker than a separate checker.
- **Neutral:** no behaviour change today.

## Alternatives considered

1. **Declare `awcms` not a High Approval Area.** Rejected by the owner: auth, ABAC/RLS and finance/payroll make a wrong approval costly.
2. **Leave the item open.** Rejected: the strict behaviour already applies, and an open item invites a silent loosening.
3. **Also raise `required_approving_review_count` in this change.** Rejected: that is a repo setting and the owner's separate decision (open item 1).

## References

- [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §5.
- [ADR-0083](0083-this-template-deploys-to-one-environment.md): this template deploys to one production environment with no staging, so merge and deploy are the decision points.
- [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.md), [`docs/awcms/branch-protection.md`](../awcms/branch-protection.md)

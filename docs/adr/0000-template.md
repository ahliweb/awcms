🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0000-template.id.md)

# ADR-NNNN — Decision title

- **Status:** Proposed | Accepted | Deprecated | Superseded by ADR-XXXX
- **Date:** YYYY-MM-DD
- **Decision maker:** <maintainer>
- **Related:** <related doc/ADR/issue, including an awcms ADR when relevant>

## Context

What problem/forces drive this decision? The relevant facts, constraints, and assumptions.

## Decision

The decision taken, stated firmly ("We decided to …").

## Consequences

- **Positive:** the benefits gained.
- **Negative / trade-off:** the costs, limits, or risks accepted.
- **Neutral:** other implications worth knowing.

## Alternatives considered

- **Alternative A** — why it was not chosen.
- **Alternative B** — why it was not chosen.

## Exit plan (optional)

Include this section only when the ADR adds a **vendor** or a **critical dependency** (flow v2.1.0, step 1; [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)). Keep it short and do not write secrets in it.

- **What leaves:** the data, configuration and integrations that would have to move.
- **How data and secrets are recovered or revoked:** lawful export, secret rotation, access revocation.
- **Retention and destruction:** what is kept, for how long (a number only when the owner has set it), and how destruction is verified.
- **Who decides** the exit and who carries it out.

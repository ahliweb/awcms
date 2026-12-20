🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](requirement-template.id.md)

# Requirement template (step 2 of the development flow)

> Copy one block per requirement into the PRD or the issue. **Structure only:** the
> example is an illustration of the shape and carries no product decision. One
> requirement is one single sentence.

- **Flow step:** 2 ([`../alur-pengembangan.md`](../alur-pengembangan.md)); flow version v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)).
- Do not write secrets or personal data in a requirement.

## Requirement block

| Field                     | Value                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| Title                     | short name                                                                                              |
| Statement                 | one sentence: "The system SHALL …" (or an EARS pattern, below)                                          |
| Persona or job to be done | the persona or job this comes from, with the evidence (interview, observation, ticket) or "assumption"  |
| Priority (MoSCoW)         | Must, Should, Could or Won't                                                                            |
| How success is measured   | the metric and its source; an unmeasured target is written "not yet set by the owner"                   |
| Derived items             | the screen, table, permission, contract operation, threat and test that trace to it (links, not copies) |

## Acceptance scenarios (Given/When/Then)

At least one scenario per requirement. Each scenario becomes a test.

- Given START STATE, When TRIGGER, Then OBSERVABLE RESULT.
- Given ANOTHER STATE, When TRIGGER, Then OBSERVABLE RESULT (a negative or boundary path, for example a
  user without the permission, or a record of another tenant).

## EARS patterns (optional)

EARS (Easy Approach to Requirements Syntax) is an optional sentence shape with keywords. The keywords stay in English.

| Pattern            | Shape                                                    |
| ------------------ | -------------------------------------------------------- |
| Ubiquitous         | The system SHALL <response>                              |
| State-driven       | While <precondition>, the system SHALL <response>        |
| Event-driven       | When <trigger>, the system SHALL <response>              |
| Optional feature   | Where <feature> is included, the system SHALL <response> |
| Unwanted behaviour | If <unwanted trigger>, then the system SHALL <response>  |

## Quality checklist

- [ ] **Single:** one sentence, one requirement (no "and" hiding a second one).
- [ ] **Unambiguous:** no unmeasured word ("fast", "easy") without a threshold; a missing threshold is written "not yet set by the owner".
- [ ] **Testable:** at least one scenario whose result can be observed, including one that must be **denied** when access is involved.
- [ ] **Traceable:** names its persona or job and will have derived items.
- [ ] **No solution embedded:** says what, not how.

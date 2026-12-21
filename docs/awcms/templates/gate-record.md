🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](gate-record.id.md)

# Gate record (gates 9 and 15 of the development flow)

> The minute of one gate run. **Structure only:** the rows below are the shape of
> the record and carry no product decision. A gate that was run without a record
> did not happen, because nobody can later tell what was checked, against which
> artifact, or who accepted what.

- **Flow steps:** 9 and 15 ([`../alur-pengembangan.md`](../alur-pengembangan.md)); flow
  version v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)).
- **How to use:** copy this body as one comment on the gate issue (label
  `gerbang:9` or `gerbang:15`, one issue per slice or release), fill every row,
  then pin the comment. Other release evidence (rollback drill record, restore
  drill result, SBOM, CI output) is posted as ordinary comments on the same issue
  and linked from the record.
- **If the label does not exist yet** (`gerbang:9` or `gerbang:15`), create the
  issue without a label and write `[gerbang:9]` or `[gerbang:15]` in the title.
- **Never write secrets, IP addresses or personal data** in the record or in the
  evidence. Policy numbers come from [ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md) (the RTO is provisional); a number nobody has set (ASVS level, legal deadlines) is written "not yet set by the owner", never invented.

## Gate record

| Field                                        | Value                                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gate                                         | 9 or 15                                                                                                                                                       |
| Slice (gate 9) or release (gate 15)          | name, issue number or tag                                                                                                                                     |
| Artifact version or SHA reviewed             | commit SHA or document version; **the record is valid only for this value**                                                                                   |
| Checker                                      | human account; when an agent filled in the checklist, also the agent and model                                                                                |
| Author of the specification or release       | human account responsible for the artifact                                                                                                                    |
| Kind of check                                | `separate` (checker differs from author) or `self-review` (sole owner)                                                                                        |
| Decider                                      | human account. An agent is never the sole decider of gate 9, and never decides gate 15 or a production release (ADR-0196)                                     |
| Date of the check                            | YYYY-MM-DD (time zone: ...)                                                                                                                                   |
| Date and session of the last artifact change | YYYY-MM-DD, session: ... (used to test the `self-review` rule)                                                                                                |
| Step 13 (ADR-0083) and 14 (derived from 13)  | `N/A`, citing [ADR-0083](../../adr/0083-this-template-deploys-to-one-environment.md); this repo has no staging and no UAT, and the record never claims either |

## Result per checklist item

One row per item of the checklist that applies (gate 9: the Definition of Ready;
gate 15: the evidence table in the flow §15 and [`../production-readiness.md`](../production-readiness.md)).
Result: `pass`, `fail` or `N/A`. An `N/A` **must** carry a reason; a `pass` **must**
point at evidence (a link, or a command and its result).

| Item | Result            | Evidence or reason for N/A |
| ---- | ----------------- | -------------------------- |
| ...  | pass / fail / N/A | ...                        |

## Findings accepted knowingly

A finding that is not fixed but is accepted, each with a named owner and a
deadline. Write `none` when there are none. The deadline of an accepted risk is at most 90 days from the acceptance, and the acceptor is a human account ([ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)).

| Finding | Owner   | Deadline                     |
| ------- | ------- | ---------------------------- |
| ...     | account | YYYY-MM-DD (at most 90 days) |

## Attached evidence

Links to the other comments or files on the same gate issue (rollback drill
record, restore drill result, SBOM, CI output). No secrets or personal data.

## Decision

- Decision: `Go` or `No-Go` (gate 9: `pass` or `not pass`).
- Reason, one to three sentences:
- If it does not pass: the specification step that is worked on again. The gate
  is **repeated with a new record**; a changed artifact is never treated as
  already reviewed.

## Rules the record follows

1. **Bound to the artifact.** The record applies only to the SHA or version
   written in it. Any later change repeats the gate with a new record.
2. **Checker is not the author.** When the repo has more than one person, the
   checker is a different human account from the author. A sole owner marks the
   record `self-review` and does **not** approve it in the same session in which
   the artifact was written. A **session** is one agent conversation together with every sub-agent it started; the approval is the owner's own human action on GitHub in a different session, and for gate 15 not earlier than the calendar day after the last commit of the artifact's SHA (the emergency path is exempt from that day) ([ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)).
3. **Agents fill, owners decide.** An agent may fill in the checklist and gather
   evidence, but is never the sole decider of gate 9, and never decides gate 15 or a
   production release; it does not approve its own pull request. `awcms` is a High
   Approval Area (ADR-0196), so a **human decision is required and recorded** in
   the record: a checker who is a different account from the author, or a
   `self-review` by a sole owner. An explicit owner instruction in the session recorded on the PR or issue under
   EKS-19 counts as the human decision for merge or deploy; the agent does not merge
   on its own initiative. This holds until a superseding ADR says otherwise.
4. **Location.** A pinned comment on the gate issue, as above.
5. **Retention.** At least 24 months from the release ([ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)); an operational value, not a legal claim.

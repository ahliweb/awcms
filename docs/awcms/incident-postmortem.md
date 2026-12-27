🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](incident-postmortem.id.md)

# Incident and post-mortem standard

> How a production incident is handled, recorded and learned from. It completes
> the emergency path and step 18 of [`alur-pengembangan.md`](alur-pengembangan.md)
> and the register in [`post-release-reviews.md`](post-release-reviews.md). It
> adopts the items of the internal standard that bear on security and operation
> ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §3).

- **Flow version:** v2.1.2.
- **Numbers.** The deadlines and the retention length come from [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md): after-the-fact review 2 business days after the merge; post-mortem 5 business days (SEV-1) or 10 (SEV-2), none for SEV-3; gate and incident records at least 24 months. The legal deadline for a failure of personal-data protection is **3 x 24 hours** (section 8) and comes before all of them.
- **No secrets, IP addresses or personal data** in an incident issue, a comment or
  a post-mortem. Name the variable and the count, never the value.

- **Its legal statements are the project's reading of the law, not legal advice:** [`legal-basis-and-retention.md`](legal-basis-and-retention.md).

## 1. Definitions

- **Incident:** an event that is affecting, or has affected, the availability,
  integrity or confidentiality of production service or data, or nearly did (a
  **near miss**).
- **Incident issue:** a GitHub issue with the label `insiden`, the single record
  of one incident. It is a tracking issue, not a unit of work.
- **Post-mortem:** a written, blameless review of one incident (§5).

## 2. Severity (qualitative)

Severity is judged qualitatively; no threshold number is invented. The first
judgement is the incident lead's and can be raised or lowered with a written reason
on the incident issue.

| Level | Description                                                                                             | Post-mortem |
| ----- | ------------------------------------------------------------------------------------------------------- | ----------- |
| SEV-1 | Production is down, data is lost or leaked, or a security breach is active                              | required    |
| SEV-2 | A core function is degraded with no data loss or leak, or a SEV-1 risk that was held at the last moment | required    |
| SEV-3 | Small impact, a workaround exists, or a near miss                                                       | optional    |

An incident that triggers the emergency path always gets a post-mortem, whatever
its severity.

## 3. Roles

| Role     | Task                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------ |
| Lead     | Leads the response, judges severity, decides the emergency action                                      |
| Recorder | Writes the timeline and the decisions on the incident issue as they happen                             |
| Decider  | A human account that approves a risky action; the deploy of a fix is the owner's own action (flow §15) |

A sole owner holds all three roles and the incident issue says so. **An agent may
be the recorder or prepare the fix. It is never the decider**, it does not approve
its own pull request, and every action it takes outside the repo is recorded on
the incident issue (EKS-18 and EKS-19 in `AGENTS.md`).

## 4. Handling

```mermaid
flowchart TD
    D[Incident detected] --> I[Create the incident issue: label insiden, impact, start time, person in charge]
    I --> S{Severity}
    S -->|SEV-1 or SEV-2| M[Mitigate first: roll back or emergency fix]
    S -->|SEV-3| T[Handle normally, record]
    M --> J{Merge needed?}
    J -->|Yes| E[Emergency path in the flow]
    J -->|No| R[Recovered]
    E --> R
    R --> PM[Post-mortem]
    T --> PM3[Post-mortem optional]
    PM --> A[Actions become issues with an owner and a deadline]
    A --> L[Learning goes back to the step it came from, then gate 9]
```

Rules:

1. The incident issue is created **before or together with the first mitigation**.
2. **Minimum content of the incident issue:** impact (who and what is affected, in
   words), start time (UTC and local zone), severity, the person in charge, a link
   to the pull request that fixes it, and a link to its rollback plan.
3. Restoring service comes before finding the root cause for SEV-1 and SEV-2.
4. The timeline uses UTC with the local zone, and each event points at its source
   (a log, a comment, a commit).
5. A security incident that is **not fixed yet** is not detailed on a public issue;
   follow [`../../SECURITY.md`](../../SECURITY.md) and write the issue after the fix.
6. The human review after the fact required by the emergency path is recorded on
   the incident issue: who, when, result. `awcms` is a High Approval Area (ADR-0196),
   so this human decision (a reviewer other than the author, or a `self-review` by
   a sole owner) is required and recorded. A sole owner marks it `self-review`.

## 5. Blameless post-mortem

A short template, copied into a pinned comment on the incident issue:

```text
Post-mortem: <incident issue number>
- Summary: two or three sentences.
- Impact: who and what, for how long, in words (no personal data).
- Timeline: UTC plus local zone, each line with its source.
- Root cause: five whys or an equivalent technique; a system, process or control
  factor, never a person.
- What went well:
- Actions: each one becomes an issue with an ID, an owner and a deadline.
- Back to the origin: which step of the flow (and which artifact: specification,
  test, gate item) must change so the control that failed is fixed there and not
  patched in place; the specification change passes gate 9 again.
```

1. An action that is only written in the post-mortem and has no issue does not
   exist.
2. A post-mortem names roles, not people, as causes.
3. The post-mortem is due 5 business days (SEV-1) or 10 business days (SEV-2) after the incident ends; the retention is at least 24 months ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)).
4. When the incident belongs to a release, the entry in
   [`post-release-reviews.md`](post-release-reviews.md) **links to the incident
   issue** and does not copy it (flow step 18).

## 6. Label and issue shape

- If the label `insiden` has not been created yet, create the issue without a
  label and write `[insiden]` in the title (for gate issues, `[gerbang:9]` or
  `[gerbang:15]`).
- The label is `insiden`. **Creating it is an action outside the repo** that the
  owner (or the orchestrator on the owner's instruction) performs; this repo does
  not create it. The same holds for `gerbang:9` and `gerbang:15`.
- The follow-up actions are ordinary issues that link the incident issue.
- The incident issue is closed after the post-mortem (when required) is published
  and every action has an issue.

## 7. A leaked secret

Treat a secret that was exposed in the repo, a log, an issue or an artifact as
**already used by someone else**.

1. **Rotate first**, before cleaning anything. Rotation is the owner's work; an
   agent does not receive the secret value.
2. **Record without the value:** the variable name, the place and a count.
3. **Look for abuse** in the logs of the provider and the services since the time
   of exposure; record the result without the value.
4. **Clean up** files and artifacts. Rewriting git history is the owner's decision;
   rotation stays mandatory even then.
5. **Scan again** ([`keamanan.yml`](../../.github/workflows/keamanan.yml) leg) and
   close with a post-mortem.

## 8. Leaked personal data

An incident that exposes personal data is at least SEV-2 and has a post-mortem. The lead
reports it to the owner **and to the affected tenant** at once, at the latest 24 hours
after T0, the first credible indication ([breach
runbook](payroll-breach-notification-runbook.md), section 5).

- **Who notifies:** the controller, usually the tenant. It gives written notice to the
  people concerned and to the authority **within 3 x 24 hours** (UU 27/2022 Pasal 46). The
  operator is its processor and supplies the facts.
- **What it says:** which data, when and how it happened, and what is being done. The first
  notice may be marked "awal" and is completed later.
- **No threshold:** the texts name no minimum risk, so every confirmed failure is notified,
  a loss of integrity or availability included.
- **Public notice** when a public service is disrupted or the public interest is seriously
  affected.
- The deadlines of the post-mortem do not replace this one. Keep the file of such an incident
  5 years (advice of the project; no text sets a period).

The articles are in the reference document, section 5.3. For payroll data
use [`payroll-breach-notification-runbook.md`](payroll-breach-notification-runbook.md). The
address of the authority still needs a person.

## 9. Not yet decided by the owner

1. Numbers: only the action deadline. The others are set by ADR-0197.
2. Whether a sole owner's `self-review` after the fact must happen on another day
   or in another session than the one that wrote the fix.
3. Whether to raise the required review count above 0 (flow §15, ADR-0196). `awcms`
   is a High Approval Area, so the human decision below is required, but the
   platform does not enforce it yet.

## Document status

- **Version:** 1.1.0 (27 December 2026).
- **Changeset (document):** 1.1.0: section 8 states the 3 x 24 hours and who notifies
  (ADR-0201). 1.0.0: new document for ADR-0195 PR 2: incident issue shape,
  severity, roles, a short blameless post-mortem template, and links to the
  emergency path and the post-release register. Numbers: ADR-0197.

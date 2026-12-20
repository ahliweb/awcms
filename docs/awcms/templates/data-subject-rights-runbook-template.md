🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](data-subject-rights-runbook-template.id.md)

# Data-subject rights runbook template (step 3 of the development flow)

> **Structure only.** It does not state a response deadline and does not quote
> statute articles: both are verified with legal counsel and are **"set by the
> operator"**. It also does not promise a capability this repo lacks: today
> [`../privacy-analysis.md`](../privacy-analysis.md) §4 records that **no
> per-data-subject export or erasure flow exists**, so a request that the system
> cannot serve is handled by step 5 below.

- **Flow step:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.md)); flow version v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)).
- **Never copy the requester's personal data into an issue or a comment.** Record the request ID and the outcome only.

## Header

| Field                  | Value                                                                            |
| ---------------------- | -------------------------------------------------------------------------------- |
| Application and repo   | name and repository                                                              |
| Procedure owner (role) | a role, not a person's name                                                      |
| Intake channel         | set by the operator                                                              |
| Response deadline      | set by the operator (legal check)                                                |
| Rights handled         | access, correction, erasure, withdrawal of consent, portability where it applies |

## Steps, in this order

1. **Receive.** Record a request ID, the kind of right and the date received (ISO), without personal data in the issue.
2. **Verify identity.** Confirm the requester is the data subject or their representative, in a way that does not collect more data than needed.
3. **Find.** Trace the requester's data through the [processing register](processing-register-template.md) (row number) and every storage location it lists, including backups and logs. Use the per-data-subject registries the repo has (`subject-data:coverage:check`, `subject-data:registry:check`) as the starting point, not as proof of completeness.
4. **Respond.** Fulfil, partly refuse or refuse with a written reason, through a verified channel.
5. **Record.** Outcome, completion date, who carried it out (role) and any system-improvement finding, linked to an issue by ID. A request the system cannot serve is best raised as an issue and reported to the owner, and the next change that touches that data should consider closing the gap (a recommended practice, not a new blocking defect).

## Evidence to keep

The request ID, the dates, the outcome and the role that handled it. How long this record is kept is **not yet set by the owner**.

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](processing-register-template.id.md)

# Personal-data processing register template (step 3 of the development flow)

> **Structure only.** This template does not decide anything that only the
> operator can decide. Every cell about the legal basis, the DPO and the
> recipients is **"set by the operator"** until the operator fills it; it is not
> filled by an engineer on the operator's behalf. It does not quote statute
> articles and does not state legal deadlines: those are verified with legal
> counsel.

- **Flow step:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.md)); flow version v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)).
- It complements [`../privacy-analysis.md`](../privacy-analysis.md) (whose data is in here) and
  [`privacy-analysis-template.md`](privacy-analysis-template.md) (per feature); it does **not** copy per-table
  retention, which lives in the gated descriptors ([`../data-lifecycle.md`](../data-lifecycle.md)).
- **Never put real personal data in the register.** Record the **categories**, not their content.

## Header

| Field                    | Value                                                 |
| ------------------------ | ----------------------------------------------------- |
| Application and repo     | name and repository                                   |
| Register owner (role)    | a role, not a person's name                           |
| Data protection officer  | set by the operator                                   |
| Last reviewed (ISO date) | date; the review interval is not yet set by the owner |

## Register

| No. | Processing activity | Purpose | Data categories | Data subjects | Legal basis         | Recipients          | Where stored (tables) | Retention                              | DPIA / analysis link          |
| --- | ------------------- | ------- | --------------- | ------------- | ------------------- | ------------------- | --------------------- | -------------------------------------- | ----------------------------- |
| 1   | …                   | …       | …               | …             | set by the operator | set by the operator | table names           | link to the `dataLifecycle` descriptor | link, or "not needed" and why |

## Rules

1. A new processing activity, or a changed purpose, should add or update a row **before gate 9 is reviewed** (a recommended practice, not a new blocking defect).
2. A row with sensitive personal data links its privacy analysis.
3. Recording the review date is mandatory; the interval between reviews is not yet set by the owner.
4. A row whose retention differs from the gated descriptor is a defect in one of the two; fix the source, not the copy.

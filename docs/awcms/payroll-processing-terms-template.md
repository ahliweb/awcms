🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](payroll-processing-terms-template.id.md)

# Payroll processing terms — template (controller and operator)

> **STATUS: TEMPLATE, not a contract.** It becomes an agreement when the authorized
> signatories of both parties complete and sign it. It holds the items that the law asks
> for; the parties fill the blanks. A lawyer's review is optional.
>
> **It follows the project's reading of the law, which is not legal advice.** Articles
> and quotes: [`legal-basis-and-retention.md`](legal-basis-and-retention.md).
>
> It carries both roles of the operator, **variant A** (the default) and **variant B**;
> the deployment keeps the one that its addendum records. Issue #1449, DPIA residual
> R-11. Companions: [`dpia-addendum-hr-payroll-template.md`](dpia-addendum-hr-payroll-template.md)
> and [`payroll-breach-notification-runbook.md`](payroll-breach-notification-runbook.md),
> section 5.

Square brackets in `[[...]]` are blanks to fill. This file is a template: nothing
in the repository reads it.

## 0. Which variant

| Variant         | When it applies                                                                    | Operator is                      |
| --------------- | ---------------------------------------------------------------------------------- | -------------------------------- |
| **A** (default) | The tenant decides purposes and means; the operator only runs the platform for it. | Processor of tenant payroll data |
| **B**           | The operator sets a purpose of its own for payroll data.                           | Joint controller                 |

The deployment's addendum, section 1, records which one applies. A mixed case keeps
both: each variant for its own part of the data.

**Where the mandatory items are** (PP 33/2026 Pasal 14, in force from 16 January 2027;
the agreement holds at least items a to k):

| Item                                             | Section here                    |
| ------------------------------------------------ | ------------------------------- |
| a. Scope of the processing                       | 1 and 2                         |
| b. Manner of processing                          | 1                               |
| c. Kind and purpose of the processing            | 2, with the addendum, section 2 |
| d, e. Kinds of data, categories of data subjects | Addendum, section 3             |
| f. Duration                                      | 1 and 9                         |
| g. Rights and duties of both parties             | 2 to 9                          |
| h. Supervision, documentation, audit, inspection | 3 and 10                        |
| i. Settlement of disputes                        | 11                              |
| j. Other processors                              | 5                               |
| k. Contact person appointed by both              | 1                               |

## 1. Parties and subject matter

- Controller: [[tenant legal entity]] ("the Tenant"). Operator: [[operator legal entity]] ("the Operator").
- Subject matter: the Operator makes the AWCMS payroll module available to the
  Tenant. Categories of data and of data subjects are those of the addendum,
  sections 2 and 3. Duration: the term of the service agreement plus the periods
  in section 9.
- Manner of processing: storage, calculation, display to authorized persons, export on
  the Tenant's request, backup, restore and deletion, inside the AWCMS deployment.
- Contact person appointed by both parties for this agreement: [[role and channel]].
  Contact of each side: [[Tenant]], [[Operator, its data protection officer]].

## 2. Instructions and purpose limitation

**Variant A.** The Operator processes tenant payroll data only on the Tenant's
documented instructions (this agreement and the Tenant's use of the product), for
the purposes in the addendum, and for no other: no profiling, scoring, marketing,
AI training or sale. The Operator tells the Tenant at once if it believes an
instruction breaches the law. This is a promise of the contract; no text read makes it
a duty. An Operator that acts outside the instructions answers for that processing itself
(UU PDP Pasal 51(6)).

**Variant B.** The joint controllers record here, or in the addendum, section 1
(PP 33/2026 Pasal 11):

1. The basis of each party: [[...]]
2. The purposes and how they relate: [[...]]
3. The manner of processing: [[...]]
4. The kinds of data: [[...]]
5. Who does which duty (requests, notices, security, breach): [[...]]
6. One shared contact: [[...]]

Both are jointly liable (Pasal 12). Publishing a summary for the data subjects is
optional; no text read demands it.

## 3. Operator staff access (the R-11 clause)

This clause makes the addendum's section 7 binding.

1. **No standing access.** No Operator personnel has standing access to the
   Tenant's payroll data. Application roles of the Operator's staff, including
   those in the platform tenant, carry no payroll permission for the Tenant.
2. **Break-glass only.** Direct access to payroll rows (database, backup restore,
   hosting console) is allowed only to [[purpose: restore, repair, incident response]], by [[named roles]], with approval by [[role]] and a second person
   present or reviewing, for the shortest time needed.
3. **Recorded.** Each such access is recorded outside the application: who, when,
   why, what was touched (counts, never amounts or account numbers), the approver,
   and the ticket. The record is kept [[period]] and shown to the Tenant on
   request. If the deployment has no such recording, the addendum says "not
   configured" and this clause is **not** claimed as met.
4. **Notice.** The Tenant is told [[before / within N hours after]] any access
   under item 2 (variant A: because it is the Tenant's data; variant B: for the
   part the Tenant controls).
5. **Confidentiality.** Personnel with possible access are bound by a written
   confidentiality undertaking that survives their engagement.
6. **Review.** The list of roles with access is reviewed [[cadence]] and after any
   staff change in those roles.
7. **What the product itself enforces** (verified in the repository at the time of
   writing): payroll tables are granted to the request role only; row-level
   security is forced and tenant-scoped; payroll permissions are tenant-scoped; a
   read through the application leaves a sensitive-read audit row. These do not
   bind a database administrator, which is why items 2 to 4 exist.

## 4. Security measures

The Operator maintains the measures in `docs/awcms/20_threat_model_security_architecture.md` and the
deployment's readiness gate (`bun run security:readiness` is green), including
encryption of payout account ciphertext with the deployment's key ring and the
data boundary that keeps payroll out of reports, search, public caches and
messaging channels. The Operator does not weaken them without telling the Tenant.
Additional measures agreed: [[list or "none"]].

## 5. Sub-processors

The Operator uses only the sub-processors listed in the addendum, section 5.
**Variant A:** the Tenant gives its **written approval before** a sub-processor is used,
added or replaced (UU PDP Pasal 51(5)). Silence is not approval. The Operator asks
[[N days]] ahead and names the party, its role, the data and the country. Each
sub-processor has a written agreement with obligations no weaker than these terms
(PP 33/2026 Pasal 15(4)); the Operator remains answerable for it. The signature under
these terms approves the list in the addendum, section 5.

## 6. Transfers

Payroll data, its backups and the support access stay in **Indonesia**. A complete copy
of the payroll and tax records is always stored there, and the Tenant can open it at its
seat (KUP Pasal 28(11) names the place of business or the seat of the taxpayer; that a
hosted copy meets this is an inference). If the Tenant
is a public body, everything stays there (PP 71/2019 Pasal 20(2)).

Any other country needs three things before the first transfer: the Tenant's written
approval, a binding written agreement with the receiver, and an assessment of that
country, recorded in the addendum, section 6 (UU PDP Pasal 56). The parties replace their
clauses with the official standard clauses when the authority issues them.

## 7. Data-subject requests

**Variant A.** The Tenant answers requests. Within 72 hours the Tenant must have given
access, made the correction, stopped after a withdrawal, or restricted (UU PDP Pasal 30,
32, 40, 41). The Operator therefore forwards a request it receives within [[24 hours or
less]] without answering it, and supplies the data or the audit extract the Tenant needs
within [[24 hours or less]]. The product's subject-data export is per tenant (ADR-0094)
and keeps earnings out of the stored report.

**Variant B.** Requests are answered as allocated in the addendum, section 1; the
Operator's own part is answered by the Operator.

## 8. Breach notification

The duty rests with the controller: written notice to the data subjects and the
authority within 72 hours, for every confirmed failure (UU PDP Pasal 46). The Operator's
operational commitments, which this clause fixes or replaces with the agreed
numbers:

| Step                                                                | Commitment                                                                                                |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Notice to the Tenant once exposure of its payroll data is plausible | at once, and never later than 24 hours after the first indication ("T0" in the runbook), confirmed or not |
| Update to the Tenant while facts are missing                        | at least every 24 hours                                                                                   |
| Content of the notice and the evidence provided                     | as in the runbook, section 11.1 and section 8                                                             |
| Contacts on each side                                               | [[named roles and channels]]                                                                              |
| Who sends notices to data subjects and the authority                | **A:** the Tenant, unless it instructs the Operator in writing. **B:** each party for its own part.       |
| Costs of notification                                               | [[allocation]]                                                                                            |

The runbook is a draft until the controller adopts it; adopting it is a
condition of go-live (addendum, section 11).

## 9. Return and deletion

The duty to keep payroll and tax records for 10 years after the financial year stays with
the Tenant after the service ends (KUP Pasal 28(11)). So the order is fixed:

1. The Operator exports a complete, readable copy to the Tenant within [[period]].
2. The Tenant confirms in writing that the copy is complete and readable.
3. The Tenant instructs the deletion in writing.
4. The Operator deletes within [[period]], unless a legal hold applies, and gives the
   Tenant a record of destruction: what kinds of data, how many records, when, by whom.
   It names no employee.
5. Backups age out within [[period]]; until then nobody uses them except for a restore.

## 10. Audit and information

The Operator makes available what is needed to show compliance with these terms
and allows reasonable audits by the Tenant or an auditor it appoints:
[[frequency, notice, cost, scope]]. Evidence the product can produce (the audit
trail, the sensitive-read audit, the readiness gate output) is offered first.

## 11. Liability, term, governing law

The parties decide these points; this template proposes nothing. **The settlement of
disputes is mandatory content** (PP 33/2026 Pasal 14).

| Point                                   | Agreement |
| --------------------------------------- | --------- |
| Liability and its limit                 | [[...]]   |
| Term and termination                    | [[...]]   |
| Governing law                           | [[...]]   |
| Settlement of disputes: steps and forum | [[...]]   |

## 12. Sign-off (owner decision K13)

| Party                          | Signatory (name, capacity) | Date           |
| ------------------------------ | -------------------------- | -------------- |
| Controller                     | [[...]]                    | [[YYYY-MM-DD]] |
| Operator                       | [[...]]                    | [[YYYY-MM-DD]] |
| Lawyer who reviewed (optional) | [[...]]                    | [[YYYY-MM-DD]] |

An agent cannot sign and cannot decide sections 8 (costs) and 11. This repository is
public: keep the signed agreement elsewhere and put only its reference in the addendum.

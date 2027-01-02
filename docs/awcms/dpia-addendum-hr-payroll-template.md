🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](dpia-addendum-hr-payroll-template.id.md)

# DPIA addendum template — HR payroll, one per deployment (document B)

> **STATUS: TEMPLATE.** Not an addendum and not approved. It has no effect until a
> controller copies it, completes it and signs it (owner decision K13: the duty
> cannot be delegated to an agent or to this repository).
>
> **It follows the project's reading of the law, which is not legal advice.**
> Articles and quotes are in
> [`legal-basis-and-retention.md`](legal-basis-and-retention.md). No lawyer reviewed
> it.

This is **document B** of the payroll DPIA pair. **Document A** is the
platform-level DPIA of the phase 3 design (`dpia-hr-payroll-phase-3.md`, #976,
draft until the controller signs). Document A assesses the design. This addendum answers what only a deployment can: for **this**
deployment, who is controller, for what purpose, how many people, how long, with
which processors, to which countries, who at the operator can see what, and what
the employees were told. It closes residuals **R-11** (operator access and O5)
and **R-13** (cross-border processing) of document A (#1449), and it parallels the per-tenant DPIA that ADR-0138 requires before geolocation evidence.
The controller adopts **both documents**; together they are its assessment. The rules of
PP 33/2026 that are named here bind from 16 January 2027; the template already follows
them.

## How to use it

1. Copy this file to `docs/awcms/dpia-addenda/<ref>.md` (`<ref>`: lowercase
   letters, digits and hyphens, for example `acme-prod-2026`).
2. Replace **every** double-square-bracket marker (the blanks in the tables and
   in the Gate record) with the deployment's answer, and change the status line
   at the top to say the document is an approved addendum. A single leftover
   marker anywhere in the file, including in this "How to use" section, keeps the
   go-live gate closed, so delete this section once you have followed it. Delete the assumption you do not use in
   section 1 (A or B) and keep the other; keep every
   `<!-- addendum-section: ... -->` line, they are what the gate looks for.
3. The controller reads documents A and B, adopts both and signs (section 11). A
   lawyer's review is optional: give its date in `counsel-reviewed-on`, or `none`.
   Never enter a date without a review. Then fill the **Gate record** at the end of
   the file and set `status: approved`. The record names the version of document A
   that the controller adopted, the date of that adoption (not before the date of the
   version, not after `approved-on`) and the role of the adopter, never a name.
4. Compute `sha256sum docs/awcms/dpia-addenda/<ref>.md` **after the last edit**
   and set `HR_PAYROLL_DPIA_ADDENDUM_REF`, `HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON`,
   `HR_PAYROLL_DPIA_ADDENDUM_SHA256` and `HR_PAYROLL_DPIA_ADOPTED_VERSION` (see
   `.env.example`).
5. `bun run config:validate` and `bun run security:readiness` verify the file;
   the `hr_payroll` module cannot be enabled for any tenant, and refuses every
   request, until this is in place. Any later edit changes the digest and closes
   the gate again until the controller re-approves. A new version of document A closes
   it until the controller adopts that version.

The four variables are the deployment's go-live switch for **payroll as a
module**. They do not replace the per-tenant steps of the module itself.

The signed copy names a person, and this repository is public. A deployment that
does not want that keeps the copy in its own private fork.

## 1. Deployment and legal role of the operator (owner decision O5)

<!-- addendum-section: o5-outcome -->

| Item                                       | Entry                                                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Deployment name and environment            | [[deployment name, production or other]]                                                                                          |
| Operator (legal entity)                    | [[legal name, address]]                                                                                                           |
| Tenant(s) that will use payroll            | [[tenant codes and the legal entity each represents]]                                                                             |
| Owner decision O5 outcome, this deployment | [[A (the default) or B: delete the assumption that does not apply]]                                                               |
| Document A adopted by the controller       | The controller adopts document A, version [[the current version of document A]], on [[YYYY-MM-DD]], as part of its own assessment |

**Assumption A (default): the tenant is controller, the operator is processor.** Each
tenant decides why and how its employees' pay data is processed; the operator
processes it on the tenant's documented instructions only. The operator may be a
controller of its **own** data (operator accounts, security and audit data of its
own staff), which this addendum lists in [[list or "none"]].

- The tenant answers data-subject requests and gives the breach notices. Every confirmed
  failure is notifiable; the law has no threshold. The operator tells the tenant at once,
  at the latest 24 hours after T0 (runbook, section 5), and supplies the evidence.
- A processing agreement between each tenant and the operator is **required**
  (`payroll-processing-terms-template.md`, variant A).

**Assumption B: the operator is a joint controller.** Only when it sets a purpose of its own. [[describe: which purposes and means the operator decides, for which data, and why; for example the operator sets the retention of backups or chooses the hosting country]].

- Who answers which data-subject request: [[allocation table]].
- A written agreement of the joint controllers is **required** (PP 33/2026 Pasal 11). It
  names: the basis of each party, how the purposes relate, the manner of processing,
  the kinds of data, the division of duties, and one shared contact: [[reference]].
- Both are jointly liable (Pasal 12), and each must notify a breach of the part it
  controls.

**One legal entity:** if the operator and the tenant are the same legal entity, it is
controller and there is no processor. Write that under assumption A.

Either way, the technical isolation is the same and does not depend on this
decision: per-tenant RLS, per-tenant audit, per-tenant subject-data export
(`hr-payroll.md` 13.2, ADR-0094 decision 1).

## 2. Purposes and lawful basis

<!-- addendum-section: purposes-and-basis -->

| Item                                                                                          | Entry                                                                                                 |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Purposes of payroll in this deployment                                                        | [[for example: paying employees, withholding and contributions the employer owes]]                    |
| Interest of the controller, if it differs from document A, section 1.1                        | [[interest, or "as in document A"]]                                                                   |
| Basis: wages, payslip, tax, BPJS                                                              | Legal obligation (UU PDP Pasal 20(2)(c)). Deviation: [[none, or which and why]]                       |
| Basis: payout account, benefits                                                               | Contract (UU PDP Pasal 20(2)(b)). Deviation: [[none, or which and why]]                               |
| The employment contract or its annex contains the nine items of PP 33/2026 Pasal 43(1)        | [[yes, with the reference, or the date when the annex will be signed; required from 16 January 2027]] |
| Necessity and proportionality: is any processing in document A, section 2.1, not needed here? | [[no, or which part is switched off or not filled]]                                                   |
| Purposes expressly NOT pursued                                                                | [[for example: profiling, performance scoring, marketing, sharing for sale]]                          |

Consent is not used: an employee cannot refuse freely, and the law does not need it
here. Without the nine items a contract is no basis from 16 January 2027
(Pasal 43(2)); an annex to the contract is enough.

## 3. Headcount and data

<!-- addendum-section: headcount-and-data -->

| Item                                                   | Entry                                                                                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Number of data subjects per tenant (now, in 12 months) | [[numbers]]                                                                                          |
| Larger than a small cohort? (scale indicator)          | [[yes or no, with the reasoning]]                                                                    |
| Categories actually used (document A, section 1.2)     | [[compensation, payout accounts, run lines, payslips, commission accruals, others]]                  |
| Tax identifiers (NIK, NPWP) used by a run              | [[yes or no; they stay in the identity module, never copied]]                                        |
| Specific personal data                                 | Yes. Pay, payslips and payout accounts are read as personal financial data (document A, section 1.3) |

A tenant with one employee, or a department of one, makes a pay figure identify a
person; payroll reports therefore stay behind the data boundary
(`payroll-data-boundary.ts`) whatever the headcount.

## 4. Retention

<!-- addendum-section: retention -->

The periods are decided in ADR-0201, section 3. "FY" is the financial year of the
controller. A longer period needs a reason; a shorter one is not allowed for tax and
accounting records. **The mechanism is not built yet (#1447).**

| Record class                            | Period and source                                                                                                                             | Mechanism that ends it                                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Compensation history                    | 10 years after the end of the FY in which the employment ended (ADR-0201; legal minimum KUP Pasal 28(11))                                     | [[purge with a record of destruction, or "not built yet"]] |
| Run lines, payslips, tax data           | The same                                                                                                                                      | [[as above]]                                               |
| Payout accounts (after retirement)      | [[as long as the payroll records that used the account; 180 days for one that never paid anybody (ADR-0201); a longer period needs a reason]] | [[as above]]                                               |
| Commission accruals                     | The same                                                                                                                                      | [[as above]]                                               |
| Raw attendance rows                     | 10 years after the end of the FY of the row; the quantities a run used stay in its lines                                                      | [[as above]]                                               |
| Backups containing the above            | [[days; 14 by default]], then they age out; erasures are replayed after a restore                                                             | [[who replays the list, and how]]                          |
| Audit rows of a reveal or export of pay | 5 years                                                                                                                                       | [[as above]]                                               |
| Other audit rows                        | 730 days                                                                                                                                      | The existing purge                                         |

| Question                                                         | Entry                       |
| ---------------------------------------------------------------- | --------------------------- |
| Last day of the controller's financial year                      | [[for example 31 December]] |
| Where the written retention policy is kept (PP 33/2026 Pasal 75) | [[reference]]               |

## 5. Processors and sub-processors

<!-- addendum-section: processors-and-subprocessors -->

List every party that can reach payroll data, including backup and email
providers if enabled. Nothing is outbound by design today: no payment provider,
no bank file, no transfer of an account number exists (document A, section 1.5).
Each party needs the controller's **written approval before it is used** (UU PDP
Pasal 51(5)) and a written agreement.

| Party                | Role               | Data reachable              | Agreement and date | Country     |
| -------------------- | ------------------ | --------------------------- | ------------------ | ----------- |
| [[hosting provider]] | [[hosting]]        | [[all, encrypted at rest?]] | [[reference]]      | [[country]] |
| [[backup provider]]  | [[backup storage]] | [[...]]                     | [[reference]]      | [[country]] |
| [[other, or "none"]] |                    |                             |                    |             |

## 6. Cross-border transfers (residual R-13)

<!-- addendum-section: cross-border-transfers -->

| Question                                                                                                           | Entry                                                                                            |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Does any party in section 5 store or access payroll data outside Indonesia (including backups and support access)? | [[yes or no, per party]]                                                                         |
| Is a complete copy of the payroll and tax records stored in Indonesia?                                             | [[yes, where, and how the company opens it at its seat; "no" is not allowed (KUP Pasal 28(11))]] |
| Is the tenant a public body?                                                                                       | [[yes or no; if yes, everything must be in Indonesia (PP 71/2019 Pasal 20(2))]]                  |
| If there is a transfer: the binding written agreement and the assessment of the country (UU PDP Pasal 56)          | [[none, or the reference per transfer]]                                                          |
| Where the answer is "no safeguard yet"                                                                             | [[decision: keep data in-country, or do not go live]]                                            |

**Rule (ADR-0201):** hosting, backups and support access stay in Indonesia. Anything
else needs a written, binding agreement and an assessment per country. Consent is not a
basis for regular hosting: from 16 January 2027 it counts only for a transfer that does
not repeat (PP 33/2026 Pasal 173(2)). "The provider is reputable" is not an answer.

## 7. Operator-staff access to tenant payroll data (residual R-11)

<!-- addendum-section: operator-staff-access -->

This section states **who at the operator may see tenant payroll data and how
that is recorded**. The default, to be kept unless this section says otherwise:
**no operator staff member has standing access to any tenant's payroll data.**

**What the repository enforces today (verified in code):**

- Payroll tables are granted to the request role (`awcms_app`) only. `PUBLIC` and
  the worker role hold nothing on them (`PAYROLL_ALLOWED_GRANTEES`,
  `payroll:catalog-boundary:check`).
- Row-level security is `FORCE`d and tenant-scoped: an operator staff member who
  logs in to the **platform tenant** does not see another tenant's rows, and the
  payroll permissions are tenant-scoped, not platform-scoped, so there is no
  platform-level payroll read permission to grant.
- Reads through the application leave a sensitive-read audit row (who, which
  permission, which ids and counts, never the amounts), at the severities of the
  sensitive-read registry.

**What the repository can NOT see:** a person with database or hosting
administrator rights (a superuser, the table owner, a provider console, a
backup restore) bypasses every application control, and their reads appear in no
application audit. This is the real R-11 exposure and it is controlled by the
deployment's own practice, recorded below.

| Question                                                                                                   | Entry                                                                      |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Named roles at the operator who hold database or hosting administrator rights                              | [[roles, not personal data; count]]                                        |
| Is access to payroll rows by those roles allowed at all, and when?                                         | [[for example: only to restore or repair at the tenant's written request]] |
| Approval needed (who approves, is a second person required)                                                | [[...]]                                                                    |
| Notice to the tenant before or after the access                                                            | [[timing and channel]]                                                     |
| Where the access is recorded outside the application (ticket, session recording, database audit extension) | [[system and retention; mark "not configured" if it is not]]               |
| Review cadence of the access list                                                                          | [[for example quarterly]]                                                  |
| Staff confidentiality undertaking                                                                          | [[reference]]                                                              |

Any access under variant A is on the tenant's documented instruction; under
variant B record the operator's own basis.

## 8. Data protection officer (PPDP)

<!-- addendum-section: dpo-position -->

| Item                                                                      | Entry                                |
| ------------------------------------------------------------------------- | ------------------------------------ |
| Does the controller process data for a public service?                    | [[yes or no]]                        |
| Is regular, systematic monitoring on a large scale its core activity?     | [[yes or no, with the reasoning]]    |
| Is large-scale processing of specific or criminal data its core activity? | [[yes or no, with the reasoning]]    |
| Officer or contact of the controller                                      | [[role and contact]]                 |
| Officer of the operator                                                   | [[role and contact]]                 |
| Advice of the officer on this assessment, if there is one                 | [[advice and date, or "no officer"]] |

**One "yes" makes the appointment a duty** (UU PDP Pasal 53(1), read with the
Constitutional Court decision 151/PUU-XXII/2024). "Large scale" is not defined yet. The
operator appoints an officer in any case (ADR-0201). The officer may be internal or
external.

## 9. Employee notice (L-P11)

<!-- addendum-section: employee-notice -->

| Item                                                                                                                                                                             | Entry                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where and how each employee is told, in Indonesian                                                                                                                               | [[channel, version]]                                                                                                                                                         |
| The notice contains: the legal basis; the purposes; the kinds of data and why they are needed; the retention period; the details collected; how long it is processed; the rights | [[yes, all seven]]                                                                                                                                                           |
| Permanent place where the notice can be read again                                                                                                                               | [[link, for example next to the payslip]]                                                                                                                                    |
| Date the notice was first given, before payroll goes live                                                                                                                        | [[date]]                                                                                                                                                                     |
| How a data-subject request reaches the controller                                                                                                                                | [[contact]]                                                                                                                                                                  |
| Who answers it                                                                                                                                                                   | [[role]]. Correction, access, stopping and restriction are **done** within 72 hours (UU PDP Pasal 30, 32, 40, 41); any other request is answered in that time (project rule) |
| How the processing is restricted for one person on request (no switch exists yet)                                                                                                | [[manual process]]                                                                                                                                                           |

The content follows PP 33/2026 Pasal 62(1). An acknowledgment by the employee is not
required. People who already work there need the notice before the first run.

## 10. Treatment of document A's open residual risks

<!-- addendum-section: residual-risk-treatment -->

Document A lists risks with no residual reduction yet, which the controller must
treat before go-live. For each, record the treatment or the acceptance and who
accepted it.

| Risk                                                           | Treatment or acceptance in this deployment                                                                                        |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| R-07 retention: period decided, purge not built                | [[accepted until the purge is built, or not; see section 4]]                                                                      |
| R-08, R-09, R-10 pay data in responses, stored answers or logs | [[the tests of #1450 are green in the installed version: yes or no]]                                                              |
| R-11 operator access and O5                                    | [[see sections 1 and 7]]                                                                                                          |
| R-12 breach not detected or notified in time                   | [[runbook adopted, contacts filled, first exercise date, channel to the authority; see `payroll-breach-notification-runbook.md`]] |
| R-13 cross-border                                              | [[see section 6]]                                                                                                                 |
| Others still open in document A, section 3.2                   | [[list]]                                                                                                                          |

## 11. Controller sign-off (owner decision K13)

<!-- addendum-section: controller-sign-off -->

- [ ] The controller read document A and this addendum and adopts both.
- [ ] O5 is decided for this deployment and sections 1 and 7 follow it.
- [ ] The processing agreement or equivalent instrument is signed by every party
      that needs to sign.
- [ ] Employees were given the notice (section 9) before go-live.
- [ ] The breach notification runbook is adopted: contacts filled, first exercise
      scheduled.
- [ ] Every risk in section 10 has a recorded treatment or acceptance.

| Field                              | Entry               |
| ---------------------------------- | ------------------- |
| Controller (legal entity)          | [[...]]             |
| Signatory (name and capacity)      | [[...]]             |
| Date signed                        | [[YYYY-MM-DD]]      |
| Version of document A adopted      | [[version]]         |
| Date document A was adopted        | [[YYYY-MM-DD]]      |
| Role of the adopter (no name)      | [[role]]            |
| Counsel (firm or person, optional) | [[name, or "none"]] |
| Date counsel reviewed (optional)   | [[date, or "none"]] |

This document is not legal advice. Signing it is the controller's act.

## Gate record

The machine-readable part the go-live gate reads. Keep one `- key: value` per
line. Values are replaced when the addendum is approved; an unfilled value
(a double-bracket marker, `TBD`, empty, or in angle brackets) keeps the gate
closed.

- status: draft
- template-version: 2
- o5-outcome: [[A or B]]
- approved-on: [[YYYY-MM-DD]]
- controller-signed-by: [[name and capacity]]
- controller-signed-on: [[YYYY-MM-DD]]
- dpia-version: [[version of document A]]
- dpia-adopted-on: [[YYYY-MM-DD]]
- dpia-adopted-by-role: [[role only, no name]]
- counsel-reviewed-on: [[YYYY-MM-DD or none]]

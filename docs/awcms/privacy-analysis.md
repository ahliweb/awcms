🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](privacy-analysis.id.md)

# Privacy analysis (step 3 of the development flow)

> **What this document answers:** what personal data THIS TEMPLATE holds,
> on what basis it is kept for as long as it is, and where that claim is **enforced**
> rather than merely stated.
>
> **What this document does NOT answer, and cannot:** the legal basis for processing,
> DPO appointment, data processor agreements, and cross-jurisdiction transfers.
> All of those are facts about the **deployment and the organisation using it**,
> not about the code. A template that pretends to answer them would
> give the operator a sense of safety it bought them nothing.
>
> What the text of the law says for every deployment is in
> [`legal-basis-and-retention.md`](legal-basis-and-retention.md). **It is the
> project's reading of the law, not legal advice.**

- **Flow step:** 3 ([`alur-pengembangan.md`](alur-pengembangan.md)).
- **Its counterpart:** [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md)
  answers "who is the attacker"; this document answers "whose data is in
  here". Both are step 3 and both are mandatory.
- **Per-feature template:** [`templates/privacy-analysis-template.md`](templates/privacy-analysis-template.md).

## 1. The rule that keeps this document from going stale

Every claim below points at a place that is **gated**. That is not a writing
style — it is the only reason this page can still be trusted six months from now.

| Kind of claim                   | Where it is enforced                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| how long data is kept           | per-table `dataLifecycle` descriptor + `data-lifecycle:table-coverage:check` — **every table must answer**, and one that does not answer reddens the build |
| what must never end up in a log | `_shared/redaction.ts`, called by `recordAuditEvent` before the INSERT                                                                                     |
| who may read what               | RLS `FORCE` + default-deny chokepoint (`security:readiness`, `access:chokepoint:check`)                                                                    |
| whether a new table was missed  | it cannot be: an `awcms_%` table without RLS must be listed with a reason in `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES`                                           |

This page **deliberately does not** copy the per-table retention numbers. Such a copy would go
stale on the first day someone changes the descriptor, and a stale number in
a privacy document is more dangerous than no number at all.

## 2. Categories of personal data this base holds

Derived from the real schema, not from memory.

### 2.1 Identity and credentials

| Data                       | Where                                                                    | Notes                                                                                             |
| -------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| login address (email)      | `awcms_identities.login_identifier`, `awcms_principals.email_normalized` | Since ADR-0085 the address also lives **globally** — one human, one principal row, across tenants |
| password hash              | `awcms_principals.password_hash`                                         | A hash, never plaintext. The per-tenant column becomes a leftover                                 |
| display name / legal name  | `awcms_profiles.display_name`, `legal_name`                              | Filled in by humans; the template does not validate its shape                                     |
| MFA secret + recovery code | `awcms_principal_mfa_factors`, `awcms_principal_mfa_recovery_codes`      | Encrypted (`sql/024` construction), global since ADR-0087                                         |
| passkey (no caller yet)    | `awcms_principal_passkeys`                                               | Public key + the label a person typed, global (ADR-0168 S2b); no private key exists anywhere      |

**The consequence the operator must read:** the global tables above are **GLOBAL, without
RLS** (ADR-0085/0087). Their isolation is not RLS but four substitute controls,
one of them the `identity:principal-access:check` gate that limits which files
may mention those tables at all.

### 2.2 Activity and traces

| Data                    | Where                      | Notes                                                                                    |
| ----------------------- | -------------------------- | ---------------------------------------------------------------------------------------- |
| audit trail of actions  | `awcms_audit_events`       | `attributes` is **redacted before the INSERT** (`_shared/redaction.ts`)                  |
| authorization decisions | `awcms_abac_decision_logs` | The largest table in the repo; only policy codes + static reasons, no attribute values   |
| sessions                | `awcms_sessions`           | A token hash, not the token                                                              |
| visitor analytics       | `awcms_visitor_*`          | `ip_hash` / `user_agent_hash` / `visitor_key_hash`, **salted HMAC** — not the raw values |

The redaction keys in force today live in `REDACTION_KEYS`
(`src/modules/_shared/redaction.ts`) and cover, among others, `password`,
`token`, `secret`, `npwp`, `nik`, `phone`, `whatsapp`, `email`, `cookie`, plus
IP address synonyms matched **exactly** (`ip`, `clientip`, `xforwardedfor`)
— a substring match would wreck `description` and `shipping`.

### 2.3 Data entered by end users

`awcms_comments`, `awcms_form_drafts`, and the domain modules added in
`src/modules/`. **This base does not know what will be entered there**, and
that is exactly why the per-feature template below demands the answer per feature instead
of guessing here.

### 2.4 Cross-organisation data (Wave 8)

Since ADR-0090, a human from ANOTHER organisation can become a member of a
tenant. The privacy consequences are stated here so they are not discovered later:

- that person's address **enters** the target tenant's `awcms_identities` at redemption time;
- every action of theirs carries `actor_tenant_id` + `delegated_grant_id`
  (ADR-0091), so the customer can answer "what did our vendor do";
- the platform operator's id **deliberately does not** cross over into the customer's log — it is an
  opaque uuid they cannot resolve and at the same time a third party's identifier.

## 3. The three questions EVERY new feature must answer

This is what step 3 amounts to for a change, and the answers go into its PR:

1. **What personal data does this feature collect or display that was not
   previously in the system?** "None" is a valid and most often
   correct answer — but it must be written down, not assumed.
2. **How long is it kept, and what DELETES it?** If the answer is
   a new table, its `dataLifecycle` descriptor is the answer and
   the gate already demands it. If the answer is "forever", that is a decision that
   must be visible.
3. **Who can see it, and what stops everyone else?** For
   tenant-scoped data, the answer is RLS + chokepoint. For anything GLOBAL,
   the answer must be longer and usually means an ADR.

## 4. Data subject rights — the template's position, stated honestly

| Right                 | What this base provides                                                                                                                                                                                                                                                            | What is missing                                                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| access / portability  | per-table `subjectData` descriptor + two gates, **and the export endpoint** (`POST …/subject-requests/export`, ADR-0094 wave 2)                                                                                                                                                    | —                                                                                                                                              |
| erasure               | a **maker/checker** "erase this person" flow (`…/erase` + `…/{id}/decide`), five per-table erasure modes                                                                                                                                                                           | —                                                                                                                                              |
| rectification         | admin surfaces for profiles and identities                                                                                                                                                                                                                                         | —                                                                                                                                              |
| restriction/objection | a request to restrict is recorded, decided and lifted per person, with a 72-hour clock (`…/processing-restrictions`, #2403); location verdicts, their purge, and the automatic erasure of accounts and profiles stop by themselves; deactivating a tenant user + revoking sessions | every other processing is stopped by hand: the API lists it (`PROCESSING_COVERAGE`), payroll and commission included; no flow for an objection |

**Time limit.** A correction is made, access is given, and the processing is stopped after
a withdrawal of consent or restricted, each within 3 x 24 hours (UU PDP Pasal 30, 32, 40,
41). An answer alone is not enough. For erasure, objection and portability no such limit
was found; the project uses the same one for the answer. The
[runbook template](templates/data-subject-rights-runbook-template.md) carries that limit.

**CORRECTION 13 August 2026.** The first two rows of this table previously read
"the export endpoint does not exist yet" and "there is no erase-this-person flow yet". Both
**have been built** by Issue #557 — do not build them again, and do not quote an
older version of this document as evidence of a gap.

**The ordering was deliberate, and that is the part worth remembering.** #542 landed
the foundation first and left **139 tables in the debt ledger**; #557 refused
to land an endpoint on top of that ledger, because an export that answers with 3
tables and stays silent about the remaining 139 is a report that is **signed and
incomplete** — worse than no report at all. So #557 paid the debt off
in full first: **139 → 0** (147 tables = 140 with a descriptor + 7 rejected
with a reason), and only then built the surface.

The consequence for today's reader: the question _which tables a request must
answer_ — the part that is most expensive if built later — is already
answered for the entire schema, and guarded by two gates that ask different
things: `subject-data:coverage:check` (does every table answer) and
`subject-data:registry:check` (is the answer correct against `sql/`).
The export **states its own coverage**: tables deliberately left unanswered
(global, or without a subject column) are named in the report too, because a
per-tenant report that silently drops `awcms_principals` cannot be told apart
from a report written before that table existed.

Erasure is **maker/checker** (ADR-0094 Decision 3): the requester can
never approve their own request, enforced in four layers — two
separate permissions, a `critical` SoD rule, a CHECK constraint, and one conditional
UPDATE. Export and erasure are **two different authorities**: holding
the right to read is not a reason to hold the right to destroy.

The subject is a **tenant user, answered per tenant**. There is no single
"forget me everywhere" button, and that is not a simplification: each tenant is a
separate data controller, and FORCE RLS models the correct thing.

## 5. Retention: the position of the project

- **Short periods stay short.** Leads, visitor data and similar rows are erased when they are
  no longer needed (UU PDP Pasal 43). An older ministerial rule asks for five years
  (Permenkominfo 20/2016); the project follows the later and higher law (UU PDP Pasal 75).
  This was decided by the owner on 27 December 2026. A small risk remains while the older
  rule is still listed as valid.
- **Records with a legal minimum stay long.** Tax, accounting and payroll records have a
  minimum of 10 years. The list is in
  [ADR-0201 section 3](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md#3-retention-periods).
- **Two erasures are named in the privacy notice only.** Attendance location verdicts (90
  days by default) and newsletter addresses that were never confirmed (30 days by default):
  the permanent privacy notice names the exact period in force, and no notice is sent before
  or after. Decided by the owner on 27 December 2026; the law text has no exception for
  them, so this risk stays
  ([CRM-4](legal-basis-and-retention.md#crm-4-the-same-duty-for-other-automatic-erasures)).
- **Restricted data stays longer.** The location verdicts of a person who asked to restrict
  the processing are not erased by age until the request or the restriction ends (#2403),
  and neither are their account or profile, nor their finished Telegram, push, WhatsApp
  and email rows (#2463). Email is matched by address, so mail to an address the person no
  longer has is missed, and mail to a shared address is kept longer for everybody who uses
  it. Visit records and comment author
  details that name their account stay too (#2463); anonymous visits and comments do not.
  Form drafts their account created, the invitation it accepted and the registration request
  it was created from stay too. An invitation nobody accepted and a request without an
  account stay when their address is the person's login or email identifier; one for an
  address the person no longer has is missed, and one for a shared address is kept longer.
  So do a newsletter subscription at their address, the records of their data-subject
  requests and erasure notices, their settled commission requests, and a lead linked to their
  profile with its follow-up tasks. A lead that was never linked to a profile is not held.
  The privacy notice has to say so, for
  example: "If you ask us to restrict the processing of your data, we keep your attendance
  location results, your account, your profile and records of messages sent to you (not WhatsApp
  records that hold only your number, and not email sent to an address you no longer use
  with us), the visit and comment records that name your account, the form drafts your account
  created, and invitations and registration requests (not those for an address you no longer use
  with us), a newsletter subscription at your address, records of your requests to us, your
  settled commission requests and sales records linked to your profile, until the restriction
  ends, also after their normal period. Visits collected today are not linked to your account, so they are
  still deleted after their normal period."
- **Newsletter addresses that left.** Kept for one year after the day the person left,
  because that record answers a later complaint. Decided by the owner on 27 December 2026.
  The permanent privacy notice names the period
  ([Newsletter addresses](data-lifecycle.md#newsletter-addresses-periods-and-removal-issue-2449)).
- **Billing profile.** Kept until 5 years after the relationship ends (owner, 27 December
  2026; not built).
- **The retention policy document.** From 16 January 2027 the controller needs one (PP
  33/2026 Pasal 75(1)). The descriptors, that list and the choices of the deployment are its
  content; the controller adopts it.

## 6. What only the operator can answer

- The legal basis for each processing activity. The reference document names the usual
  basis per topic; the controller chooses.
- The agreements between controller and processor. The usual reading: the tenant is the
  controller and the operator its processor.
- Storage location and cross-jurisdiction transfers — a deployment fact
  ([`environments.md`](environments.md)), not a code fact.
- The name of the data protection officer, and the address of the authority.
- The **actual** retention chosen: the descriptor has `retentionMinDays`/`MaxDays`
  and a default; the number in force is the one the deployment sets.

A failure of personal-data protection is notified within 3 x 24 hours: see
[`incident-postmortem.md`](incident-postmortem.md) section 8.

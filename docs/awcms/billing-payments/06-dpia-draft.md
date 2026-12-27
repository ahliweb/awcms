🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](06-dpia-draft.id.md)

# 06. DPIA draft — billing and payments (first slice)

> **Status: DRAFT, unsigned.** It follows
> [`../templates/privacy-analysis-template.md`](../templates/privacy-analysis-template.md)
> and the repo-wide [`../privacy-analysis.md`](../privacy-analysis.md). It answers
> what the **design** collects and where the repo enforces limits.
> **The legal answers in section 6 are the project's reading of the law, not legal
> advice**; articles and quotes are in
> [`legal-basis-and-retention.md`](../legal-basis-and-retention.md). No controller, DPO or
> lawyer has approved anything here.

- **Issue:** `#1857` · **Date:** 2026-12-16 · **Author:** engineering agent
- **Change class:** new module (full flow 1 to 12, ADR-0190).
- Index: [README](README.md). Technical controls: [file 05](05-threat-model.md).

## 1. What personal and financial data is new?

| Data                                                             | Table (proposed, file 03)          | From whom                  | Seen by whom                                      |
| ---------------------------------------------------------------- | ---------------------------------- | -------------------------- | ------------------------------------------------- |
| Customer legal name, address                                     | `awcms_billing_profiles`           | the tenant's billing staff | billing operators; masked in lists                |
| Contact e-mail and phone                                         | `awcms_billing_profiles`           | tenant staff or the payer  | billing operators; the e-mail provider for sends  |
| **Tax id (NPWP or NIK)**                                         | `awcms_billing_profiles`           | tenant staff               | finance reviewer through an audited reveal only   |
| Invoice lines, amounts, dates                                    | invoices and lines                 | derived                    | billing and finance roles                         |
| Payment attempt facts: provider references, amount, state, times | attempts, allocations, settlements | provider through us        | billing and finance roles                         |
| Provider notification metadata: hashes, request ids, verdict     | inbox                              | DOKU                       | system and finance reviewer (no raw body in APIs) |
| **Merchant credentials** (not personal data; a secret)           | merchant accounts                  | tenant gateway admin       | nobody (write-only); the verifier at call time    |
| Pay-link tokens (hash)                                           | pay links                          | generated                  | the system                                        |
| IP address of a payer or caller                                  | rate-limit buckets and logs only   | the network                | rate limiter; **not stored on business rows**     |

**Not collected, by design:** card number, CVV, expiry, card token, bank
credentials, wallet PIN, payer instrument identifiers. The customer enters them
on DOKU's hosted page. A payload that unexpectedly carries such a field has it
dropped before storage (file 05, T-15). Whether the **payer's name and e-mail
as typed on DOKU's page** reach us in a notification is **not verified** (the
notification field list was not captured); if they do, they are discarded unless
a documented purpose exists. Needs confirmation (OQ-D12).

## 2. Purposes and necessity

| Purpose                                   | Data needed                         | Not a purpose                                |
| ----------------------------------------- | ----------------------------------- | -------------------------------------------- |
| Issue and keep an invoice (legal record)  | profile, lines, amounts             | marketing, profiling, resale                 |
| Collect payment through a hosted provider | amount, our reference, tenant label | storing instruments                          |
| Receipts and payment reminders            | e-mail                              | newsletters (consent, a rule of the project) |
| Reconcile and audit                       | references, amounts, states         | analytics on payers                          |
| Tax invoice data (future, out of scope)   | tax id                              | not enabled in this slice                    |

Data minimisation: the payer page shows seller, invoice number, lines and total
only; the profile name is shown masked. The tax id is optional unless the seller
needs it on a tax document (a seller configuration, not a platform requirement).

## 3. For how long, and what deletes it?

Each new table has a `dataLifecycle` descriptor in the same migration, gated by
`data-lifecycle:table-coverage:check`. The retention
classes and their legal minimum are in [file 03](03-erd-data-dictionary.md) section 4; the
descriptor holds the value that runs.

- Invoices, lines, attempts, allocations and reconciliation items are financial
  records: kept 10 years from the end of the financial year, **not erasable on a data
  subject's request** while that period runs. The product must say so rather than
  pretend otherwise.
- Billing profile personal fields: kept while the relationship exists, and 5 years more,
  in every deployment (decided by the owner, 27 December 2026). The law asks an electronic
  commerce operator for 5 years from when the data was obtained (PP 80/2019 Pasal
  25(1)(b)); the longer period is the owner's choice. The subject-data registry gets entries so an export covers them. Erasure of the
  profile **pseudonymises** the profile fields; the identity that is printed on an invoice
  stays on it for its 10 years.
- Inbox raw bodies (if stored at all): shortest period reconciliation needs,
  redacted; hashes and ids longer.
- Legal hold is honoured: manual purge of a held resource is refused.
- "Forever" is not a retention class here; any row without a decided class
  blocks the migration through the gate.

## 4. Who can see it?

- Tenant-scoped, RLS `FORCE`, ABAC default-deny, permissions in file 03
  section 7. **No platform-scoped permission** and no cross-tenant read in this
  slice.
- Leaving the system: (a) **DOKU** receives amount, our order reference and
  display-level order data **we choose to send**; the design sends **no payer
  personal data beyond what DOKU's hosted page requires us to** (the minimum
  customer fields DOKU needs, if any, are OQ-D12 and must be listed before
  implementation); (b) the **e-mail provider** receives the payer's e-mail and
  the message for receipts and reminders, through the existing email module and
  its suppression list.
- AI features: none. Provider payloads and personal data never enter AI context.
- Customer-facing pay link shows no more than the payer already knows.

## 5. Redaction and logs

New key names must be covered by `REDACTION_KEYS`
(`src/modules/_shared/redaction.ts`); a new name that matches no pattern is not
redacted, so the implementation PR must add at least: client id and secret key,
signature and digest, tax id, pay-link token, webhook token, e-mail and phone on
billing rows, provider order reference only as a masked tail. Audit rows carry
ids and masked values. The audit action `billing.profiles.reveal` records the
reason, not the value. The reverse proxy must not log webhook and pay-link
paths (tokens are in them).

## 6. Data subject rights, legal answers, and what the operator still does

The per-subject flow of the repo is in `privacy-analysis.md` section 4. For this module: export covers billing profile fields and the invoices that name the
person; correction is possible on a draft or by a new document, never by editing
a finalised invoice; erasure is partial for the reason in section 3.

| Topic (OQ-L2)   | Answer                                                                                                                                             | Still needs a person                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Basis           | Contract (UU PDP Pasal 20(2)(b)) and legal duty (c); no consent for an invoice, a receipt or a reminder                                            | None                                                  |
| Roles           | The tenant is the controller of its customers' data; the operator is its processor. For its own invoices to tenants the operator is the controller | Signatures                                            |
| DOKU            | Its role follows from its contract and is not read here                                                                                            | Operator: contract, role, location                    |
| Transfer        | Outside Indonesia only under UU PDP Pasal 56                                                                                                       | Operator: where DOKU, e-mail and hosting process data |
| Officer, breach | 72 hours after a breach; an officer when the conditions of Pasal 53 are met                                                                        | Operator: the name                                    |
| Retention       | Section 3                                                                                                                                          | None                                                  |
| Tax id          | Only when a tax document needs it; basis is the legal duty of the seller                                                                           | None                                                  |

## 7. Risk register

| Risk                                           | Likelihood (draft) | Impact | Mitigation                                                                                  | Residual                       |
| ---------------------------------------------- | ------------------ | ------ | ------------------------------------------------------------------------------------------- | ------------------------------ |
| Tax id disclosed through a list, log or export | low                | high   | encrypted, keyed hash, masked, audited reveal, redaction key, export excludes it by default | low                            |
| Customer data exposed across tenants           | low                | high   | RLS FORCE, composite FKs, role-bound tests                                                  | low                            |
| Pay link forwarded to a third party            | medium             | low    | link shows minimal data only; expiry; revocation                                            | low                            |
| Over-retention of financial records            | medium             | medium | descriptor per table with the minimum of file 03 as its class                               | low once the descriptors exist |
| Under-retention (deleting what law requires)   | low                | high   | financial rows are not erasable by request; legal hold respected                            | low                            |
| Provider (DOKU) holds more data than we expect | unknown            | medium | send the minimum; processing terms with DOKU (operator); OQ-D12 list of fields              | open                           |
| Receipt or reminder e-mail to a wrong address  | medium             | low    | send only to the profile e-mail; no payer data in the message beyond the invoice summary    | low                            |

"Likelihood" values are a draft judgement without evidence, to be revisited at
the second step-3 pass in gate 9.

## 8. Sign-off

This section stays empty until a human fills it: controller or DPO name,
date, advice of the officer if there is one, decision (approved, approved with conditions, rejected),
conditions. **An empty sign-off is the correct state of this draft.** If the
operator's deployment later requires a per-deployment addendum in the style of
the payroll gate (`dpia-addenda/`), that is a separate owner decision and is
not made here.

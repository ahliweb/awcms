🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](02-ux-flows.id.md)

# 02. UX flows — admin and payer (first slice)

Flow step 4 (UX before the data model, ADR-0156). Rules and tokens:
[`../14_ui_ux_design_system.md`](../14_ui_ux_design_system.md). A worked example
of the same format: [`../omnichannel-ui-ux-screen-contracts.md`](../omnichannel-ui-ux-screen-contracts.md).
Index: [README](README.md).

> **Validation status: NOT VALIDATED.** This is a **written sketch** (lowest
> fidelity). No clickable prototype exists, no usability test has been run and
> **no `UXT-*` finding exists** (the repo has no template or ID scheme for them
> yet, see `alur-pengembangan.md` step 4). Under flow v2 that is a gate 9
> blocker; it is stated here so nobody reads this file as "validated UX". What a
> human must do: run a round with at least a billing operator, a finance
> reviewer and a payer, record findings by ID and severity, and revise this file
> before file 03 is frozen.

## 1. Surfaces and where they live

| Surface                      | Repo                                                               | Technology                   | Authentication                        |
| ---------------------------- | ------------------------------------------------------------------ | ---------------------------- | ------------------------------------- |
| Admin screens (SYSTEM)       | `awcms`, under `/admin/billing/*` and `/admin/payments/*`          | Astro SSR, `loadAdminScreen` | Session + permission + ABAC           |
| Payer page (pay link)        | `awcms` (minimal) and optionally `awcms-astro` via the bounded BFF | Astro SSR                    | Unguessable link token (OQ-P1)        |
| Payer portal (authenticated) | `awcms-astro` only, if the site declares it (ADR-0070)             | Astro                        | Customer session (out of first slice) |

Admin screens belong in this repo (ADR-0051); every capability reachable by a
payer must also be manageable from `/admin/*` (ADR-0070). A navigation entry is
added **in the same change as its page**, never before (AGENTS.md).

## 2. Admin screen inventory

| ID    | Screen                     | Primary job                                                                 | Permission (proposed, file 03 s7)             |
| ----- | -------------------------- | --------------------------------------------------------------------------- | --------------------------------------------- |
| BA-01 | Catalog and price versions | Create item; add a price version; see history; retire an item.              | `billing.catalog.read`, `.manage`             |
| BA-02 | Billing profiles           | Create or edit a customer's profile; reveal the tax id (audited).           | `billing.profiles.read`, `.manage`, `.reveal` |
| BA-03 | Invoices list              | Filter by state, customer, due date; see payment state at a glance.         | `billing.invoices.read`                       |
| BA-04 | Invoice detail             | Lines, tax snapshot, number, attempts, allocations, history; actions.       | `billing.invoices.read`                       |
| BA-05 | Invoice draft editor       | Add lines from the catalog, choose profile, preview tax, finalise.          | `billing.invoices.manage`                     |
| BA-06 | Subscriptions              | See subscription and period; open the next period's invoice.                | `billing.subscriptions.read`, `.manage`       |
| BA-07 | Payment attempts           | List attempts per payable; see provider reference, state, expiry.           | `payments.attempts.read`                      |
| BA-08 | Reconciliation queue       | Triage late, duplicate, mismatch, orphan items; resolve with a reason.      | `payments.reconciliation.read`, `.resolve`    |
| BA-09 | Gateway accounts           | Connect a DOKU account (sandbox/live), see capabilities and health, rotate. | `payments.accounts.read`, `.manage`           |
| BA-10 | Reminder rules             | Read the reminder schedule for unpaid invoices (edit deferred).             | `billing.reminders.read`                      |

Deferred and **not** to be built in the first slice: refund screens, manual
payment entry, credit notes, usage metering, Duitku account type. Each stays
absent (not disabled-and-visible) until its capability flag and approval exist.

## 3. Admin flows

### F-A1. Connect a gateway account (BA-09)

1. Gateway admin opens Gateway accounts, chooses provider `DOKU` and environment
   **Sandbox**. Live is selectable only after a sandbox account exists and the
   owner approval flag for live is recorded (an owner action, not a screen).
2. Enters Client ID and Secret Key in a form whose fields are `autocomplete=off`,
   never echoed back. The screen shows after saving: provider, environment, the
   **last 4 characters of the Client ID only**, capability flags, the **per-account
   webhook URL to paste into the DOKU Back Office** (or the single account URL if
   OQ-D5 resolves that way), and last health check.
3. A **test** action performs a status inquiry against a synthetic order
   reference to prove credentials and signature; the result is a classified
   outcome, not the provider's raw error text.
4. Capabilities default off; hosted checkout is switched on explicitly after the
   test passes. Rotating a secret needs a second confirmation and is audited.
5. Failure states: bad credentials (`confirmed_failed`, scope provider),
   provider unreachable (`not_sent` or `unknown`), duplicate account for the
   same provider and environment (blocked).

### F-A2. Issue an invoice (BA-03 to BA-05)

1. Operator creates a draft: choose billing profile, add lines from the catalog
   (price version resolved at the issue date), optional due date.
2. The screen shows a **tax preview** from the `tax` quote; it is labelled a
   preview until finalised.
3. **Finalise** (confirmation dialog stating that lines and number freeze):
   allocates the number, stores the snapshot, state becomes `open`.
4. The operator copies the **pay link** or triggers an e-mail through the
   existing email outbox. Sending is an outbox job; the screen shows
   `queued/sent/failed`, never "delivered" unless the email module says so.
5. Voiding an open invoice requires a reason and is blocked while an attempt is
   `pending` or `unknown` unless the provider authoritatively reported expiry or
   cancellation, or an approved resolution closed it.

### F-A3. Work the reconciliation queue (BA-08)

1. List sorted by age with a type chip: late payment, duplicate, amount
   mismatch, orphan event, unresolved attempt.
2. Detail shows both sides side by side: what we recorded (attempt, invoice,
   amount) and what the provider said (reference, amount, status, time), with
   masked identifiers only.
3. Allowed resolutions are listed by type; each needs a reason. **Refund and
   write-off are absent** while their capability flags are off. "Apply to another
   invoice" and "mark as acknowledged" are available to the permitted role.
4. A resolution is append-only history; it cannot be edited, only followed by
   another entry.

## 4. Payer flow (pay link)

Page copy is Indonesian and English via the i18n catalogue; strings are not
fixed here.

| Step | State                       | What the payer sees                                                                  | Rule                                                                 |
| ---- | --------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| P1   | Link opened, invoice open   | Seller name, invoice number, lines, total, due date, **Pay now**.                    | No other customer data; masked profile name only.                    |
| P2   | Pay now                     | Redirect to the provider's hosted page (new attempt or the live one).                | Idempotent: double click reuses the same attempt.                    |
| P3   | Return to our page          | "We are confirming your payment" with a spinner and a manual "Check again" action.   | Return **never** shows success; it triggers a status inquiry.        |
| P4a  | Confirmed (authenticated)   | Paid, receipt reference, date.                                                       | Shown only after an authenticated fact.                              |
| P4b  | Still pending after window  | "Payment is still being processed. You do not need to pay again. We will email you." | Prevents a double payment; unresolved attempt blocks a new one.      |
| P4c  | Expired / cancelled         | "This payment link expired." with **Try again** (creates a new attempt).             | Only when expiry or cancellation is authoritative.                   |
| P4d  | Failed (confirmed)          | "The payment did not go through." with **Try again**.                                | Provider text is not shown; a code maps to our own message.          |
| P5   | Invoice already paid / void | Paid or void notice, no pay button.                                                  | A second payment after this goes to reconciliation, not a new grant. |
| P6   | Link invalid or revoked     | Neutral "link not valid", same response for unknown and expired tokens.              | No enumeration (file 05).                                            |

## 5. Screen states every screen must design

For each BA-xx and P-step: **empty**, **loading**, **error** (with a code the
operator can quote), **partial** (some rows failed to load), **no permission**
(a plain refusal, not a hidden screen), **slow or offline**, and **destructive
confirmation** (finalise, void, rotate secret, resolve). The payer page adds
**expired link**, **provider down**, and **already paid**.

## 6. Per-screen data inventory

The repo has no template for this (a known gap, step 4). The table is the
direct input to file 03 and file 04: what is displayed (D), entered (I),
filtered (F) or sorted (S).

| Screen | Data                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| BA-01  | D/I item code, name, kind, status; D/I price amount, currency, interval, effective from/to, tax category; F status; S code.          |
| BA-02  | D/I legal name, address, contact e-mail, contact phone; D masked tax id, I tax id (write-only), reveal on demand; F name.            |
| BA-03  | D number, customer, total, state, payment state, due date, created; F state, customer, due range; S due date, created.               |
| BA-04  | D lines, subtotal, tax lines, total, snapshot id, attempts (reference, state, expiry), allocations, history; I void reason.          |
| BA-05  | I profile, lines (item, quantity), due date, note; D tax preview, totals.                                                            |
| BA-06  | D subscription state, current period, next period date, last invoice; I open-next-period.                                            |
| BA-07  | D attempt id, payable, account, provider order reference, state, amount, expiry; F state, account, date; S created.                  |
| BA-08  | D type, age, owner, both sides (masked), history; I resolution, reason; F type, owner, age; S age.                                   |
| BA-09  | D provider, environment, last-4 client id, capabilities, health, webhook URL; I client id, secret (write-only), capability switches. |
| BA-10  | D reminder offsets and channels (read-only).                                                                                         |
| Payer  | D seller name, invoice number, lines, total, due date, status; I none except the click.                                              |

Any column not in this table needs a reason before it appears on a screen (it
also needs a classification in file 03).

## 7. Accessibility and privacy in design

- **WCAG 2.2 AA** from the start: every status has text as well as colour;
  chips have accessible names; the payer page works with keyboard only and a
  screen reader (target size, focus order, error identification, redundant entry
  avoided). The axe E2E in `tests/e2e/a11y-axe.e2e.ts` applies when screens are
  built.
- Classified data is **masked by default**; the tax id reveal is a separate
  action with a reason and an audit row; secrets are write-only.
- No payer personal data in URLs, titles or analytics; the pay link token is the
  only identifier and it is not logged.
- Consent: payer e-mail for receipts and reminders needs a visible statement of
  purpose (file 06); marketing use is **not** a purpose of this module.

## 8. What the validation round must answer

1. Do operators want invoice-first or checkout-first? (A-1)
2. Does a payer arriving from a link without an account understand "we are
   confirming your payment" and not pay twice? (A-4, P3 and P4b)
3. Is the reconciliation queue a desk task or a live queue? (A-2)
4. Can a gateway admin connect a sandbox account from the on-screen
   instructions alone? (F-A1)
5. Which of OQ-P1 (pay link versus portal) fits the real customers?

Findings become `UXT-*` entries; high-severity items must be closed or accepted
by a named person before gate 9.

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](01-prd.id.md)

# 01. PRD — billing and payments, first slice (DOKU first)

Flow step 2. Decision context: [ADR-0190](../../adr/0190-subscription-billing-and-payments-are-two-reusable-modules-over-a-provider-neutral-port-with-duitku-and-doku-as-separate-native-adapters.md).
Index and open questions: [README](README.md). **Design only; nothing here exists as code.**

## 1. Problem

A seller (always a **tenant**, owner decision 2) must be able to bill a customer
and be paid in Indonesia through a hosted checkout, and must be able to find out
afterwards, without guessing, what really happened. The family has a
subscription **state** (`awcms_tenant_subscriptions`) but no record of money,
no invoice, no payment attempt and no way to know a payment is real.

**Evidence status (flow v2 asks for it).** No interview, observation or support
ticket backs this PRD. Everything below is therefore an **assumption** drawn from
issue #1857, ADR-0190 and the operator's stated need; each is marked `A-n` and
must be validated with a representative user at step 4 before it is promoted to
a requirement. There is no separate user-research artifact in this repo (a known
gap in [`../alur-pengembangan.md`](../alur-pengembangan.md) step 2).

## 2. Users and jobs

| User                                     | Job                                                                                         | Evidence |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- | -------- |
| **Billing operator** (tenant staff)      | Define what is sold and at what price, issue an invoice, see whether it is paid.            | A-1      |
| **Finance reviewer** (tenant staff)      | Resolve a payment that does not match (late, duplicate, wrong amount) and reconcile.        | A-2      |
| **Gateway administrator** (tenant admin) | Connect the tenant's own DOKU merchant account (sandbox first), see it is healthy, rotate.  | A-3      |
| **Payer** (customer of the tenant)       | Open an invoice, pay with the method they prefer on the provider's page, get confirmation.  | A-4      |
| **Platform operator**                    | Sell hosted service to a tenant; same module, the seller is the operator's own tenant.      | A-5      |
| **Auditor**                              | Reconstruct who changed a price, voided an invoice, resolved a reconciliation item and why. | A-2      |

Assumptions that most need validation: A-1 operators want invoice-first (not
checkout-first) billing; A-4 payers will arrive from an e-mail or message link
without an account (OQ-P1); A-2 reconciliation is a weekly desk task, not a
real-time queue (drives the list design and the ageing metric).

## 3. Goals

1. **G1.** A tenant can issue an invoice with a frozen number, frozen lines and a
   frozen tax and price snapshot, and later see it paid, voided or open.
2. **G2.** A payer can pay an open invoice through DOKU hosted checkout without
   AWCMS ever handling card or wallet credentials.
3. **G3.** Payment truth comes only from an **authenticated** provider
   notification or a **status inquiry**; never from a redirect.
4. **G4.** Anything unusual (late, duplicate, mismatch, unknown) becomes an
   explicit, owned reconciliation item and never grants twice.
5. **G5.** Service state moves up only on a confirmed allocation and down only
   by the existing dated ladder; never an automatic destructive suspension.
6. **G6.** The payments core is reusable by a later payable kind (booking,
   commerce) without importing billing.

## 4. Non-goals (this slice)

- Duitku adapter (blocked on OQ-K1, OQ-K2).
- Refunds and manual payments: **schema present, OFF** behind a per-account
  capability flag and approval (owner decision 6); no screen is enabled.
- Recurring auto-charge, tokenised debit, card-on-file (OQ-D7). A subscription
  period produces an **invoice** that the payer pays; nothing charges silently.
- Credit notes and usage metering: tables are designed in file 03 but the
  **first implementation slice does not enable them**; they follow the DOKU slice.
- A general ledger, chart of accounts, Coretax or e-Faktur export (ADR-0190
  rejected option B and scope note).
- Multi-currency beyond the explicit currency and exponent columns; v1 is IDR.
- Cross-provider failover (forbidden for `accepted` and `unknown`).
- Any live merchant traffic.

## 5. Requirements

Each requirement has an ID that tests and later tickets reference. `MUST` items
are acceptance criteria of the slice; the ADR section that mandates them is in
the last column.

| ID    | Requirement                                                                                                                                                                                   | Source           |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| FR-01 | A catalog item has a code, kind (`one_off`, `recurring`; `metered` reserved) and status. A price is an **append-only version**; a change creates a new version. Windows never overlap.        | ADR s4           |
| FR-02 | A billing profile holds the customer's legal name, address and tax id; the tax id is classified sensitive and masked on every default read.                                                   | ADR s4, s5       |
| FR-03 | Finalising an invoice allocates its number under a row lock behind an `InvoiceNumberAllocator` seam, freezes lines, and stores the tax snapshot id plus a copy of amounts.                    | ADR s3, s9       |
| FR-04 | An invoice moves `draft -> open -> paid` or `void` only; `paid` is derived from settled allocations, never set by a handler. A finalised invoice is immutable.                                | ADR s4, s7       |
| FR-05 | Creating a payment attempt requires an `Idempotency-Key`, an open invoice, an active merchant account whose hosted-checkout capability is enabled and no unresolved attempt for that payable. | ADR s8           |
| FR-06 | The provider call (create hosted checkout) is made by a dispatcher from an **outbox**, outside any database transaction.                                                                      | AGENTS.md, ADR   |
| FR-07 | The payer is sent to the provider's hosted page; the return to our page triggers a **status inquiry**, and shows `pending` until an authenticated fact exists.                                | ADR s6           |
| FR-08 | The webhook receiver verifies the provider-native signature over the raw bytes, resolves tenant and account from the path token, then binds merchant, order, amount, currency, environment.   | ADR s6           |
| FR-09 | Duplicate deliveries produce exactly one effect; a repeat answers 2xx.                                                                                                                        | ADR s6           |
| FR-10 | A late payment (after expiry, after paid, after void), a duplicate payment, an amount mismatch and an orphan event each create a reconciliation item and change no invoice state.             | ADR s8           |
| FR-11 | Two payments can never both mark one invoice paid (remaining-amount check under lock).                                                                                                        | ADR s6           |
| FR-12 | A subscription period opens an invoice; a confirmed allocation asks `identity_access` through a port to move the subscription **up**; billing never writes the subscription table.            | owner decision 2 |
| FR-13 | Reminders for unpaid invoices are sent through the existing email outbox; a reminder never changes service state.                                                                             | ADR s7           |
| FR-14 | Every money mutation requires an `Idempotency-Key`; every high-risk action is audited with redaction; sensitive data never appears in a log or an AI context.                                 | AGENTS.md        |
| FR-15 | Merchant credentials are stored encrypted, referenced by id, bound to tenant, row and purpose, and resolved only inside the dispatcher or verifier call.                                      | ADR s3           |
| FR-16 | Sandbox and live are different merchant accounts and can never share a webhook token, an attempt or a payable.                                                                                | issue            |
| FR-17 | The module is **off** by default (flag), answers 404 on the public webhook route when off, and has no behaviour change for tenants that do not enable it.                                     | ADR s1           |
| FR-18 | Money is integer minor units (`bigint`) with an explicit currency and exponent; no float; provider limits (IDR no decimals, 12 digits) are checked before calling.                            | ADR s9           |

## 6. Acceptance criteria for the design (gate 9 input)

The issue's acceptance is: reviewed design, module reuse and ownership matrix,
explicit capability unknowns, security and privacy and tests, cross-repo
contract compatibility, no duplicated authorization or business state. This pack
supplies them as:

| Acceptance item                   | Where                                                   |
| --------------------------------- | ------------------------------------------------------- |
| Reuse and ownership matrix        | ADR-0190 section 3 (not copied; this pack points at it) |
| Capability unknowns               | README open-question register                           |
| Security                          | file 05                                                 |
| Privacy                           | file 06                                                 |
| Tests that must go red            | file 05 section 4 (mutation list) and file 03 section 8 |
| Cross-repo compatibility          | file 04 section 6 (consumer notes)                      |
| No duplicated authorization/state | file 03 sections 5 and 7                                |

## 7. Slice boundary after gate 9

Per issue and ADR section 11, the work is cut only after gate 9 into atomic
tickets: schema and permissions per module; billing state; payments core;
**DOKU adapter**; Duitku adapter; admin and portal screens; sandbox E2E;
deployment handoff. Migration numbers are assigned by the orchestrator at that
time; **this pack reserves none**.

## 8. Success measures (proposed, unmeasured)

- Zero invoices marked paid without an authenticated fact (mutation tests).
- Zero double allocations under concurrent delivery (concurrency test).
- Median time from authenticated notification to invoice `paid` under a
  starting target to set at the capacity baseline (OQ-P4); **no number is
  asserted here**.
- Reconciliation items older than a limit the finance reviewer sets (A-2).

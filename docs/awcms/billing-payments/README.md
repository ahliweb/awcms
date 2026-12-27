🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Billing and payments — design pack for the first slice (DOKU first)

> **Status: A DESIGN, not a description of code.** There is no `billing` or
> `payments` module, no `awcms_*` billing or payment table, no migration, no
> permission, no endpoint, no OpenAPI or AsyncAPI entry and no provider adapter
> in this repo as of this document. The source of truth for what exists remains
> `src/modules/index.ts`, `sql/`, `openapi/`, `asyncapi/` and `bun run check`;
> if this folder disagrees with the code, **the code is right**.
>
> **Accepted is not permission to build.** [ADR-0190](../../adr/0190-subscription-billing-and-payments-are-two-reusable-modules-over-a-provider-neutral-port-with-duitku-and-doku-as-separate-native-adapters.md)
> is Accepted (owner, 2026-12-09). **Gate 9** (cross-spec review / Definition of
> Ready) and **live merchant approval** (DOKU production credentials, Duitku
> after its documentation is confirmed) are **separate owner actions** that
> nothing in this pack performs, claims or implies. This pack is the step 2–8
> input for gate 9; it is not the gate.

Issue: [#1857](https://github.com/ahliweb/awcms/issues/1857) (irisan 2, the
design pack). Consumer boundary issue in the OMES repository:
`ahliweb/omes#432`. Flow:
[`../alur-pengembangan.md`](../alur-pengembangan.md) (v2, ADR-0156: UX is
validated at step 4, before the data model).

## What this pack covers

The **first slice only**: provider-neutral payments core plus the **DOKU
Checkout (Non-SNAP)** adapter, and the smallest billing surface that gives that
core a payer (catalog, price versions, billing profile, invoices, subscription
periods billed as invoices). Duitku, refunds, manual payments, credit notes,
usage metering and recurring auto-charge are **in the schema design where the
ADR says so but OFF or deferred** (see each file). Nothing here widens ADR-0190;
where this pack needs a decision the ADR does not contain, it is written as an
open question, not as a decision.

## Document map

| File                                                   | Flow step | Contents                                                                                                                                     |
| ------------------------------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [01-prd.md](01-prd.md)                                 | 2         | Problem, users, goals and non-goals, requirements with IDs, acceptance criteria, slice boundary, assumptions that are not yet evidence.      |
| [02-ux-flows.md](02-ux-flows.md)                       | 4         | Admin and payer flows, screen list, every screen state, per-screen data inventory, accessibility, **validation status (not yet validated)**. |
| [03-erd-data-dictionary.md](03-erd-data-dictionary.md) | 5, 6, 7   | Tables, classification, RLS, immutability, idempotency keys, outbox, state machines, permission and ABAC matrix, retention descriptors.      |
| [04-api-and-events.md](04-api-and-events.md)           | 8         | Endpoint inventory, headers, error codes, the webhook receiver, AsyncAPI event list. A **sketch as documentation**, not `openapi/`.          |
| [05-threat-model.md](05-threat-model.md)               | 3         | Assets, trust boundaries, threats with controls and the test that must go red, secrets, SSRF, replay, amount tampering.                      |
| [06-dpia-draft.md](06-dpia-draft.md)                   | 3         | Draft privacy impact assessment following the per-feature template; the legal answers and what the operator still does.                      |

Related, not duplicated: the decision and rejected options are in ADR-0190; the
failure vocabulary is [`../provider-outcome-contract.md`](../provider-outcome-contract.md);
the outage procedure is [`../provider-outage-runbook.md`](../provider-outage-runbook.md)
(gets a billing section in the first adapter slice); the repo-wide threat model
and privacy analysis are [`../20_threat_model_security_architecture.md`](../20_threat_model_security_architecture.md)
and [`../privacy-analysis.md`](../privacy-analysis.md).

## Why the API and events are not under `openapi/` or `asyncapi/`

`bun run api:spec:check` compares every OpenAPI path with a real route, and
`asyncapi/provisional/` is a gated file that **forbids** amounts and payment
state in event payloads (`asyncapi:provisional:check`). Billing events carry
amounts by design (ADR-0190 section 3), so they cannot live in the provisional
file, and a path with no route would redden the spec gate. The contract sketch
is therefore documentation (file 04) and moves into
`openapi/modules/billing.openapi.yaml`, `openapi/modules/payments.openapi.yaml`
and the live AsyncAPI file **in the implementation PR of each slice**, the same
way every other module landed.

## Why DOKU first

Owner decision 4 of ADR-0190: DOKU first; Duitku only after a human has
confirmed its documentation. The agent that wrote ADR-0190 and the agent that
wrote this pack both received HTTP 403 from the Duitku documentation hosts, so
**no Duitku fact appears in this pack as a fact**.

## Open questions register (needs human confirmation)

Every vendor or legal fact this pack could not verify from the repo or from the
official public documentation is listed here once and referenced by ID from the
other files. **None is assumed true.** The legal rows (OQ-L1 to OQ-L3,
OQ-BP1) follow the project's reading of the law, which is not legal advice; articles and
quotes are in [`legal-basis-and-retention.md`](../legal-basis-and-retention.md). DOKU pages were re-read on 2026-12-16
where noted; the Duitku pages could not be read.

### DOKU

| ID     | Question                                                                                                                                                                         | What is known                                                                                     | Blocks                           |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------- |
| OQ-D1  | Notification **retry policy** (count, interval, window).                                                                                                                         | Not stated on the best-practice page (re-read 2026-12-16).                                        | Inquiry-sweep interval           |
| OQ-D2  | Notification **source IP list** for an optional allowlist.                                                                                                                       | Not stated on the same page. Design does not depend on it (signature is the control).             | Nothing (hardening only)         |
| OQ-D3  | `Request-Timestamp` **tolerance** and whether DOKU expects a replay window.                                                                                                      | Not stated. Our window is our own design value.                                                   | Replay window default            |
| OQ-D4  | Whether the digested body must be the **exact bytes sent** and in which encoding.                                                                                                | Not stated; the page says "SHA256 of the JSON body". Design verifies over the raw bytes received. | Verifier test vectors            |
| OQ-D5  | Whether `override_notification_url` may carry a per-account **path token**.                                                                                                      | Unknown. If not, fall back to one notification URL per merchant account in the Back Office.       | Webhook URL design (file 04)     |
| OQ-D6  | **Refund API** and its signature.                                                                                                                                                | Only refund statuses appear on the status page. Refund stays OFF.                                 | Refund slice                     |
| OQ-D7  | Recurring or tokenised debit availability.                                                                                                                                       | Unknown. Recurring auto-charge is out of the first slice.                                         | Recurring slice                  |
| OQ-D8  | Whether the **invoice number** (`order.invoice_number`) may be reused after expiry or failure, and uniqueness scope.                                                             | Unknown. Design uses a fresh opaque order reference per attempt.                                  | Attempt creation                 |
| OQ-D9  | Rate limits and per-channel amount ceilings; sandbox parity with production.                                                                                                     | Unknown beyond IDR no decimals, 12 digits cap on `order.amount`.                                  | Limits table                     |
| OQ-D10 | Status mapping: `FAILED` is "not final" on the status page, `PARTIAL_REFUNDED` and `VOIDED` appear in examples but not in the mapping table, `TIMEOUT` and `REDIRECT` semantics. | Mapping in file 03 section 5 is **our design choice**, to confirm with the provider.              | State mapping                    |
| OQ-D11 | Whether a status inquiry before 60 seconds after payment is rejected or merely unreliable.                                                                                       | Page says call at least 60 seconds after payment. Design waits.                                   | Inquiry scheduling               |
| OQ-D12 | **Notification field list** (does it carry payer name, e-mail or phone?) and the minimum **customer fields** DOKU requires or accepts on create.                                 | Not captured from the pages. Design sends and stores none by default.                             | DPIA data inventory, create body |

### Duitku (all of it unverified)

| ID    | Question                                                                                                                   | What is known                                                                                            |
| ----- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| OQ-K1 | Endpoint paths per environment, request signature formula, and whether "HMAC-SHA256 V2" applies to create, callback, both. | Only the issue's claim that POP uses HMAC-SHA256 V2 "per current documentation". Unverified.             |
| OQ-K2 | Callback fields and signature; status-check endpoint and codes; expiry control; refund and recurring prerequisites.        | Nothing. HTTP 403 to automated fetch (ADR-0190, 2026-12-09; `docs.duitku.com/pop/id/` again 2026-12-16). |

The Duitku adapter slice stays blocked until a human confirms OQ-K1 and OQ-K2
from the pages named in the issue (`docs.duitku.com/pop/id/`,
`docs.duitku.com/api/id/`).

### Platform design and legal

| ID     | Question                                                                                                                                                                                                                              | Needs                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| OQ-P1  | Payer identity: public **pay link** with an unguessable token (file 02) versus an authenticated portal in `awcms-astro` only. Recommendation: pay link for the first slice.                                                           | Owner, UX validation                             |
| OQ-P2  | Where the "remaining amount" check lives: the payments allocation row lock on the payable, then billing derives `paid` under the invoice row lock (file 03 section 6).                                                                | Cross-spec review                                |
| OQ-P3  | Whether the existing `SecretStorePort` is extended or a sibling store is added for merchant credentials (ADR-0190 section 3 already marks this "to verify").                                                                          | Security review                                  |
| OQ-P4  | Rate-limit numbers for the webhook and the pay-link endpoints (design values in file 04 are starting points, not measured).                                                                                                           | Capacity baseline                                |
| OQ-L1  | Retention. **Answered:** financial rows 10 years from the end of the financial year. Customer, order and complaint data at least 5 years when the deployment is an electronic commerce operator (PP 80/2019 Pasal 25(1)).             | None                                             |
| OQ-L2  | Basis and roles. **Answered:** contract and legal duty, no consent for an invoice, a receipt or a reminder. The tenant is the controller; the operator is its processor (file 06 section 6). **Open:** the role and location of DOKU. | Operator: the DOKU contract; name of the officer |
| OQ-L3  | PCI DSS scope class (ADR-0190 section 5 states SAQ A class as an **assumption**).                                                                                                                                                     | Acquirer, compliance                             |
| OQ-BP1 | Confirm that money goes from the customer to the merchant account of the tenant and **never through the operator**. Running payments needs a license (PP 80/2019 Pasal 60(4)); the rules of Bank Indonesia were not read.             | Owner                                            |

## What is NOT done and must not be claimed

- No usability test of the UX in file 02 has been run: **no `UXT-*` finding
  exists**, which is a gate 9 blocker under flow v2 until a human runs a round
  or the owner records an accepted exception.
- No mock is generated from a contract (ADR-0167 tooling is not built).
- No live DOKU or Duitku call has been made by this pack. The DOKU facts below
  come from the official pages named in file 04 and the ADR; they are cited,
  not exercised.
- Gate 9, merchant onboarding with DOKU, production credentials and any live
  traffic are owner actions.

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](04-api-and-events.id.md)

# 04. API and event contract sketch

Flow step 8. **A sketch as documentation, not a contract.** It is not an
OpenAPI or AsyncAPI file and is read by no gate; see the README for why. When a
slice is implemented, its operations move into
`openapi/modules/<module>.openapi.yaml` and the live AsyncAPI file with schemas,
examples and the contract gates (`api:spec:check`, `api:contract:lint`,
`api:docs:check`, `api:consumer-contract:check`). Patterns:
[`../05_openapi_asyncapi_detail.md`](../05_openapi_asyncapi_detail.md),
[`../api-contribution-guide.md`](../api-contribution-guide.md). Index:
[README](README.md).

## 1. Conventions

- Namespaces: `/api/v1/billing/*` and `/api/v1/payments/*`. Responses use the
  repo envelope (`{ success, data, meta }` or `{ success:false, error }`).
- Money in JSON: `{ "amountMinor": "150000", "currency": "IDR" }`, the amount a
  **string** of integer digits (never a JSON float; `bigint` safe).
- Every handler authorises in the transaction; a tenant-scoped route follows
  `api:tenant-route:check`; bodies are capped (`api:body-limit:check`).
- Required header on money mutations: `Idempotency-Key`. Mutations from the
  browser also carry the CSRF protection the admin session already uses.
- Pagination bounded; list endpoints filter in SQL.
- Error codes (proposed, in addition to the repo's shared set):
  `PAYMENTS_DISABLED` (404 on public routes when off), `INVOICE_NOT_OPEN` (409),
  `ATTEMPT_UNRESOLVED` (409, a pending or unknown attempt exists),
  `MERCHANT_CAPABILITY_OFF` (409), `AMOUNT_OUT_OF_LIMITS` (422),
  `IDEMPOTENCY_KEY_REUSED` (409), `PAY_LINK_INVALID` (404, uniform),
  `PROVIDER_ERROR` (502, our own text, never the provider's).

## 2. Endpoint inventory

`IK` means `Idempotency-Key` required. `Perm` is the permission of file 03
section 7. "Public" means no session; its control is stated in the notes.

### billing (admin, session)

| Method and path                                                     | Purpose                              | Perm                      | IK   |
| ------------------------------------------------------------------- | ------------------------------------ | ------------------------- | ---- |
| `GET/POST /api/v1/billing/service-items`                            | list, create catalog items           | `billing.catalog.*`       | POST |
| `GET/PATCH /api/v1/billing/service-items/{id}`                      | read, edit, retire                   | `billing.catalog.*`       |      |
| `POST /api/v1/billing/service-items/{id}/price-versions`            | append a price version               | `billing.catalog.manage`  | yes  |
| `GET/POST /api/v1/billing/profiles`                                 | list (masked), create                | `billing.profiles.*`      | POST |
| `GET/PATCH /api/v1/billing/profiles/{id}`                           | read (masked), edit                  | `billing.profiles.*`      |      |
| `POST /api/v1/billing/profiles/{id}/reveal-tax-id`                  | reveal with reason (audited)         | `billing.profiles.reveal` | yes  |
| `GET/POST /api/v1/billing/invoices`                                 | list, create draft                   | `billing.invoices.*`      | POST |
| `GET/PATCH /api/v1/billing/invoices/{id}`                           | read; edit while draft               | `billing.invoices.*`      |      |
| `POST /api/v1/billing/invoices/{id}/finalise`                       | allocate number, freeze, open        | `billing.invoices.manage` | yes  |
| `POST /api/v1/billing/invoices/{id}/void`                           | void with reason                     | `billing.invoices.manage` | yes  |
| `POST /api/v1/billing/invoices/{id}/pay-links`                      | create a pay link (token shown once) | `billing.invoices.manage` | yes  |
| `DELETE /api/v1/billing/pay-links/{id}`                             | revoke                               | `billing.invoices.manage` |      |
| `GET/POST /api/v1/billing/subscriptions` and `.../{id}/open-period` | subscriptions and periods            | `billing.subscriptions.*` | POST |

### payments (admin, session)

| Method and path                                             | Purpose                                 | Perm                              | IK   |
| ----------------------------------------------------------- | --------------------------------------- | --------------------------------- | ---- |
| `GET/POST /api/v1/payments/accounts`                        | list (masked), create account           | `payments.accounts.*`             | POST |
| `PATCH /api/v1/payments/accounts/{id}`                      | edit label, switch a capability         | `payments.accounts.manage`        | yes  |
| `POST /api/v1/payments/accounts/{id}/rotate-credentials`    | write new credentials (write-only)      | `payments.accounts.manage`        | yes  |
| `POST /api/v1/payments/accounts/{id}/test`                  | status inquiry on a synthetic reference | `payments.accounts.manage`        | yes  |
| `GET /api/v1/payments/attempts`, `GET .../{id}`             | list, read attempts                     | `payments.attempts.read`          |      |
| `POST /api/v1/payments/attempts`                            | start an attempt for an open payable    | `payments.attempts.create`        | yes  |
| `POST /api/v1/payments/attempts/{id}/inquire`               | enqueue a status inquiry (outbox)       | `payments.attempts.read`          | yes  |
| `GET /api/v1/payments/reconciliation-items`, `GET .../{id}` | triage queue                            | `payments.reconciliation.read`    |      |
| `POST /api/v1/payments/reconciliation-items/{id}/resolve`   | resolve with reason                     | `payments.reconciliation.resolve` | yes  |

Refund and manual-payment endpoints are **not part of this slice** (their
capability flags are off); when they land they ship with approval wiring and a
role-bound refusal test.

### payer and provider (public, session-free)

| Method and path                               | Purpose                                             | Control                                                                         |
| --------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/v1/billing/pay/{token}`             | minimal invoice view for the payer                  | token hash lookup, constant-time, uniform 404; per-address rate bucket          |
| `POST /api/v1/billing/pay/{token}/attempt`    | start or resume the attempt, returns the hosted URL | same; `Idempotency-Key` optional because the server derives a deterministic key |
| `GET /api/v1/billing/pay/{token}/status`      | poll state; may enqueue an inquiry                  | same; never returns provider text; cannot mark anything paid                    |
| `POST /api/v1/payments/webhooks/doku/{token}` | DOKU notification receiver                          | section 3; flag off means 404                                                   |

The three payer routes and the webhook are **declared `x-awcms-session-free`**
in their module fragment so the generated list stays the single list
(`api:session-free:check`), each with a sentence saying who calls it and which
credentials it compares.

## 3. The webhook receiver (DOKU)

Order of work, from ADR-0190 section 6 and the existing WhatsApp pattern:

1. Flag off: `404`. Two rate-limit buckets **before any database work**: a
   per-address bucket for unverified requests (not keyed by an attacker-chosen
   value) and a per-(tenant, address) bucket refunded for a verified new delivery.
2. Read the **raw body as bytes** under a hard cap. Never re-serialise.
3. Resolve tenant and merchant account from the **opaque path token** (hash,
   constant-time compare). Never from the payload.
4. Build the DOKU string to sign from the headers received and **our own
   notification path as it was requested**, compute the digest from the raw bytes,
   compute the HMAC under the account secret, constant-time compare. Any refusal
   is **one uniform 401**, counted in a denial bucket.
5. Apply our own `Request-Timestamp` window (design value, OQ-D3).
6. Parse non-strictly. **Bind**: client id equals the account's; the provider
   order reference resolves to an attempt of this tenant and account;
   environment matches; amount and currency equal the attempt's. A mismatch
   becomes a reconciliation item, not a state change.
7. In one transaction under the advisory lock: insert the inbox row (dedupe
   unique), apply the attempt transition, insert an allocation if applicable,
   emit the canonical event. A repeat answers 2xx with no second effect.
8. For Checkout, a `FAILED` status is acknowledged and ignored.
9. Answer 2xx quickly; slow work (e-mail, reminders, subscription port call)
   happens after commit through outboxes.

If OQ-D5 resolves "no per-account path token", the receiver is one URL per
merchant account configured in the Back Office and the tenant is resolved by
the **verified Client-Id header after signature check against that account's
secret candidates**; that variant needs its own security review before use.

## 4. DOKU adapter facts and their sources

Read from the official pages on 2026-12-09 (ADR-0190) and, for the notification
page, again on 2026-12-16. **Cited, not exercised: no live or sandbox call has
been made.** Anything not on a page is an open question in the README.

| Fact                                                                                                                                                                                                                                                                                                     | Source                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Create: `POST /checkout/v1/payment`; sandbox host `api-sandbox.doku.com`, production `api.doku.com`; headers `Client-Id`, `Request-Id` (unique, max 128), `Request-Timestamp` (ISO 8601 UTC), `Signature`.                                                                                               | https://developers.doku.com/accept-payments/doku-checkout/integration-guide/backend-integration                            |
| Body: `order.amount` (IDR, no decimals, max 12), `order.invoice_number` (max 64, max 30 with card), optional `payment.payment_due_date` in minutes (default 60). Response: `response.payment.url`, `expired_date` (`yyyyMMddHHmmss`, UTC+7).                                                             | same                                                                                                                       |
| Signature (Non-SNAP): Digest = base64(SHA-256(JSON body)) for POST; string to sign = lines `Client-Id`, `Request-Id`, `Request-Timestamp`, `Request-Target`, `Digest` as `Name:value` joined by newline, none trailing; HMAC-SHA256, base64, under the Back Office secret; sent as `HMACSHA256=<value>`. | https://developers.doku.com/get-started-with-doku-api/signature-component/non-snap/signature-component-from-request-header |
| Notification: same recipe with `Request-Target` equal to our notification path; duplicates possible, make processing idempotent; acknowledge with 2xx; ignore `FAILED` for Checkout; parse leniently.                                                                                                    | https://developers.doku.com/get-started-with-doku-api/notification/best-practice                                           |
| Status: `GET /orders/v1/status/{invoice number or Request-Id}`, no Digest, call at least 60 seconds after payment; statuses listed in file 03 section 5.                                                                                                                                                 | https://developers.doku.com/get-started-with-doku-api/check-status-api/non-snap                                            |

Design consequences: the outbound host is chosen from a **fixed in-code map by
environment** (no tenant-supplied host, SSRF section of file 05); the `Request-Id`
for a create is our attempt's idempotency identity; amount limits are checked
before calling. **Bun provides HMAC and SHA-256 natively**; no Node SDK or sidecar
(ADR-0190 rejected H).

**Duitku:** no endpoint, field, formula or status is stated here (OQ-K1, OQ-K2).
The port's shape is neutral enough that the adapter is a later, separate native
module with its own verifier and test vectors; nothing is shared with DOKU's
verifier.

## 5. Events (AsyncAPI sketch)

Names follow `awcms.<area>.<entity>.<verb>` (four lowercase segments). Payloads
carry **ids, amounts and codes only**: no payer data, no raw provider body, no
signature, no secret. Events are emitted **only after authentication and
binding**, from the inbox or transaction that caused them, forward-only, with
the shared `DomainEventEnvelope` unchanged.

| Event                                     | Emitted when                           | Payload (closed)                                                            |
| ----------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------- |
| `awcms.payments.attempt.created`          | an attempt is stored                   | attemptId, payableKind, payableId, accountId, amountMinor, currency         |
| `awcms.payments.attempt.confirmed`        | authenticated paid fact recorded       | attemptId, payableId, amountMinor, currency, source `notification\|inquiry` |
| `awcms.payments.attempt.expired`          | authoritative expiry                   | attemptId, payableId                                                        |
| `awcms.payments.attempt.unknown_recorded` | outcome unknown after a financial call | attemptId, payableId, reasonCode                                            |
| `awcms.payments.allocation.recorded`      | allocation inserted                    | allocationId, attemptId, payableId, amountMinor                             |
| `awcms.payments.reconciliation.opened`    | an item is opened                      | itemId, type, attemptId?, payableId?                                        |
| `awcms.payments.reconciliation.resolved`  | a human resolves an item               | itemId, resolution                                                          |
| `awcms.billing.invoice.issued`            | finalised                              | invoiceId, number, amountMinor, currency, dueDate                           |
| `awcms.billing.invoice.paid`              | derived paid                           | invoiceId, amountMinor, currency                                            |
| `awcms.billing.invoice.voided`            | voided                                 | invoiceId, reasonCode                                                       |
| `awcms.billing.period.opened`             | subscription period opens its invoice  | subscriptionId, periodId, invoiceId                                         |

Consumers (descriptor-declared, ADR-0134): billing consumes
`awcms.payments.allocation.recorded` to derive `paid`; the email module consumes
`invoice.issued` and reminder triggers through its own outbox; `identity_access`
is asked through a **port** (not an event) to move a subscription up after
`invoice.paid`. Each consumer is idempotent on the event id.

Refund events are not part of this slice.

## 6. Consumer and cross-repo notes

- **`awcms-astro`** consumes only the payer routes (and later a portal) through
  a bounded BFF; it holds no provider secret, signature or verdict. These routes
  join the consumer-contract snapshot (`api:consumer-contract:check`) when built.
- **OMES** (`ahliweb/omes#432`) supplies host evidence and typed jobs only; it
  runs no receiver and no ledger. Whether OMES triggers the reconciliation sweep
  as a typed job is a decision for the consumer boundary issue, not made here.
- **No second ledger and no duplicated authorization**: payments knows no
  invoice; billing never writes the subscription table; entitlement denies only.
- **Backward compatibility:** new modules, new paths, no change to an existing
  contract. The generated `SESSION_FREE_BODY_ENDPOINTS` list gains four entries
  at implementation time.

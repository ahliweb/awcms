🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0190-subscription-billing-and-payments-are-two-reusable-modules-over-a-provider-neutral-port-with-duitku-and-doku-as-separate-native-adapters.id.md)

# ADR-0190 — Subscription billing and payments are two reusable modules over a provider-neutral port, with Duitku and DOKU as separate native adapters

- **Status:** Proposed
- **Review:** awaiting the owner. This change is documentation only: no code, no migration, no OpenAPI, no AsyncAPI, no permission and no module registry entry. It is the admission document that gate 9 of the cross-portfolio flow needs before anything is built; **it does not claim that any billing or payment capability exists**, and it is not the gate 9 approval.
- **Date:** 2026-12-09
- **Decision maker:** ahliweb (owner), pending. Open questions are in "Owner decisions".
- **Related:** Issue [#1857](https://github.com/ahliweb/awcms/issues/1857) (this admission; irisan 1), the consumer boundary issue in the OMES repository (`ahliweb/omes#432`), [ADR-0006](0006-offline-first-sync-outbox.md) (providers are called outside DB transactions, through an outbox), [ADR-0013](0013-extension-layers-and-boundary-model.md), [ADR-0053](0053-platform-scoped-permissions.md), [ADR-0055](0055-development-confined-to-awcms-and-awcms-astro.md), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.md), [ADR-0070](0070-peran-keluarga-awcms-astro-memikul-publik-dan-admin-user.md), [ADR-0073](0073-suspension-is-a-service-state-not-a-login-state.md), [ADR-0074](0074-push-delivery-is-a-second-outbox.md) (a domain-owned outbox), [ADR-0084](0084-an-entitlement-refuses-it-never-grants.md) (entitlement refuses, never grants; the subscription ladder), [ADR-0127](0127-generic-jurisdiction-neutral-tax-calculation-module.md) (tax snapshots), [ADR-0128](0128-generic-procurement-supplier-receiving-transfer-module-admission.md) (document state machine as a database trigger; soft approval), [ADR-0134](0134-descriptor-declared-domain-event-consumers.md), [ADR-0137](0137-payout-account-encryption-at-rest-and-keyed-hashing.md) (field encryption, keyed hashing), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) (per-account secrets, callback token), [ADR-0169](0169-integration-hub-admission-is-unimplemented-and-the-provider-boundary-already-lives-in-domain-owned-ports-and-outboxes.md) (no integration hub; domain-owned ports and outboxes), and the provider outcome contract ([`docs/awcms/provider-outcome-contract.md`](../awcms/provider-outcome-contract.md), Issue #1410; #1411 and #1412 closed).

## Context

An operator that sells hosted service to tenants, and a tenant that sells to its own customers, both need the same things: a catalog, prices that change without rewriting history, invoices, subscription periods, a way to be paid in Indonesia (hosted checkout, virtual account, e-wallet, QR), and a way to know afterwards what really happened. The family has none of it at runtime. Verified at `origin/main` (`9feb25453`):

- **A subscription state exists; the money does not.** `awcms_tenant_subscriptions` (`sql/109`) holds `trialing -> active -> past_due -> grace -> suspended -> cancelled`. `subscription-lifecycle-job` walks it **down** by dates and never up, because "restoring service is a payment event, not a clock event" (ADR-0084). Nothing records the payment event. `awcms_plans` and `awcms_entitlements` are global; `requiresEntitlement` is declared by one module (`tenant_domain`) and is deny-only by a gate (`access:entitlement:deny-only:check`).
- **No payment-proof, commerce, finance or ledger module exists.** There is no `commerce` module and no payment-proof table in `src/` or `sql/` (searched). The only posting port is `InventoryLedgerPort`. There is no general ledger, no chart of accounts, no journal. The owner-facing issue speaks of "existing commerce payment proof" and "posting ports"; **for the first of those there is nothing to reuse**, and for the second there is only stock.
- **No document numbering exists.** `document_infrastructure` (ADR-0017) is `Accepted` but not implemented; there is no gapless or per-series counter service.
- **What exists and fits:** `tax` (versioned rule profiles, stateless quote, immutable finalised snapshot), the per-domain outbox pattern (email, WhatsApp, push, social: ADR-0006, ADR-0074), the domain event runtime and descriptor-declared consumers (ADR-0134), `workflow_approval`, the idempotency helpers (`src/modules/_shared/idempotency.ts`, `Idempotency-Key`), `data_lifecycle` descriptors, the shared field encryption ring and keyed hashing (`src/lib/security/field-encryption.ts`, ADR-0137), the per-account `SecretStorePort` and the opaque webhook callback token (`channel_accounts`, `src/modules/_shared/channel-webhook-token.ts`), the public webhook route pattern (`/api/v1/whatsapp/webhooks/meta/{token}`: off means 404, two rate-limit buckets before any database work, capped raw body, constant-time verification, one uniform 401, atomic receipt dedupe), the derived session-free list (`x-awcms-session-free` in the module OpenAPI fragment, generated into `SESSION_FREE_BODY_ENDPOINTS`) and the pure outcome taxonomy (`src/lib/integration/provider-outcome.ts`, which no live adapter calls today).
- **`awcms-mini` and `awcms-micro` are archives** (ADR-0055). Nothing here is a port; it is built here with this admission.

Payment gateways are the classic place where a second ledger, a second authorization path and a trusted redirect creep in. This ADR exists to fix the boundaries **before** a schema does.

## Decision

### 1. Two modules, one port

- **`payments`** (domain module, category ERP/integration) owns the provider-neutral **payment port**, merchant accounts (per tenant, per provider, per environment), payment attempts, the provider event **inbox**, the **outbox** for provider calls, settlement and refund records, and **reconciliation**. It knows nothing about invoices or subscriptions: a payable is an opaque `(payableKind, payableId, amountMinor, currency)` supplied by a consumer through a port.
- **`billing`** (domain module) owns the service **catalog**, **price versions**, **billing profiles**, **invoices** and **credit notes**, **subscriptions/periods** and **usage/metering**. It depends on `payments` through the port and on `tax` for snapshots.
- The neutral contract lives in `src/modules/_shared/ports/` (no module imports), as `CrmFollowUpStopPort` did (ADR-0187). `payments` **provides** it; `billing` **consumes** it. Booking or a future commerce module can consume the same port without touching billing. Recommended; the alternative (one module) is in "Rejected options" and is Owner decision 1.
- Both ship `experimental` and **off** (flag), with no live provider traffic until a separately approved sandbox gate.

### 2. AWCMS is authoritative; OMES and Astro are clients

AWCMS holds every state below. OMES supplies host evidence and typed jobs only and runs no receiver and no ledger of its own. `awcms-astro` consumes a bounded BFF/API for checkout and customer pages and never holds a provider secret, a signature or a verdict. A redirect back to a merchant page is **never** evidence of payment (section 6).

### 3. Reuse matrix

Rows say who owns what; "reuse" means no second copy is created.

| Concern                                        | Owner / mechanism                                                                                 | Decision                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subscription state ladder, plans, entitlements | `identity_access` (ADR-0084)                                                                      | Reuse. Billing never writes `awcms_tenant_subscriptions` directly (Q2). A confirmed payment asks `identity_access` through a port to move a subscription **up**; the lifecycle job still only moves it down.                                                                                    |
| Entitlement                                    | `identity_access` chokepoint                                                                      | Reuse. Deny-only: an unpaid state may refuse, nothing here may grant. No new permission path.                                                                                                                                                                                                   |
| Authorization                                  | `authorizeInTransaction` (ADR-0063)                                                               | Reuse. Every handler; new permissions seeded by migration; ABAC default-deny; no `.all` shortcut.                                                                                                                                                                                               |
| Tax and price snapshot                         | `tax` (finalise into an immutable snapshot)                                                       | Reuse. An invoice line stores the snapshot id plus a copy of the amounts; rules may change afterwards. Coretax/e-Faktur export stays out of scope.                                                                                                                                              |
| Invoice numbering                              | none exists (`document_infrastructure`, ADR-0017, unimplemented)                                  | **Gap.** Module-local per-(tenant, series, period) counter under a row lock at finalise, behind an `InvoiceNumberAllocator` seam so ADR-0017 can replace it (Q3).                                                                                                                               |
| General ledger / posting                       | none exists (only `InventoryLedgerPort`)                                                          | **Gap, not filled.** Billing keeps a payment/receivable **sub-ledger of facts** (append-only) and exposes a posting port later; it never becomes the accounting ledger (no chart of accounts here).                                                                                             |
| Immutability of finalised documents            | procurement pattern (ADR-0128): state machine as a database trigger                               | Reuse the pattern. Finalised invoices, credit notes, settled payments are immutable; correction is a new credit note or reversal row.                                                                                                                                                           |
| Provider calls                                 | outbox owned by `payments` (ADR-0006, ADR-0074, ADR-0169)                                         | Reuse the pattern; a **new** `payments` outbox, never a call inside a DB transaction, never the generic domain-event outbox (ADR-0077's visibility lesson applies to cursors).                                                                                                                  |
| Domain events                                  | domain event runtime, AsyncAPI                                                                    | Reuse. Canonical `awcms.payments.*` / `awcms.billing.*` events are emitted **only after** authentication and binding. Payload carries ids, amounts and codes only.                                                                                                                              |
| Idempotency                                    | `Idempotency-Key` helpers                                                                         | Reuse. Required on every money mutation (create payable/attempt, refund, credit note, manual payment, void) with a canonical request hash.                                                                                                                                                      |
| Audit and redaction                            | audit log + `redaction.ts`                                                                        | Reuse. High-risk actions audited at `warning`; no payer data, no raw provider payload, no signature or secret in any row.                                                                                                                                                                       |
| Secrets                                        | `field-encryption.ts` ring; `SecretStorePort` pattern                                             | Reuse the ring and the opaque-reference pattern. Merchant credentials are stored encrypted, bound as AAD to tenant/row/purpose, resolved only inside the dispatcher/verifier call. Whether the store is extended or a sibling is added is **to verify** (its purpose enum is channel-specific). |
| Webhook ingress                                | whatsapp webhook route pattern; opaque callback token                                             | Reuse the pattern; one route per provider; token in the path resolves tenant and account, never the payload. Declared `x-awcms-session-free` in the module fragment so the generated list stays the single list.                                                                                |
| Rate limit, body cap                           | `checkSharedRateLimit`, `refundSharedRateLimit`, `resolveClientIp`, `request-body-limit`          | Reuse. Per-address pre-verification bucket not keyed by attacker-chosen values; per-(tenant, address) bucket; capped raw body.                                                                                                                                                                  |
| Refund / manual-payment / credit-note approval | `workflow_approval`                                                                               | Reuse, soft and fail-closed as ADR-0128: a configured threshold with no reachable workflow refuses.                                                                                                                                                                                             |
| Retention, DSAR, lifecycle                     | `data_lifecycle` descriptors, `subjectData`                                                       | Reuse; descriptors in the same migration as each table.                                                                                                                                                                                                                                         |
| Failure vocabulary                             | `provider-outcome` taxonomy (#1410)                                                               | Reuse; section 8.                                                                                                                                                                                                                                                                               |
| Admin screens, navigation                      | Astro `/admin/*` in this repo ([ADR-0051](0051-admin-screens-consolidated-in-awcms.md), ADR-0070) | System admin screens here. Customer checkout and portal may live in `awcms-astro` against the bounded API (ADR-0070).                                                                                                                                                                           |

### 4. Proposed data model (no SQL)

All tenant-scoped, `FORCE` RLS, composite tenant FKs, `timestamptz`, money as integer minor units. No float anywhere, no `numeric` for money.

`billing`:

- **service_item** (catalog entry: code, kind recurring/one-off/metered, status; soft delete only while unreferenced).
- **price_version** (append-only: item, currency, `unit_amount_minor`, interval, effective window half-open and non-overlapping by exclusion constraint, tax category). A price is never edited; a change is a new version.
- **billing_profile** (the customer: legal name, address, tax id classified `sensitive` and masked like ADR-0128, optional link to `profile_identity`).
- **subscription** and **subscription_period** (one row per period with the price version and tax snapshot used; the link to `awcms_tenant_subscriptions` is a reference only for the operator-sells-to-tenant case).
- **invoice** and **invoice_line** (state `draft -> open -> paid | void`; finalisation allocates the number and freezes lines; `paid` is derived from settled allocations, never set by a handler; `uncollectible` deliberately absent in v1) and **credit_note** (compensation, references an invoice, own number).
- **usage_event** (append-only metering with a source idempotency key; aggregated into a line at period close).

`payments`:

- **merchant_account** (tenant, provider, environment `sandbox|live`, secret references, capability flags: hosted checkout, status inquiry, refund, recurring; capabilities default **off** and are enabled per account after validation).
- **payable** (opaque reference supplied by the consumer: kind, id, amount, currency; unique per tenant by consumer key).
- **payment_attempt** (payable, account, provider order reference, amount, currency, requested expiry, provider-reported expiry; states per section 7; provider references stored, never payer instruments).
- **provider_event_inbox** (tenant, account, provider, a hash of the exact raw body, provider event/request id, verification result, receive time; unique on the dedupe key; body kept only as long as reconciliation needs it, redacted, retention by descriptor).
- **payment_outbox** (create-checkout, status-inquiry, refund calls: claim lease, attempt count, outcome kind).
- **settlement** (what the provider says it settled, separate from payment state) and **refund** (request, approval reference, outcome).
- **reconciliation_item** (unresolved attempt, late payment, duplicate payment, amount mismatch, orphan event; owner and resolution; append-only history).
- **allocation** (payment to invoice, append-only; the only thing that can make an invoice `paid`).

### 5. PCI scope and sensitive data

Hosted checkout only. AWCMS **never receives, stores or logs a PAN, CVV, expiry, card token, bank credential or wallet PIN**. The customer enters instrument data on the provider's page. A payload that unexpectedly contains such a field is rejected and the field is dropped before storage; logs and audit rows carry the provider reference and masked identifiers only. Provider payloads never enter AI context or logs. Merchant secrets are references plus encrypted ciphertext; a missing key ring fails closed with no plaintext fallback. The expected PCI DSS posture (SAQ A class for a fully redirected or iframe-free hosted flow) is an **assumption to confirm with the acquirer and the owner's compliance advice**, not a claim made here. UU PDP applies to payer name, e-mail and phone: they are data subjects' data, classified, retained by descriptor and covered by the DSAR registry.

### 6. Webhook trust: authenticate, then bind, then canonicalise

For each provider the **native verifier is separate code** (no shared "generic HMAC"):

1. Off means 404. Two rate-limit buckets before any database work. Capped raw body read as bytes.
2. Resolve tenant and merchant account from the opaque path token (hash compared in constant time), never from the payload.
3. Verify the provider's native signature over the exact raw body; every refusal is one uniform 401, counted in a denial bucket. A timestamp window is applied where the provider supplies a timestamp (the window is our own design value; neither provider's tolerance is documented, see unknowns).
4. Only now parse and **bind**: the merchant/client identity in the payload must equal the account, the provider order reference must resolve to an attempt of that tenant, amount and currency must equal the attempt's, and the environment must match. Any mismatch becomes a `reconciliation_item`, not a state change.
5. **Durable dedupe** in the same transaction under an advisory lock on (tenant, account, dedupe key) so concurrent identical deliveries produce one effect; a repeat answers 2xx with no second effect.
6. A canonical `payments` event is emitted from the inbox row, forward-only, and invoice allocation takes a row lock on the invoice and checks the **remaining** amount (concurrency-safe: two payments for one invoice cannot both mark it paid).
7. Reply 2xx quickly; slow work happens after commit.

Redirect, return URLs and client-side callbacks only trigger a **status inquiry** through the outbox; they never mark anything paid.

### 7. Separate states

Four independent state columns, each with its own database-enforced transitions: **billing** (invoice: `draft/open/paid/void`), **payment attempt** (`created -> pending -> paid_authoritative | expired | cancelled | failed_confirmed`, plus `unknown`), **settlement** (`not_settled -> settled -> refunded/partially_refunded`), and **entitlement** (owned by `identity_access`, deny-only). A provider says an attempt is paid; settlement is a later, separate fact; the invoice becomes paid only through an allocation. Service state moves **up** only on a confirmed allocation and **down** only by the existing dated ladder. **No automatic destructive suspension**: unpaid never deletes data and never cancels without a human.

### 8. Failure, uncertainty and reconciliation

- Provider calls are classified with `classifyProviderCall` and routed with `decideRouting` (kind `financial`). `accepted` and `unknown` are **never retried against another provider automatically**, and for a financial operation not retried at all until reconciliation or an authorised human settles it. There is **no cross-provider failover**.
- An unresolved attempt (`pending` or `unknown`) **blocks a replacement attempt** for the same payable unless the provider authoritatively reports expiry or cancellation, or an approved resolution closes it.
- A status-inquiry job (outbox-driven, with the provider's documented wait before inquiry) and a periodic reconciliation sweep compare attempts, inbox rows and provider answers. A **late payment** (after expiry or after the invoice is paid or void) and a **duplicate payment** create a `reconciliation_item`; they **never grant twice** and never auto-refund. Resolution (apply to another invoice, refund, write off) is a permissioned, audited, approval-gated action.
- Sweeps filter in SQL only the rows they will process and order so every row is eventually reached; one tenant's or one account's failure does not stop the others.
- The outage runbook (`docs/awcms/provider-outage-runbook.md`) gets a billing section in the implementation slice that adds the first adapter.

### 9. Money and snapshots

IDR is the v1 currency, `amount_minor` is `bigint`, currency is explicit on every row, and an exponent is stored so a currency with decimals is not silently wrong. Provider limits are applied as checks before calling (the DOKU documentation states IDR without decimals and a 12-digit cap on `order.amount`). Prices and tax are **versioned snapshots** stored on the period and the invoice line; a later price or rule change never alters an issued invoice. Rounding mode comes from the `tax` snapshot, not from billing.

### 10. Provider adapters and what is verified

The port exposes: create hosted checkout, inquire status, verify and parse a notification, and capability-gated refund and recurring. Everything else is adapter-internal.

**DOKU Checkout Non-SNAP** (read from the official pages on 2026-12-09):

- Create: `POST /checkout/v1/payment` (sandbox host `api-sandbox.doku.com`, production `api.doku.com`) with headers `Client-Id`, `Request-Id` (unique, max 128 characters), `Request-Timestamp` (ISO 8601 UTC) and `Signature`; body fields include `order.amount` (IDR, no decimals, max 12), `order.invoice_number` (max 64, max 30 when credit card is active) and optional `payment.payment_due_date` in minutes (default 60). The success response carries `response.payment.url` and `expired_date` (`yyyyMMddHHmmss`, UTC+7).
- Signature (Non-SNAP, request header form): a Digest is the base64 of the SHA-256 of the JSON body (POST only); the string to sign is the lines `Client-Id`, `Request-Id`, `Request-Timestamp`, `Request-Target` (the endpoint path) and `Digest`, each as `Name:value`, joined by a newline with none at the end; the signature is HMAC-SHA256, base64, under the Back Office secret key, sent as `HMACSHA256=<value>`. For a notification the same recipe applies with `Request-Target` equal to the path of **our** notification URL.
- Status: `GET /orders/v1/status/{order.invoice_number or Request-Id}`, no Digest, call at least 60 seconds after payment. `transaction.status` values documented: `PENDING`, `SUCCESS` (final), `FAILED` (not final), `EXPIRED` (final), `REFUNDED` (final), `TIMEOUT`, `REDIRECT`, plus card-specific `PARTIAL_REFUNDED` and `VOIDED`.
- Notification: duplicates are possible, so processing must be idempotent; acknowledge with 2xx; for Checkout, `FAILED` is to be ignored; parse non-strictly.

**Duitku POP.** The two Duitku documentation pages named in the issue **could not be read** from this environment (HTTP 403 to automated fetch on both language variants and on the API reference). **Nothing about Duitku endpoints, fields, formulas or statuses is asserted here.** The issue states that POP uses HMAC-SHA256 "V2" per current documentation; that is recorded as **the issue's claim, unverified by this ADR**. The Duitku adapter slice is blocked until a human or a fetch that can read the pages confirms the items under "Unverified provider claims".

### 11. Rollout, slices, tests, audit

Split into atomic tickets only **after** gate 9 (issue scope): schema and permissions (per module); billing state; payments core (attempts, inbox, outbox, reconciliation); DOKU adapter; Duitku adapter; admin and portal screens; sandbox E2E; deployment handoff. Each is its own PR and migration range assigned by the orchestrator. `awcms-security-auditor` reviews the payments core and each adapter. Irisan 2 of this issue is the design pack (PRD, ERD and data dictionary with classification and retention, RBAC/ABAC/RLS matrix, state machines, proposed OpenAPI/AsyncAPI, threat model and DPIA, UX, test matrix, runbook).

Mutation tests, each of which must go red when its control is broken: accept a signature over a re-serialised body instead of the raw bytes; resolve the tenant from the payload; accept an amount, currency, order or environment mismatch as a state change; drop the dedupe lock (two concurrent identical deliveries both apply); mark an invoice paid from a redirect; let two payments both allocate to one invoice; allow a replacement attempt while one is `unknown`; fail over to another provider on `accepted`; let a late or duplicate payment grant twice; let an entitlement grant; log or store a card field, a signature or a secret; edit a finalised invoice or a settled payment; let a refund proceed without its approval. Role-bound tests log in as the real worker role, not a superuser.

## Rejected options

- **A. One billing module that also owns the gateways.** Couples catalog and invoices to provider code, and a second payable kind (booking, commerce) would have to import billing. Kept as the fallback if the owner prefers fewer modules (Owner decision 1).
- **B. A general accounting ledger inside billing.** The family has no chart of accounts and `awcms-mini`/`awcms-micro` are archives; a second ledger is exactly what the issue forbids. Billing keeps facts and posts later through a port.
- **C. An integration hub or generic gateway abstraction shared across domains.** ADR-0169 rejected a hub; the provider boundary stays in domain-owned ports and outboxes.
- **D. Trusting the redirect or a client callback for success.** Forgeable; only a verified notification or a status inquiry decides.
- **E. Automatic failover to the other provider on timeout or accepted.** Double charge; the outcome contract forbids it.
- **F. An entitlement that grants access when paid.** ADR-0084: entitlement refuses, never grants.
- **G. Storing card data or running a direct card-capture form.** Puts AWCMS in the heaviest PCI scope for no benefit.
- **H. A Node.js or npm-hosted provider SDK or sidecar.** Violates Bun-only ([ADR-0002](0002-bun-only-runtime.md), AGENTS.md). Both providers are plain HTTPS plus HMAC and SHA-256, which Bun provides natively (`node:crypto` compatibility is already used in `channel-webhook-token.ts`); each adapter is a small module of `fetch`, canonical signing and parsing. If a provider requires something Bun cannot do, that is an exception for the maintainer to approve in writing and record before any code, not a default.
- **I. Float or `numeric` money.** Rounding drift and silent loss; integer minor units only.
- **J. A shared "generic HMAC verifier".** Hides provider differences (string layout, base64 vs hex, digest, path binding); each provider keeps its own verifier and its own test vectors.

## Consequences

- Positive: one place for payment truth, reusable by later domains; no second authorization path; provider outages and unknowns are handled by a taxonomy that already exists; invoices are immutable and reproducible; the secret and webhook patterns are proven in this repo.
- Cost: two modules and about eight tables per module, a new outbox, two verifiers, a reconciliation workflow with human actions, approval wiring, descriptors and DSAR entries, and screens.
- Negative: no ledger or numbering service to lean on, so the first slices carry a module-local counter and a facts-only sub-ledger; Duitku cannot start until its documentation is confirmed; live behaviour cannot be proven with mocks.

## Risks

- **Provider documentation drift or an unreadable page** (Duitku today). Mitigation: unverified list below, vector tests from provider-published examples, adapter blocked until confirmed.
- **Replay and clock skew.** Mitigation: dedupe key plus our own timestamp window; tolerance is an unknown to confirm.
- **Concurrent allocation and duplicate delivery.** Mitigation: advisory lock on the dedupe key, row lock on the invoice, and mutation tests.
- **Reconciliation backlog becoming the real product.** Mitigation: bounded lists, ageing metrics reuse the outage runbook, an explicit owner per item.
- **Scope creep into accounting, e-Faktur or Coretax.** Mitigation: out of scope here; a posting port is the only seam.
- **Operator confusion between platform plans and tenant sales** (Owner decision 2).

## Unverified provider claims (must be confirmed before the adapter slice)

Not verified, because the page could not be read or does not state it:

1. **Duitku (all of it):** endpoint paths per environment, the request signature formula and whether "HMAC-SHA256 V2" applies to the create call, the callback, or both; the callback field list and its signature formula; the status-check endpoint and status codes; payment expiry control; refund and recurring availability and their prerequisites.
2. **DOKU, not stated on the pages read:** notification **retry policy**; notification **source IP list** (the page says not stated); tolerance for `Request-Timestamp` skew; whether the JSON body must be hashed byte-for-byte as sent (the page does not say how it is serialised); the character encoding of the digested body; the **refund API** and its signature (only refund statuses appear in the status page); recurring/tokenised debit; whether `override_notification_url` may carry a path token per account (the design depends on it; fall back to one notification URL per merchant account configured in the Back Office if not); rate limits.
3. **DOKU, ambiguity:** the status table lists `FAILED` as not final while `PARTIAL_REFUNDED` and `VOIDED` appear in examples but not in the mapping table; the mapping to our states is a design choice to confirm with the provider.
4. **PCI scope:** the SAQ class and any acquirer obligations (assumption).
5. **Per-channel limits** (amount ceilings, supported methods) and sandbox parity with production.

## Owner decisions (open)

1. **Module split.** (a) **(Recommended)** `payments` plus `billing`, joined by a neutral port. Consequence: another module and port, but payments is reusable and billing stays provider-free. (b) One `billing` module including gateways. Consequence: fewer artefacts, but the next payable kind must import billing. (c) Defer billing, build only `payments`. Consequence: no catalog or invoices yet; fastest path to a verified adapter.
2. **Who is the seller, and how does a payment move a subscription.** (a) **(Recommended)** Seller is always a tenant (the platform tenant sells plans to tenants); `billing` only **asks** `identity_access` through a port to move `awcms_tenant_subscriptions` up after a confirmed allocation, and never writes it. (b) Billing writes the subscription table directly. Consequence: simpler, but a second writer breaks ADR-0084's single-writer rule. (c) Platform plan billing is out of scope for v1; tenant-to-customer only.
3. **Invoice numbering.** (a) **(Recommended)** Module-local counter behind `InvoiceNumberAllocator`, replaced when ADR-0017 is implemented. (b) Implement `document_infrastructure` numbering first. Consequence: right home, but a new module before any billing slice. (c) Non-gapless unique identifiers only. Consequence: simplest, and it may not satisfy local invoicing expectations; this needs the owner's accounting advice.
4. **Provider order and first adapter.** (a) **(Recommended)** DOKU first (documentation readable and consistent), Duitku after its documentation is confirmed. (b) Duitku first, after a human confirms the pages. (c) Both in parallel behind the same port. Consequence: faster, but Duitku work starts on unverified facts.
5. **Merchant accounts storage.** (a) **(Recommended)** a dedicated `merchant_account` table in `payments`, reusing the encryption ring and the secret-reference pattern. (b) Model them as `channel_accounts` of a new payment kind. Consequence: reuses more, but couples messaging channel semantics (ADR-0148) to money.
6. **Refunds and manual payments in v1.** (a) **(Recommended)** Refunds and manual payments are in the schema but off, behind a per-account capability flag and approval. (b) Out of v1 entirely. (c) On by default once the provider adapter passes sandbox. Consequence: fastest, and the riskiest.
7. **Gate 9 and Accepted.** Accepting this ADR does not approve building; gate 9 and live merchant approval remain separate owner actions.

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](05-threat-model.id.md)

# 05. Threat model — billing and payments (first slice)

Flow step 3 (and the second pass at gate 9). It complements, and does not
replace, [`../20_threat_model_security_architecture.md`](../20_threat_model_security_architecture.md)
and the control map [`../standar-performa-dan-keamanan.md`](../standar-performa-dan-keamanan.md).
It answers "who is the attacker"; [file 06](06-dpia-draft.md) answers "whose data
is in here". Index: [README](README.md). A security review by
`awcms-security-auditor` of the payments core and of each adapter is required
before merge (ADR-0190 section 11); this document is its input, not its result.

**Its legal statements are the project's reading of the law, not legal advice:** [`legal-basis-and-retention.md`](../legal-basis-and-retention.md).

## 1. Assets

| Asset                                           | Why it matters                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| Merchant credentials (DOKU Client ID, Secret)   | Forge signed requests, read or create orders in the tenant's name. |
| Payment truth (attempt, allocation, invoice)    | Fraud: free service, double credit, wrong ledger.                  |
| Webhook token and pay-link token                | Entry points that bypass the session.                              |
| Payer and customer personal data, tax id        | UU PDP; sensitive; identity theft.                                 |
| Invoice number sequence and finalised documents | Evidence; gaps or edits are audit findings.                        |
| Availability of the receiver and the dispatcher | A blocked receiver delays truth; a flooded one costs money.        |

## 2. Trust boundaries

1. Internet to webhook route and pay-link routes (**unauthenticated**).
2. Browser to admin API (session, CSRF, ABAC).
3. AWCMS to DOKU (outbound, fixed hosts, HTTPS).
4. DOKU's hosted page to the payer's browser (outside our control; we never see
   instrument data).
5. Tenant to tenant (RLS FORCE).
6. Application role to worker role (dispatcher, sweeper; minimum grants).
7. `billing` to `payments` through the neutral port only; `billing` to
   `identity_access` through a port only.

Out of scope: compromise of DOKU itself, of the host, or of the database
superuser (covered by the repo-wide model).

## 3. Threats, controls and the proof

`T` IDs are referenced by tests and tickets. "Red test" is the mutation or
negative test that must fail when the control is removed (section 4 lists them
once).

| ID   | Threat (STRIDE)                                                                                                                       | Control                                                                                                                                                                                                                                                                                                                          | Red test |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| T-01 | **Forged webhook** (spoofing): attacker posts "SUCCESS" for someone's invoice.                                                        | Native DOKU signature over the exact raw bytes with the account secret, constant-time compare, uniform 401; token resolves tenant and account.                                                                                                                                                                                   | M1, M2   |
| T-02 | **Signature over re-serialised body** (tampering): parser normalises JSON and the verifier signs something the attacker did not send. | Verify over the raw bytes read once; parse only after.                                                                                                                                                                                                                                                                           | M1       |
| T-03 | **Replay** of a genuine notification (repudiation, tampering).                                                                        | Durable dedupe key under an advisory lock; our own `Request-Timestamp` window (value is ours, OQ-D3); a repeat answers 2xx with no second effect. A replay of a `SUCCESS` can therefore change nothing.                                                                                                                          | M4       |
| T-04 | **Amount tampering** at checkout: payer or client changes the amount.                                                                 | Amount comes from the frozen invoice server side only, never from the request; the attempt stores it; the notification amount must equal it.                                                                                                                                                                                     | M3       |
| T-05 | **Amount or currency mismatch** in a genuine, signed notification.                                                                    | Binding step: mismatch becomes a reconciliation item, **no state change**.                                                                                                                                                                                                                                                       | M3       |
| T-06 | **Tenant confusion**: payload names another tenant or merchant.                                                                       | Tenant from the opaque path token only; client id in payload must equal the account's; environment must match; composite tenant FKs and RLS FORCE as the last wall.                                                                                                                                                              | M2, R1   |
| T-07 | **Redirect trusted as success** (spoofing): attacker opens the return URL.                                                            | Return only triggers an inquiry; success text only after an authenticated fact.                                                                                                                                                                                                                                                  | M5       |
| T-08 | **Double payment grants twice** (concurrency): two notifications or a late one.                                                       | Allocation under a payable row lock with a remaining-amount check; late and duplicate go to reconciliation; never auto-refund.                                                                                                                                                                                                   | M6, M9   |
| T-09 | **Replacement attempt while one is unknown** (double charge).                                                                         | Unresolved attempt blocks a replacement unless authoritative expiry or cancellation or an approved resolution.                                                                                                                                                                                                                   | M7       |
| T-10 | **Cross-provider failover on `accepted` or `unknown`** (double charge).                                                               | `decideRouting` with kind `financial`; failover default off; only one provider exists in this slice.                                                                                                                                                                                                                             | M8       |
| T-11 | **SSRF**: attacker steers our server to an internal or arbitrary host.                                                                | Outbound hosts come from a fixed in-code map keyed by environment; no tenant-, payer- or provider-supplied host or URL is fetched; redirects not followed; return and notification URLs are **stored values validated against the tenant's verified domains**, never fetched by us. Payload fields that look like URLs are data. | N1       |
| T-12 | **Open redirect / return URL abuse** on the pay page.                                                                                 | Return URL is built server side from the tenant's verified domain and the attempt id; no `next` parameter.                                                                                                                                                                                                                       | N2       |
| T-13 | **Secret disclosure** via logs, errors, audit rows, AI context, backups.                                                              | Credentials encrypted with the shared ring, AAD = tenant, row, purpose; write-only API; the field-encryption key ring missing means **fail closed**; `redaction.ts` keys extended in the same slice; provider error text never returned or logged; no secret in the path (token is a lookup value, hashed at rest).              | M10      |
| T-14 | **Secret reuse across sandbox and live** or across tenants.                                                                           | Separate merchant accounts per environment; unique constraint; live requires the owner flag; webhook tokens are per account.                                                                                                                                                                                                     | N3       |
| T-15 | **Card or wallet data reaches us** (PCI scope creep).                                                                                 | Hosted checkout only; a payload field matching a PAN-like key is dropped before storage and counted; schema has no such column.                                                                                                                                                                                                  | M10      |
| T-16 | **Pay-link enumeration or theft.**                                                                                                    | 256-bit random token, hash at rest, expiry, revocation, uniform 404, per-address rate limit, token never logged (configure the proxy not to log the path); a link grants only "view minimal invoice" and "start attempt".                                                                                                        | N4       |
| T-17 | **Webhook flood / DoS.**                                                                                                              | Off means 404; two buckets before any database work; capped body; the per-address bucket counts unverified requests only.                                                                                                                                                                                                        | N5       |
| T-18 | **Entitlement as grant** (elevation).                                                                                                 | Entitlement is deny-only (`access:entitlement:deny-only:check`); billing asks `identity_access` through a port to move a subscription up and never writes the table.                                                                                                                                                             | M11      |
| T-19 | **Edit of finalised invoice or settled payment** (tampering, repudiation).                                                            | Frozen by trigger; correction is a new credit note or a reversal row; audit.                                                                                                                                                                                                                                                     | M12      |
| T-20 | **Insider abuse**: one person creates, voids and resolves.                                                                            | Separation of duties registry entry; reconcile resolve and tax-id reveal require a reason and are audited at `warning`; refund and manual payment are OFF and approval-gated.                                                                                                                                                    | M13      |
| T-21 | **CSRF** on admin mutations.                                                                                                          | Existing admin CSRF protection; `Idempotency-Key` required; same-origin session cookies.                                                                                                                                                                                                                                         | R2       |
| T-22 | **Mass assignment** (client sets state, number, tenant, `paid`).                                                                      | Closed request schemas (`additionalProperties: false`); server derives state, number and tenant.                                                                                                                                                                                                                                 | R3       |
| T-23 | **Log or audit injection and PII in telemetry.**                                                                                      | Structured logging with redaction; masked identifiers only; no raw body; no tax id in any row but its encrypted column.                                                                                                                                                                                                          | M10      |
| T-24 | **Replay of our own create call** after a timeout (double order).                                                                     | `Request-Id` is the attempt's idempotency identity; outcome `unknown` is reconciled, not retried blindly; unresolved attempt blocks a replacement.                                                                                                                                                                               | M7       |
| T-25 | **Clock skew** makes valid notifications rejected or replays accepted.                                                                | Window is wide enough to be a replay speed bump, not the dedupe (dedupe is the control); database clock where a rule depends on time; an out-of-window valid signature is logged for the operator, not silently dropped.                                                                                                         | N6       |
| T-26 | **Provider outage / delayed notification** leaves invoices stuck.                                                                     | Status-inquiry sweep with the 60 second minimum wait; unresolved items visible in the reconciliation queue; outage runbook gets a billing section.                                                                                                                                                                               | N7       |
| T-27 | **Worker role over-privilege.**                                                                                                       | Minimum column grants; role-bound tests; the dispatcher cannot read other tenants without setting context from a claimed row.                                                                                                                                                                                                    | R1       |

## 4. Mutation and negative tests (each must go red when its control is broken)

From ADR-0190 section 11, numbered here so tickets can cite them.

| ID  | Mutation (break the control, the test must fail)                                  |
| --- | --------------------------------------------------------------------------------- |
| M1  | Accept a signature computed over a re-serialised body instead of the raw bytes.   |
| M2  | Resolve the tenant or account from the payload instead of the path token.         |
| M3  | Accept an amount, currency, order or environment mismatch as a state change.      |
| M4  | Drop the dedupe lock: two concurrent identical deliveries both apply.             |
| M5  | Mark an invoice paid from a redirect or client callback.                          |
| M6  | Let two payments both allocate to one invoice.                                    |
| M7  | Allow a replacement attempt while one is `unknown` or `pending`.                  |
| M8  | Fail over to another provider on `accepted` or `unknown`.                         |
| M9  | Let a late or duplicate payment grant twice.                                      |
| M10 | Log or store a card field, a signature or a secret; return provider error text.   |
| M11 | Let an entitlement grant.                                                         |
| M12 | Edit a finalised invoice or a settled payment.                                    |
| M13 | Let a refund or manual payment proceed without its approval or with the flag off. |

Negative and role-bound tests (not mutations): **N1** an outbound request to a
non-allowlisted host is impossible by construction; **N2** the pay page accepts
no redirect parameter; **N3** a live account cannot be created without the owner
flag, and a sandbox token never resolves a live account; **N4** unknown, expired
and revoked tokens return the same response in comparable time; **N5** the
per-address bucket answers 429 before any query runs; **N6** an out-of-window
valid signature is refused and logged without the secret; **N7** a stuck
`pending` is picked up by the sweep. **R1** cross-tenant isolation as the real
worker role; **R2** a mutation without CSRF protection is refused; **R3** an
unknown body field is refused.

Signature tests use **vectors derived from DOKU's published procedure** with a
synthetic Client-Id and secret, computed independently in the test, never a real
credential. Whether DOKU publishes worked examples to pin against is not
verified; if none, the test vector is generated from the documented recipe and
the sandbox round (a human step) confirms it.

## 5. Secrets and configuration

- Secrets: merchant credentials only in `awcms_payments_merchant_accounts`
  ciphertext; the env holds the key ring and flags, never a merchant secret.
  Proposed flags: `PAYMENTS_ENABLED`, `BILLING_ENABLED` (off by default; they
  would be added to the env reference and `config:env:coverage:check` in the
  implementation PR, not now).
- Resolution of a secret happens only inside the dispatcher or verifier call and
  the plaintext lives for that call; it is never cached across requests.
- Rotation: write a new credential, keep the old one valid until the DOKU Back
  Office is changed (a human step), then retire it; both are audited.
- Whether to extend `SecretStorePort` or add a sibling store: OQ-P3.
- Do not log `/api/v1/payments/webhooks/` or `/api/v1/billing/pay/` paths at the
  reverse proxy (tokens are in the path), as the WhatsApp runbook already says
  for its webhook.

## 6. Residual risks (accepted only by a named person)

- DOKU's retry policy, source IPs and timestamp tolerance are unknown (OQ-D1 to
  OQ-D3); the design does not rely on them but the sweep interval is a guess
  until OQ-D1 is answered.
- The pay link is a bearer token: anyone holding it can start an attempt for
  that invoice (not read more, not mark anything paid). Accepted only if UX
  validation confirms it (OQ-P1).
- PCI scope class is an assumption (OQ-L3): only the acquirer can confirm it.
- That no money passes through the operator is a design rule that the owner still confirms
  (OQ-BP1).
- A tenant admin with `payments.accounts.manage` can point their account at
  their own merchant; that is intended (the merchant is the tenant's) and the
  money flows to them, not to the operator.
- Live behaviour cannot be proven by mocks; the sandbox E2E and the live
  approval are human steps.

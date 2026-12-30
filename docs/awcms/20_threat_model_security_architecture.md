🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](20_threat_model_security_architecture.id.md)

# Part 20 — Threat Model and Security Architecture

> **Design-era snapshot (written before the first module existed; the repo now
> holds 21 modules).** The status of the **live and verified** controls lives in
> [`standar-performa-dan-keamanan.md`](standar-performa-dan-keamanan.md) —
> read that document for the current state; this document remains useful as the
> threat model and the reasoning behind the design.

> **Document status — IMPORTANT.** The `awcms` repo is only at the re-foundation
> stage ([ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md)) —
> **not a single ERP module has been implemented**, there is no
> SQL migration, there is no endpoint. The source document (awcms-mini) describes
> controls that are **actually implemented and verified live** in that
> base (compliance audit 2026-07-06, with concrete
> file/function/query path references). This document **adapts the same mechanisms and
> architecture patterns** as a **target design/plan** for
> awcms — every "✅ satisfied" claim in the source document is downgraded
> here to **"planned, to be re-verified"** once the relevant module
> is actually built. The file/function paths mentioned are the
> **planned locations** following the base's pattern, not code that already exists.
> Sections in the source document that are purely CMS-specific (e.g. the web visitor
> analytics epic) are **removed** because they are not relevant to the
> ERP scope; in their place, this document **adds** ERP-specific
> threat surfaces (financial data integrity, payroll PII, double-posting/
> double-payment, and forged external integration webhooks) — see
> §ERP-specific threats below.

This document summarises the **threat model** and the **security architecture** of AWCMS as an ERP base. The vulnerability reporting policy is in [`SECURITY.md`](../../SECURITY.md); the underlying decisions are in [`docs/adr/`](../adr/README.md).

## Protected assets

| Asset                            | Example                                                              | Sensitivity          |
| -------------------------------- | -------------------------------------------------------------------- | -------------------- |
| Authentication credentials       | password hash, session token, JWT secret                             | Critical             |
| Sensitive identifiers            | NPWP, NIK, email, phone number (hash + mask)                         | High                 |
| Payroll data & employee PII      | salary, wage components, civil registry data, employee bank accounts | Critical             |
| Financial data                   | journals, general ledger, account balances, bank reconciliation      | Critical (integrity) |
| Cross-tenant data                | every tenant-scoped row                                              | High                 |
| External integration credentials | payment gateway/marketplace/Coretax/logistics API keys               | Critical             |
| Audit trail & security events    | audit log, decision log, posting/approval trail                      | High (integrity)     |
| Provider/infra secrets           | object storage keys, sync HMAC, DB URL, webhook secret               | Critical             |
| Contracts & standards            | OpenAPI/AsyncAPI, migrations                                         | Medium (integrity)   |

## Trust boundaries

```mermaid
flowchart TB
  subgraph Untrusted["Untrusted"]
    C[Client / browser]
    EXT[External provider - payment/marketplace/tax/logistics]
    NODE[Other sync node]
  end
  subgraph Edge["Trust boundary: edge"]
    MW[Auth - Tenant - ABAC - Idempotency - Audit - Webhook verify]
  end
  subgraph Trusted["Trusted (server)"]
    SVC[Service + Repository]
    DB[(PostgreSQL + RLS)]
    SEC[(Secrets - environment)]
  end
  C -->|HTTPS + token| MW
  EXT -->|Webhook signed/HMAC| MW
  NODE -->|HMAC signed| MW
  MW --> SVC --> DB
  SVC -. outbox worker .-> EXT
  SVC --> SEC
```

Principle: **all input from the untrusted zone is validated and not trusted**; the tenant/identity values come from the auth middleware, not from raw public headers. For ERP this explicitly includes **webhook payloads from payment gateways/marketplaces/Coretax/logistics** — those payloads are untrusted input until their signature/HMAC is verified, exactly like a request from a browser.

## Threat model (STRIDE, condensed)

| Threat                     | Example                                                    | Planned mitigation                                                                                      |
| -------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | Impersonating a user/tenant/node/provider                  | Validated auth token; sync HMAC + anti-replay; webhook signature verify; tenant context from middleware |
| **Tampering**              | Changing data/retroactive corrections, ledger manipulation | Immutability of posted data (journals/financial transactions); append-only audit; RLS `FORCE`           |
| **Repudiation**            | Denying an action (e.g. PO/payment approval)               | High-risk audit + decision log with correlation ID                                                      |
| **Information disclosure** | Cross-tenant / payroll data / financial data leak          | Layered RLS + `tenant_id` filter; PII & salary data masking/redaction; errors without stack traces      |
| **Denial of service**      | Saturating the DB/pool, flooding with fake webhooks        | Work-class pool + backpressure → `503 DATABASE_BUSY`; statement timeout; inbound webhook rate limit     |
| **Elevation of privilege** | Escalating access rights, approval without SoD             | ABAC default-deny, deny overrides allow; non-superuser DB role; self-approval & SoD rejected            |

## Layered security controls

```mermaid
flowchart LR
  Req[Request] --> Auth[Auth]
  Auth --> Tenant[Tenant context + RLS SET LOCAL]
  Tenant --> ABAC[ABAC default deny + SoD]
  ABAC --> Valid[Input validation]
  Valid --> Idem{High-risk financial mutation?}
  Idem -- Yes --> Key[Idempotency-Key required]
  Idem -- No --> Svc[Service + Transaction]
  Key --> Svc
  Svc --> Audit[Audit high-risk]
  Audit --> Mask[Mask sensitive - safe DTO]
  Mask --> Res[Response helper]
```

1. **Transport & session** — HTTPS in production, `HttpOnly`/`Secure`/`SameSite` cookies, session TTL, login lockout.
2. **Authorization** — RBAC + ABAC default-deny + segregation of duties (SoD) for financial flows, plus RLS.
3. **Data integrity** — transactions, idempotency (mandatory for journal posting/payment/PO), immutability, soft delete.
4. **Confidentiality** — hash+mask identifiers & payroll data, log/audit redaction, secrets only from the environment.
5. **Availability** — pooling/backpressure, offline-first outbox, per-provider circuit breaker for external integrations.
6. **Supply chain** — Bun-only, Dependabot, OpenGrep SAST + gitleaks (`keamanan.yml`, ADR-0173), locked lockfile.
7. **External integration integrity** — signature/HMAC verification on every inbound webhook, idempotency on every callback that can trigger a financial effect (see §ERP-specific threats).

## Secret handling

- Secrets only from the **environment**; `.env` is ignored, `.env.example` holds placeholders only.
- External integration credentials (payment gateway, marketplace, Coretax, logistics) follow the same pattern: only from the environment/a tenant-scoped secret store, never hardcoded and never returned raw in a response DTO.
- Boot validates the configuration (fail-fast); a flag that is active without credentials → start fails.
- Redaction is mandatory for sensitive keys (including integration API keys, payroll data) before anything enters the log/audit.
- CI rejects committed `.env` files and non-Bun tooling.

## Sensitive data & privacy

- Sensitive identifiers (NPWP/NIK/email/phone) are stored as `value_hash` (lookup/dedup) + `masked_value` (display); raw values are not stored raw beyond an explicit operational need.
- Payroll data (salary, wage components, employee bank accounts) is treated as the highest sensitivity class alongside credentials: access is restricted to the `hr_payroll`/`payroll_admin` roles, masking on cross-role reports is mandatory, and auditing read access to individual payroll data is being considered as an additional control (not just auditing mutations).
- Data classification & retention will be documented in `04_erd_data_dictionary.md` (not written yet) once the ERP data schema is designed.
- Soft-deleted data is still tenant-scoped, is still subject to RLS, and is still covered by retention/legal hold — including archived financial and payroll data.

## Repository security automation

| Control                                                             | Location (planned)                                                                     |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Secret scanning + push protection                                   | GitHub (repo settings)                                                                 |
| Dependabot alerts + updates                                         | `.github/dependabot.yml`                                                               |
| SAST (OpenGrep) + secret scan of each change (gitleaks)             | `.github/workflows/keamanan.yml`                                                       |
| Lint + docs-check + typecheck + unit test + Bun-only/no-`.env` gate | `.github/workflows/ci.yml`                                                             |
| The usual data files refused in Git (limits: `SECURITY.md`)         | `bun run data-files:check` in the `check` chain; the commits of a PR in `keamanan.yml` |
| Private vulnerability reporting                                     | `SECURITY.md`                                                                          |

## Limitations (what is not covered yet)

The controls in this document are a **design, not an implementation status** — not a single module had been built in awcms when this document was written. Every control must be re-verified concretely (automated tests + live verification, the same pattern as `security-readiness.ts` in the awcms-mini base) when the relevant module is built. What stays out of scope for this base by design (the responsibility of the deployment layer/derived application): WAF, rate limiting at the edge/proxy, centralised secret management (vault), host hardening, real TLS certificate provisioning, and centralised monitoring/SIEM.

## OWASP / ASVS / ISO 27001 compliance matrix — target, not yet verified

The matrix structure below follows the awcms-mini base compliance audit pattern (mapping project controls onto industry standard frameworks for external audit readiness). **Unlike the source document, the "Evidence" column here holds planned mechanisms, not existing file/function paths** — because there is no code yet. Status legend: 🎯 planned (no code to verify yet) · ⚠ known gap that will need closing · ➖ outside the scope of this generic base.

### OWASP Top 10 (2021)

_Columns:_ # — Category — Status — Planned mitigation

- **A01**
  - Category: Broken Access Control
  - Status: 🎯
  - Planned mitigation: ABAC default-deny + deny-overrides + SoD for financial flows (doc 17); RLS `ENABLE`+`FORCE` on every tenant-scoped table; non-superuser/non-BYPASSRLS DB app role; every tenant-scoped query goes through an equivalent `withTenant()` helper.
- **A02**
  - Category: Cryptographic Failures
  - Status: 🎯
  - Planned mitigation: argon2id passwords; opaque session tokens (hash-only at rest); sensitive identifiers & payroll data as `value_hash`+`masked_value`; `HttpOnly`+`SameSite`+`Secure` cookies.
- **A03**
  - Category: Injection
  - Status: 🎯
  - Planned mitigation: Every query goes through a parameterised tagged template; no SQL string concatenation; HTML output escaped automatically by Astro.
- **A04**
  - Category: Insecure Design
  - Status: 🎯
  - Planned mitigation: This threat model itself (STRIDE); immutability of posted data (journals/financial transactions); idempotency on high-risk mutations; self-approval & SoD workflow rejected; fail-closed default tenant context.
- **A05**
  - Category: Security Misconfiguration
  - Status: 🎯
  - Planned mitigation: Secrets only from `process.env`; CI rejects a committed `.env`; errors without stack traces; security response headers (CSP/HSTS/X-Frame-Options/etc.) planned from the start, not patched on afterwards the way the gap finding in the base was.
- **A06**
  - Category: Vulnerable/Outdated Components
  - Status: 🎯
  - Planned mitigation: Bun-only, minimal dependencies; Dependabot + static analysis (CodeQL until ADR-0173, OpenGrep since) active from the start.
- **A07**
  - Category: Identification & Auth Failures
  - Status: 🎯
  - Planned mitigation: **Per-principal** lockout — one counter per human, across every tenant ([ADR-0086](../adr/0086-the-lockout-counter-is-global.md), closing #430) — + source+tenant rate limit from the start (not patched in after an incident like in the base); anti-enumeration on login/forgot-password; session TTL + explicit revoke on logout.
- **A08**
  - Category: Software & Data Integrity Failures
  - Status: 🎯
  - Planned mitigation: Sync/upload object checksums; append-only audit; migration checksum in the runner; OpenGrep SAST (ADR-0173).
- **A09**
  - Category: Logging & Monitoring Failures
  - Status: 🎯
  - Planned mitigation: High-risk audit + decision log (append-only is enforced at privilege level for the audit trail, the decision log, the access-policy and business-scope event histories and the domain-event outbox: `sql/408`, `sql/409`) + correlation ID; mandatory redaction (including payroll/financial data) before log/audit.
- **A10**
  - Category: SSRF
  - Status: 🎯
  - Planned mitigation: External provider URLs (payment gateway/marketplace/Coretax/logistics) always come from validated tenant/env configuration; per-provider circuit breaker; the tenant-configured URL case (e.g. OIDC issuer, custom webhook endpoint) is treated as an explicitly documented accepted risk, not silently assumed safe — following decision #603 in the base.

### OWASP ASVS (relevant L1/L2)

| Area                            | Status | Planned mitigation                                                                                                                                                                                                     |
| ------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V2 Auth                         | 🎯     | Modern hashing (argon2id), lockout + rate limit, a new session token on every login, logout revokes the session (deletes the DB row).                                                                                  |
| V3 Session                      | 🎯     | `HttpOnly`+`SameSite`+`Secure` cookies (prod); server-side opaque token; session TTL.                                                                                                                                  |
| V4 Access Control               | 🎯     | Default deny, checked per request; RLS defense-in-depth; IDOR prevented via a consistent tenant-context helper; SoD for financial flows (ERP-specific, see doc 17).                                                    |
| V5 Validation/Encoding          | 🎯     | Input validation on every endpoint; automatic Astro output encoding; CSRF via the built-in `checkOrigin`.                                                                                                              |
| V7 Error/Logging                | 🎯     | Errors without internal detail; logs without sensitive data (redaction mandatory).                                                                                                                                     |
| V9 Communications               | 🎯/➖  | TLS in production (deploy template, certificate provisioning is the operator's responsibility); HMAC for machine-to-machine sync and inbound webhooks.                                                                 |
| V12 Files                       | 🎯     | Checksum verified before upload; the path/object never comes from untrusted input.                                                                                                                                     |
| V14 HTTP Security Configuration | 🎯     | CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS — planned from the first module built, scheduled into the CI/readiness gate, not patched reactively after an incident. |

### ISO/IEC 27001:2022 Annex A (code-relevant)

| Control                           | Status | Planned mitigation                                                                                                                                                                                                  |
| --------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A.5.15 Access control             | 🎯     | ABAC default-deny + RLS FORCE + financial SoD.                                                                                                                                                                      |
| A.5.17 Authentication information | 🎯     | argon2id password hash; hash-only session token.                                                                                                                                                                    |
| A.8.2 Privileged access rights    | 🎯     | Separate DB roles (app/worker/setup/migration), least-privilege, none of them superuser.                                                                                                                            |
| A.8.5 Secure authentication       | 🎯     | Lockout + rate limit + modern hashing + CSRF checkOrigin.                                                                                                                                                           |
| A.8.12 Data leakage prevention    | 🎯     | Masking/redaction of sensitive identifiers & payroll data.                                                                                                                                                          |
| A.8.15 Logging                    | 🎯     | Append-only audit trail and ledgers (runtime role holds SELECT + INSERT only, `sql/408`, `sql/409`; retention DELETE only as `awcms_worker`) + decision log + correlation ID; explicit retention + scheduled purge. |
| A.8.16 Monitoring                 | ⚠      | Structured logs are planned; centralised aggregation/alerting (SIEM) is the responsibility of the derived operational/deployment layer.                                                                             |
| A.8.24 Cryptography               | 🎯     | Argon2id (passwords), SHA-256 (tokens, checksums, CSP hashes), HMAC (sync & webhooks).                                                                                                                              |
| A.8.28 Secure coding              | 🎯     | The coding standard guardrail (not written yet, doc 10) will enforce tagged-template queries, standard response helpers, ABAC/RLS/audit/idempotency per endpoint; OpenGrep SAST (ADR-0173).                         |
| A.8.31 Separation of environments | 🎯     | `APP_ENV` gates sensitive behaviour; separate app vs migration DB roles.                                                                                                                                            |

The matrix above **will be re-audited factually** (with concrete file/function path evidence, exactly like the source document) every time a group of modules is finished — not claimed satisfied up front.

## ERP-specific threats

This section is **new** compared with the source document — awcms-mini is CMS/POS-oriented and does not cover the following finance-heavy threat surface. The ERP scope (finance/accounting, inventory, procurement, manufacturing, payroll, plus payment gateway/marketplace/tax/logistics integrations) introduces a class of risk with higher and more direct consequences (real financial loss, tax compliance, employee PII leakage) than a generic CMS threat model.

### Financial data integrity (ledger manipulation)

| Risk                                                  | Planned mitigation                                                                                                                                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Journals/transactions changed retroactively           | A **posted** journal entry is append-only/immutable; corrections happen only through a reversing entry recorded as a new transaction, never an `UPDATE`/`DELETE` on a posted row.                           |
| Account balances manipulated through direct DB access | RLS `FORCE` + a non-superuser DB role prevent bypassing the application; a checksum/hash chain over posting batches is being considered as an additional control (tamper detection) for the general ledger. |
| Approval matrix bypassed for high-value posting       | ABAC policy #6 (doc 17: approval threshold) + SoD (policy #5) — the journal creator must not also be the approver; approvals above the value threshold require an explicit approval role.                   |
| Financial audit trail forged/deleted                  | Append-only audit with a correlation ID; every financial posting/approval/reversal falls into the high-risk category that must be recorded in the decision log.                                             |

### Double-posting and double-payment

| Risk                                                                        | Planned mitigation                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A client retry triggers a duplicate journal posting/payment                 | An `Idempotency-Key` is mandatory for every high-risk financial mutation (journal posting, payment, cash receipt/disbursement) — the same pattern the base requires for any high-risk mutation, with the coverage explicitly widened in ERP to every financial endpoint. |
| A payment gateway webhook callback is re-delivered (at-least-once delivery) | Idempotency on the webhook consumer side (dedup by `provider_event_id`, not just a client-side `Idempotency-Key`) — the payment status is updated idempotently rather than adding a financial effect every time the callback is received again.                          |
| Race condition between two concurrent PO/payment approval requests          | Row-level lock (`SELECT ... FOR UPDATE`) or compare-and-swap on the financial state transition, following the MFA/TOTP regression fix pattern in the awcms-mini base (a separate SELECT-then-UPDATE under READ COMMITTED proved race-prone).                             |

### Payroll & PII leakage/misuse

| Risk                                                                   | Planned mitigation                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Salary/employee bank account data leaks across roles                   | ABAC policy #8 (doc 17: tax/PII masking) — only the `payroll_admin`/`hr_payroll` roles see full salary data; other roles see a masked/aggregate version.                                                 |
| Payroll export without approval                                        | ABAC policy #10 (doc 17: export approval) extended to payroll export, not only Coretax.                                                                                                                  |
| Bulk read access to individual payroll data is abused (insider threat) | Under consideration: auditing read access (not only mutations) to individual payroll data, given that its sensitivity is on a par with authentication credentials.                                       |
| Payroll data written to the log/audit without redaction                | Mandatory redaction (sensitive payroll keys added to the generic redaction key list: salary, `bank_account`, NIK, etc.) before it enters the log/audit — extending the base's generic redaction pattern. |

### Forged integration/webhooks from external providers

| Risk                                                                                                                             | Planned mitigation                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A payment gateway/marketplace/Coretax/logistics webhook is spoofed                                                               | Every inbound webhook must have its signature/HMAC verified according to the provider's scheme **before** the payload is trusted or triggers any financial effect — ABAC policy #12 (doc 17: webhook integrity) enforces default-deny for a webhook without a valid signature.    |
| A webhook is replayed to trigger a repeated financial effect                                                                     | Dedup by `provider_event_id`/provider nonce, plus idempotency on the consumer side (see §Double-posting).                                                                                                                                                                         |
| An external provider outage/slowdown locks up other business transactions                                                        | Provider calls always happen outside the DB transaction; a per-provider circuit breaker (payment gateway, marketplace, Coretax, logistics each independent) — one provider's outage must not lock up an unrelated business process.                                               |
| Integration credentials (payment/marketplace/Coretax API keys) leak                                                              | Credentials only from the environment/a tenant-scoped secret store; never returned raw in a response DTO; redaction mandatory in the log.                                                                                                                                         |
| SSRF via a tenant-configured callback/webhook URL                                                                                | A tenant-configured custom callback/webhook URL is treated as a documented accepted-risk case (following the OIDC issuer_url decision pattern in the base) — not silently assumed safe; hostname validation/allow-listing is recommended where the integration scheme permits it. |
| A marketplace/tax/logistics provider returns data that drives the wrong financial state (e.g. an incorrect order/payment status) | State transition validation on the application side (e.g. a payment status must not move backwards from `paid` to `pending` without an explicit path); a scheduled reconciliation job to detect drift between local state and provider state.                                     |

### OMES worker enrollment/poll/result/heartbeat ingestion (ahliweb/omes#199, ADR-0122)

`POST /api/v1/omes/worker/{enroll,poll,result,heartbeat}` (`src/modules/omes-control/`) are the only routes in this codebase that are **session-UNauthenticated by design** and still reach a tenant-scoped database transaction: the caller is an OMES host pull worker (ADR-0027's outbound-pull architecture — no public privileged listener on the host, no browser-to-host trust), not an AWCMS user.

_Columns:_ Risk — Mitigation

- **A stranger polls/submits results/heartbeats for a tenant/server/worker they do not control:** Every request past enrollment is authenticated by an Ed25519 signature over the canonical string of the worker's **stored `signature_scheme`** (ADR-0177: `omes-worker-legacy` in `X-Omes-Worker-Signature` binding method/path/tenant/server/worker/timestamp/nonce/body-hash; `omes-worker-sig-v1/v2` in `X-OMES-Signature`, the producer's `OMES-WORKER-SIG-V1` form with `X-OMES-Worker-Id` equal to the body `worker_id`, or v2 with explicit tenant/server/worker lines; the scheme is never taken from the request, and the body hash covers the received bytes), verified against the enrolled worker's stored public key (`domain/worker-identity.ts`, `application/worker-envelope-guard.ts`'s `verifyWorkerEnvelope`, the single chokepoint all three non-enroll routes call before any other side-effecting work). A failure of ANY kind — wrong tenant, unknown worker, revoked identity, bad signature — answers the identical neutral `re-enroll_required`/`rejected` response; none is distinguished in the reply.
- **Replay of a captured, otherwise-valid signed request:** A persisted, atomic nonce store (`awcms_omes_worker_nonces`, unique `(tenant_id, worker_id, nonce)`, consumed via `INSERT ... ON CONFLICT DO NOTHING RETURNING id` — never a read-then-write) plus a bounded timestamp window (5 minutes, both directions) rejects a captured envelope replayed later or presented with a future timestamp.
- **A challenge is redeemed twice (two workers race the same enrollment challenge):** Redemption is a genuine DB-level compare-and-set — `SELECT ... FOR UPDATE` then an `UPDATE` of the same locked row in the same transaction (`application/worker-enrollment-exchange.ts`), so a concurrent second redemption blocks on the row lock and observes `status <> 'pending'` once unblocked. Exercised by a real concurrent-request integration test asserting on the resulting row count, not on the HTTP status alone.
- **A stolen/observed enrollment challenge is redeemed by someone who does not hold the matching private key:** Enrollment additionally requires a signature under the presented public key (`X-Omes-Enrollment-Signature`) — proof of possession — over the raw challenge for `omes-worker-legacy` or over the context-binding `OMES-WORKER-ENROLL-V1` string (challenge, tenant, server, key) for `omes-worker-sig-v1/v2`; checked after the challenge lookup (the proof shape depends on the row's scheme) and before any write.
- **A worker's self-reported job outcome is presented as independently confirmed success:** Every `awcms_omes_worker_results` row is stamped `source = 'worker_reported'` / `reconciled = false`; nothing in this issue's scope flips `reconciled` to `true`. A 2xx from `/worker/result` is an acknowledgement of receipt, never a verdict.
- **A retried/duplicated result submission double-applies a job-state transition:** Idempotent by `(tenant_id, server_id, idempotency_key)` via the same atomic `INSERT ... ON CONFLICT DO NOTHING RETURNING id` pattern as the nonce store; the job-state update only ever fires for the winning insert. Exercised by a real concurrent-request test asserting exactly one result row and one job-state transition.
- **A missing/suppressed heartbeat is read as "server is healthy":** Staleness is a pure function of `now` computed on every READ from `last_heartbeat_at`'s age (`domain/staleness.ts`) — never a stored flag this endpoint could forget to clear. A `decommissioned` server's heartbeat is acknowledged and recorded but never flips its status back to `online`.
- **Cross-tenant reference via the nonce/results tables:** Composite FK `(tenant_id, worker_id)` on the nonces table / `(tenant_id, server_id, idempotency_key)` on the results table (RI checks run past RLS — GHSA-r7cx-c4jh-cvvw), not a plain single-column FK, plus RLS `FORCE` on both new tables.
- **Unbounded/abusive request volume against an unauthenticated surface:** Bounded request bodies (`readCappedText`, the same streaming size cap `readJsonBody` uses), plus TWO rate-limit layers on every one of the four routes: per-(tenant, worker) as claimed in the body (bounds abuse of one real identity, but is reset by an attacker who simply varies the claimed identity per request — an honestly-documented limitation, not a silent gap) and per-source-IP (`resolveClientIp`, the actual aggregate-volume bound, coarser to tolerate a NAT/shared host running several worker processes).

Status: the OMES pull worker now signs with `OMES-WORKER-SIG-V1`, verified here as `omes-worker-sig-v1`. Its enrollment wire shape still differs from the vendored contract, so end-to-end enrollment of a producer-built worker awaits the contract re-sync (module README, Open decisions). This module does not relax verification for any stub.

### Domain-event outbox retention (Issue #1694)

`awcms_domain_events` is deleted by one job (`domain-events:events:purge`) running as `awcms_worker`, the only role with DELETE on it (`sql/993`; `awcms_app` keeps SELECT and INSERT). The floor sits in the database, not only in the job: a RESTRICTIVE policy and a `BEFORE DELETE` trigger each refuse a row younger than 120 days or one that a delivery row still names. `security:readiness` pins the grant, the policy and the trigger, and the integration tests prove each of the two alone with the age boundary (100 days refused, 121 days allowed).

Residual facts, recorded rather than hidden:

- **The floor relies on delivery rows existing; it does not encode "no dead letter and no replay".** `awcms_worker` already holds UPDATE and DELETE on `awcms_domain_event_deliveries` (`sql/022`, `sql/097`), because the dispatcher and the delivery purge need them. A leaked worker credential can therefore delete delivery rows, `dead_letter` ones included, and then delete an event older than the 120-day floor. This stays inside what the worker role is already trusted with and is not a new escalation; narrowing the deliveries grant is a separate decision and is not made here.
- **A sync node re-activated after its events were purged needs a full resync.** An event of a replicable type (`SYNC_REPLICABLE_EVENT_TYPES`, empty today) is kept only while an _active_ node has not pulled it; marking a node `inactive` releases them, and they are purged on the next run.
- **No cap on how long a stalled active node can pin events** while that list is empty. A cap must be decided before any event type is added to it.

### Files strangers send over WhatsApp (Issue #2359, ADR-0133 and ADR-0150 addenda of 27 December 2026)

`whatsapp:media:fetch` downloads a file a stranger sent and holds the key ring of every tenant's sender credentials while it does. Off by default, and nothing is fetched unless a module asks for it.

- **The token goes to another host (SSRF):** the file host is one constant, compared as a whole name before the token is attached (`isMetaFileAddress`); https only, no redirect, pinned DNS, nothing configurable.
- **A tenant fetches another tenant's file:** the number is read under RLS, its own token is used, and Meta answers only for a file sent to that number.
- **A hostile file attacks the job:** it is not opened. It is hashed, compared with the hash the webhook announced, and twelve bytes are read to name its type. At most 16 MB, one file at a time, under a time limit.
- **A file or a person shows up in a log:** codes and our own ids only; no address, token, Meta id, file name or error text of the receiver. A test looks for each of them in every log line and every table.
- **A flood of requests:** 1,000 waiting files per tenant, one request per file, five attempts.
- **Kept too long:** no file is kept here. The request loses the file's id and hash when it ends, is deleted after eight days, and an erasure cancels it.

Residual facts: the module that receives a file runs inside this job, so a module that declares a receiver needs a security review; nothing here scans for malware; and a file already handed over is the module's to erase.

### Role grants and privilege escalation (ADR-0191)

A person who may hand out roles must not be able to hand out more than they hold, and nobody decides their own access. Two rules, in `identity_access`: the **granter bound** (`application/granter-bounds.ts`) and the **self-grant refusals** (`SELF_ASSIGN_DENIED`). The bound sits behind `IDENTITY_ACCESS_GRANTER_BOUND_MODE` (`off` / `report` / `enforce`, default `report`); the self-grant refusals are not behind it.

_Columns:_ Risk: Mitigation

- **Elevation of privilege: a holder of `access_control.assign` hands out a role broader than their own holdings (to a person, a group, or a custom role):**
  - The permission keys the target confers must be a subset of the granter's tenant-wide holdings in force now (direct or through a group); a holding confined to one business scope does not count (ADR-0080). A granter holding the `owner` system role is bounded by what a role of the tenant may hold. Otherwise 409 `ROLE_NOT_WITHIN_HOLDINGS`, with no permission key in the response or the audit row (only a count).
  - Paths covered: assign role to a person, assign role to a group, add another person to a group that holds roles, add a permission to a custom role, create an invitation that names roles, resend an invitation (bounded by the resender; ADR-0191 Amendment 2), create a delegated grant, approve a registration request, and restore a soft-deleted role (the restorer must hold every permission of the role; ADR-0191 Amendment 1).
- **Elevation of privilege: a granter gives a colleague a business scope, or a role at a scope, that the granter does not hold (ADR-0191 Amendment 4, issue #2176):**
  - Key rule: the role's keys must be within the granter's tenant-wide keys plus those of their scoped grants at the assigned scope or an ancestor of it. The role on a scope assignment confers no key today (ADR-0080), so this rule removes no existing access.
  - Scope rule: a granter confined to some scopes gives away only a scope they hold or one under it, otherwise 409 `SCOPE_NOT_WITHIN_HOLDINGS`; an unconfined granter and a tenant-wide `owner` are free. This is the rule that limits access today. The audit row carries the scope type, never the scope id.
  - Only a resolved scope and its resolved ancestors are used; an unresolved scope is refused before the check. Both rules sit behind the same switch, so in `report` and `off` the gap stays open.
  - Residual: two confined people can assign their scopes to each other (both rows are in the audit trail). The check is point-in-time and does not compare the end date with that of the granter's own assignment.
  - Revocation (ADR-0191 Amendment 5): somebody who is confined does not end a person's last live confinement, their own or another's, otherwise 409 `LAST_SCOPE_ASSIGNMENT`; an unconfined person and a tenant-wide `owner` are free, as in the scope rule. The last one is the one that ends last: another one counts only when it ends no earlier, so a confined administrator cannot replace a permanent confinement with a dated one; an owner or an unconfined person does. The live confinements are locked first and compared after that, on the clock of the database. Same switch, so in `report` and `off` nobody is refused. Expiry is not a revocation: the end date is set when the assignment is made.
  - Residual: the revocation rule compares end dates and does not compare scopes: another confinement at any scope counts when it ends no earlier.
- **Elevation of privilege: an actor grants themselves access, directly or through a group:** A role is never assigned to the acting tenant user, owner included; a role is never assigned to a group the actor belongs to (local or directory-managed); the actor cannot add themselves to a group that holds a live role grant. All three are 409 `SELF_ASSIGN_DENIED`, refused before any write and outside the switch; each writes one committed audit event `grant_self_assign_refused` (severity `warning`; attributes `rule: self_assign`, `path` and the role id when a role is granted; never a permission key; PR #2178). The group and membership checks take a row lock on the group first, so they cannot pass in parallel.
- **Elevation of privilege: a new grant path lands without the bound:** The static gate `bun run access:granter-bounds:check` (in `bun run check`) fails when a source file that writes a grant table or calls a grant function neither calls `assertRolesWithinGranterBounds` nor is a named exception with a reason. `tests/granter-bounds-writers-gate.test.ts` pins each bounded function by name, because the gate is file-granular.
- **Rollout risk: switching to `enforce` breaks assigners who hold less than they hand out:** In `report` the check runs and writes the audit event `grant_bound_would_refuse` (severity `warning`; `grant_bound_refused` in `enforce`) without refusing. The impact report `bun run identity-access:granter-bounds:report -- --tenant <uuid>` is read-only and lists, per tenant, the assigners whose recent grants would be refused plus the still-pending invitations (expired ones counted separately, because resend revives them) and unredeemed delegated grants that exceed their creator's holdings, and ends with a VERDICT line. Active business-scope assignments over their granter's current holdings are listed for information and do not change the verdict. An unrecognized non-empty switch value fails closed to `enforce`.

Named exceptions (kept visible in the gate):

- **Bootstrap.** `bootstrapPlatformTenant` and `createTenantWithOwner` seed the first `owner` of a tenant with no acting tenant user.
- **Redemption paths (owner decision B, 2026-12-17).** Invitation acceptance and delegated-access redemption apply a role chosen and bounded earlier; they are not re-checked when redeemed. An artifact created before `enforce` is therefore listed by the impact report, to be revoked and reissued before the switch.
- **Business-scope expiry job.** It ends assignments whose end date has passed and has no acting administrator. The assignment itself is bounded where it is created; ADR-0030 also refuses a self-granted one.

Residual risks, recorded and not claimed away:

- **Point-in-time check.** The bound is evaluated when the grant is made. A later reduction of the granter's own access does not cascade to grants already made, and a pending artifact is not re-checked at redemption.
- **ABAC conditions are not compared.** The bound is the RBAC key set; allow and deny policies are conditions, and the ABAC decision at the moment of use is unchanged. A role grant can also change `subject.roles` and SoD facts, which is why the subset test never replaces the self-grant refusal.
- **`report` is the default.** Until the owner promotes the switch to `enforce` (an open owner decision), a grant above the granter's holdings is audited but accepted.
- **The `assignable` flag does not reflect `SELF_ASSIGN_DENIED`.** The flag on `GET /api/v1/roles` is advisory, computed from the bound alone; a role marked assignable can still be refused because the target is the actor or a group the actor belongs to.

### Business-scope hierarchy (Issue #180)

A generic organisational authorization scope layer (ADR-0030). The generic `(scope_type, scope_id)` reference is resolved through a `BusinessScopeHierarchyPort` supplied by the derived application; the base ships a no-op resolver.

_Columns:_ Risk — Mitigation

- ****Privilege expansion** — an actor raises their own access coverage by assigning themselves a higher scope:** Self-grant (grantor == subject) is rejected in the application layer. Descendant/ancestor coverage comes only from the server-side resolved hierarchy, never the client's `scopeId`. Assignment is high-risk (audit `warning`/`critical`), requires the default-deny `business_scope_assignments.create`/`.revoke` permission. A cross-tenant subject/role is rejected by the composite FK `(tenant_id, …)` + RLS FORCE.
- ****Stale cache / stale hierarchy** — a scope is deleted/moved but an old assignment still permits the action:** There is no long-lived authz cache: scope facts are resolved fresh on every decision (`resolveBusinessScopeFacts` + effective dating evaluated against `now`). `resolved: false` (the scope no longer resolves) → descendant/ancestor coverage disappears, and exact-match high-risk actions are rejected (fail-closed). Revocation/expiry takes effect immediately without waiting for a job.
- ****Hierarchy cycle / depth-bomb** — a cyclic or very deep graph hangs the resolver or blows up the cost:** The port contract requires every adapter to be bounded (node/depth limit) + cycle-safe (visited set); the dummy fixture resolver proves it (cycle/depth tests). `resolved: false` from an adapter is never treated as "no restriction".
- ****Scope spoofing** — the client sends a fake `scopeId` as an authorization fact:** A `scopeId` from the request is **never** trusted as an authorization fact: it is validated server-side through the capability port (tenant-scoped) at create time; coverage in `evaluateAccess` only compares the required scope against already-resolved subject facts. An unknown scope type/unresolved → default-deny.

### Segregation of duties (Issue #181)

A generic SoD boundary layer (ADR-0031) — conflict detection + exception/override, on top of the #180 business-scope hierarchy. Generic rules are code-only from the derived application (the base does not hardcode domain rules); enforcement happens at two points (assignment-time + action-time fail-closed).

_Columns:_ Risk — Mitigation

- ****Privilege accumulation** — one subject accumulates both sides of a conflict over time/roles until they own the cycle:** The conflict facts merge TWO sources (business-scope assignments + ordinary RBAC grants), so it is not blind to a role that holds both sides. Rejected with `sod_conflict` at assignment time AND `SOD_CONFLICT` (403) when the high-risk action is executed (fail-closed, deny-overrides-allow). Every deny goes into the append-only decision log + a counter; the high-risk SoD check runs before the decision-log write, so an SoD block is logged as a deny (`matched_policy = 'sod_conflict'`), never as an allow. Assignment-time checks include future-dated assignments whose period overlaps the new one.
- ****Collusion** — the maker & the checker conspire to bypass the separation:** The generic maker/checker rule separates create from approve. Overrides only happen via an exception that: requires a **dedicated** approve permission (≠ create), **must not be self-approved** (approver ≠ requester, re-checked from the DB row), audit `critical`. A rule can forbid exceptions entirely (`allowed: false`) — e.g. over the override mechanism itself (recursion prevented).
- ****Stale exception** — an expired/revoked override is still used to bypass a conflict:** The authoritative gate is `effective_to` vs `now` (status is only a cache): an `approved` exception that is past its validity **or** has been revoked immediately stops applying on the next decision, without waiting for an expiry job. There is no long-lived authz cache; facts are resolved fresh on every decision.
- ****Self-approval** — the requester approves their own exception:** `approveSoDConflictException` rejects when `requested_by == actor` (read from the row, not the body). The CAS `WHERE status='pending'` makes approve/revoke race-safe (concurrency test: exactly one succeeds).
- ****Cross-tenant exception** — a tenant A exception is used to close a conflict in tenant B:** Composite FK `(tenant_id, …)` (RI checks bypass RLS — GHSA-r7cx-c4jh-cvvw) + RLS `FORCE`; lookup queries are tenant-filtered. Proven under the non-superuser `awcms_app` role (tenant B: 0 rows from tenant A).
- ****DoS via expensive evaluation** — a subject with hundreds of permissions/assignments blows up the conflict check (N+1):** Evaluation is bounded: facts are resolved with a fixed number of SELECTs (two), exception lookup is a single batched query, detection is in-memory and indexed. The query count does not grow with the size of the subject (query-count test: small == large). A cheap short-circuit when the requested key is not referenced by any rule.

### Passkeys and WebAuthn (ADR-0168, Issues #1405 and #1608)

This section is the threat model and the permission matrix that ADR-0168 amendment A11 makes a Definition-of-Ready artefact before the first endpoint slice (S3). What exists today: the pure verifier (S1, no I/O), the credential and challenge tables (S2b, `sql/472`) and the database-side prerequisites of #1608 (`sql/550`, `sql/551`). No endpoint, flag or screen exists yet; everything S3 adds ships behind `AUTH_PASSKEY_ENABLED=false`. Controls marked **S3** are obligations of the endpoint slice, not claims about code that exists.

_Columns:_ Threat (STRIDE) — Control

- ****Spoofing** — a look-alike page relays the second factor (the TOTP weakness this feature exists to remove):** The assertion is bound to the origin by the authenticator. The verifier checks an exact-string origin allow-list, `rpIdHash` against the `rp_id` stored per credential, `crossOrigin` and `topOrigin`. The ceremony endpoints are served only on the `APP_URL` host (A5), so a tenant custom domain is never an authentication origin.
- ****Elevation of privilege** — "phish the recovery code, enrol an attacker key, act at once":** A recovery code cannot satisfy a passkey-required gate; its only power is to open a session that may enrol. A new credential carries `gate_eligible_at`, a cool-down evaluated **at the gate**, raised to at least the database clock at INSERT and only ever extended afterwards (`sql/472`, A2/Q6). Once a principal holds any factor, a `register` challenge needs an `aal2` session (checked by the database). **S3:** the first factor goes through `reauthenticateForEnrollment` (A8) — the database admits an `aal1` session for a first factor because it cannot see that application proof.
- ****Elevation of privilege** — enrolling a credential for another principal, or through another tenant's ceremony:** A credential INSERT needs `registration_challenge_id` naming a `register` challenge of the **current tenant context**, consumed within 15 minutes, whose identity belongs to the same principal; the id is unique, so one ceremony yields one credential (`sql/472`, audit M1 of PR #1592). A tenant-scoped challenge cannot be exchanged for a session in another tenant.
- ****Denial of service / tampering** — a principal accumulates credentials, or races parallel registrations past the limit:** At most **10 active** (non-revoked) credentials per principal, enforced by a BEFORE INSERT trigger that first takes `FOR NO KEY UPDATE` on the principal row and only then counts, so concurrent registrations queue and the eleventh always counts ten (`sql/550`, #1608). Proven with 16 concurrent connections that each hold their transaction open until all have inserted. 10 is the database ceiling; S3 configuration may choose lower.
- ****Tampering** — a cloned authenticator, or a rewound counter re-opening a replay window:** `sign_count` never goes down (trigger) and is advanced by an atomic compare-and-set. `clone_suspected_at` applies only when BE = 0 and is never cleared (A7: no admin clear). A revoked row is frozen and stays, so its globally unique `credential_id` can never be attached again, to the same person or another.
- ****Elevation of privilege** — a revoked or clone-suspected credential steps up a **new** session or handoff code:** A gate reads `revoked_at` itself, and as defence in depth the database refuses to INSERT or re-point a session or handoff row naming a revoked or clone-suspected credential (`sql/550`, #1608). The guard fires only when the passkey or identity of a row changes, so revoking a passkey never makes the session it raised un-revocable. **S3/S4:** a handoff consume whose passkey was revoked after issue is refused with `23514` and must be answered as "step up again", not as a fault.
- ****Repudiation / tampering** — a challenge replayed, or purged while its ceremony is still open:** A challenge is single use and otherwise immutable (trigger), TTL-capped at 15 minutes against the database clock at INSERT, stored as a SHA-256 digest only. The retention purge runs as `awcms_worker` under a RESTRICTIVE, worker-only, DELETE-only policy: it may delete a challenge only after it expired **more than one day** ago, so the floor holds in the database and not merely in the purge descriptor (`sql/550`). `security:readiness` pins the policy to its exact canonical expression **and** probes it in a rolled-back transaction. `awcms_app` holds no DELETE.
- ****Information disclosure** — the principal UUID, an e-mail or a login id ends up in every authenticator and credential-manager sync:** The WebAuthn `user.id` is a per-principal `webauthn_user_handle`: 32 random bytes generated by the database at INSERT (any supplied value is overwritten), unique, `octet_length BETWEEN 32 AND 64`, never changed afterwards, and readable by no role but the runtime (`sql/551`, A11). It lives on the principal because every credential of one account must carry the same handle. `user.name` and `displayName` are PII synced to platform vendors and belong in the privacy analysis. **S3:** no `allowCredentials` is returned before authentication.
- ****Information disclosure** — the COSE public key, credential id or challenge digest leaves through an API, a log or a worker:** `public_key` never leaves the store module (projection invariant) and `identity:principal-access:check` guards the table with an empty allow-list until S3 argues its entry. Credential ids appear in audit only as a short digest. The worker holds a column-only `SELECT (id, tenant_id, expires_at)` on challenges — never the digest — and nothing on the credential or principal tables.
- ****Spoofing** — a hostile authenticator claims `BE = 1` to avoid clone quarantine, or reports a favourable AAGUID (`attestation: none`):** With `none`, the flags are not covered by any signature at registration and `fmt` and `attStmt` are never trusted, so `backup_eligible` is a self-declaration and the AAGUID is telemetry that never feeds policy (README L1). A synced credential (BE = 1) with a non-advancing counter is rejected and audited at `high`. **S3:** state this policy in the enrolment copy and the audit event.
- ****Spoofing** — an Ed25519 key of mixed order (a small-order component on top of a large-prime one):** Only pure small-order keys and non-canonical encodings are refused (S1, #1456). A mixed-order key is accepted, which can make more than one signature byte string verify for the same message. The key is chosen by the registrant's own authenticator and bound to that credential alone, so the effect stays inside the registrant's credential. **Rule for S3 and #1407:** signature bytes are never an identifier or a replay key; the challenge digest is.
- ****Denial of service** — expensive verification, key-algorithm probing on the first request, or an exception reported as a user error:** Input is bounded (CBOR depth 4, about 16 KiB, no indefinite length). **Done (#1608):** `warmPasskeyCapabilities()` runs the algorithm probe (a synchronous key generation of 40 to 70 ms) once per process from the web composition root `src/middleware.ts`, when `AUTH_PASSKEY_ENABLED=true`, never lazily inside a ceremony (and logs one error if the runtime cannot verify ES256); an exception that is not a consequence of the client's input is its own reason class `internal`, logged once as `webauthn.verifier.internal_error` (sanitised, no credential, challenge or origin) and counted with every other outcome in `webauthn_verification_total{operation,outcome}`. **S3:** keep `AUTH_PASSKEY_*` rate limits per principal and per source, answer every verify failure uniformly with equal work, and alert on any non-zero `internal` (a defect in our code or data, never hostile input); a spike of `malformed` is input.
- ****Elevation of privilege** — a tenant-scoped administrative reset that silently revokes the credential for every tenant the person belongs to:** Today a reset revokes for everyone and `disabled_by_tenant_id` records who ordered it (fail closed). The reset permission is platform-scoped (A3). Per-tenant overlays are an open decision for S5 and are not claimed here.

#### Permission matrix (ADR-0168 sections 6 to 8, A3, A11)

_Columns:_ Actor — May do — Gate that must hold

- **Anonymous visitor**
  - May do: Start an `authenticate` ceremony only with the MFA challenge of a password verification it completes; no usernameless challenge exists.
  - Gate that must hold: An explicit tenant and a per-source rate bucket; no `allowCredentials` before authentication; uniform errors (**S3**). The schema makes a challenge without a bound identity unrepresentable.
- **Authenticated principal (self)**
  - May do: List, rename and revoke **its own** passkeys; register a further one.
  - Gate that must hold: Principal and identity come from the session, never from the body. Registration and revocation are high-risk: `Idempotency-Key`, audit with redaction, an `aal2` step-up once a factor exists, and the database ceiling of 10 active credentials. The list never contains key material. Permission codes are seeded by the S3 migration.
- **Tenant administrator**
  - May do: Set tenant policy such as `passkey_required` (S5); see that a person has a factor.
  - Gate that must hold: `authorizeInTransaction`, default deny. No endpoint lets a tenant role read, rename or revoke another person's credential, and no tenant role may hold the reset permission below.
- **Platform operator**
  - May do: Reset a principal's passkeys (`identity_access.passkey_admin.reset`).
  - Gate that must hold: Platform-scoped permission (ADR-0053, A3), `requireStepUp`, mandatory reason, mandatory maker/checker, `critical` audit with `crossTenantReach`, the same cool-down for the next enrolment. Not seeded into tenant roles.
- **Runtime role `awcms_app`**
  - May do: Read credentials; INSERT and UPDATE on **named columns** of `awcms_principal_passkeys`; issue and consume challenges; read the handle.
  - Gate that must hold: No DELETE on either table. No UPDATE of the owner, credential id, key, algorithm, `backup_eligible`, `rp_id` or AAGUID. Every value rule is a trigger, because a column grant cannot say "only upward".
- **Worker role `awcms_worker`**
  - May do: Purge expired challenges.
  - Gate that must hold: DELETE only past the one-day floor, column-only `SELECT (id, tenant_id, expires_at)`, nothing on the credential or principal tables.
- **`awcms_setup`, `awcms_principal_ensure`**
  - May do: Nothing on credentials or on the WebAuthn user handle.
  - Gate that must hold: No privilege on `awcms_principal_passkeys`; their principal grants name neither the handle column nor SELECT of it. The same holds for EVERY role other than the runtime, the table owner and superusers, including roles added later: `security:readiness` scans `pg_roles` with `has_column_privilege`.

**Obligations the database controls hand to S3 and S4** (audit of PR #1707):

- A `23514` from the owner guard on a session or handoff INSERT means "the passkey was revoked or quarantined": answer it as "step up again", never as a server fault. This includes a handoff consume whose passkey was revoked after the code was issued.
- The ceiling of 10 counts every credential that is not revoked, so a clone-suspected one keeps its slot until the person revokes it; offer that revocation.
- Lock order is the principal row first, then credential rows: the limit trigger locks the principal, the owner guard locks a credential `FOR SHARE`. A path that locks a credential and then its principal can deadlock with a registration.
- Restoring or importing principals with triggers firing (`pg_restore --data-only` without `--disable-triggers`, `INSERT ... SELECT` into another instance) regenerates every WebAuthn user handle and disables every registered passkey; see [`restore-drill.md`](restore-drill.md).

**Verifier contract obligations for S3 (#1608 items 4, 6, 7; the code is `src/modules/identity-access/domain/webauthn-verifier.ts` and `webauthn-cose.ts`):**

- **The server decides every input that is not the client's answer.** S3 must read `allowCredentialIds` and the whole stored credential (`credentialId`, `publicKeyCose`, `alg`, `signCount`, `backupEligible`, `rpId`) from the database, inside the tenant-scoped transaction, and must never take them from the request, a cookie or a header. The only client-supplied value is the `PublicKeyCredential` JSON itself. The credential is looked up by the `rawId` of the response **and** the owning principal, so a credential of another principal is a plain "not found" and is never fed to `verifyAssertion`. The algorithm always comes from the stored row, never from the response (A6.7), and `allowCredentialIds` is the list the options carried for this ceremony, read back from the server-side challenge record, never rebuilt from the request. The verifier cannot enforce this: it trusts the `expected` and `stored` arguments it is given.
- **`attestation: none` means exactly this.** At registration `fmt` is ignored and `attStmt` is never verified, so the authenticator flags (UP, UV, BE, BS) are **not covered by any signature**: `backup_eligible` is a self-declaration of the authenticator and the AAGUID is telemetry that never feeds policy. There is no attestation trust and no authenticator allow-list. S3 must say so in the enrolment copy (the person is registering a key the service cannot attest) and must write it into the registration audit event (`attestation: none`, `fmt` as reported, AAGUID as an opaque value), so a later review does not mistake the AAGUID for evidence of the device type. A policy that needs an attested authenticator class is a separate ADR, not a switch.
- **Ed25519 cofactor behaviour.** The signature check is the runtime's (Bun's BoringSSL, RFC 8032 style verification; this repository has no curve arithmetic of its own, G1, and no test builds a mixed-order key, so the exact equation is the runtime's documented behaviour, not something proven here). The verifier refuses pure small-order keys (identity and the points of order 2, 4, 8, matched without a sign bit) and non-canonical `y >= p` encodings, which the runtime would otherwise accept. A **mixed-order** key (a prime-order point plus a small-order point) is accepted. Consequence: for such a key more than one signature byte string can verify for the same message, but only the holder of the private scalar can produce any of them, and the key is bound to the registrant's own credential, so no other principal gains anything. Rules for S3, #1407 and the audit: never use signature bytes as an identifier, a deduplication key or a replay key (the challenge digest is the replay key); never treat "two different signatures verified" as evidence of two ceremonies; do not add an own curve-math check for the cofactor (G1 forbids home-made curve arithmetic; the answer would be to drop `-8` from the advertised algorithms through the `algorithms` policy of `RegistrationExpectation`, not to patch the check).
- **`internal` means our defect, never the client.** Anything wrong with the expectation the caller built (digest not 32 bytes, empty or non-string origins, an expected `userHandle` outside 1 to 64 bytes, an RP ID that is not an exact lower-case host) or with the STORED credential in the assertion path (a key that does not parse, an algorithm that disagrees with the key or that the runtime cannot verify) is reported as `internal`, because it is server-side data. `parseCoseKey` turns only the runtime's refusal of the key material (`ERR_CRYPTO_INVALID_JWK`, `ERR_OSSL_*`, measured on Bun 1.4.3) into a key refusal; any other runtime exception propagates and is `internal` too. Registration (client input) keeps `algorithm` and `malformed`.
- **`internal` logs need sampling once S3 is wired.** The verifier logs every `internal` outcome (`webauthn.verifier.internal_error`, with the sanitised error and its cause chain). While nothing calls it that is free. Once an endpoint does, a persistent server-side defect (a corrupt stored key, a misconfigured expectation) would write one error line per attempt, and an attacker who can reach the endpoint could not make it worse than the request rate, but the log volume is the defect's, not the attacker's. S3 must put sampling or a per-process rate limit on that log line (the counter stays exact) before the endpoint ships.
- **Discoverable (usernameless) login is out of contract.** The verifier supports the non-discoverable flow only: the principal is known first, `allowCredentialIds` is the non-empty list the options carried, and an empty list never verifies (`credential` or `internal`). A future discoverable mode has no list to anchor on, so it MUST require `userHandle` and resolve the principal from it; it is an ADR, not a relaxation of this contract.
- **The RP ID is the exact `APP_URL` host (ADR-0168 Q2).** `resolvePasskeyRpConfig(env)` (`domain/passkey-rp-config.ts`) is the one function `config:validate` and S3 both use; there is no RP ID override variable. Extra origins (`AUTH_PASSKEY_EXTRA_ORIGINS`) must be the host or a dot-boundary subdomain of it, exact canonical origin form, https except localhost outside production. Its public-suffix test is a short built-in list kept as defence in depth, not the full Public Suffix List; the exact-host rule is the real defence.
- **Reserved flag bits are ignored, on purpose.** WebAuthn L3 section 6.1 makes the authenticator set RFU1 (bit 1) and RFU2 (bit 5) to zero and defines no Relying Party step that rejects them (sections 7.1 and 7.2); refusing them would break a future authenticator that gives them a meaning, and at `attestation: none` they carry no signature anyway. `tests/webauthn-s3-prerequisites.test.ts` pins this.
- **The `userHandle` rule.** An absent, `null` or empty-string `userHandle` means "no user handle" and is accepted (an authenticator or a client library may serialise "none" as `""`); a non-empty value must be strict base64url and equal the principal's `webauthn_user_handle`. S3 does not need to pre-map the empty string.

## Generic architecture patterns inherited from the base (condensed)

The following patterns from awcms-mini are generic and directly reusable for awcms; the full detail (function/file names, issue numbers) is not reproduced here because it is specific to the awcms-mini implementation, whose structure will not necessarily be identical in awcms — it will be re-documented with concrete evidence when the relevant module is built:

- **DB role separation** (app/worker/setup/migration), each least-privilege according to the code path it actually uses, including global (non-RLS) tables that must be explicitly narrowed from the over-broad `ALTER DEFAULT PRIVILEGES` default.
- **Credential columns are unreadable by worker roles** (Issue #1078, `sql/304`). `awcms_worker` holds no `SELECT` on any credential column (password hash, token/code/PIN/challenge hash, MFA secret, client secret): `awcms_identities` is column-granted to the six columns the jobs read (`id, tenant_id, profile_id, status, login_identifier, created_at`), and the token-bearing tables are narrowed to the columns the retention purge reads. The reason is that RLS trusts `app.current_tenant_id`, so anyone able to run SQL as the worker (a compromised job script, SQL injection in a worker query) could otherwise read every tenant's credentials. `security:readiness` check "Worker roles cannot read credential columns" (`critical`) asks `has_column_privilege` for every column in the central `CREDENTIAL_COLUMNS` list, and also fails on a credential-looking column nobody classified. The two documented exceptions (`awcms_push_subscriptions.auth_secret`, `awcms_omes_repository_progress_config.secret_ref`) are key material or a reference the job cannot work without. The name scan is deliberately wide (`_hash`, ciphertext, encrypted, verifier, OTP, seed, salt, nonce), so every new column of that shape needs a classification, and a second critical check requires every `SECURITY DEFINER` owner role to be NOLOGIN and memberless. The one-time setup role is covered too (Issue #1082, `sql/310`): `awcms_setup` lost its table-level `SELECT` on `awcms_identities` and holds only `SELECT (id, principal_id)` / `UPDATE (principal_id)` there, and no direct privilege on `awcms_principals` (the principal find-or-create is the SECURITY DEFINER `awcms_ensure_principal_id`); the identity link is one-way (trigger plus restrictive policy), which is exactly what `POST /api/v1/setup/initialize` reads and writes. The check (now named "Worker and setup roles cannot read credential columns") covers `awcms_setup` with an explicitly empty exception list, so the worker exceptions do not extend to it, and `SETUP_COLUMN_GRANTS` pins its column grants in both directions. `tests/integration/setup-role-credential-columns.integration.test.ts` runs the real bootstrap as `awcms_setup`. Encrypting `awcms_push_subscriptions.auth_secret` at rest (Issue #1089, `sql/314`) is in its first, backfill-safe phase: a ciphertext column under `PUSH_AUTH_SECRET_ENCRYPTION_KEYS` (AAD tenant + endpoint hash), registration fails closed without the ring, the dispatcher decrypts and reads the legacy plaintext only for a row with no ciphertext, `bun run push:auth-secret:backfill` converts the rest, `security:readiness` reports how many plaintext rows remain, and worker `UPDATE` on the table is narrowed and pinned. The plaintext column and its worker exception go in a later migration once every deployment reports zero; see `docs/awcms/push-notifications.md`.
- **No restricted role can CREATE in the schema or the database, and every tenant isolation policy keeps its canonical shape** (Issue #1279, the audit of #1274). Every SECURITY DEFINER function and trigger guard pins `search_path = public, pg_temp`, so a role holding `CREATE` on schema `public` could plant an object those bodies resolve; and a definer function that reads a tenant table on a dedicated role's behalf is only tenant-confined by that table's isolation policy. Both were silent in the gate: `GRANT CREATE ON SCHEMA public TO awcms_social_dispatch` and `ALTER POLICY awcms_blog_posts_tenant_isolation ... USING (true)` each left the full `security:readiness` run green. Two `critical` checks now cover them. "No restricted role can CREATE in the schema or the database" reads the schema and database ACLs (`PUBLIC` included) and the effective privilege of every non-superuser LOGIN role, every `awcms_*` role, every documented definer owner, every owner of a SECURITY DEFINER function and the connecting role, so a grant through a membership is caught; the allow-list is explicit (the schema/database owner, and roles named in `SECURITY_READINESS_MIGRATOR_ROLES`), and the owner is exempt only while it is not itself a restricted role: `ALTER SCHEMA public OWNER TO awcms_worker` or `ALTER DATABASE ... OWNER TO awcms_app` (which also makes it a member of `pg_database_owner`, the PG15+ owner of `public`) is reported. TEMP is not reported as a privilege because PostgreSQL grants it to `PUBLIC` by default and `pg_temp` is last in every pinned `search_path`; that premise is enforced instead: every SECURITY DEFINER function must carry exactly `search_path=public, pg_temp`. Both checks use the literal schema `public`, never `current_schema()`, and the policy pin fails when it finds zero FORCE-RLS tables. In the probe a listed role that is a superuser or BYPASSRLS is a finding (never silently skipped), each read runs in its own savepoint, and the evidence names the roles actually probed; the cheaper aggregate warning "Behavioural probes of the dedicated DB roles ran" also lists this probe when the connection is not a superuser. Views are covered by a separate check, see below (Issue #1347). "Every FORCE-RLS table keeps its canonical tenant isolation policy" is generic rather than one pin per table: every FORCE-RLS table must have a permissive `*_tenant_isolation` policy FOR ALL TO PUBLIC whose USING (and WITH CHECK, if present) is one of three reviewed fail-closed spellings (`pg_get_expr`, whitespace collapsed, exact match), and every OTHER permissive policy must be one of the reviewed role-scoped exceptions (`REVIEWED_PERMISSIVE_POLICIES` in `scripts/lib/schema-create-and-tenant-policy-readiness.ts`), pinned exactly; a stale exception is reported too. A rolled-back behavioural probe additionally seeds one row per tenant in `awcms_blog_posts` and `awcms_news_media_objects` and proves `awcms_app` and the `awcms_social_source_check` owner see only their own tenant's row (it runs on a superuser connection; elsewhere the exact pin is the guard and the evidence says so). A new permissive role-scoped policy therefore needs an entry in that list in the same change. `tests/security-readiness-schema-create-and-tenant-policy.test.ts` mutates a migrated database (both checks go red, a real least-privilege LOGIN role stays green).

- **Dedicated role of a job that replies** (Issue #2333, `sql/1005`). `awcms_channel_reply` sees only the access token of a connected Facebook Page or Instagram professional account whose `reply` capability is granted and whose grant is live. NOLOGIN, column-only `SELECT`, no write, no function, four RESTRICTIVE policies pinned and probed by `security:readiness`. Residual risk once activated: a compromised job that sets the tenant can read those tokens for every tenant.
- **The web role and channel secrets** (Issue #2352, `sql/1085`, `sql/1086`). The web process reads webhook signing secrets through one function and no other channel secret; key rotation runs as its own role, which may only move a row to another key. Both roles, the function and the guard on the purpose of a secret are pinned and probed by `security:readiness`. Since `sql/1340`, `awcms_app` selects no ciphertext from the table. Residual risk: it keeps reading webhook signing secrets of the tenant it sets, and it can overwrite or erase a credential.
- **Dedicated login of the sender-verify job** (Issue #1479, ADR-0162 O1/K19.1, `sql/460`/`sql/461`). `email:senders:verify` runs as `awcms_email_senders_verify`, listed with the other dedicated-role jobs (`awcms_social_dispatch`, `awcms_telegram_engagement_dispatch`): NOLOGIN until the operator grants LOGIN, column-only grants, RESTRICTIVE policies on the secret view (only the `api_token` of a live Mailketing ESP account) and on its writes (per row and per value, including `checked_at`/`updated_at` = `now()`), a guard trigger on the account transitions, no fallback to `DATABASE_URL`/`WORKER_DATABASE_URL`, and a `security:readiness` pin (exact expressions, no SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB/REPLICATION, no role membership) plus a rolled-back probe as the role. Residual risk: a compromised job can read the Mailketing ESP tokens of every tenant and move live Mailketing accounts and senders between pending, connected and degraded, including `pending -> connected` (the database cannot see the provider's verdict), which can trigger the global external-id claim of ADR-0170.
- **No view or materialized view bypasses RLS on a FORCE-RLS table** (Issue #1347, follow-up of #1279). A view runs as its owner unless it is `security_invoker`, and `FORCE ROW LEVEL SECURITY` does not bind a superuser or BYPASSRLS owner, so such a view over a FORCE-RLS table is read with no RLS by anyone holding SELECT on it; a materialized view has no RLS and no `security_invoker` at all. Every earlier check read `relkind IN ('r', 'p')`, so views were invisible, the runtime grant matrix included. One `critical` check, "No view or materialized view bypasses RLS on a FORCE-RLS table" (`scripts/lib/view-rls-bypass-readiness.ts`), reads every relkind v/m in every non-system schema, follows `pg_depend` transitively through nested views, and fails EVERY relkind-v view that reaches a FORCE-RLS table without `security_invoker = true`, whatever its owner (granted or not: a definer view owned by a non-bypass role such as `awcms_principal_reach` reads through that role's reviewed permissive `USING (true)` policy, e.g. on `awcms_identities`), a materialized view (which cannot be `security_invoker`) owned by a superuser or BYPASSRLS role, and a materialized view over a FORCE-RLS table that any restricted role can SELECT (the owner included: a restricted owner reads its own matview). Grants on views enter a fail-closed matrix, `REVIEWED_VIEW_GRANTS` (every view keyed as `format('%I.%I', nspname, relname)`, always schema-qualified, so `public."rep.v"` and `rep.v` never collide; empty today, the repository defines no view): any privilege that a role that is neither superuser nor BYPASSRLS (whatever its name; other than the view's owner) or `PUBLIC` holds on a view, directly, through role membership (even NOINHERIT), or through a column-level grant, and that is not declared exactly is a finding, a stale entry too. `ALTER DEFAULT PRIVILEGES` (sql/021) gives `awcms_app` DML on every new relation, so a future view needs a `REVOKE` or a reviewed entry in the same change. Known limit: a view that reaches a FORCE-RLS table only through a function body is not visible in `pg_depend`. `tests/security-readiness-view-rls-bypass.test.ts` mutates a migrated database (a superuser-owned view over `awcms_blog_posts` granted to `awcms_app` goes red; the clean schema stays green).
- **Online auth hardening** (rate limit + lockout, MFA/TOTP, SSO/OIDC with mandatory break-glass, a per-provider circuit breaker that does not equate a valid 4xx with a transport failure) — the same applies to awcms if/when a similar online-auth feature is built.
- **Request smuggling/Content-Length defenses** on upload/large-object endpoints.
- **Observability**: structured audit trail, correlation ID, retention + scheduled purge, mounting points for an external log/audit sink (no-op by default) for derived applications.
- **Domain event archive/replay integrity**: checksums on archive artifacts, idempotent UPSERT on rollup/aggregation jobs, prevention of SQL injection through dynamic table/column names (registry-validated allowlist, not from request input).

Every pattern above will be adapted and re-verified concretely (real function/file/test) once the module that needs it is actually built in awcms.

## Additional standards triggered by the dynamic ABAC policy evaluator (Issue #179, epic #177)

Connecting the stored `awcms_abac_policies` policies to the `authorizeInTransaction` chokepoint (default-deny, [ADR-0033](../adr/0033-abac-dynamic-policy-evaluator.md)) widens the authorization surface from "code + role permissions" to "code + role permissions + **policy data an admin can author**". The new threats that are acknowledged, and their controls:

_Columns:_ Threat (STRIDE) — Control

- ****Elevation of Privilege** — an `allow` policy is used to grant a permission the subject lacks:** The precedence model (ADR-0033): the RBAC permission **is still required**; an `allow` policy only **narrows** (constrains) a permission that is already held, it never creates one. Tested in `evaluateAccess`: allow-policy + an empty granted-set → `default_deny`.
- ****Tampering** — code/SQL injection through a policy condition:** The evaluator is a **pure interpreter** over a restricted AST — no `eval`/`new Function`/dynamic import/templated SQL. Attributes come from a closed allow-list (own-property, anti prototype-chain); operators from a fixed set. No policy string is ever executed or interpolated into SQL.
- ****Tampering** — subject attributes are forged through the request body:** `subject.*` is resolved **only** from the authenticated `TenantContext`, never from the body. `resource.*` must be filled in by the endpoint from a verified resource (ownership checked against the real row). `env.*` is server-derived; `env.ipTrusted` defaults to `false` (fail-closed).
- ****Information Disclosure** — cross-tenant policies/decisions:** The evaluator never reads across tenants: policy loading always happens inside `withTenant` (RLS + the non-superuser `awcms_app` role, FORCE RLS), and the cache is **tenant-keyed**. Cross-tenant integration test.
- ****Information Disclosure** — foreign subjects enumerated via simulation:** Simulating a hypothetical subject = the `analyze` capability; simulating a **different existing** tenant user resolves real grants → it **also** requires `identity_access.access_control.read` (AWCMS has no `user_management` module), otherwise → `403`. The probed subject id is recorded in the audit. Integration test.
- ****Information Disclosure** — PII leaking into the decision log / preview:** The decision log only records the policy code + version + a static reason; resource/subject attribute values are never written. Simulation only returns a structural boolean per policy. Integration test ("decision log without PII").
- ****Denial of Service** — pathological conditions (deep nesting / many nodes):** The parser bounds the AST depth (`MAX_DEPTH=32`) and the node count (`MAX_NODES=512`); beyond the limits → invalid. The request body size is bounded.
- ****Bypass** — an invalid/erroring policy silently allows:** Fail-closed in two layers: (1) authoring — only a valid DSL is stored/activated; (2) evaluation — an active but invalid policy, a DSL version that is too new, or any evaluation error → DENY. A **mutation test** proves it: flipping the "unknown → deny" default to "allow" turns the tests red (+17 prototype-key tests).
- ****Bypass** — changing a policy through the flat #171 CRUD with no effect:** The flat `/api/v1/abac/policies` surface (#171) writes the same table and still calls `invalidatePolicyCache` after commit (now a defensive no-op) — it is not a way to bypass the evaluator.
- ****Denial of Service** — a flat #171 `deny` bricks an entire tenant (lockout with no recovery):** **Mitigated (structurally).** The flat surface cannot scope or condition a policy, so a flat `deny` used to be wildcard + always-true = denying EVERY request (including the operator's own `access_control.configure` → no in-band recovery). The `is_dsl_managed` discriminator (`sql/031`, default `false`) means a flat row is **never consumed** by the evaluator (`policy-cache.ts` filters on `is_dsl_managed`); **only** the DSL surface sets it to `true`. The migration is deploy-safe (inert flat rows are not activated). Part B (the DSL validator) rejects an unscoped+unconditional `deny`. Residual: a scoped/conditional `deny` is a deliberate admin capability (self-inflicted DoS), recoverable via another admin. Tested: the "flat deny INERT" integration regression + Part B unit tests (ADR-0033 §3).

### Limitations recorded, not ignored (ABAC evaluator)

- **Per-process cache invalidation.** Deterministic within a single instance; a multi-instance deployment needs a cross-instance signal (LISTEN/NOTIFY or a short TTL) — recorded, not assumed away.
- **`env.ipTrusted` defaults to `false`.** Until a deployment installs a trusted-network resolver, policies that depend on it behave fail-closed.
- **`resource.*` is only correct if the endpoint fills it from the real resource.** An endpoint that echoes client input back without verification weakens the ownership check — this convention is enforced through review + the DSL header, not by a runtime mechanism in the base.
- **Business-scope hierarchy (#180) & SoD (#181)** remain separate child issues; this evaluator does not weaken the existing SoD/business-scope guards.

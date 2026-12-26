🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](standar-performa-dan-keamanan.id.md)

# awcms — Performance and Security Standards

A map between the controls that actually run in this repo and the **international
standards that name them**, together with an honest list of gaps.

This document **adds not a single new rule**. The rules already exist — in
[`AGENTS.md`](../../AGENTS.md), in 87 ADRs, and in the 41 gates of the
`bun run check` chain. What has not existed until today is **one place** that
states which standards are followed, which edition, and which controls are
**not** met.

The difference from [`repo-assessment-2026-08-04.md`](repo-assessment-2026-08-04.md):
that assessment is a **snapshot of a single point in time** and must not be
edited afterwards (edit it, and it stops being a snapshot). This document is
**living** — it is updated every time a control lands or is revoked.

> **Content rule.** The status of every row is **verified against the files**,
> not assumed. A row that cannot be proven is written `not yet measured`, not
> `met`. This repo has a long history of guesses written up as findings and then
> copied into decisions (ADR-0058 §1, ADR-0059, ADR-0060) — and the same history
> applies in the opposite direction.

## 1. The standards that are pinned, with their editions

| Standard                  | Edition used    | Governs                                             | Bound here via                                                                           |
| ------------------------- | --------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| OWASP Top 10              | 2021            | Web application risk categories                     | §3                                                                                       |
| OWASP API Security Top 10 | 2023            | API-specific risks                                  | §4 — this repo **serves** 255 `/api/v1` route files                                      |
| OWASP ASVS                | 4.0.3 (L1/L2)   | Control verification per category                   | §5                                                                                       |
| OWASP Secure Headers      | rolling         | HTTP response headers                               | [`src/lib/security/security-headers.ts`](../../src/lib/security/security-headers.ts)     |
| ISO/IEC 27001             | 2022, Annex A   | Organisational controls that touch code             | §6                                                                                       |
| ISO/IEC 25010             | 2023            | Product quality model (performance, compatibility)  | §8                                                                                       |
| NIST SSDF                 | SP 800-218 v1.1 | Software supply chain practices                     | §7                                                                                       |
| RFC 9111 (+ RFC 5861)     | —               | `Cache-Control`, `stale-while-revalidate` semantics | [`src/lib/edge-cache/response-headers.ts`](../../src/lib/edge-cache/response-headers.ts) |
| Core Web Vitals           | LCP · INP · CLS | User-perceived performance                          | §8                                                                                       |
| WCAG                      | 2.1 AA          | Accessibility of admin & public screens             | [`14_ui_ux_design_system.md`](14_ui_ux_design_system.md)                                 |

### The edition is a FAMILY-level decision, and this repo owns it

`ahliweb/awcms-astro` states explicitly (ADR-0028 §A in that repo) that it
**matches its OWASP edition to this repo and will not get ahead of it**. The
reason is correct and cuts both ways: two family repos mapping themselves onto
two different editions produce two matrices that cannot be added together, and
whoever reads them will read the numbering difference as a control gap.

The consequence that needs stating here, because nowhere else states it: **the
2021/4.0.3 pin above is inherited, not a decision anyone ever took.** It comes
from the `awcms-security-hardening` skill, written when those were the latest
editions. Newer editions already exist out there. Raising it means re-mapping §3
and §5 **and** telling the neighbouring repo — that is ADR work, not a table
edit. Until that ADR is written this pin holds, and it now **reads as a pin**,
not as currency. See gap **C10**.

## 2. Response headers — and one deliberate difference from `awcms-astro`

What [`buildSecurityHeaders`](../../src/lib/security/security-headers.ts)
actually sends, installed by [`src/middleware.ts`](../../src/middleware.ts) onto
**every** response (JSON API, HTML 404, 42 `.astro` pages):

| Header                         | Value here                                                                                                                                                                                                               | Value in `awcms-astro`                              | OWASP Secure Headers                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `Content-Security-Policy`      | `default-src 'self'`; `object-src 'none'`; `base-uri 'none'`; `form-action 'self'` (`'none'` on the script-only auth pages); `frame-ancestors 'none'`; `script-src 'self' <theme hash>` (+ Turnstile origin when active) | same, without the theme hash, plus the media origin | Required                                                                                                           |
| `X-Content-Type-Options`       | `nosniff`                                                                                                                                                                                                                | same                                                | Required                                                                                                           |
| `X-Frame-Options`              | `DENY`                                                                                                                                                                                                                   | same                                                | Required                                                                                                           |
| `Referrer-Policy`              | `strict-origin-when-cross-origin`                                                                                                                                                                                        | same                                                | Required                                                                                                           |
| `Permissions-Policy`           | `geolocation=(), camera=(), microphone=(), payment=()`                                                                                                                                                                   | exactly the same                                    | Required                                                                                                           |
| `Strict-Transport-Security`    | `max-age=31536000; includeSubDomains`, gated on `isProduction`                                                                                                                                                           | `max-age=31536000` **without** `includeSubDomains`  | Required                                                                                                           |
| `Cross-Origin-Opener-Policy`   | `same-origin`, with no production gate                                                                                                                                                                                   | not sent                                            | Recommended — C2 **CLOSED** here; this inverted difference is now a recorded divergence (ADR-0069, C15 **CLOSED**) |
| `Cross-Origin-Resource-Policy` | `same-origin`, with no production gate                                                                                                                                                                                   | not sent — **explicitly rejected** there            | Recommended — C2 **CLOSED** here; the difference is a recorded divergence (ADR-0069, C15 **CLOSED**)               |

**There is no `'unsafe-inline'` anywhere, and that is not an accident.** The only
inline script in this repo (the admin theme-init) is allowed through a **SHA-256
hash** — one exact byte sequence, not a class. `tests/theme-init-script.test.ts`
goes red when the script body and its hash drift apart; without that gate a hash
mismatch fails **silently** (the script is blocked, with no error, no log).

### The `includeSubDomains` difference is a correct divergence — and it is now recorded

`awcms-astro` deliberately does not send `includeSubDomains` (ADR-0029 in that
repo): it is a **template** running on a domain owned by an organisation that
almost certainly has other services on other subdomains, and that directive
forces all of them HTTPS-only for a year in every visitor's browser. This repo is
**one deployment** whose operator knows its subdomains, so `includeSubDomains` is
correct here.

Both are correct, and since [ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md)
the difference is **recorded**: [`awcms-family-compatibility.yaml`](../../awcms-family-compatibility.yaml)
now carries **three** `intentionalDivergences` entries with reason/owner/
`reviewDate` 2027-02-04 (`hsts-include-subdomains`,
`astro-files-not-type-checked`, the OWASP edition). Gap **C9 CLOSED**.

The difference born from closing C2 — this repo now sends COOP/CORP
`same-origin`, `awcms-astro` does not — **has now been recorded on both sides**
(5 August 2026, gap **C15 CLOSED**). CORP is **explicitly rejected** there
("blocking other sites from embedding images from this site — a decision that
does not belong to a TEMPLATE", ADR-0028 in that repo); COOP is not relevant on
its **template** surface, because that template has no session to fence off; a
derived site that switches on `permukaanAdmin` carries its own session and CSRF
there ([ADR-0070](../adr/0070-peran-keluarga-awcms-astro-memikul-publik-dan-admin-user.md)),
and its COOP decision becomes that site's decision too. The neighbouring repo's
table — which for a while wrote the `awcms` column as "not sent" for both — was
corrected there first in PR #40, and
[ADR-0069](../adr/0069-cross-origin-isolation-divergence-with-awcms-astro.md)
binds that difference to a manifest entry with `reviewDate` 2027-02-04, so it
comes back to the table on the same date as the three ADR-0068 divergences.

## 3. OWASP Top 10 (2021) → this repo's surface

_Columns:_ # — Category — State — Evidence (verified, not assumed)

- **A01**
  - Category: Broken Access Control
  - State: **Met**
  - Evidence (verified, not assumed): ABAC default-deny + deny-overrides (ADR-0004); RLS `ENABLE`+`FORCE` (**115 tables `FORCE`** per the generated figure in [`repo-inventory.md`](repo-inventory.md) — a hand grep over the `sql/` history always comes out slightly different, do not hand-write the number; tested as `awcms_app` LOGIN, not superuser); `bun run access:chokepoint:check` — **331 handlers, 6 decide permissions, 2 reasoned exceptions** (`auth/login.ts#POST` pre-authentication; `access/evaluate.ts#POST` self-introspection that calls the very same evaluator — [ADR-0063](../adr/0063-ownership-grants-run-through-the-authorization-chokepoint.md)); `bun run access:permissions:enforcement:check` — **203/203 gated, 0 exceptions** ([ADR-0058](../adr/0058-unenforced-permissions-disposition.md))
- **A02**
  - Category: Cryptographic Failures
  - State: **Met**
  - Evidence (verified, not assumed): argon2id passwords (gated by `security:readiness` as `critical`); opaque session tokens, only the hash is stored; MFA secrets encrypted with a key that has no default; sensitive identifiers as `value_hash` + `masked_value`; HSTS in production; the `Secure` cookie enforced **fail-closed** in production (the `!== "true"` rule + an ABSENT-state test — C1 **CLOSED**)
- **A03**
  - Category: Injection
  - State: **Met**
  - Evidence (verified, not assumed): Every query goes through parametric `Bun.SQL` tagged templates — no SQL concatenation; `tx.unsafe`/`SET LOCAL` only for validated values (`assertUuid`); comments are stored as plain text and escaped at render time (no stored XSS, ADR-0041)
- **A04**
  - Category: Insecure Design
  - State: **Met**
  - Evidence (verified, not assumed): Threat model [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md); fail-closed as the default (zero-UUID tenant GUC); immutability + idempotency; SoD rejects self-approval; an ADR is mandatory for standards changes
- **A05**
  - Category: Security Misconfiguration
  - State: **Met**
  - Evidence (verified, not assumed): `bun run config:validate` + `bun run security:readiness` (`critical` findings block go-live); **eight headers** (seven unconditional + HSTS in production); errors without stack traces; `.env` gitignored + rejected by CI; the production `AUTH_COOKIE_SECURE` rule is now **fail-closed** — C1 **CLOSED**
- **A06**
  - Category: Vulnerable Components
  - State: **Met**
  - Evidence (verified, not assumed): `bun run deps:audit:check` IS IN THE `check` CHAIN as of 8 August 2026 — it blocks `high`/`critical` advisories, its exception list is **empty** — pinned by `tests/dependency-audit-check.test.ts` so a new entry cannot slip in (the last one, `http-cache-semantics` GHSA-ch52-4w7c-c8xp, accepted 3 October 2026 while no patched release existed, was removed when `astro@7.4.0` brought the patched `http-cache-semantics@4.3.0`) — and it fails closed when the registry is unreachable. This line used to read "`bun audit` clean as of 4 August 2026" while **not a single command ran it**, and on 8 August `bun audit` exited with **3 high** (`nanoid` GHSA-2v37-7h3g-55p8, `js-yaml` GHSA-5p4m-2wfm-xmqj ×2) — closed via `overrides` `nanoid ^3.3.17`, `js-yaml ^4.3.1`, `read-yaml-file ^2.1.0`. `overrides` postcss `^8.5.23` (GHSA-fxqj-rqcc-2cmp); Dependabot; `bun install --frozen-lockfile` in CI and in the image; CodeQL as a required check
  - Minimum patched versions (#1998): `bun audit` cannot see an advisory that exists only at repository level, so `deps:audit:check` also fails when `bun.lock` resolves ANY copy (nested ones included) of a package listed in `scripts/dependency-minimum-patched.ts` below its minimum patched version. The first entry is `@astrojs/internal-helpers` (`0.13.3`), closed with an `overrides` range `>=0.13.3`. The list is maintained by hand.
- **A07**
  - Category: Identification & Auth Failures
  - State: **Met**
  - Evidence (verified, not assumed): Lockout **per principal — one counter per human, across every tenant** ([ADR-0086](../adr/0086-the-lockout-counter-is-global.md), `sql/113`, closing #430: `awcms_identities` UNIQUE on `(tenant_id, login_identifier)` used to hand an attacker N counters for one person, and the tenant value is not a secret because `/login` publishes its selector); **incremented in the DB inside a single statement** (`failed_login_count = failed_login_count + 1` + `CASE WHEN … >= max`, not a read-modify-write in JS — corrected in #483; this line previously promised a property the password path did not deliver); all five reset paths (successful login, password reset, password change, SSO callback, MFA enrolment verification) touch the same counter, so a global lockout is never paired with per-tenant recovery; generic anti-enumeration messages; MFA TOTP + aal1/aal2 session assurance with anti-fixation rotation; `checkSharedRateLimit` shared through Redis across **26 route files** ([ADR-0066](../adr/0066-shared-rate-limiting-and-full-auth-surface-coverage.md); this number was **18 until ADR-0088** and was already six files stale before that PR added two — recount it with `grep -rl 'checkAuthRateLimit|checkSharedRateLimit' src/pages`, do not copy it); deactivation revokes sessions instantly. Password policy (Issue #1961, A-SEC-09): one shared `validateNewPassword` (`src/lib/auth/password-policy.ts`) for setup, tenant creation, reset, own-password change and invitation acceptance: at least 12 characters without MFA, at least 8 with MFA, at most 128 (refused before hashing), not equal to the login identifier, not in the locally bundled common-password list (no external lookup); see `src/modules/identity-access/README.md`.
- **A08**
  - Category: Software & Data Integrity
  - State: **Met**
  - Evidence (verified, not assumed): Migration checksums (`validateAppliedChecksums`); append-only audit; releases with SBOM ×2 + sign/attest via `.github/workflows/release.yml` with an environment approval gate; HMAC v2 bound to tenant+node for the sync channel
- **A09**
  - Category: Logging & Monitoring Failures
  - State: **Met**
  - Evidence (verified, not assumed): High-risk audit + decision log + automatic correlation ID across all of `/api/*`; `bun run logging:lint:check` rejects leaking log patterns; audit retention/purge; `setLogSink`/`setAuditExportHook` extension points for SIEM
- **A10**
  - Category: SSRF
  - State: **Met**
  - Evidence (verified, not assumed): [`src/lib/auth/ssrf-guard.ts`](../../src/lib/auth/ssrf-guard.ts) — blocks private/metadata IPs, hop limit, an `AbortController` spanning the fetch **and** the body read, plus a response size cap. Provider URLs come from trusted env, not from user input

### A10 detail: credential headers and redirects in `ssrfSafeFetch` (Issue #1242)

`ssrfSafeFetch` follows redirects by hand and re-validates every hop's URL, but
until Issue #1242 it also re-sent the caller's `headers` unchanged on every hop,
so a `302`/`307` to another origin (a public address, hence allowed) received
the `Authorization` or `Cookie` the caller had meant for the first origin. The
fetch standard's cross-origin rule does not run under `redirect: "manual"`; the
guard now applies it itself.

- **Rule.** `Authorization`, `Cookie`, `Proxy-Authorization` and any header the
  caller names in the new optional `credentialHeaders` (case-insensitive, added
  to the defaults, never replacing them) are sent only while the request stays
  on the **original** request's origin (scheme + host + port; default ports
  normalised). The first hop that leaves it drops them.
- **Once dropped, stay dropped.** A chain `A -> B -> A` does not get them back:
  an origin the caller did not choose has been in the path, and nothing proves
  the return is not attacker-chosen. Stricter than the standard's per-hop view
  in outcome only for that return path.
- **Everything else is unchanged.** Non-credential headers (`Accept`,
  `User-Agent`, `Content-Type`, ...) go on every hop; `301`/`302`/`303`/`307`/`308`
  still become a body-less `GET`; per-hop SSRF validation, the hop cap, the
  total timeout and the size cap are untouched; the caller's `headers` object is
  never mutated; a caller that never meets a redirect sees no difference.
- **Evidence.** `tests/ssrf-redirect-credentials.test.ts` (two-origin fixture, no
  network).
- **Caller audit (every caller of `ssrfSafeFetch`).** None relied on a
  forwarded credential header; callers that carry a credential and have no need
  to follow a redirect should still pass `maxRedirects: 0` (defence in depth).

| Caller                                                            | Credential header sent          | Can be redirected                                          | Relied on forwarding                                                                           |
| ----------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `generic-oidc-client.ts` discovery and JWKS                       | none                            | yes (default 3)                                            | no                                                                                             |
| `generic-oidc-client.ts` token exchange                           | none (secret in body)           | no (`maxRedirects: 0`)                                     | no                                                                                             |
| `omes-control` `repository-progress-poller.ts` (`api.github.com`) | `Authorization: Bearer`         | yes (default 3); GitHub redirects stay on `api.github.com` | no (same-origin hops keep it)                                                                  |
| `push-delivery` FCM send                                          | `Authorization: Bearer`         | yes (default 3)                                            | no                                                                                             |
| `push-delivery` Google token                                      | none (assertion in body)        | yes (default 3)                                            | no                                                                                             |
| `push-delivery` Web Push (subscriber-supplied endpoint)           | `Authorization` (VAPID)         | yes (default 3)                                            | no (the VAPID token is bound to the endpoint origin, so another origin would reject it anyway) |
| `whatsapp-delivery` Fonnte                                        | `Authorization`                 | yes (default 3)                                            | no                                                                                             |
| `whatsapp-delivery` Meta Cloud                                    | `Authorization: Bearer`         | yes (default 3)                                            | no                                                                                             |
| `whatsapp-delivery` StarSender                                    | `Authorization`                 | no (`maxRedirects: 0`)                                     | no                                                                                             |
| `email` Mailketing v2                                             | `Authorization: Bearer`         | no (`maxRedirects: 0`)                                     | no                                                                                             |
| `telegram-delivery`                                               | none (token is in the URL path) | no (`maxRedirects: 0`)                                     | no                                                                                             |

`seo-distribution/domain/edge-redirect-probe.ts` mentions the guard but does not
call it (it sends no credentials). No script calls `ssrfSafeFetch`.

**Residual risk.** A credential in the URL path or query (the Telegram bot token)
is not a header and is not covered by the header rule; that caller refuses every
redirect instead. A header with a custom credential name must be declared in
`credentialHeaders`; an undeclared one is treated as benign. A cross-origin hop
to a same-site host is still a different origin and loses the credentials. A
`Set-Cookie` returned by a hop is not stored or replayed by the guard.

## 4. OWASP API Security Top 10 (2023)

This category **does not apply** in `awcms-astro` (that repo serves no API). It
applies in full here, and that is one of the reasons the two repos' matrices must
not be copied back and forth.

_Columns:_ # — Category — State — Evidence

- **API1**
  - Category: Broken Object Level Authorization
  - State: Met
  - Evidence: RLS `FORCE` per tenant + explicit ownership filters; global tables are listed in `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` with a reason per entry
- **API2**
  - Category: Broken Authentication
  - State: Met
  - Evidence: See A07. Machine credentials **authenticate, they never authorize** ([ADR-0049](../adr/0049-machine-credentials-and-session-introspection.md))
- **API3**
  - Category: Broken Object Property Level Authz
  - State: Met
  - Evidence: An explicit DTO per endpoint; masking of sensitive identifiers; `bun run api:spec:check` binds the response shape to its owning OpenAPI fragment
- **API4**
  - Category: Unrestricted Resource Consumption
  - State: Met
  - Evidence: Rate limit shared through Redis (ADR-0066); keyset pagination in 34 files; hard-bounded `OFFSET` (`MAX_PAGE_NUMBER` 10,000, clamped on both sides); work-class pool + `503 DATABASE_BUSY` backpressure; `statement_timeout`
- **API5**
  - Category: Broken Function Level Authorization
  - State: Met
  - Evidence: A single `authorizeInTransaction` chokepoint, gated **per handler** (ADR-0063) — not per file, because per-file reading is exactly what produced the wrong finding in the assessment
- **API6**
  - Category: Unrestricted Access to Sensitive Flows
  - State: Met
  - Evidence: Idempotency-Key mandatory on high-risk mutations; session handoff codes ≤60 seconds, single use ([ADR-0050](../adr/0050-bff-session-handoff-code.md))
- **API7**
  - Category: Server Side Request Forgery
  - State: Met
  - Evidence: See A10
- **API8**
  - Category: Security Misconfiguration
  - State: Met
  - Evidence: See A05 — C1 **CLOSED**
- **API9**
  - Category: Improper Inventory Management
  - State: Met
  - Evidence: Modular per-module OpenAPI + a deterministic bundler (ADR-0026); `api:spec:check` demands that every operation carry a declared tag **and** that every declared tag be used; `api:consumer-contract:check` freezes the consumer contract ([ADR-0065](../adr/0065-awcms-astro-consumer-contract-is-frozen.md)), now split into `CONSUMED_PATHS` (3) / `COMMITTED_PATHS` (2) — C8 **CLOSED** ([ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md))
- **API10**
  - Category: Unsafe Consumption of APIs
  - State: Met
  - Evidence: Every outbound call is time-bounded (`withTimeout`/`AbortController`) and gated by a circuit breaker; providers are called outside the transaction (ADR-0006)

## 5. OWASP ASVS 4.0.3 — the categories that have a surface here

| Category                 | State | Notes                                                                                                                                                                                                                                            |
| ------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V2 Authentication        | Met   | argon2id, per-principal lockout (ADR-0086) incremented and locked inside a SINGLE PostgreSQL statement (#483), anti-enumeration, MFA TOTP, break-glass reconciled with MFA                                                                       |
| V3 Session Management    | Met   | Opaque server-side tokens, TTL, anti-fixation aal1→aal2 rotation, logout revokes, deactivation revokes instantly. `HttpOnly` + `SameSite=Lax` **unconditionally**; `Secure` enforced by the validator in production, fail-closed — C1 **CLOSED** |
| V4 Access Control        | Met   | See A01/API5                                                                                                                                                                                                                                     |
| V5 Validation & Encoding | Met   | Per-endpoint validation; Astro auto-escape; no raw HTML path out of content                                                                                                                                                                      |
| V7 Error & Logging       | Met   | Generic errors with no internal detail; `logging:lint:check` rejects raw `String(error)`                                                                                                                                                         |
| V9 Communications        | Met   | HSTS in production; HMAC v2 for the machine-to-machine channel                                                                                                                                                                                   |
| V11 Anti-automation      | Met   | ADR-0066 — and **failing open when Redis is down is stated bluntly**, not hidden: failing closed would turn a Redis outage into a total login denial an attacker can trigger, while the per-principal lockout in PostgreSQL is unaffected        |
| V12 Files & Resources    | Met   | Magic-byte sniff + SHA-256 on media uploads; presigned direct-to-R2; object paths never come from untrusted input                                                                                                                                |
| V13 API & Web Service    | Met   | The OpenAPI contract is defined and gated; the consumer contract is split into "consumed" (3, pinned to the neighbouring repo's gate count) vs "committed" (2, every entry carrying an ADR) — C8 **CLOSED**                                      |
| V14 Configuration        | Met   | **Eight headers** + `config:validate` + `security:readiness`. COOP/CORP are now sent as `same-origin` (C2 **CLOSED**), and the production `AUTH_COOKIE_SECURE` rule fails closed (C1 **CLOSED**)                                                 |

## 6. ISO/IEC 27001:2022 Annex A — the controls that touch code

_Columns:_ Control — How it is met here

- **A.5.15 / A.8.3 Access control:** RBAC + ABAC default-deny through a single chokepoint; RLS `FORCE` as defence in depth
- **A.8.2 Privileged access:** DB role separation `awcms_app` / `awcms_worker` / `awcms_setup`, with the grant matrix gated by `security:readiness` as `critical`
- **A.8.5 Secure authentication:** See A07/V2
- **A.8.8 Technical vulnerability management:** `bun run deps:audit:check` (in the `check` chain, blocking high/critical), Dependabot, OpenGrep SAST (`keamanan / sast-rahasia-dependensi`, ADR-0173; becomes a required check when the owner adds it to the ruleset), GitGuardian as a required check
- **A.8.9 Configuration management:** `config:validate` + `config:env:coverage:check` — every variable the code reads must be registered together with the consequence of getting it wrong
- **A.8.12 Data leakage prevention:** Masking/redaction of sensitive identifiers; `logging:lint:check`
- **A.8.15 / A.8.16 Logging & monitoring:** Audit + decision log + correlation ID; a SIEM extension point (not a SIEM implementation)
- **A.8.24 Cryptography:** argon2id, HMAC v2, MFA secret encryption with a mandatory key
- **A.8.25 Secure development lifecycle:** ADRs mandatory; a changeset per behaviour change; 41 gates in the `check` chain
- **A.8.26 Application security requirements:** Threat model doc 20; ADR-backed module admission ([`21_module_admission_governance.md`](21_module_admission_governance.md))
- **A.8.28 Secure coding:** [`10_template_kode_coding_standard.md`](10_template_kode_coding_standard.md) + the `AGENTS.md` guardrails
- **A.8.31 Separation of environments:** This repo deploys **one** environment — production ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)); what is separated as a consequence is production vs development/CI, with separate DBs & secrets and `APP_ENV` gating the production rules. The `staging` profile was REMOVED; its isolation contract stays alive as the rule for any second environment ([`environments.md`](environments.md) §Second-environment isolation contract)

## 7. NIST SSDF (SP 800-218 v1.1)

| Practice                                   | State                                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PS.1 Protect all forms of code             | Met — branch protection, no direct commits to `main`                                                                                                                                                                                                                                   |
| PS.2 Verify release integrity              | Met — SBOM ×2 + sign/attest + GitHub Release, with a required reviewer on the `release` environment                                                                                                                                                                                    |
| PW.4 Secure third-party components         | Met — the lockfile is committed, installs are frozen, the audit runs in CI                                                                                                                                                                                                             |
| PW.7 Code review                           | Met — PR + CI must be green                                                                                                                                                                                                                                                            |
| PW.8 Test the code that executes           | **Partial** — 293 test files (`find tests -name '*.test.ts'`; the generated inventory counts 304 with a wider pattern — two definitions, two numbers, both correct) with mutation-proven patterns, but **42 `.astro` files (22,328 lines) are never type-checked at all** — gap **C4** |
| RV.1 Continuously identify vulnerabilities | Met — OpenGrep SAST (ADR-0173, replaced CodeQL) + Dependabot + `bun run deps:audit:check` (gated, not merely available)                                                                                                                                                                |

## 8. Performance

### Outcome targets, and the state of their measurement

| Metric                                              | "Good" threshold              | State                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LCP — Largest Contentful Paint                      | ≤ 2.5 seconds                 | **measured in the LAB** — `tests/e2e/cwv-lab.e2e.ts` (ADR-0067 Option D, 5 August 2026); a single-machine regression detector, **not** field p75                                                                                                      |
| INP — Interaction to Next Paint                     | ≤ 200 ms                      | **not yet measured, and the lab does not claim it** — INP needs real visitor interaction; waiting on the RUM decision (ADR-0067 Option B)                                                                                                             |
| CLS — Cumulative Layout Shift                       | ≤ 0.1                         | **measured in the LAB** — same file, same limits                                                                                                                                                                                                      |
| Queries per hot read request                        | ≤ 3 in the ROUTE              | **measured, and the scope is now stated** — `tests/integration/query-budget.integration.test.ts` (public, 40-post fixture) + `tests/integration/query-budget-admin.integration.test.ts` (admin dashboard, blog list, sitemap — budget = exact actual) |
| Queries the MIDDLEWARE spends before the route runs | 5 (passthrough), 7 (redirect) | **measured** — `tests/integration/middleware-query-budget.integration.test.ts`; exact counts, and a FLOOR (`BEGIN`/`COMMIT` are two more that no Proxy can see)                                                                                       |

The lab numbers answer "does this change make the page slower", not "what does a
visitor experience" — swapping the two is the class of defect ADR-0067 writes out
explicitly. The RUM part is still waiting on the product owner.

**The ≤ 3 ceiling has always been a ROUTE budget, and until 22 August 2026 this
table did not say so** (finding B5 of the 17 August round). Both suites it cites
hand a counting `tx` to a directory function, so everything a public request
pays BEFORE the route — resolving the tenant from the host, opening the tenant
transaction, asking `seo_distribution` whether the path redirects — was outside
what either could count. The word "measured" was true of what was measured and
false of what a reader would take it to mean: a bound on the request.

The middleware row above closes that. It is a separate budget on purpose rather
than folded into the ≤ 3: the two are paid by different code for different
reasons, and adding them into one number would hide which half moved.

### What is already right

| Decision                                      | Performance effect                                                                                            | Where                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Varnish edge cache, OFF by default            | 11 declared surfaces, a fail-closed allow-list, automatically ramping TTL, invalidation by surrogate key      | [`edge-cache-architecture.md`](edge-cache-architecture.md), ADR-0042/ADR-0061                        |
| Conditional validators (ETag/`Last-Modified`) | 304 across every discovery route — sitemap/feed are not resent without a change                               | the `seo_distribution` module                                                                        |
| Keyset pagination                             | Constant with respect to page depth; the cursor carries microsecond precision as text                         | `src/modules/_shared/keyset-pagination.ts` (34 files)                                                |
| Hard-bounded `OFFSET`                         | Not an amplification surface — clamped on both sides, `MAX_PAGE_NUMBER` 10,000                                | `src/modules/_shared/offset-pagination.ts`                                                           |
| Work-class pool + backpressure                | Heavy reports do not saturate the interactive pool; saturation → `503`, not an endless queue                  | `bun run db:work-class:check`                                                                        |
| Every FK column is index-reachable            | 182 FK columns, all reachable, 1 reasoned exception                                                           | `bun run db:fk-index:check` ([ADR-0064](../adr/0064-foreign-key-columns-must-be-index-reachable.md)) |
| Outbound calls are always time-bounded        | A slow provider does not hold a DB connection — `withTimeout`/`AbortController` in all four outbound adapters | `src/lib/integration/timeout.ts`                                                                     |

### The performance gate: from one surface to four

The `bun run check` chain now carries **34** gates (gate 34 =
`project-state:inventory:check`). Performance is guarded in **four** places, and
the limits of each need to be known:

1. **`db:fk-index:check`** — a chain member, pure, always runs (182
   index-reachable FK columns).
2. **`build:asset-budget:check`** — chained **inside** the `build` script (the
   last chain member), so it runs in CI Quality and in release too:
   `dist/client` ≤ 180,000 bytes total, ≤ 21,000 bytes per file (measured
   baseline 139,048 B, 5 August 2026).
3. **Query budgets** — DB-gated integration tests, now covering the public blog
   path AND the admin dashboard + the admin blog list + the sitemap builder
   (budget = exact actual, with no slack). On a machine without PostgreSQL they
   `skip` with a statement — CI is what runs them.
4. **CWV lab** (`bun run perf:cwv:lab`) — in the E2E job, env-gated
   (`E2E_CWV_LAB`), stating a skip when it does not run.

"CI green" is now a far stronger performance guarantee than it was when this
sentence was first written — but field numbers (real visitor p75) are still
absent until the RUM decision is taken.

## 9. Gaps

Ordered by consequence, not by effort. The rule that binds their closure is taken
from this repo itself: **a rule without its checker is a rule that will be
broken** — and that holds for rules coming from external standards too. So every
row names the checker that must land with it.

Closed rows **stay in the table**. Deleted, they will be proposed again as a new
finding six months later, and their checker will be loosened by someone who does
not know why it exists.

_Columns:_ # — Gap — Axis — State — Checker that must land with it

- **C1**
  - Gap: ~~`AUTH_COOKIE_SECURE` fails open when it is not set~~
  - Axis: Security
  - State: **CLOSED** — the `!== "true"` rule; an ABSENT-state test, mutation-proven
  - Checker that must land with it: Flip the `scripts/validate-env.ts` rule from `=== "false"` to "not `true`", plus a test proving that `APP_ENV=production` without that variable is REJECTED
- **C2**
  - Gap: ~~COOP / CORP not sent~~
  - Axis: Security
  - State: **CLOSED** — both `same-origin`, with no production gate; the assertions target the VALUE
  - Checker that must land with it: Add them in `buildSecurityHeaders` + assertions in the existing header test
- **C3**
  - Gap: ~~The repo compresses nothing; compression is **inherited** from Cloudflare, a layer this repo neither controls nor checks~~
  - Axis: Performance
  - State: **CLOSED with its honesty condition** (5 August 2026) — the SECOND branch of the recipe was taken, because the first was already **revoked** by assessment §9.3 (Cloudflare already compresses; a second compressor here is exactly "two places deciding the same thing"). `checkResponseCompressionOwnership` in `scripts/security-readiness.ts` scans the five layers this repo DOES ship, and demands a block marked `kompresi-tepi` in [`environments.md`](environments.md). What was closed is its **invisibility**, not the absence of compression: this repo still compresses nothing. Both directions are proven by `tests/security-readiness-compression.test.ts` (12 tests): the block deleted, emptied, or with its marker left half-present → RED; compression switched on in a shipped layer → the checker names `file:line` and demands that block be rewritten; comments mentioning `do_gzip` and `Vary: Accept-Encoding` do **not** count as compression
  - Checker that must land with it: Assert `Content-Encoding` on text responses if compression moves to a layer the repo owns; OR record the dependency in `security:readiness`
- **C14**
  - Gap: ~~Purge reaches Varnish, not the tier that actually serves readers~~
  - Axis: Performance
  - State: **CLOSED by statement** (5 August 2026), **implemented behind a default-off flag** (Issue #1282, 12 November 2026) — while `EDGE_CACHE_CDN_PURGE` is off (the default) the accepted bound still holds: staleness limited by `s-maxage` ≤ 300 seconds ([`environments.md`](environments.md) §acceptance test). With the flag on and credentials set, the purge worker also purges the CDN copy by tag after the Varnish BAN ([`edge-cache-architecture.md`](edge-cache-architecture.md) §CDN purge); the owner enables it by filling the credentials and turning the flag on
  - Checker that must land with it: Cloudflare purge (zone API) in the same worker, OR a written statement that `s-maxage` is the accepted staleness bound — met both ways: the statement stands while the flag is off, the purge exists when it is on (fake-CDN tests: `tests/edge-cache-cdn-purge.test.ts`)
- **C4**
  - Gap: ~~42 `.astro` files (22,328 lines) are not type-checked — BLOCKED externally~~
  - Axis: Standards
  - State: **CLOSED (23 August 2026) by [ADR-0112](../adr/0112-astro-frontmatter-is-type-checked-by-extraction.md)** — the external block is REAL and unchanged (`@astrojs/check@0.9.10` demands TypeScript's programmatic API, which the native 7.x compiler does not ship; verified by installing and RUNNING it), so the answer went around it instead: `check:astro-frontmatter:check` extracts every `.astro` frontmatter to a sibling `.ts` and runs this repo's own `tsc` — the technique `check:astro-scripts:check` already used for `<script>` blocks (#552). **All 61 files (~34,760 lines) are now checked** for undefined variables, wrong types across every `src/` import, null handling, and statement ordering. Its FIRST run found `/admin/seo` reading three `const`s 130 lines before their declaration — a temporal dead zone, so that screen threw `ReferenceError` as its third statement and had answered **404 on every request** while every gate stayed green. Four shims make an extracted block compile and each gives something up (`*.astro` imports, the `Astro` global, `export {}` for module scope, `noUnusedLocals` off) — together they took the raw output from 920 diagnostics to the 6 that were real. What is still NOT checked, and all the `astro-files-not-type-checked` divergence now covers: component `Props` at their call sites
  - Checker that must land with it: ~~`astro check` in the `bun run check` chain (needs `@astrojs/check`)~~ — superseded; the eye-reading instruction in `awcms-testing`/`awcms-pr-review` now covers ONLY component props
- **C5**
  - Gap: ~~The query budget only covers the public blog read path~~
  - Axis: Performance
  - State: **CLOSED** (5 August 2026, #393) — `tests/integration/query-budget-admin.integration.test.ts`: admin dashboard (15), admin blog list (2, constant with respect to depth, +1 for the revisions panel), sitemap builder (4 index + 6 child pages); budget = exact actual, proven in CI against a real Postgres
  - Checker that must land with it: Extend `countQueries` to the heaviest admin screens + the sitemap builder
- **C6**
  - Gap: ~~No client asset size budget~~
  - Axis: Performance
  - State: **CLOSED** (5 August 2026, #389) — `build:asset-budget:check` chained inside `build`: total ≤ 180,000 B, per file ≤ 21,000 B, measured baseline 139,048 B; mutation-proven, an absent `dist/client` fails hard
  - Checker that must land with it: Sum the `dist/client` bytes per page in `build`; today it is 139 KB raw — this is the cheapest moment to gate it
- **C7**
  - Gap: ~~Core Web Vitals: the RUM part is waiting on the product owner~~ — decided; not yet built
  - Axis: Performance
  - State: **PARTIALLY CLOSED** — Option D landed 2026-08-05: `tests/e2e/cwv-lab.e2e.ts` measures LCP+CLS on `/login` (gate `E2E_CWV_LAB` in the `e2e-smoke` job, `bun run perf:cwv:lab`); the lab numbers are a regression detector, NOT field p75, and INP is not claimed. The RUM decision was taken 2026-08-08: **Option B** (aggregate at the entry point, zero raw rows) — ADR-0067 is now `Accepted (belum diimplementasikan)`, gated in both directions by the map in `tests/adr-implementation-status.test.ts`. What remains is the building, not the deciding; `POST /api/v1/analytics/vitals` is a public unauthenticated write surface and must be reviewed as one
  - Checker that must land with it: The product owner's decision on the RUM part of ADR-0067 — the lab gate, with **zero** visitor data, has already landed and states a skip when it does not run
- **C8**
  - Gap: ~~The consumer contract freezes 6 surfaces; its consumer calls 3~~
  - Axis: Interop
  - State: **CLOSED** — `CONSUMED_PATHS` (3, pinned to the neighbouring repo's gate count) vs `COMMITTED_PATHS` (2, every entry must name an ADR)
  - Checker that must land with it: Separate "consumed" from "committed", and derive the former from the marked block in the neighbouring repo
- **C9**
  - Gap: ~~The `includeSubDomains` divergence is not recorded~~
  - Axis: Standards
  - State: **CLOSED** — a manifest entry with `reviewDate` 2027-02-04 ([ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md))
  - Checker that must land with it: One entry in `awcms-family-compatibility.yaml` (the mechanism already exists and is already gated)
- **C10**
  - Gap: ~~The OWASP edition pin was never a written decision~~
  - Axis: Standards
  - State: **CLOSED** — ADR-0068 §A writes it down together with its review date
  - Checker that must land with it: A family-level ADR; §1 of this document already makes it read as a pin
- **C11**
  - Gap: ~~`skills:check` has TWO holes~~: a total per-SKILL exemption, and a path extractor blind to paths broken across lines
  - Axis: Standards
  - State: **CLOSED** — an `<!-- aspirational:mulai -->` block + whitespace normalisation inside backticks; both mutation-proven
  - Checker that must land with it: Narrow the exemption down to a marked block; normalise whitespace inside backticks before matching paths
- **C12**
  - Gap: ~~Six ADRs with status `Accepted` and not one line of code~~ (**ADR-0016–0021**)
  - Axis: Standards
  - State: **CLOSED** (5 August 2026, #390) — the status `Accepted (belum diimplementasikan)` + the two-way gate `tests/adr-implementation-status.test.ts`: an absent artefact demands the qualifier, a present artefact FORCES the flip back to plain `Accepted`
  - Checker that must land with it: A gate binding an ADR's status to the existence of its module/files, or a new status (`Accepted (belum diimplementasikan)`)
- **C13**
  - Gap: ~~101 changesets waiting; the release approval is held~~
  - Axis: Standards
  - State: **CLOSED** (2026-08-08) — the held approval was given: GitHub Releases `v7.0.0` AND `v7.0.1` are published (`gh release list` → `v7.0.1` Latest), the `Sign, attest, publish` job is no longer `waiting`, and `.changeset/` went back from 101 to zero and then refilled normally. The original text is kept as context: the `v7.0.0` release commit landed on `main` (#395), the tag is on the remote, the first two jobs of the `Release` workflow are green, but the third job waits on the `release` environment so the latest GitHub Release is still `v6.4.0` — that approval belongs to the repo owner and cannot be done from the repo
  - Checker that must land with it: Publish `v7.0.0` + `v7.0.1`
- **C15**
  - Gap: ~~The cross-repo COOP/CORP difference is not recorded, and the `awcms-astro` documentation states a false fact about this repo~~
  - Axis: Interop
  - State: **CLOSED** (5 August 2026) — [ADR-0069](../adr/0069-cross-origin-isolation-divergence-with-awcms-astro.md) + the manifest entry `coop-corp-cross-origin-isolation` with `reviewDate` 2027-02-04; the neighbouring repo's table was corrected there first (PR #40 over there) and its CORP rejection is recorded as a template decision
  - Checker that must land with it: A divergence entry in `awcms-family-compatibility.yaml` + a table correction in two files of the neighbouring repo; COOP there needs its own ADR
- **C16**
  - Gap: ~~`codeql.yml` claims to scan "TypeScript/Astro source"; CodeQL has no Astro extractor~~
  - Axis: Security
  - State: **CLOSED** (5 August 2026) — a new finding out of the cross-repo synchronisation: CodeQL has been running for months, what was wrong is the sentence next to it. 42 `.astro` files (22,328 lines — the same surface C4 names) sit outside every scan while the repo's comment said the opposite. The `State coverage` step now writes into the run summary how many files were analysed and how many `.astro` were NOT, **counted with `git ls-files` at run time**; its matrix comment stops claiming Astro
  - Checker that must land with it: A coverage-statement step in `.github/workflows/codeql.yml` + `tests/codeql-coverage-statement.test.ts` (7 tests): the step missing, the numbers hand-written, or the comment claiming Astro again → RED
- **C17**
  - Gap: ~~The `quality` job in `ci.yml` is a hand-kept mirror that lost **16 of 34** gates~~
  - Axis: Standards
  - State: **CLOSED** (6 August 2026) — that job now runs the FULL `bun run check` with `DATABASE_URL: ""` (the same pattern as the `Validate` job in `release.yml`), so every gate that joins the chain runs in PR CI **by construction**. Same class as C16: the file's comment claimed it was a "mirror … not an independent list that can drift" while it had already drifted. What had never run on a PR since it landed includes **two authorization gates** — `access:permissions:enforcement:check` and `access:chokepoint:check` ([ADR-0063](../adr/0063-ownership-grants-run-through-the-authorization-chokepoint.md)) — plus `skills:check`, `db:fk-index:check` (ADR-0064), `db:tenant-context:check`, `edge-cache:surfaces:check`, `api:consumer-contract:check`, `modules:table-writes:check`, `modules:jobs:check`, and seven others. Not a total hole: `release.yml` already runs the full chain, so those 16 gates did still run — **at release, not on the PR that caused it**
  - Checker that must land with it: `tests/family-conformance-ci-parity.test.ts` targeting the **SHAPE** (`run: bun run check` + `env: DATABASE_URL: ""`), not the presence of one named gate: its old shape was born of the PR #770 lesson but only guarded `family:conformance:check`, so 16 other gates could disappear without a single test going red
- **C18**
  - Gap: ~~77 session-gated API endpoints hand their validation schema to ANY bearer token, and record nothing~~
  - Axis: Security
  - State: **CLOSED** (24 August 2026) — found by running the API, not by reading it: `defineTenantRoute` checked that a token was PRESENT, then ran the route's `prepare` hook, which parses and validates the body. `Authorization: Bearer nonsense` therefore came back with field names, enum values and length limits — measured, **77 endpoints**. The disclosure is the smallest part: those requests never reached `authorizeInTransaction`, which is what writes the decision log, so **endpoint enumeration left no trace at all**. Every static gate in the repo was green that day; a textual "validation before authorization" scan reported 297 of 305 route blocks, a number wrong enough to be useless. Closed with ONE boundary in `src/middleware.ts` rather than 77 route edits (63 of them hand-written handlers with no shared shape): no API body is parsed until the caller's credential resolves, with the exempt endpoints DECLARED and reasoned in `SESSION_FREE_BODY_ENDPOINTS`. Authentication only — authorization stays at the ADR-0063 chokepoint and is not duplicated. Separately, `defineTenantRoute` now HOLDS a `prepare` refusal until authorization has answered, so a caller lacking the permission gets `403` and a decision-log row instead of `400` and a schema
  - Checker that must land with it: `tests/e2e/api-body-auth-boundary.e2e.ts` — probes EVERY body-accepting route against a running server with a bogus token and requires `401` unless declared exempt; mutation-proven (boundary disabled → **185 assertion failures**). Plus `tests/api-body-auth-boundary.test.ts` (10 tests) for the list itself: a blank reason, a duplicate, a trailing-slash bypass, or an exemption naming a route that no longer exists → RED
- **C19**
  - Gap: ~~121 endpoints refuse a tenant user WITHOUT RECORDING that they did~~ (**11** left, each a named class)
  - Axis: Security
  - State: **TRACKED, shrink-only** (24 August 2026) — the companion to C18, and the half a static gate cannot see. Driving a session holding ZERO permissions at every gated body endpoint: 84 answer `403` (correct), **61** answer `400 VALIDATION_ERROR` with the endpoint's own schema, **54** answer `400 IDEMPOTENCY_REQUIRED`, 3 answer `404` from an existence lookup. The finding is not the status codes: ADR-0063 made `authorizeInTransaction` the one place a decision is taken AND recorded, so a route refusing before it reaches there leaves NO `awcms_access_decision_log` row — 121 endpoints refuse invisibly. Closed as a LEDGER rather than 121 edits, the same shape `api:tenant-route:check` uses, because most entries need a per-route judgement and three are structural (ownership grant basis; guards computed from the body) and may never leave. First shrink 24 August 2026: **121 -> 70**, and the `IDEMPOTENCY_REQUIRED` half **54 -> 3**. That class was one job rather than 51 because every one of them refused a MISSING HEADER — a check needing no database and unable to fail — then, mostly, a body that did not validate. The work still runs before the transaction (reading a body waits on the CLIENT, and doing that inside `withTenant` holds a reserved connection and its work-class slot); the ANSWER now waits. The body-size ceiling deliberately did NOT move: a PROTOCOL limit tells the caller nothing they did not already send. Three of the 54 stayed and are a CLASS, not a remainder — `comments/admin/:id/moderate`, `comments/admin/bulk-moderate` and `seo/redirects/:id/lifecycle` read their guard's ACTION off the body, so authorizing first would authorize against a GUESSED action and answer `403` to a moderator whose only fault was a typo. Second shrink, same day: **70 -> 11**, retiring the `VALIDATION_ERROR` class the same way. The whole pass reduces to one sentence — **move the ANSWER, not the work** — and to one rule about what does NOT move: the body-size ceiling (a PROTOCOL limit) and request-SHAPE guards (missing tenant header, token, or path parameter), because a caller who omitted their own path segment learns nothing from being told so. All **11** survivors are named classes rather than leftovers: ownership-grant-basis reads (`PATCH` posts/pages, submit-review), guards whose ACTION is read off the body, and three authentication-flow routes that never reach a chokepoint at all. Worked example: `media/news-images/upload-sessions`. For a FUTURE candidate in the "guard's ACTION read off the body" class: check first whether the real question is body-independent ("does the caller hold at least one of N permissions") — if so, [ADR-0121](../adr/0121-tenant-route-authorize-any-of-array-form.md)'s any-of `readonly AccessRequest[]` form authorizes BEFORE the body is trusted and never needs this ledger at all, which is why `PATCH /api/v1/media/objects/{id}` (Issue #794/PR #797) moved off the function form instead of joining this class
  - Checker that must land with it: `tests/e2e/api-authorization-first.e2e.ts` + `tests/e2e/support/authorization-first-ledger.ts`, enforced BOTH ways: an unlisted endpoint answering anything but `403` → RED (the debt cannot grow), and a LISTED endpoint answering `403` → RED (it was fixed; the row must go, or the ledger becomes wallpaper). Both mutation-proven

> **C3 was derived on 4 August 2026 after probing staging AND production, and its
> correction matters.** The original claim — "there is no response compression
> anywhere in the serving path" — is true for **what this repo owns** (zero
> compression in the application, zero `do_gzip` in `infra/varnish/default.vcl`,
> zero `compress` middleware in `deploy/`), and **false for what the reader
> receives**: both deployed environments return `content-encoding: gzip`, because
> Cloudflare sits in front of Traefik and compresses. That topology is **already
> written down** in [`environments.md`](environments.md) §Edge cache
> (`Cloudflare (proxied) -> Traefik :443 -> varnish:80 -> app`) — the second
> round nearly reported it as an "undocumented CDN tier" because it read half the
> file. What remains and stays true: a deployment of this template that is
> **not** behind a compressing CDN gets no compression at all.
>
> **Closed 5 August 2026, and what was closed needs saying precisely.** The last
> sentence of the paragraph above used to read "and not a single gate or
> `security:readiness` says so" — that was the missing half, and that is what
> landed: `bun run security:readiness` now carries
> `checkResponseCompressionOwnership`, which scans the five layers this repo does
> ship (`src/middleware.ts`, `astro.config.mjs`,
> `infra/varnish/default.vcl`, `infra/varnish/docker-compose.varnish.yml`,
> `Dockerfile.production`) and, because not one of them compresses, demands a
> block marked `kompresi-tepi` in [`environments.md`](environments.md) §Edge
> cache naming the tier that compresses together with its consequences outside a
> CDN. This repo **still compresses nothing**: what changed is not the serving
> path but that the dependency now appears on the operator's screen before
> go-live, and losing that declaration turns `bun run check` red via
> `tests/security-readiness-compression.test.ts`.
>
> **C14 was born of the same probe, and it is sharper than C3 ever was.**
> `EDGE_CACHE_PURGE_ENDPOINT` points at the Varnish container
> (`http://awcms-staging-varnish:80`), so the ADR-0042 purge queue bans in
> Varnish — while what actually answers readers today is Cloudflare: staging
> `/robots.txt` replies `cf-cache-status: HIT`, `age: 182`, at the same moment as
> the application marks `x-edge-cache-skip: surface_not_declared`. Publishing
> content therefore invalidates the tier that does **not** serve and leaves the
> tier that does serve stale until `s-maxage` expires. The staleness is
> **bounded** (`EDGE_CACHE_MAX_TTL_SECONDS=300`, so ≤5 minutes) so this is not a
> leak but a lag — but the acceptance test in `environments.md` measures
> `X-Cache` from Varnish, the tier that is not the one answering, so that lag will
> never show up in any test at all.

The evidence detail for each gap is in
[`repo-assessment-2026-08-04.md`](repo-assessment-2026-08-04.md) §9.

## 10. What is deliberately NOT adopted

Just as important to write down: a control recommended by a standard and
**rejected with a reason** will not be proposed again six months later as a new
finding.

- **`EDGE_CACHE_MODE` on by default.** A shared cache in front of a multi-tenant
  application is a cross-tenant leak machine when misconfigured. OFF by default
  is the ADR-0042 decision and it is still right.
- **Rate limiting that fails CLOSED.** Rejected in ADR-0066 for a reason that
  still holds: it turns a Redis outage into a total login denial an attacker can
  trigger, while the control that actually binds — the per-principal lockout in
  PostgreSQL ([ADR-0086](../adr/0086-the-lockout-counter-is-global.md))
  — does not depend on Redis at all.
- **Raw per-visit Core Web Vitals rows (ADR-0067 Option C).** It inverts the
  already-written `visitor_analytics` privacy posture (purge = `DELETE` with no
  archive) for a drill-down capability that no recorded need demands.
- **Gating `docs/awcms/` the way `.claude/skills/` is gated.** Its contents are
  deliberately a mixture of history + specification and are not executed as
  instructions; [ADR-0062](../adr/0062-skills-are-gated-against-the-code-they-describe.md) §3
  already states that boundary. **This** document is the stated exception:
  it is current-state, so it must be updated when a control changes.
- **Raising test coverage for the percentage.** 293 test files with a consistent
  mutation-proven pattern are worth more than a coverage number — what is
  missing is not quantity but **class** (gaps C4, C5).

## 11. Its relationship with `ahliweb/awcms-astro`

That repo **consumes** this one and serves no API at all. Most of the controls
above — RLS, ABAC, idempotency, audit trail, HMAC — are enforced here and have no
counterpart there. Which does **not** mean they are irrelevant: decisions here
change what is correct there, and vice versa.

_Columns:_ Cross-repo fact — Consequence

- **The OWASP edition is pinned by **this repo**:** `awcms-astro` states that it follows and does not lead. Raising the edition without telling that repo produces two matrices that cannot be added together — gap **C10**
- **`awcms-astro` calls **three** surfaces, not six:** C8 **CLOSED**: `CONSUMED_PATHS` here is now pinned to the marked block in that repo (which strips comments before extracting, and is gated in both directions by its `tests/kontrak-awcms.test.mjs`). Note of 5 August 2026 (correcting the third round's note, which wrote "that repo does not know ADR-0065/0068 yet — zero references"): **that wave has already been absorbed there** via PR #40, and its cross-repo table now has its own rows for ADR-0065, 0067, and 0068
- **`awcms-astro` compresses at its SERVER; this repo inherits it from Cloudflare:** Not a quality difference but an **ownership** difference — that repo keeps its own promise, this one keeps it through a layer it does not own. The difference **remains and is now declared**: `checkResponseCompressionOwnership` demands a `kompresi-tepi` block in `environments.md` naming the compressing tier together with its consequences outside a CDN — gap **C3 CLOSED** without moving compression here (a second compressor = two places deciding the same thing)
- **`awcms-astro` runs `astro check`, this repo does not:** The repo with 42 `.astro` files does not check them; the repo with fewer does — gap **C4**, now **BLOCKED externally** (`@astrojs/check` demands the TypeScript 6.x API, the repo is on 7.0.2) and recorded as a divergence with `reviewDate` 2027-02-04 ([ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md) §C). The same surface is also outside CodeQL in **both** repos — which since C16 is stated in the run summary, not assumed
- **HSTS differs **deliberately**:** Correct on both sides; now recorded as a divergence with a `reviewDate` in the family manifest — C9 **CLOSED** (ADR-0068)
- **COOP/CORP are sent here, **not** there:** A difference resulting from closing C2, and now **deliberate and documented on both sides** — gap **C15 CLOSED**: CORP is explicitly rejected there as a template decision, COOP is not relevant on its **template** surface (that template has no session to fence off; a derived site that switches on `permukaanAdmin` carries its own session and CSRF, ADR-0070), and [ADR-0069](../adr/0069-cross-origin-isolation-divergence-with-awcms-astro.md) records it as a divergence with `reviewDate` 2027-02-04. That repo's document was corrected first (PR #40) and now says this repo sends both, together with the reason that does not carry across to it
- **The **USER** admin surface is allowed there, the **SYSTEM** admin surface is not:** The **fifth** family divergence: [ADR-0070](../adr/0070-peran-keluarga-awcms-astro-memikul-publik-dan-admin-user.md) narrows ADR-0051 from "every admin screen" to "every SYSTEM admin screen". The entry `admin-user-surface-in-awcms-astro` carries `reviewDate` 2027-02-04, in the same cohort as the four entries above. Posture consequence: a derived site that switches on `permukaanAdmin` adds an **authenticated** surface to a repo this table assumes is public-only — its session, CSRF, and COOP become that site's decisions, not template inheritance. The `owner` role is rejected by a gate there, and no capability exists only there (ADR-0070 §2/§4)
- **~~ADR-0059 (`/news/**` host-resolved) landed here~~ — **REVOKED BY ADR-0071**:** The question is now answered by a split in VOCABULARY, not by a comparison: `/blog/**` is permanent in this repo, `/news/**` belongs to `awcms-astro`, one family per repo. The old answer is still correct and still the main reason — **zero calls to the CMS when a reader requests a page**, not URL shape — but "when to use which" is no longer a choice made per site
- **Static analysis runs in **both** repos, and its coverage is stated:** That repo closed its gap 7 (ADR-0032 §A) on the condition that "coverage is STATED in the run summary"; this repo ran CodeQL first but its comment claimed `.astro` was scanned too — gap **C16**, closed with the same statement step. The family posture is now one sentence: **`.astro` is not statically analysed anywhere, and both repos say so themselves**. Update (27 November 2026, ADR-0173): this repo replaced CodeQL with OpenGrep; OpenGrep has no Astro parser either, and the statement moved to the `State coverage` step of `keamanan.yml`, guarded by `tests/sast-coverage-statement.test.ts`
- **SBOM on release: present in **both** repos, by different mechanisms:** This repo: `anchore/sbom-action` over the source tree AND the image, plus a cosign signature and `actions/attest-build-provenance`/`actions/attest` in the `Sign, attest, publish` job. That repo ([ADR-0031](https://github.com/ahliweb/awcms-astro/blob/main/docs/adr/0031-sbom-cyclonedx-dari-lockfile-pada-rilis.md) over there): `scripts/sbom.mjs` derives CycloneDX 1.5 from `bun.lock` with no new dependency, written BEFORE the release commit so that it is inside the tag. A mechanism difference, not a posture difference — the template repo builds no image to attest
- **Core Web Vitals: **both** repos measure the LAB, neither measures the field:** This repo landed ADR-0067 Option D on 5 August 2026 (`tests/e2e/cwv-lab.e2e.ts`, gate `E2E_CWV_LAB`); that repo closed its gap 8 the same day via Lighthouse CI over a sample of `dist/client`. Both state the same limit: **INP is not claimed** (a field metric), and the lab numbers are a regression detector, not visitor p75. The RUM part remains the product owner's decision here; there RUM has already been **rejected** as a posture
- **Pinning actions to a commit SHA: **both** repos:** There, [ADR-0030](https://github.com/ahliweb/awcms-astro/blob/main/docs/adr/0030-aturan-tertulis-mendapat-pemeriksanya.md) makes it a rule with a checker; here every `uses:` in `ci.yml`, `keamanan.yml`, `changesets.yml`, and `release.yml` already carries a SHA with a `# vX.Y.Z` comment that Dependabot reads. `tests/sast-coverage-statement.test.ts` guards it in `keamanan.yml` (it took over from the CodeQL test removed with `codeql.yml`, ADR-0173)

## 12. How to use this document

1. **Before an audit/go-live** — read §9. An `OPEN` gap that does not show up in
   `bun run security:readiness` is exactly the one nobody will remind you about.
2. **When adding a control** — add its row in §3–§8 **together with its file
   evidence**, and move its gap to `CLOSED` with a checker that actually landed.
   A row without a checker is a claim, not a control.
3. **When asked about compliance** — §3 through §7 are the answer you can send.
   §9 is the part that makes it trustworthy.
4. **When raising a standard's edition** — that is a family-level ADR, and the
   neighbouring repo follows, it does not lead.

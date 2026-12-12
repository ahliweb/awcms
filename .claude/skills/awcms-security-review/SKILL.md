---
name: awcms-security-review
description: Run a security review of an AWCMS module against the security checklist. Use before merging a sensitive module or when asked to "security review <module>". Checks secrets, auth, tenant/ABAC/RLS, audit, idempotency, masking, HMAC, and AI read-only per doc 12.
---

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](SKILL.id.md)

# AWCMS — Module Security Review

Follow `docs/awcms/12_generator_prompt.md` (Security Review Prompt) and `docs/awcms/13_final_master_index_traceability.md` (security control matrix).

## Checklist (per module)

- [ ] No hardcoded secrets; provider credentials come from env.
- [ ] Auth required except on explicitly public endpoints.
- [ ] Tenant context is set; tenant-scoped queries filter on `tenant_id`.
- [ ] ABAC default deny + deny overrides allow (`awcms-abac-guard`). Mechanical verification: run `bun run access:chokepoint:check` and `bun run access:permissions:enforcement:check`.
- [ ] RLS active on every tenant-scoped table.
- [ ] High-risk audit written + redaction (`awcms-audit-log`).
- [ ] Idempotency on high-risk mutations (`awcms-idempotency`).
- [ ] Soft-delete default filter active for deletable resources; restore/purge is permissioned, audited, and does not apply to posted/append-only entities.
- [ ] Sensitive data is masked (`awcms-sensitive-data`); it does not leak into responses/logs/events.
- [ ] Errors are safe, without a stack trace.
- [ ] Sync HMAC + anti-replay if it is a sync module (`awcms-sync-hmac`).
- [ ] AI read-only: no raw SQL, no mutation, no raw PII/tax identity, tool calls audited.
- [ ] Stock lock (`FOR UPDATE`) & immutable posted transactions where relevant.
- [ ] Consent checked before sending (CRM); receipt token non-sequential.
- [ ] File checksums verified (sync/R2, tax export).

## Focus per area

| Area        | Main checks                                                                  |
| ----------- | ---------------------------------------------------------------------------- |
| Identity    | modern password hash, login lockout, failed login audit                      |
| POS         | idempotency, stock lock, atomic, immutable                                   |
| Tax         | NPWP/NIK/NITKU masked, export approval + audit                               |
| CRM         | consent, provider key from env, phone/email masked                           |
| Sync        | HMAC, anti-replay, inactive node rejected                                    |
| AI          | read-only, safe aggregate views, no raw PII                                  |
| Master data | soft delete hidden by default, restore conflict check, purge retention/legal |

## Checkable rules (from the 2026-12-11 review)

Source: [`docs/research/security-performance-review-2026-12-11.md`](../../../docs/research/security-performance-review-2026-12-11.md). Each rule names a command; a hit is a finding to review, not an automatic failure. IDs refer to the tracked public issues in that report.

**Links and outbound calls**

- [ ] Any URL placed in an email or notification is built from a declared, trusted base (`resolveDeclaredBaseUrl` in `src/lib/http/site-origin.ts` or the tenant's verified primary domain), never from request headers. Review: `rg -n "resolveDeclaredBaseUrl" src`.
- [ ] Every outbound HTTP call goes through `ssrfSafeFetch` (`src/lib/auth/ssrf-guard.ts`) with a response size cap and an abort signal. Review: `rg -n '\bfetch\(' src/modules scripts --glob '!*.test.ts' | rg -v 'ssrfSafeFetch|fetch\("/api'` (D-SEC-01).
- [ ] A lease-based dispatcher increments its attempt counter when it re-claims an expired lease; otherwise a poison message loops forever. Review each `status = 'sending'` re-claim clause (D-PERF-01).

**Input shape and error handling**

- [ ] Public routes validate ids, cursors and tenant identifiers (UUID or date shape) before they reach SQL or `withTenant`, so malformed input answers 400, not 500 (A-SEC-06, C-SEC-03). Contract test: send a non-UUID tenant header and a non-UUID path id and expect 400.
- [ ] Client-supplied correlation ids are accepted only when they match a strict pattern and a bounded length, otherwise regenerated (A-SEC-07).
- [ ] Any column that stores an error message goes through one sanitiser that masks PII as well as secrets (B-SEC-03). Review: `rg -n "error instanceof Error \? error.message" src`.
- [ ] HTML renderers that take a URL from stored data validate the scheme at render time, not only at write time (C-SEC-02). Analytics keeps an allow-list of query parameters, not a denylist (C-SEC-04).

**Credentials**

- [ ] One shared password validator owns the policy (length, maximum, common-password list); `MIN_PASSWORD_LENGTH` has a single definition and the rule is not re-implemented per route (A-SEC-09). Review: `rg -n "MIN_PASSWORD_LENGTH" src`.
- [ ] Recovery codes carry at least 80 bits and are stored with a keyed hash (A-SEC-08).

**Rate limits and money**

- [ ] Authenticated mutation and expensive endpoints, and exact-contact lookup endpoints, apply `checkSharedRateLimit` keyed by principal (E-SEC-01, E-SEC-02). Review: `rg -L checkSharedRateLimit src/pages/api/v1` and compare with the list of reporting or machine-credential routes; record any exception with a date.
- [ ] Money values never pass through `Number()` or floating point, including when copied into workflow facts or JSON (E-SEC-03). Review: `rg -n "Number\((total|amount|cost|price)" src/modules`.
- [ ] A rate limiter that fails open (Redis down) is documented per route as a deliberate choice, with the compensating control named (D-SEC-03).

## Output

Verdict (Approve / Request changes / Comment) + a list of findings: critical, security, functional, data/migration, contract, testing gap, docs gap, suggested patch. A critical finding **blocks** go-live.

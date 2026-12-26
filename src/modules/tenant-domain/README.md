🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# tenant_domain

Tenant hostname/subdomain → tenant mapping for **host-based public routing**,
ported from awcms-micro (epic #555). Registered as a `type: "domain"` module in
`src/modules/index.ts`.

This module lets a tenant register the public hostnames/subdomains that resolve
to it, prove ownership (manual-first), and choose one active **primary** domain.
It is the data + resolver seam a future host-resolved public content route
family (a `/news`-style surface) will read to answer "which tenant does this
`Host` header belong to?" **without** a `tenantCode` in the path.

It is **additive**: ADR-0009's existing path-based `/blog/{tenantCode}` routing
is untouched and remains the mechanism for those routes. `src/middleware.ts` is
not modified — host resolution is a per-public-route concern, so the login /
Turnstile / CSP guarantees are unchanged.

## What shipped

| Area            | Detail                                                                                                                                                                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema          | `awcms_tenant_domains` (migration **046**) — tenant-scoped, `ENABLE`+`FORCE ROW LEVEL SECURITY`, one primary/tenant; migration **1040**: one verified row per hostname in the deployment, one live row per hostname and tenant (case-insensitive).                           |
| Permissions     | migration **047** — `tenant_domain.domains.{read,create,update,delete,verify,set_primary}`.                                                                                                                                                                                  |
| Host lookup     | migration **048** — `awcms_resolve_tenant_domain_lookup(text)` `SECURITY DEFINER`, owned by a dedicated `NOLOGIN`/`NOSUPERUSER`/`NOBYPASSRLS` `awcms_domain_bootstrap` role with a scoped `FOR SELECT` policy; `EXECUTE` revoked from `PUBLIC`, granted only to `awcms_app`. |
| Management API  | `GET/POST /api/v1/tenant/domains`, `GET/PATCH/DELETE .../{id}`, `POST .../{id}/verify`, `POST .../{id}/set-primary`.                                                                                                                                                         |
| Admin screen    | `/admin/tenant/domains` (SSR read + client-side `fetch` mutations, `tenant_domain.domains.read`-gated).                                                                                                                                                                      |
| Public resolver | `src/lib/tenant/public-host-tenant-resolver.ts` (additive; coexists with ADR-0009).                                                                                                                                                                                          |
| Optional DNS    | `infrastructure/cloudflare-dns-adapter.ts` — env-gated, absent-safe, **not wired into any route**.                                                                                                                                                                           |

## Data model (`awcms_tenant_domains`)

- `hostname` (raw, case preserved) + `normalized_hostname` (`lower(btrim(...))`,
  kept in sync by a CHECK). Two partial unique indexes (migration 1040): one live
  row per hostname **within a tenant**, and one **verified** row per hostname in
  the whole deployment (`active`, or `suspended` with `verified_at`). A claim
  that is `pending_verification` or `failed` holds nothing: another tenant may
  add the same hostname, and whoever proves control of the zone gets it. A soft
  delete frees the hostname.
- `domain_type` (`subdomain`|`custom_domain`), `route_mode`
  (`canonical`|`legacy_blog`, laid down for forward compatibility, not consumed
  by any resolver yet).
- `status` (`pending_verification`|`active`|`suspended`|`failed`); soft delete
  (`deleted_at`/`deleted_by`/`delete_reason`) is a separate "does not resolve"
  state, not folded into the enum.
- `is_primary` + `redirect_to_primary`; one active primary per tenant (partial
  unique index).
- `verification_method` + `verification_record_name`/`verification_record_value`
  (the **public** DNS record the tenant publishes — never a secret).
  `verification_token_hash` is an internal bearer-token hash and is **never**
  selected/returned by any code in this module.

**No column ever stores a DNS provider API credential.** The Cloudflare
adapter's token/zone come only from `TENANT_DOMAIN_CLOUDFLARE_*` env vars.

## Tenant domain management API

All endpoints are authenticated, tenant-scoped, and guarded at the
identity-access chokepoint (`authorizeInTransaction`, default-deny ABAC) inside
`withTenant`. Every query runs under RLS `FORCE` (defense in depth over the
explicit `tenant_id` filter) — **never** through the `SECURITY DEFINER` function
(that is reserved for the anonymous public resolver).

- `hostname` is **immutable** after create (re-pointing means delete + recreate)
  and `is_primary` is never settable through the generic `PATCH` — the only path
  to primary is the atomic `POST .../set-primary`. `PATCH` can never set
  `status: "active"` (use verify).
- `409 HOSTNAME_CONFLICT` on create means this tenant already has the hostname; a
  hostname another tenant uses is accepted as a claim, with no hint. On verify it
  means the DNS proof is good but the hostname is verified elsewhere: nothing
  changes, the attempt is audited, and it can be repeated after the holder gives
  the hostname up. Unknown/cross-tenant/deleted ids → generic `404`.
- `verify` and `set-primary` require an `Idempotency-Key` and are audited, even
  though neither is classified `HIGH_RISK` (same posture as other status-flip
  actions). `verify` looks up the server-minted TXT record outside any
  transaction and activates only on an exact match (ADR-0106).
- `set-primary` is atomic (unset-old-then-set-new inside one transaction) and
  maps the concurrent first-time-primary race to `409 CONCURRENT_UPDATE`.

## Public host resolver (the seam)

`resolvePublicTenantFromRequest(sql, request|host, config, deps?)` orchestrates:

0. `mode === "tenant_code_legacy"` → `null` immediately (operator opted out of
   any default-tenant guess).
1. host lookup (`resolvePublicTenantByHost`) — only when `mode ===
"host_default"`, via the migration 048 `SECURITY DEFINER` function.
2. `PUBLIC_DEFAULT_TENANT_ID` → 3. `PUBLIC_DEFAULT_TENANT_CODE` → 4.
   `awcms_setup_state.tenant_id` → 5. `null`.

Steps 2–4 (the safe fallback) run for every mode **except**
`tenant_code_legacy`; an unset mode (offline/LAN default) keeps the full
fallback. Only `domain_status === 'active' && tenant_status === 'active'`
resolves — every other case returns an identical `null`, in exactly one DB round
trip (no timing side-channel). `X-Forwarded-Host` is read only when
`config.trustProxy` is true.

## Not yet available (deferred, documented)

- **Host-resolved public content routes.** The resolver + lookup function +
  directory + admin API are complete and tested, but no public route consumes
  `resolvePublicTenantFromRequest` yet — that needs the blog_content/news_portal
  public render routes plumbed through it (news_portal deferred its own
  `/news/**` routes for the same reason). Wiring it is a clean follow-up; the
  seam is stable.
- **Cloudflare DNS automation for CUSTOM domains.** The TXT/CNAME verification
  half of the adapter still has no caller — custom-domain ownership proof remains
  manual (`POST /api/v1/tenant/domains/{id}/verify`).

  Platform **subdomains** ARE automated: see §Subdomain DNS reconciliation below.

## Subdomain DNS reconciliation

`bun run tenant-domain:dns:sync` reconciles active `domain_type = 'subdomain'`
rows to serving A/CNAME records in the managed Cloudflare zone, via
`ensureServingRecord` on the `TenantDomainDnsProvider` port. Adding a tenant
subdomain is an INSERT; the next pass makes it resolve.

Why a job rather than a call inside `POST /api/v1/tenant/domains`: a DNS write is
slow and externally owned, so putting it in a tenant's request would block on
Cloudflare, and a failure would leave a row whose domain never resolves with
nothing to retry it. A pass is idempotent, so it also heals a record edited by
hand in the dashboard.

Two behaviours worth knowing:

- A drifted record is **moved** (`PUT`), never joined by a second record —
  two A records for one hostname round-robin traffic between the old and new
  target, which reads as an intermittent outage rather than a misconfiguration.
- **Nothing is ever deleted.** A suspended or soft-deleted domain is skipped,
  leaving a stale record pointing at the platform (visible, harmless) rather than
  having an automated job issue destructive DNS writes.

Custom domains are excluded by construction: they are hostnames the platform does
not own, so their records are not ours to write.

Config (all absent-safe — unset means the job exits without touching the
database): `TENANT_DOMAIN_DNS_PROVIDER=cloudflare`, the
`TENANT_DOMAIN_CLOUDFLARE_*` credentials, and `TENANT_DOMAIN_SERVING_TARGET`.
There is deliberately no default target: guessing it points every tenant
subdomain at a wrong address. `--dry-run` reports intended changes.

The worker holds `SELECT` only on `awcms_tenant_domains` (`sql/069`) — the job
writes nothing back, so a compromised worker cannot alter the hostname->tenant
mapping that decides whose content a visitor is served.

## Ownership of a hostname, and what remains

A hostname goes to the tenant that proves control of its DNS zone (ADR-0106):
the TXT value is minted by the server for each row, so a deleted hostname cannot
be taken over by a tenant that merely adds it again, also when its DNS still
points at the platform. A claim that proves nothing blocks nobody.

What remains: a verified hostname stays with its tenant until that tenant deletes
the mapping, also after the domain itself was sold. The new owner of the domain
gets `409 HOSTNAME_CONFLICT` at verify, and the operator settles it with the old
tenant. The proof is not repeated after activation.
The log line `tenant_domain.verification_conflict` names the refused tenant and
the hostname.

A row activated before ADR-0106 was never proved by DNS, and still holds its
hostname. This query, run as an operator, lists such rows:

```sql
SELECT id, tenant_id, normalized_hostname, status
FROM awcms_tenant_domains
WHERE deleted_at IS NULL AND status IN ('active', 'suspended')
  AND (verification_method IS DISTINCT FROM 'dns_txt'
    OR verification_record_value IS NULL);
```

## Tests

- `tests/tenant-domain-module.test.ts` — descriptor ↔ migration 047 parity.
- `tests/tenant-domain-validation.test.ts` — create/update validation.
- `tests/tenant-domain-dns-config.test.ts` — provider/timeout config.
- `tests/cloudflare-dns-adapter.test.ts` — DNS-record input validation + the
  absent-safe resolver.
- `tests/public-host-tenant-resolver.test.ts` — `normalizePublicHost` +
  resolution-order branching (mocked deps, no DB).
- `tests/integration/tenant-domain.integration.test.ts` — DB-gated: directory
  CRUD/verify/set-primary, unproven claims and the one verified row, soft-delete reuse,
  one-primary-per-tenant, and **RLS proven under `awcms_app`** (direct SELECT
  returns 0 rows without tenant context; the `SECURITY DEFINER` lookup resolves
  an active domain and never exposes a secret column).
- `tests/integration/tenant-domain-routes.integration.test.ts` — DB-gated: the
  real handlers with two tenants that want one hostname.

🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# visitor_analytics

Privacy-first human visitor statistics for admin and public routes, in both
online and offline/LAN configurations. Ported from **awcms-micro** (epic
#617-#624) as a standalone, additive module.

`type: "system"` — like `reporting`/`logging`, human visitor telemetry is
platform/observability infrastructure every tenant shares the mechanism of, not
a tenant-facing business feature. Higher volume and different retention/privacy
needs than `reporting`/`logging` are exactly why it is its own module.

## Privacy posture (the whole point of this module)

- **Off by default.** A fresh install collects nothing until an operator sets
  `VISITOR_ANALYTICS_ENABLED=true`. That software switch is never itself the
  lawful-basis/consent decision required by UU PDP — it only enables the
  mechanism.
- **Identifiers are per-tenant salted-hashed, never raw.** The anonymous
  visitor-key cookie, IP address, and user-agent are stored only as
  `HMAC-SHA256` (`domain/visitor-key.ts`), keyed by `VISITOR_ANALYTICS_HASH_SALT`
  **and bound to the tenant id** (a `\0` domain separator folds `tenantId` into
  the HMAC). Two properties fall out: cross-DEPLOYMENT rainbow-table resistance
  (the salt), and cross-TENANT unlinkability (the tenant binding) — the same
  browser/IP/user-agent yields DIFFERENT hashes across tenants sharing one
  origin, so the raw hash columns of two tenants cannot be correlated at the
  storage layer. A real salt of **≥ 16 chars** is **required** when the module
  is enabled (`scripts/validate-env.ts` enforces both non-placeholder and the
  minimum length).
- **Raw detail is an explicit, independent opt-in, gated through ABAC.**
  `ip_address` (raw) and `login_identifier_snapshot` are only ever populated
  when `VISITOR_ANALYTICS_RAW_IP_ENABLED=true` / for authenticated sessions; the
  public ingest path here never populates either (anonymous-only). Reading raw
  detail over the API / dashboard needs the separate
  `visitor_analytics.raw_detail.read` permission, and that field decision is
  routed through the **ABAC evaluator** (`evaluateFieldAccessInTransaction`),
  not a bare permission-set membership check — so a `deny` DSL policy on
  `raw_detail.read` is honored (deny-overrides-allow). Applied uniformly across
  `GET /sessions`, `GET /events`, and `/admin/analytics`; the actual field
  omission happens once, server-side, in `domain/analytics-response-shaping.ts`.
- **Nothing sensitive is ever persisted.** `domain/path-sanitizer.ts` strips
  token/secret query params (fail-safe: an unparseable path drops its whole
  query string) before a path reaches `path_sanitized`; `domain/referrer.ts`
  keeps only a bare hostname. No request body, cookie, Authorization header, or
  query-string secret is stored, including the two `jsonb` catch-alls
  (`user_agent_parsed`, `geo`), which hold only derived/parsed values.
- **Retention-based lifecycle.** These are log-like, high-volume rows (no soft
  delete). Retention purge (`application/retention-purge.ts`) deletes events
  past `eventRetentionDays`, clears session raw detail past
  `rawDetailRetentionDays`, **deletes sessions idle for 13 months, anonymises
  sessions idle for 90 days** (below), and deletes rollups past
  `rollupRetentionDays` (730 by default, descriptor
  `visitor_analytics.visitor_daily_rollups`, Issue #1397).
- **A restricted person is skipped** (ADR-0203, Issue #2463). While a restriction is
  `requested` or `applied`, the events and sessions that name the account are not deleted,
  cleared or anonymized. Rows without an account are purged by age, and the public beacon
  records none today. A row already marked `[erased]` by the person's own erasure is not held.
  There is no database floor for these tables.

## Session retention (Issue #1686, owner decision K19, 6 Dec 2026)

`awcms_visitor_sessions` is class "Telemetri" in the epic #1397 retention table:
**anonymise the hashes and the address after 90 days, delete the row after 13
months, keep the rollups.** It is registered as the delegated
`visitor_analytics.visitor_sessions` `dataLifecycle` descriptor (the second of this
module, beside `visitor_analytics.visit_events`); the executor is the existing
`bun run analytics:purge`, not a new job.

| Stage      | When (idle = since `last_seen_at`)                                                                          | What happens                                                                                                                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Raw detail | `VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS` (default 30)                                                  | `ip_address` and `login_identifier_snapshot` set to NULL (existing behaviour; only populated on opt-in)                                                                                                                |
| Delete     | `VISITOR_ANALYTICS_SESSION_RETENTION_DAYS` (default 395 = 13 months; floor 395, ceiling 730)                | row deleted, only when no `awcms_visit_events` row references it                                                                                                                                                       |
| Anonymise  | `VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS` (default 90; floor 90, never later than the delete window) | `visitor_key_hash`, `ip_hash`, `user_agent_hash`, `ip_address`, `login_identifier_snapshot`, `identity_id`, `city`, `region` erased in ONE statement; `visitor_key_hash` is NOT NULL so it becomes `anonymized:<uuid>` |

Kept on an anonymised row, until it is deleted: `area`, `browser_*`, `os_name`,
`device_type`, `is_human`, `bot_reason`, `country_code`, `timezone`, the timestamps.
`awcms_visitor_daily_rollups` is **never touched** by these stages (tested). An
anonymised row is recognised by its data (the `anonymized:` prefix), not by a flag
column that could disagree with it.

- **Database floor for `awcms_worker` (`sql/610`).** The worker's UPDATE on the
  table is column-only (it cannot write `last_seen_at`, the age every floor rests
  on); `awcms_visitor_sessions_worker_guard` allows the raw address and snapshot
  only to be erased and the hashes/identity/city/region only by anonymising the
  whole row once idle for 90 days, with `visitor_key_hash` exactly `anonymized:` plus a lowercase uuid (a bare prefix would be a covert write channel); a RESTRICTIVE DELETE policy refuses any row idle
  for under 395 days. Pinned exactly and probed by `security:readiness`. The
  window env vars are clamped to the same bounds
  (`domain/session-retention-windows.ts`), so a misconfiguration is the stated
  behaviour rather than a failing job. `awcms_app` (on-demand purge endpoint,
  subject erasure) is not bound by the worker guard.
- **Events and raw detail follow the anonymise window (Issue #1767).**
  `awcms_visit_events` carries `ip_hash`, `user_agent_hash`, `identity_id`, geo and
  the link to its session, so `VISITOR_ANALYTICS_EVENT_RETENTION_DAYS` and
  `VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS` may not exceed the EFFECTIVE
  anonymise window (90 by default, or the operator's longer
  `SESSION_ANONYMIZE_AFTER_DAYS`, itself capped by the delete window). A larger
  value is **refused by `config:validate`** with a message naming the bound, and
  the purge clamps it again (`resolveEventRetentionWindows`), so an absurd number
  never reaches `make_interval`. `ROLLUP_RETENTION_DAYS` is aggregate data and is
  not bounded by this. Existing deployments with a value above the bound must
  lower it; there is no migration.
- **Legal hold.** A hold on either `visitor_analytics.visitor_sessions` or
  `visitor_analytics.visit_events`, or a tenant-wide hold, skips the whole purge.
- **Clock.** The session stages compare with the database clock, not the
  application's `now`.
- **One tenant's failure no longer stops the others.** `analytics:purge` counts
  and names a tenant whose purge throws, continues with the rest and ends
  `partial` (non-zero exit). It used to rethrow on the first one.
- **Not in scope / open.** Backups taken before the 90-day mark keep the hashes
  for as long as the operator keeps those backups. `country_code` and `timezone`
  are retained on anonymised rows as coarse; clearing `city`/`region` too goes
  beyond the owner's literal "hash/IP" and is flagged as an open decision.
  Rollup computation for a back-filled `--date` older than 90 days would count
  anonymised sessions as distinct visitors. The `awcms_visit_events` descriptor
  is unchanged (90 days).

## Schema (migrations 049 / 050 / 051)

- `049` — permission catalog seed (8 permissions).
- `050` — `awcms_visitor_sessions`, `awcms_visit_events`,
  `awcms_visitor_daily_rollups`. All `ENABLE`+`FORCE ROW LEVEL SECURITY` with a
  `tenant_isolation` policy, tenant_id-first composite indexes, and least-
  privilege `awcms_worker` grants for the scheduled jobs. `awcms_visit_events`
  carries a **cross-tenant-safe composite FK** `(tenant_id, visitor_session_id)`
  → `awcms_visitor_sessions (tenant_id, id)` (a plain `id` FK would silently
  cross tenants). `identity_id` stays a plain nullable FK — the public ingest
  never populates it.
- `051` — the `(tenant_id, visitor_key_hash, area, last_seen_at)` session
  find-or-create lookup index (deliberately NOT unique: one visitor accumulates
  multiple sessions over time).

## Collection: a PUBLIC ingest endpoint (not middleware)

**Port adaptation.** awcms-micro collected telemetry from `src/middleware.ts`
(observing every server request). This base keeps `src/middleware.ts`
**untouched** (its login/Turnstile/CSP guarantees are unchanged) and exposes the
same collector logic as an additive, opt-in **public beacon**:

`POST /api/v1/analytics/collect` (anonymous, no auth) — the client posts
`{ tenantCode, path, referrer? }`. The endpoint resolves the tenant from
`tenantCode` against the **RLS-free** `awcms_tenants` root (ADR-0009, exactly
like the `/blog/{tenantCode}` public routes — so **no SECURITY DEFINER** is
needed), then records a privacy-preserving page view via
`application/collector.ts`. IP/user-agent come from the request's own headers
(never the body). It is fire-and-forget (always `202`) and records **public-area
page views only** — an anonymous beacon cannot prove an admin/API request, so it
is not allowed to pollute admin/api analytics.

**Abuse backstop.** Because it is an unauthenticated DB write, the beacon is
fronted by a **per-IP rate limit** (the shared `checkRateLimit` in-process
fixed-window limiter, the same one `auth/login.ts` and `setup/initialize.ts`
use) before any database work — so a client holding a public `tenantCode`
cannot flood unbounded session/event rows or poison a tenant's aggregates. The
key is the client IP only (never the tenant), so a `429` reveals nothing about
tenant existence; a `path` over `MAX_PATH_LENGTH` (2048) is rejected before
storage. Tunable via `VISITOR_ANALYTICS_COLLECT_RATE_LIMIT_MAX` /
`_WINDOW_SEC` (defaults 120 req / 60 s per IP).

**Optional origin binding.** `VISITOR_ANALYTICS_BEACON_ORIGIN_BINDING=true`
(default `false`) records a cross-origin beacon only when its `Origin` is an
active domain of the tenant named by `tenantCode`; otherwise it answers `202`
without recording. See `docs/awcms/visitor-analytics.md`.

## API (authenticated, ABAC-guarded)

All under `/api/v1/analytics`, gated at the identity-access chokepoint
(`authorizeInTransaction`):

| Endpoint                                            | Permission                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------------- |
| `GET /summary\|pages\|devices\|locations\|security` | `visitor_analytics.dashboard.read`                                      |
| `GET /realtime`                                     | `visitor_analytics.realtime.read`                                       |
| `GET /sessions`                                     | `visitor_analytics.sessions.read` (+ `raw_detail.read` for raw fields)  |
| `GET /events`                                       | `visitor_analytics.events.read` (+ `raw_detail.read` for raw fields)    |
| `GET\|PATCH /settings`                              | `visitor_analytics.settings.read` / `.update`                           |
| `POST /retention/purge`                             | `visitor_analytics.retention.purge` (Idempotency-Key, `critical` audit) |

List endpoints use this base's full-precision text keyset cursor
(`_shared/keyset-pagination.ts`) — the directories build the cursor from the
row's own `to_char(... US ...)` microsecond text, never a floored JS `Date`.

## Jobs

- `bun run analytics:rollup` (`scripts/visitor-analytics-rollup.ts`) —
  idempotently recomputes the previous UTC day's `awcms_visitor_daily_rollups`
  per active tenant.
- `bun run analytics:purge` (`scripts/visitor-analytics-purge.ts`) — enforces
  retention per active tenant.

Both run on the shared job runner (advisory lock, timeout, cancellation, JSON
telemetry) as the least-privilege `awcms_worker` role; pure PostgreSQL, safe in
offline/LAN. Use `--dry-run` first for the purge.

## Admin screen

`/admin/analytics` (`visitor_analytics.dashboard.read`). **Port adaptation:**
awcms-micro's client-`fetch` SPA dashboard is rendered **server-side** here (the
same SSR-read-then-render pattern `admin/offices.astro` uses) — this base has no
i18n framework or `components/ui/` library. No client script, no CSP surface.

## Port drops / deferrals (documented, not silent)

- **data_lifecycle coupling RE-WIRED (ADR-0037).** The `data_lifecycle` module
  is now ported to this base, so the `dataLifecycle` descriptor
  (`visitor_analytics.visit_events`, delegated) and the `LegalHoldGuardPort` gate
  are RE-ADDED. An active hold covering `visitor_analytics.visit_events`
  (descriptor-scoped or tenant-wide) skips the **entire** purge — events AND
  steps 2-5 (session raw-detail clearing, session deletion, session
  anonymisation, rollup deletion) — preserving all analytics data. Since Issue
  #1686 a hold on `visitor_analytics.visitor_sessions` has the same effect, and since
  Issue #1397 a hold on `visitor_analytics.visitor_daily_rollups` too. This is deliberately broader than awcms-micro
  (which gated only the events DELETE): steps 2-4 also destroy litigation-relevant
  data (IP/login snapshot, aggregates), so over-preserving under a hold is the
  safe default. The concrete adapter is injected at the two composition roots
  (`POST /api/v1/analytics/retention/purge` and `scripts/visitor-analytics-purge.ts`).
- **news_portal preset wiring DEFERRED.** awcms-micro's
  `news_portal_full_online_r2` preset enables this module. This base's
  `news_portal` was ported without that wiring and is **not modified** here;
  this module ships standalone.
- **Geolocation** is country-only from Cloudflare's `CF-IPCountry`
  (`domain/geo-enrichment.ts`), only when both `VISITOR_ANALYTICS_GEO_ENABLED`
  and `VISITOR_ANALYTICS_TRUST_CLOUDFLARE` are true; region/city/timezone are
  always null (no paid/local GeoIP source). Never makes an external network
  call.

## Configuration

See `domain/visitor-analytics-config.ts` and the `# Visitor Analytics` block in
`.env.example`. All vars are `VISITOR_ANALYTICS_*`, optional, privacy-first
off-by-default.

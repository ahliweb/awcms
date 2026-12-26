🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0186-private-media-objects-are-a-visibility-class-of-the-registry-served-only-by-a-bounded-presigned-get-under-a-separate-download-permission.id.md)

# ADR-0186 — Private media objects are a `visibility` class of the registry, served only by a bounded presigned GET under a separate download permission

- **Status:** Accepted
- **Review:** accepted by the owner on 2026-12-08 with the recommendation on each open question; the answers are in the Owner decisions section. This change itself has no code and no migration.
- **Date:** 2026-12-08
- **Decision maker:** ahliweb (owner). Decided 2026-12-08 00:16 WIB, recorded on Issue #1745: the private object class is admitted as a capability of this repository, "ADR admission first". This ADR is that admission; the owner accepts its details separately.
- **Related:** Issue [#1745](https://github.com/ahliweb/awcms/issues/1745) (this decision; the downstream tracker is ahliweb/awcms-one#420 item A), [ADR-0036](0036-media-library-module-admission-ownership-inversion.md) (media_library owns the registry and the capability), [ADR-0056](0056-media-library-admin-surface.md) (object lifecycle and `/admin/media`), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.md) (authorize through `authorizeInTransaction`), [ADR-0006](0006-offline-first-sync-outbox.md) (outbox; providers outside a transaction), Issue #1120/#1132 (jobs receive the secrets their import graph can reach), `sql/152` (the precedent for a separately grantable high-risk media permission).

## Context

A downstream embed of this repository needed media that has **no permanent public URL** and is served only through a short-lived, credential-bearing link. It carries that as a standing local divergence in a migration band that sorts after every upstream file (migrations `880`, `881`) plus four edited files. Every one of them can conflict at the next subtree pull (Issue #1745). The owner decided to adopt the capability here.

What the code does today, verified at `origin/main`:

- **The registry has exactly one class of object: public.** `awcms_news_media_objects.public_url` is `text NOT NULL` (`sql/041`) and is built at row creation from `NEWS_MEDIA_R2_PUBLIC_BASE_URL` plus the object key. Every object is written to one bucket that the deployment serves through that base URL.
- **"Safe to reference" is a function of `status` only.** `isNewsMediaObjectSafeForPublicReference(status)` (`media-object-directory.ts`) is true for `verified` and `attached`. It has no notion of visibility, and it is the rule behind `media-reference-safety.ts`, `media-library-port-adapter.ts`, and the reference gates of `blog_content` (post, page, homepage section, ad placement, video thumbnail, institution logo, SEO image), `seo_distribution`, `social_publishing` and `theming`.
- **Reading metadata is a low bar.** `media_library.media.read` gates `GET /api/v1/media/objects`, which resolves references and is satisfiable by a machine credential (the header of `sql/152` already records that this read surface is public-facing). A permission that is safe to hand to a machine for _reading metadata_ must not also mint a link that serves private bytes.
- **There is no presigned GET.** `media-r2-client.ts` has `presignUploadUrl` (a local HMAC computation, no network call) and a capped streaming `getObject` for server-side verification. Nothing hands bytes to a browser.
- **The bucket is the public boundary.** A bucket exposed through a custom domain serves every key in it. A private object cannot simply be a row with a flag in that bucket: one routing rule, one cache rule or one mistaken ACL makes it public.
- **Jobs and imports.** `media-reference-safety.ts` must stay free of the credential-bearing config files because `blog:legacy:import` imports it, and `ops/run-job.sh` hands a job every secret its import graph reaches (`tests/jobs-env-scoped-reach.test.ts` holds this).

## Decision

### 1. A `visibility` class on the existing registry row

`awcms_news_media_objects` gets `visibility text NOT NULL DEFAULT 'public'` with `CHECK (visibility IN ('public','private'))`. Existing rows become `public` (a metadata-only change). It is **not** a boolean (a third class can be added by a widened CHECK) and it is **not** a second table: the lifecycle, orphan reconciliation, purge, RLS, `owner_*` columns and the hard composite FK from ad placements all stay in one place.

### 2. `public_url` becomes nullable, bound by a CHECK

`public_url` drops `NOT NULL`, and one CHECK ties it to the class: `(visibility = 'public' AND public_url IS NOT NULL) OR (visibility = 'private' AND public_url IS NULL)`. A private object has **no** URL of any kind in the row: no placeholder that must not be served, no "internal" URL a consumer could render by mistake. The public base URL is never applied to a private key.

### 3. Private bytes live in a separate private bucket

A private object is written to a **separate R2 bucket** that has no public domain (`NEWS_MEDIA_R2_PRIVATE_BUCKET`, with its own access key pair scoped to that bucket). The row's `bucket_name` records which bucket holds it; the key shape (`news-media/{tenantId}/{yyyy}/{mm}/{uuid}.{ext}`) is unchanged, so the existing key CHECK still holds. The private credentials are read **only** in `media-r2-config.ts`; `media-r2-public-config.ts` carries numbers only (below). `media-r2-separation.ts` gains violations: private bucket equal to the public bucket, and private bucket equal to the `sync-storage` R2 bucket. Readiness fails closed: a deployment without a private bucket reports private media as **unavailable**, and an upload session asking for `private` is refused.

### 4. Visibility is set once, at creation

`visibility` is chosen when the upload session creates the row and **cannot change afterwards**. A trigger refuses any UPDATE of the column. Making a private object public would need a copy into the public bucket and a new row; making a public object private cannot recall URLs already served or cached. Both are a new object, never a flag flip. A private object also **cannot be `attached`** (the existing `owner_consistency_check` ties `attached` to a public consumer): `CHECK (visibility = 'public' OR status <> 'attached')`, so even a buggy consumer cannot attach one.

### 5. A separate permission: `media_library.media.download`

A new tenant-scope permission, action `download`, activity `media`, declared in `module.ts`, seeded by migration, listed as HIGH-RISK in `access-control.ts` next to `adjudicate_rights`. `media.read` is **not** enough, for the reason in Context: it is the metadata bar and is satisfiable by a machine credential on a public-facing read surface. Minting a link that serves private bytes is a different and higher-value capability, so a machine credential holds it only if someone grants it on purpose. It follows the `sql/152` seeding precedent (a tenant-scope row; a new tenant's `owner` receives it through the blanket grant; no other role receives it by default).

### 6. A bounded presigned GET, minted by one endpoint

`POST /api/v1/media/objects/{id}/download-url`, body `{ "ttlSeconds"?: integer }`, response `{ "url": string, "expiresAt": string }` with `Cache-Control: no-store`.

- Authorization is `authorizeInTransaction` with `media_library.media.download` (default-deny, ABAC, tenant context, RLS FORCE on the read).
- Eligible objects: same tenant, `visibility = 'private'`, `status = 'verified'` (a private object is never `attached`, section 4), not soft-deleted. Not found, other tenant, soft-deleted and not yet verified all answer one uniform `404` (no existence oracle). A **public** object answers `409 MEDIA_NOT_PRIVATE` (the caller already holds its `public_url`, and nothing is revealed).
- The URL is signed against the **private** bucket with `method: GET`, the stored `mime_type` as `response-content-type`, and `response-content-disposition: attachment` fixed by the server (a client cannot choose inline rendering of stored bytes).
- **TTL.** Config `presignedDownloadTtlSeconds` (default 300) lives in `media-r2-public-config.ts` beside the other TTLs (a number, not a secret) with the ceiling `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` (default 900). `media-r2-config.ts` carries `boundPresignedDownloadTtlSeconds` (the request value clamps to the ceiling; absent, zero, negative or non-integer takes the default) and `isPresignedDownloadTtlTooLong` (a `security:readiness` warning when the deployment value exceeds the ceiling). The response states the granted TTL, so a clamped request is visible, never an error. **Implementation note (S2 audit, PR #1875):** 900 s is also an ABSOLUTE ceiling in code (`NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS`): the environment variable can only lower it, the effective ceiling is `min(env, 900)`, and `security:readiness` and `config:validate` report a value above 900.
- **Sequence.** Signing is a local HMAC (no network, so ADR-0006 is not engaged). The handler authorizes and writes the audit row in one transaction, commits, and **only then** signs and returns. A failure after commit leaves an audit row without a link (over-audit); the reverse (a link with no audit row) cannot happen.
- **Audit.** One row per mint, action `media.download_url.minted`, with object id, granted TTL, actor kind (person or machine credential) and the clamp flag. Never the URL, its signature, the key or the filename. A denial writes the normal authorization decision-log row.
- **Rate limit.** Per principal and tenant, and per object, through `src/lib/security/rate-limit.ts`, keyed on the authenticated principal and not on a value the caller chooses. Defaults in Owner decision 3. **Implementation note (S2 audit, PR #1875):** the shared limiter fails OPEN when Redis is configured but unreachable (ADR-0066, right for login). This endpoint opts into `onBackendError: "local"` and falls back to the in-process counter, so a Redis outage never removes the only brake on minting bearer links (per instance, so up to N times the limit with N replicas until Redis returns). The default for every other caller is unchanged.
- **Idempotency.** No `Idempotency-Key`: the call changes no resource state, and a replay mints a new short-lived link and a new audit row by design. This is stated in the OpenAPI operation so a client does not expect replay semantics. Upload-session creation keeps its existing idempotency, and `visibility` joins its request fingerprint.

### 7. Reference safety takes visibility, and a private object is never a public reference

`isNewsMediaObjectSafeForPublicReference` takes the row's `{status, visibility}` and is true only for `visibility = 'public'` and a safe status. `fetchNewsMediaObjectById` and its siblings return `publicUrl: string | null`, so the type change forces every consumer to a compile-time decision instead of a runtime surprise. `resolveMediaReferences` never returns a private object (the DTO's `publicUrl` stays a non-null `string`, because only public objects reach it). The change reaches every call site listed in Context: the port adapter, `blog_content` (reference gates, homepage sections, ad placements, `institution-logo-reference-gate`, `video-news-thumbnail-reference-gate`, `news-media-reference-gate`, SEO rendering), `seo_distribution`, `social_publishing` and `theming`. `media-reference-safety.ts` keeps importing neither `managed-media-readiness`, `media-r2-config` nor `media-r2-separation`. The database repeats the rule where it can: `status <> 'attached'` for a private row (section 4).

### 8. Reconciliation, purge and lifecycle follow the row's bucket

`news-media:reconcile`, the orphan sweep and the registry purge pick the bucket and client from the row's `visibility`. Listing a tenant prefix for orphan-in-R2 detection runs against **both** buckets. A deployment with the private bucket unset skips private rows and reports them, never deleting through the wrong bucket. Soft delete, restore and purge keep their existing permissions; `media.download` does not imply any of them. **Implementation note (S3):** the job holds the private key pair (moved from `WEB_ONLY` to `JOB_SCOPED` for `news-media:reconcile` alone) and reads it in `private-media-job-storage.ts`, which carries the checks a job can make with what it holds (block enabled, four settings, private bucket and key pair each different from the public ones) and deliberately omits the comparison with `sync-storage`'s pair, which would hand the job two more secrets; that comparison stays with the web process and `security:readiness`. Private rows are reconciled only against the bucket they were recorded in; the rest are skipped and counted (`privateRowsSkipped`). The registry purge needs no change: its tombstone is keyed by the (uuid) object key, so it protects private bytes for 30 days too. No migration was needed. Upload-session creation has no `Idempotency-Key` today, so section 6's "`visibility` joins its request fingerprint" has no fingerprint to join.

### 9. Migrations, in the `890`-`899` range

Issue #1745 reserves `890`-`899` (`880`/`881` are taken by Issue #1842). The downstream ledger rows are **renamed** at the sync that adopts this, and the file contents are **byte-identical** to the downstream files (the acceptance criterion), so the first two files carry exactly what the downstream pair carries and everything new goes in a third:

- migration `890` the `visibility` column, nullable `public_url`, the binding CHECK (byte-identical to downstream `880`).
- migration `891` the `media_library.media.download` permission (byte-identical to downstream `881`).
- migration `892` the hardening this ADR adds: the set-once trigger (section 4) and `CHECK (visibility = 'public' OR status <> 'attached')`.
- migrations `893`-`899` reserved.

The implementer must read the downstream bytes before writing `890`/`891`. Where they differ from sections 1-2 and 5, **the downstream bytes win for 890/891** and the difference is reconciled in `892`. A database that already applied the downstream files needs only the ledger rename (`880` to `890`, `881` to `891`); `892` then applies normally. Applied migrations stay immutable.

### 10. Rollout, tests and security audit

Slices, each its own PR: **S0** this ADR. **S1** migrations `890`-`892`, the directory types, the visibility-aware reference safety and every consumer call site. **S2** private bucket config and separation, the presigned GET client method, the permission, the endpoint, audit and rate limit, OpenAPI. **S3** upload sessions with `visibility`, reconcile and purge across both buckets. **S4** `/admin/media` (a visibility badge, no copy-URL on a private row, a download action only with the permission) and docs. Tests are by mutation: break the control, see the test fail, restore it. Each of these must turn red:

- drop the visibility check in `isNewsMediaObjectSafeForPublicReference`: a private object resolves through the port and through each consumer gate;
- drop the CHECK of section 2, the set-once trigger, or the `attached` CHECK: a direct SQL write succeeds;
- guard the endpoint with `media.read` instead of `media.download`: a read-only credential mints a link;
- remove the clamp, or accept a TTL above the ceiling: the granted TTL exceeds it;
- widen the uniform refusal (distinct bodies or timing classes for missing, foreign, soft-deleted, unverified): an oracle appears;
- sign against the public bucket, or let the public base URL apply to a private key;
- put the URL or its signature into an audit row, a log line or an error;
- let a job import path reach the private credentials (`jobs-env-scoped-reach`);
- route a private row's purge through the public bucket.

Role-bound tests log in as the real role, not as a superuser. `awcms-security-auditor` reviews S2 before merge (a new credential, a new bearer link, a new high-risk permission).

## Rejected options

- **A private key prefix inside the public bucket.** One custom-domain rule, cache rule or ACL mistake makes every private object public, and the public base URL could be applied by a code path that forgot the prefix. Separation by bucket makes "public" a property of the bucket, not of a string.
- **Gate the download with `media.read`.** Rejected: `media.read` is satisfiable by a machine credential on a public-facing read surface (`sql/152`). It would make "can read metadata" equal "can fetch private bytes".
- **Stream the bytes through the application** instead of a presigned GET. It spends app bandwidth and memory on every download, needs its own size and abuse limits, and duplicates what R2 already does with a signed URL. It remains the fallback if a deployment ever cannot reach R2 from the browser.
- **A separate table for private objects.** It would duplicate lifecycle, reconciliation, purge, RLS and the composite FK, and every consumer would need to know two tables.
- **A boolean `is_private`.** Cannot grow to a third class without a column change; the text class with a CHECK can.
- **Mutable visibility.** A public-to-private flip cannot recall URLs already served or cached; a private-to-public flip needs a bucket copy anyway.
- **A placeholder `public_url` for private rows.** The downstream design rejects it for the right reason: a value that "must not be served" is eventually served.
- **Keep the downstream divergence.** Every subtree pull risks a conflict in a migration band and four edited files; the owner chose adoption.
- **Long-lived or non-expiring signed links.** A bearer link is a credential; the shorter the window, the less a leaked link is worth.

## Consequences

- Positive: the downstream embed drops its migration band and four edited files; a private object cannot be referenced by any public surface, enforced in the type system, the reference rule and the database; a link is minted only under a permission a machine does not hold by default; every mint is audited; the TTL has a ceiling and a readiness warning.
- Cost: one new bucket and credential pair per deployment that wants private media; a signature change on the reference-safety function that touches every consumer; reconcile and purge become two-bucket aware; one new high-risk permission.
- Negative: private media is **unavailable** on a deployment without the private bucket (fail closed, by design). A leaked link is valid until its TTL ends; there is no revocation of a signed URL, only the short window.
- Neutral: the frozen public resolution contract (`GET /api/v1/media/objects`) does not change, because private objects never reach it; the admin list and detail responses gain `visibility` and a nullable `publicUrl`, confirmed against the OpenAPI fragment in S1.

## Risks

- **Byte-identity with the downstream files** cannot be verified from this repository. S1 starts by reading them; a difference is reported, not guessed.
- **`attached` CHECK versus existing flows.** Any consumer that marks a private object `attached` now gets a check violation; S1 maps it to a clear refusal and the test plan covers it.
- **Stale links.** Soft-deleting or purging an object does not invalidate a link already minted; it lapses at its TTL.
- **One credential pair per bucket.** The private pair must be scoped to the private bucket only; the readiness check cannot see R2 policy, so the runbook states it and S2 records it as an operator step.
- **Dependency order.** Registry purge (Issue #1819, PR #1840) is open and touches the same rows; S3 rebases on it and does not copy its bucket handling.

## Owner decisions (2026-12-08)

The owner accepted this ADR on 2026-12-08 with the recommendation on each of the four questions (recorded on Issue #1745):

1. **Owner decision 1.** TTL default 300 s, ceiling 900 s (section 6).
2. **Owner decision 2.** A separate private R2 bucket, not a key prefix (section 3).
3. **Owner decision 3.** Rate limit 30 mints per minute per principal and tenant, and 10 per minute per object (section 6).
4. **Owner decision 4.** Existing tenants follow the `sql/152` treatment, with no backfill (section 5).

## Amendments

- **2026-12-26: finalize stores a copy.** For both classes, the bytes finalize verified are written to a new key in the row's own bucket, the row is switched to it in the transaction that marks it `verified`, and the upload is deleted afterwards (or later by reconciliation). An upload URL stays valid for its TTL, so a row must not keep naming the key that URL can write to. Rejected: a conditional or single-use upload (a presigned PUT has no such property), and a later job that compares checksums (it finds a replacement after it was served). The private key pair already signs the uploads, so it needs no new permission. No migration: rows verified earlier keep their key.

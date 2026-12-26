🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# media_library

Tenant-scoped media object registry and upload flow — a System Foundation module
reusable by every website module ([ADR-0036](../../../docs/adr/0036-media-library-module-admission-ownership-inversion.md),
adapting awcms-micro ADR-0026).

## Origin — an ownership inversion, not a fresh port

This module was created by **extracting the media registry out of `news_portal`**.
Before ADR-0036, `news_portal` owned the registry (because the epic that needed
media happened to be the news portal) and exposed it as the `news_media`
capability; a brochure-site tenant (`blog_content` + `tenant_domain`, no news
portal) therefore had no managed media at all.

The coupling lived in the port contract itself
(`NewsMediaPort.isFullOnlineR2ModeActiveForTenant` — a `news_portal` editorial
question), so the port was **split**, not just renamed. `media_library` now owns:

- the registry table `awcms_news_media_objects` (kept its name deliberately — §3
  of the ADR: a hard composite FK from `awcms_news_portal_ad_placements` plus
  three migrations reference it), migrations `041`/`042`/`045`;
- the presigned direct-to-R2 upload/finalize/cancel flow
  (`/api/v1/media/news-images/upload-sessions/*`) with real magic-byte MIME
  sniffing and server-side SHA-256 verification;
- the `news-media:reconcile` background job (command name kept);
- the `media_library` capability (`_shared/ports/media-library-port.ts`,
  `MediaLibraryPort`), consumed by `blog_content` (optional) and `news_portal`
  (required — ad placements FK a media object).

`news_portal` keeps homepage sections + ad placements (and, where ported, the
R2-only editorial preset); it now **consumes** `media_library`.

## Managed-media enforcement (ADR-0036 step 5a) — one-way by construction

"Must this tenant's media references be registry-backed?" is answered by two
halves that both must hold:

1. **Deployment readiness** — `domain/managed-media-readiness.ts`
   (`evaluateManagedMediaReadiness`), pure: R2 enabled, config complete, and
   separated from `sync-storage`'s own `R2_*` credentials. Reason-code strings
   are identical to `news-portal-preset-readiness.ts`'s (the media half was
   carved out of it, and it now composes this).
2. **Per-tenant opt-in** — `application/media-library-tenant-state.ts`
   (`awcms_media_library_tenant_state`, migration `053`, RLS FORCE). The only
   writer is `markManagedMediaEnforced`, called only from the sanctioned entry
   point `application/enable-managed-media-enforcement.ts`, exposed as
   `POST /api/v1/media/enforcement` (permission `media_library.enforcement.enable`).

**Enforcement is one-way.** There is no `disable` action, no unmark function, and
no DELETE against the state table anywhere — a tenant able to switch its own media
validation off is the exploit `sql/043`'s header records as
confirmed-exploitable. The only rollback is a deployment-level `NEWS_MEDIA_R2_*`
change (fail-closed via readiness). Guarded by
`tests/media-enforcement-one-way.test.ts`.

## Upload size cap and browser-side compression (Issue #1221)

**The default maximum size of one uploaded image is 2 MiB (2,097,152 bytes).**
It was 10 MiB. Set `NEWS_MEDIA_R2_MAX_UPLOAD_BYTES` (a positive integer count of
bytes; a malformed value falls back to the default) to change it per deployment
— for example `10485760` to keep the old limit. A deployment that already sets
the variable is unaffected. The same cap applies to every allowed image type;
there is no per-type cap.

**The server is the source of truth, and nothing about that changed.** The
claimed `byteSize` is checked when the upload session is created
(`domain/media-upload-session-validation.ts`, `400 VALIDATION_ERROR` over the
cap), and the real object is measured again at finalize
(`application/media-r2-verification.ts`, which aborts the read past the cap). A
client that skips compression, such as a script calling the API directly, is
simply refused over the cap. There is no server-side image library and the
presigned-upload flow is untouched: the server never decodes an image to
shrink it.

**What the admin uploader (`/admin/media`) does before it sends anything:**

| The chosen file                     | What happens                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Within the cap (any allowed type)   | Uploaded **unchanged**. No quality loss, and its metadata (EXIF, GPS) is kept.                                                                                                                    |
| JPEG, PNG or WebP over the cap      | Re-encoded in the browser until it fits, then uploaded. The session claims the size and type of the **compressed** bytes, never the original's.                                                   |
| GIF over the cap                    | **Refused**, with a message naming the cap. A GIF is never re-encoded: a canvas draws one frame, so re-encoding would silently destroy the animation. A GIF within the cap is uploaded unchanged. |
| Animated WebP or APNG over the cap  | **Refused**, like a GIF: detected from the header bytes (not the claimed type), because a canvas draws one frame. Within the cap it is uploaded unchanged.                                        |
| SVG, or any other type over the cap | Refused. SVG stays excluded from the default allow-list (see §SVG upload safety).                                                                                                                 |

How a JPEG, PNG or WebP is compressed (`src/lib/ui/media-image-compression-plan.ts`,
a pure planner; `media-image-compression.ts` runs the plan;
`media-image-compression-browser.ts` is the thin `createImageBitmap` + canvas
adapter):

- **Decode with the EXIF orientation applied** (`createImageBitmap(file,
{ imageOrientation: "from-image" })`), so a portrait phone photo is not
  uploaded sideways.
- **Output type.** WebP, or JPEG, whichever is smaller. An image with
  transparency is WebP only, so a transparent PNG logo stays transparent
  rather than getting a black box. An opaque JPEG is encoded as both and the
  smaller wins. Where the browser cannot encode WebP (it answers PNG), an
  opaque image falls back to JPEG, and an image with transparency is refused
  rather than flattened.
- **Attempts, in order:** the long edge starts at **2560 px** (never larger than
  the picture itself; **nothing is ever upscaled**) and for each long edge the
  quality steps **0.85, 0.75, 0.65, 0.55, 0.5**; if that is still over the cap
  the long edge steps down to **1920, 1600, then 1280 px** and the qualities run
  again. The first attempt that fits wins. **The floor is 1280 px at quality
  0.5**; a picture already smaller than a step is not shrunk below its own
  size.
- **The file name follows the bytes:** `holiday.png` re-encoded as WebP is sent
  as `holiday.webp`.

**EXIF and GPS are dropped on re-encoding, on purpose.** Drawing to a canvas and
encoding it writes a fresh file with no metadata, so a compressed image carries
no camera data and no location. That is a privacy benefit, and it is only true of
files that were compressed; a file uploaded unchanged keeps whatever it had.

**Failure is explicit.** Nothing oversize is ever sent "in case the server
allows it". The person is told, in their language and naming the cap, when:

- the picture is **still over the cap at the floor** (the message shows the
  smallest size reached);
- the browser has **no `createImageBitmap` or canvas encoder** (an old browser
  can still upload a file that is already within the cap);
- the image has **transparency and the browser cannot encode WebP**;
- the file **could not be decoded**, or has **more than 100 million pixels**
  (a decoded bitmap that large does not fit in a phone tab's memory).

A refused file never creates an upload session, so it leaves no `pending_upload`
row. The compressing state ("Compressing the image in your browser (4.2 MiB)…")
and the result ("Compressed from 4.2 MiB to 1.6 MiB…") are announced through
`aria-live="polite"` regions that hold their space in the layout.

**Not in scope:** server-side thumbnails or variants, video and document
uploads, a per-type cap, and any change to the allowed-type list. Other API
clients (for example `awcms-astro`) must keep their uploads within the cap
themselves; only the admin media screen compresses. Tests: the planner, the
orchestration and the adapter are unit-tested with fakes
(`tests/media-image-compression*.test.ts`); the real-browser behaviour is the
Playwright spec `tests/e2e/media-upload-compression.e2e.ts`, which needs a
server with `NEWS_MEDIA_R2_ENABLED=true` and skips otherwise.

## Lifetime of an upload URL

The presigned upload URL is signed for one object key and one content type, and it stays valid until its TTL runs out. It is not single-use: the holder can send the object again during that window, also after finalize. That does not change what a verified row serves, because **a verified row never names the upload key**:

1. Finalize reads the uploaded object once, checks those bytes, and writes the same bytes (the buffer, not a second read) to a new key in the same bucket. No upload URL was ever signed for that key.
2. The transaction that marks the row `verified` switches `object_key` and `public_url` to the new key. If the copy cannot be written, the answer is `502 PROVIDER_ERROR` and the session stays open for another try.
3. The uploaded object is deleted after the commit. If that fails (`news-portal.upload-session.finalize.cleanup_deferred` in the log), or if something is sent to the upload key later, the object has no row and `news-media:reconcile` removes it as `orphanInR2` once it is older than `NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS`. So an object that arrives at the upload key after finalize can stay for that long (30 days by default, `security:readiness` warns below that) and until the next reconcile run after it; without a scheduled `news-media:reconcile` it stays.

So `objectKey` in the create response is the UPLOAD key. The `news_media.object.verified` audit event names both (`objectKey` and `uploadObjectKey`). Take the final `objectKey` and `publicUrl` from the finalize response or a later read, never from the create response. A replay with the same `Idempotency-Key` returns the same final key. Private objects work the same way inside the private bucket, without a URL. Objects verified before this rule keep their key; their upload URLs have expired. The write uses the bucket's existing key pair, the one that signs the uploads, so no permission is added.

- `NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS` (default 300) sets the window, under the ceiling `NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS` (default and maximum 3600).
- Keep the TTL low. 300 seconds fits one interactive upload; raise it only for a client that really needs more, and keep it well under the ceiling.
- What remains: on the PUBLIC bucket, an object at an upload key can be fetched by whoever knows that key, before it is verified and until it is removed. Nothing in the application links to it. The window for writing to it is bounded by the TTL and by the permission to open an upload session, and object keys are prefixed with the tenant.

## Layout

```
media-library/
  module.ts                                  # descriptor: system, provides media_library, 12 permissions, reconcile job
  domain/
    media-permissions.ts                     # MEDIA_PERMISSIONS (10) + MEDIA_ENFORCEMENT_PERMISSIONS (2)
    media-r2-config.ts                        # NEWS_MEDIA_R2_* config (names kept), separation-from-sync-storage checks
    managed-media-readiness.ts               # evaluateManagedMediaReadiness (media half of preset readiness)
    media-mime-sniffer.ts | media-svg-safety.ts | media-object-key.ts | media-finalize-decision.ts
    media-upload-session-validation.ts | media-reconciliation-categorization.ts
    media-registry-retention.ts              # MEDIA_REGISTRY_RETENTION_DAYS (180), the purge batch limit
  application/
    media-object-directory.ts                # registry data layer (internal symbols kept: fetchNewsMediaObjectById, ...)
    media-finalize-upload-session.ts | media-r2-verification.ts | media-reconciliation.ts
    media-registry-purge.ts                  # purgeMediaRegistryForAllTenants (Issue #1819, step of news-media:reconcile)
    media-registry-tombstones.ts             # isObjectKeyPurgedWithinGrace: the R2 step's 30-day question
    media-library-port-adapter.ts            # mediaLibraryPortAdapter (imports ONLY media_library)
    media-library-tenant-state.ts            # markManagedMediaEnforced (only writer) + isManagedMediaEnforcedForTenant
    enable-managed-media-enforcement.ts      # sanctioned enforcement-enable entry point (readiness-gated + audited)
  infrastructure/
    media-r2-client.ts
```

## Migrations

| Migration | What                                                                                                                                                                                                                                    |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `052`     | Repoint permission ownership `news_portal.media.*` → `media_library.media.*` (INSERT → repoint role grants → DELETE; order load-bearing)                                                                                                |
| `053`     | `awcms_media_library_tenant_state` (RLS ENABLE+FORCE + tenant_isolation) + backfill from `awcms_news_portal_tenant_state`                                                                                                               |
| `054`     | `media_library.enforcement.{read,enable}` permission catalog rows                                                                                                                                                                       |
| `087`     | REVOKE `media_library.media.{attach,detach}` — grants first, then catalog rows (ADR-0056 §A)                                                                                                                                            |
| `870`     | 180-day retention of soft-deleted, unreferenced rows (Issue #1819): two reference functions, reference-column indexes, worker UPDATE narrowed, status guard, DELETE floor, purge tombstones (30-day byte window)                        |
| `890`     | `visibility` class, `public_url` nullable and bound to the class by one CHECK, partial private index (Issue #1745, ADR-0186). BYTE-IDENTICAL to the downstream `880` (sha256 `d45f7131...7116`)                                         |
| `891`     | `media_library.media.download` permission catalog row (tenant scope, no backfill, like `sql/152`). BYTE-IDENTICAL to the downstream `881` (sha256 `94a2dafa...45fb`)                                                                    |
| `892`     | `visibility` set-once trigger (every role), `CHECK (visibility = 'public' OR status <> 'attached')`, `891`'s catalogue description resynced to ADR-0186. PREREQUISITE for a downstream database: no row may be `private` AND `attached` |
| `893`     | The social dispatch re-check (`awcms_social_source_media_state`, `sql/386`) answers `MEDIA_UNAVAILABLE` for a non-public object; `GRANT SELECT (visibility)` to its owner                                                               |
| `920`     | The worker's status guard also binds the AGE of the upload session: only a row more than one hour old may be failed (Issue #1841)                                                                                                       |

Registry/upload/homepage/ad-placement tables (`041`–`045`) were created before
the inversion and are unchanged.

## Object lifecycle ([ADR-0056](../../../docs/adr/0056-media-library-admin-surface.md) §B)

Three of this module's permissions sat in the catalog since `sql/052`, granted
to every tenant owner, and enforced by **nothing** — no route, no function, no
job. The functions behind them were written and had zero callers. So an object
uploaded by mistake, orphaned, or violating policy disappeared only if the
reconciliation job happened to categorise it that way, on the job's schedule.
There was no way for an administrator to remove one, and no way to undo it.

| Endpoint                                  | Permission                    | Notes                                                               |
| ----------------------------------------- | ----------------------------- | ------------------------------------------------------------------- |
| `DELETE /api/v1/media/objects/{id}`       | `media_library.media.delete`  | Body `{ reason }`, required and bounded. Soft delete; R2 untouched. |
| `POST /api/v1/media/objects/{id}/restore` | `media_library.media.restore` | Undo. A live object answers 404, not a silent success.              |
| `POST /api/v1/media/objects/{id}/purge`   | `media_library.media.purge`   | Hard-deletes the REGISTRY ROW only. Cannot be undone.               |

All three are high-risk actions and require `Idempotency-Key`.

**Soft delete breaks live references, deliberately.** `resolveMediaReferences`
filters `deleted_at IS NULL`, so a post whose `featured_media_id` points at a
deleted object resolves to nothing immediately. That is the intended outcome for
the case this exists to serve — a policy-violating image must stop being served
— and `restore` is why it is recoverable. None of these endpoints scans for
referencing rows first: that would make this module know its own consumers.

**`purge` clears the registry, not the bucket.** The `news-media:reconcile` job
owns R2 and has the ordering discipline for deleting from it; a second writer
here would mean two processes with different ideas of what is safe to remove.
Accepted, stated cost: a window where the R2 object outlives its registry row,
closed by the next reconciliation tick, which sees a key with no row and treats
it as an orphan-in-R2.

**`purge` honors a legal hold (Issue #2107).** The endpoint asks the legal-hold guard for `media_library.news_media_objects` in the same transaction as the delete, after the tenant's shared retention lock. An active hold (scoped to that descriptor or tenant-wide) answers `409 LEGAL_HOLD_ACTIVE`, deletes nothing, and audits the refusal at `warning` without the object key; the refusal is not stored for idempotent replay. No storage call is involved, so the bytes are untouched either way.

**Retention: the row follows its object, except 180 days after a soft delete (Issues #1691 and #1819, owner decisions of 6 and 7 Dec 2026).**
`awcms_news_media_objects`, copyright metadata included (`credit_line`,
`source_name`, `rights_notes`, `original_filename`), has no clock of its own
while its object lives: a row that was never deleted is never purged by age. A
row leaves in exactly three ways: `news-media:reconcile` hard-deletes an upload
that never completed (`failed`) once past its TTL; an administrator purges ONE
soft-deleted object (`media.purge`, refused while an ad placement holds it); and
**the retention purge** (Issue #1819) hard-deletes a row that was soft-deleted
(`media.delete`) more than **180 days** ago, on the database clock, and that
nothing references any more. A `generic` age purge would delete live, attached
media, so the descriptor (`media_library.news_media_objects`, `delegated`) points
at `purgeMediaRegistryForAllTenants`, a step of `news-media:reconcile`.

- **Where it runs.** The first step of `news-media:reconcile`, before the R2
  reconciliation, and independent of `NEWS_MEDIA_R2_ENABLED` (it is a pure
  database step). One cutoff (`now() - 180 days`, database clock) is taken per
  tenant and shared by the document scan and every delete pass, so a row that
  crosses 180 days while the scan runs is not deletable by a later pass (it was
  never scanned). Bounded passes per tenant (200 rows, oldest `deleted_at`
  first); the batch is selected in SQL from the rows that WILL be deleted, so a
  referenced row never takes a slot and nothing starves. A backlog past the pass
  bound ends the job `partial`; the next run continues. The step has its own
  time budget (5 minutes) and per-statement timeouts (scan 120 s, pass 30 s): a
  spent budget ends the step `partial` and the R2 reconciliation still runs. The
  document scan runs only for a tenant that has an eligible row no uuid column
  references, once per run (a tenant whose only eligible rows are held back by a
  document is scanned again the next night: that cost is bounded by the
  timeouts, not removed). `--dry-run` gives the exact count, honours a legal
  hold, and reports under its own telemetry keys (`registryWouldPurge`).
- **"Referenced" has one definition**, in two database functions (`sql/870`):
  `awcms_media_object_has_column_reference` (uuid columns: ad placements, blog
  posts and pages, institution logos, seo settings, site profile, social
  publications, ANY state) and `awcms_media_registry_document_referenced_ids`
  (a media id mentioned inside a jsonb document: blog post and page bodies,
  homepage sections, blog settings, theme config versions, any state, whatever
  the key; and a legacy `awcms_blog_ads` row whose `image_url` is the row's
  `public_url`). A reference holds the row back indefinitely: that is the
  fail-closed answer. The partial indexes of `sql/870` on the reference columns
  make each candidate an index probe. `tests/media-registry-reference-catalogue.test.ts` fails when a
  migration adds a media-looking uuid column the function does not read. **Not
  consulted, deliberately:** post revisions (history, unbounded in size: restoring
  an old revision that points at a purged id is refused at write time in managed
  mode, `422 NEWS_MEDIA_REFERENCE_INVALID`, exactly as it already is for any
  soft-deleted object, so nothing silently breaks) and live theme preview
  sessions (short-lived). A legacy advertisement that references an object by
  anything other than its exact `public_url` is not matched. The document
  function names `awcms_blog_ads`: the migration that retires that table must
  replace the function in the same file.
- **The bytes** are not touched here (ADR-0006), and they are not left to the
  orphan-in-R2 rule alone: that rule ages an object by its own `lastModified`,
  and an object whose row has just been purged is older than any grace, so the
  R2 step of the same run would delete it at once. The purge therefore writes a
  **tombstone** (`awcms_news_media_purge_tombstones`: the object key and the
  purge instant) in the SAME statement that deletes the row, and the R2 step
  refuses to delete a key purged less than **30 days** ago
  (`MEDIA_PURGED_BYTES_GRACE_DAYS`, database clock). After that the existing
  orphan-in-R2 rule deletes it. The same job sweeps tombstones older than 30
  days (descriptor `media_library.news_media_purge_tombstones`, delegated). A
  database backup restored within 30 days of the purge finds its objects; one
  restored later brings the row back without the bytes, which is the stated cost
  of purging. The manual `media.purge` of one object does not write a tombstone
  (unchanged: its bytes follow by the orphan rule).
- **Legal hold.** An active hold on `media_library.news_media_objects`, or a
  tenant-wide one, skips that tenant (a dry run included; a hold on
  `media_library.news_media_purge_tombstones` stops the tombstone sweep) (`LegalHoldGuardPort`). A tenant whose purge
  throws is counted and named; the others still run.
- **The floor is in the database, not only in the job** (`sql/870`, pinned and
  probed by `security:readiness`). `awcms_worker` may delete a row only if it is
  soft-deleted for 180 days and no uuid column references it (a RESTRICTIVE
  policy on `deleted_at`), or if it is a `failed`, not-soft-deleted upload. Its
  UPDATE is narrowed to `status` and `updated_at`, so it cannot move
  `deleted_at`, and a guard trigger lets `status` go only from
  `pending_upload`/`uploaded` to `failed` on a row created MORE THAN ONE HOUR ago
  (`sql/920`, Issue #1841: the longest a presigned upload can be in flight), so a
  live object or a running upload session cannot be turned into the second case.
  The job's `NEWS_MEDIA_R2_PENDING_TTL_MINUTES` is therefore read as at least 65
  minutes (`effectivePendingTtlMinutes`: the hour plus five minutes of clock skew). The tombstone table has its own floor: the worker may delete a
  tombstone only 30 days after `purged_at`, may insert only the key and the
  tenant (it cannot date one), and cannot update. The jsonb check is the job's alone: a per-row scan of every
  post body would make a floored DELETE unusable. The administrator's `media.purge`
  and `awcms_app` are not bound by the floor.
- **No legal hold at the database floor (Issue #1841, LOW-9, noted only).** The
  floor knows ages and references, not holds: a hold is honoured by the job
  (`LegalHoldGuardPort`), not by the DELETE policy of `awcms_worker`. This is
  consistent with the sibling floors (`sql/610`); a compromised worker is bounded
  by the floor, not by a hold.
- **"Referenced" is checked from two sides** (Issue #1841): the name heuristic of
  `tests/media-registry-reference-catalogue.test.ts` (widened to `image`, `logo`,
  `hero`, `attachment`, ...) and `tests/media-reference-callers-gate.test.ts`,
  which finds every file calling `isMediaReferenceSafe`/`resolveMediaReferences`
  and demands it names where it keeps the id, in a place the purge functions read.
- **Open decisions.** The window is fixed at 180 days (a constant, not a setting:
  shortening it needs a migration, lengthening it is a different decision). A row
  whose object is still used by content for good is kept for good. The
  `data_lifecycle` dry-run planner counts by `deleted_at` only and so over-counts
  rows a reference holds back.

`tests/media-objects-retention.test.ts` fails if a fourth `DELETE` on the table
appears or the TTL and manual paths gain an age-only predicate.

`awcms_news_portal_ad_placements.media_object_id` is a hard NOT NULL FK here, so
purging a still-referenced object answers `409 MEDIA_OBJECT_REFERENCED`. That
path runs inside a **savepoint**: in PostgreSQL a `23503` aborts the whole
transaction, so catching it without one turns a caller-actionable 409 into a 500
at COMMIT. The SQLSTATE is read from `error.errno` — Bun puts its own constant
on `error.code`, so comparing `code` to `"23503"` can never be true
(`tests/postgres-sqlstate-detection.test.ts` now gates this repo-wide).

## Browse listing ([ADR-0056](../../../docs/adr/0056-media-library-admin-surface.md) §C)

`GET /api/v1/media/objects/list` — gated on `media_library.media.read`, keyset
paginated (50/page), newest first. Filters: `status`, `mimeType`, `deletion`
(`live` | `deleted` | `all`, default `live`), `cursor`.

Before this, the application layer had only point lookups
(`fetchNewsMediaObjectById`, `...ByIds`, `...ByObjectKey`). There was no way to
ask "what media does this tenant have", so a browse screen could not be built on
the existing surface at all, whatever the permissions said.

**A separate path from `GET /api/v1/media/objects`, deliberately.** That
endpoint demands `?ids=` — it is a batch RESOLVER for the `awcms-astro` build.
Teaching it a no-`ids` mode would turn a request that is a **400 today** into a
dump of the whole registry: a contract change wearing the clothes of an
addition. `list` can never be read as an object id, because the `/{id}` routes
require a uuid and answer 400 otherwise — so the static/dynamic precedence rule
is not the only thing keeping the two paths apart.

**It deliberately outgrows the resolver's safety rule**, returning rows in ANY
status and, on request, soft-deleted ones. `isNewsMediaObjectSafeForPublicReference`
admits only `verified`/`attached`; an administrator opens this list precisely
because of the objects that are NOT healthy, and §B's lifecycle endpoints would
otherwise have no way to find their targets. Nothing returned here may be used
as a public reference — that is what the resolver is for.

The cursor carries full-precision `created_at` text, never a JS `Date`. A batch
upload writes many rows inside one millisecond, which is the exact shape of
Issue #158; `tests/integration/media-object-list.integration.test.ts` inserts
107 rows in ONE statement and walks every page, and reverting the cursor to a
`Date` loses 57 of them.

## `/admin/media` ([ADR-0056](../../../docs/adr/0056-media-library-admin-surface.md), ADR-0051)

The object lifecycle console: browse with the §C filters, then delete, restore,
or purge. Four permissions — `media.read`, `.delete`, `.restore`, `.purge`.
Every mutation posts to the guarded endpoint with a fresh `Idempotency-Key`
(unlike `/admin/sync`, where no endpoint wants one, all three here require it).

The uploader needs THREE permissions together — `media.create` (open the
session), `media.verify` (finalize) and `media.cancel` (clean up after a
failure). They are separate keys behind separate endpoints, so a custom role can
hold `create` alone, and every upload it starts would 403 at finalize and again
at cancel and leave a `pending_upload` row. The page therefore renders the
uploader only for a caller holding all three, and shows a notice naming the
missing keys to a caller holding some but not all. UX only: the endpoints still
decide. The seeded side is pinned by `tests/media-upload-permission-seed.test.ts`
(no migration grants `create` without the other two).

Two deliberate absences (the upload form is NOT one of them any more — Issue
#595 added it, and Issue #1221 added browser-side compression to it; see
§Upload size cap above), each pinned by
`tests/admin-media-page-contract.test.ts` so they stay decisions rather than
becoming gaps:

- **`enforcement.*`** — a tenant-wide ONE-WAY policy switch, not an object
  action. It lives on `/admin/security` with the other policy controls.
- **No `<img>` preview.** A row can be `pending_upload` or `failed`: the bytes
  may be absent, unverified, or the very thing the operator came to remove.
  Rendering them shows a policy-violating image one more time, to the person
  removing it.

### Private objects on this screen (ADR-0186 slice S4)

- **A visibility column** (`Public` / `Private`) on every row, as text beside the
  pill colour, with a stacked-table label for the narrow layout. The class of an
  existing row is shown even where this deployment cannot serve private media.
- **Nothing to copy.** A private row has no `publicUrl`, and the page prints no
  URL and no bucket name for ANY row, so there is no copy-URL control to hide.
  The "Not publicly referenceable" counter uses
  `isNewsMediaObjectSafeForPublicReference`, so a private object counts there.
- **A Download action** on a live, `verified`, private row. It is rendered only
  when the caller holds `media_library.media.download` (decided by the chokepoint,
  `can(...)`, like every other flag on the screen) AND the deployment has a ready
  private bucket (`evaluatePrivateMediaReadiness`). It is a hint, not a gate: the
  mint endpoint decides, and a refusal (403, 404, 409, 429, 503) is worded as one
  from a fixed, server-translated sentence per category. The browser half
  (`src/lib/ui/media-download-client.ts`) mints the link, follows it only if it is
  `https:` (never plain `http:`), uses it once in a throwaway anchor (clicked and removed in the same
  tick; the signature fixes `Content-Disposition: attachment`) and never writes it
  to the page, storage, a message or the console. The call carries **no
  `Idempotency-Key`** (it changes no resource state; a replay mints a new link, as
  the endpoint's OpenAPI operation states). A caller whose only action is
  Download still gets the Actions column.
- **An upload visibility choice** next to the file input, only where private media
  is ready. It defaults to Public, states that the choice cannot be changed, and a
  503 `MEDIA_PRIVATE_UNAVAILABLE` from the server is worded (translated) as "not a
  retry". Anything but the exact value `private` is sent as `public`.
- **i18n.** Every new string is in `locales/en.po` and `id.po`; client messages
  reach the script as `data-msg-*` attributes (a client script cannot translate).
- **Not built here:** a visibility filter on the list, and a per-row "copy link"
  for public objects (the page has never had one).

## Not ported to this base (deferred, additive)

Responsive `srcset` render (micro step 5b) and the PDF media type (step 5c).
The allowed MIME set defaults to the four raster types; `image/svg+xml` is an
operator opt-in (see §SVG upload safety below), not a fifth default. Step
5d — the lifecycle API and `/admin/media` — is now ported in full.

## SVG upload safety (Issue #806)

`NEWS_MEDIA_R2_ALLOWED_MIME_TYPES` (`domain/media-r2-config.ts`) has, since
Issue #635, listed `image/svg+xml` among `NEWS_MEDIA_R2_KNOWN_MIME_TYPES` —
excluded from the _default_ allow-list, but a real opt-in an operator could
already configure. Before this issue that opt-in was a dead end:
`media-mime-sniffer.ts`'s `sniffNewsMediaMimeType` never recognized SVG's
magic bytes at all, so every SVG upload sniffed to `undefined` and was
hard-rejected as `mime_not_recognized` regardless of the allow-list — safe by
accident, not by a real content check, and unusable for the actual use case
(an institution/regency emblem, which is very often an SVG — `blog_content`
Issue #806).

Two additions close that gap, both pure/no-I/O:

- `sniffNewsMediaMimeType` now recognizes SVG's SHAPE — an optional BOM/`<?xml
... ?>` prolog/`<!DOCTYPE ...>`/comments, then a `<svg` root element within
  a bounded byte prefix — returning `"image/svg+xml"`. This is a shape match
  only; it says nothing about whether the SVG is safe to serve.
- `domain/media-svg-safety.ts`'s `findSvgSafetyViolations`/`isSvgContentSafe`
  scans the full decoded bytes for the vectors an executable-XML image format
  actually carries: a `<script>` element, an `on*=` event-handler attribute, a
  `javascript:` URI (in `href`/`xlink:href`/any attribute), a `data:` URI (in
  `href`/`xlink:href`/`src`), an external entity/DOCTYPE
  (`<!DOCTYPE`/`<!ENTITY ... SYSTEM|PUBLIC` — the XXE vector), or ANY
  `<!ENTITY` declaration at all. A targeted denylist, not a general-purpose
  sanitizer: a file tripping any one of them is rejected outright, never
  stripped/rewritten — an institution logo/emblem has no legitimate reason to
  need any of these constructs.

**Three closures added on top of the literal-pattern denylist** (PR #807
review — a denylist over literal patterns is only as strong as its
resistance to the same semantics re-expressed in a form the patterns don't
literally match):

1. **`data:` URI** (`data_uri`) — `<use xlink:href="data:image/svg+xml;
base64,...">`/`<image href="data:image/svg+xml,...">` can carry an entire
   NESTED SVG document (its own `<script>`/`on*=`, invisible to every other
   check here) that a renderer inlining `<use>`/`<image>` references
   evaluates as its own document. Rather than trying to decode-and-recurse
   into every possible data-URI encoding (base64, percent-encoded, ...), ANY
   `data:` scheme in `href`/`xlink:href`/`src` is rejected unconditionally.
2. **Character-reference / control-character obfuscation** —
   `&#106;avascript&#58;...` (decimal), `&#x6A;avascript&#x3A;...` (hex), and
   a bare TAB/LF/CR spliced into the scheme itself (`jav&#x09;ascript:...`,
   which URL parsers treat identically to `javascript:` because they strip
   TAB/LF/CR from the whole string before reading the scheme) all decode/
   normalize to a URI the literal patterns never see in the raw bytes.
   `normalizeForUriChecks` decodes numeric/hex/the five XML-predefined named
   character references, then strips TAB/LF/CR, before the
   `javascript:`/`data:`/`on*=` checks run — `<script>`/entity checks
   deliberately still run against the RAW text, since character references
   are only ever expanded inside attribute values/text content by an XML
   parser, never inside markup syntax itself (decoding first would risk a
   false trip on inert escaped text like `&lt;script&gt;`).
3. **Parameter-entity splitting** (`entity_declaration`) —
   `<!ENTITY % p1 "SYST"><!ENTITY % p2 "EM \"file:///...\"">` never puts the
   literal keyword `SYSTEM`/`PUBLIC` inside any ONE declaration, so the
   keyword-anchored XXE pattern alone misses it (tracing parameter-entity
   expansion is a real XML parser's job, not a regex's). ANY `<!ENTITY`
   declaration at all — parameter or general, keyword or not — is now
   rejected unconditionally.

All three closures follow the same "reject the shape outright" philosophy as
the original four checks, and the same ReDoS-safe linear-scan discipline
`media-mime-sniffer.ts`'s `looksLikeSvg` established (every added regex is a
single bounded quantified class or a fixed literal — CodeQL js/redos was a
real finding on an earlier version of `looksLikeSvg`, so this module was
written to the same standard from the start and is guarded by the same style
of large-adversarial-input timing test).

`application/media-r2-verification.ts` runs the safety scan ONLY when the
sniff already resolved to `image/svg+xml`, on the same bytes already read by
the size-capped `GET` — a raster upload never pays for or is affected by this
check. `domain/media-finalize-decision.ts`'s `decideNewsMediaFinalizeOutcome`
gained a new `svgUnsafe` input and `svg_unsafe_content` rejection reason,
checked after the allow-list/claimed-mime-type checks and before the checksum
claim — an SVG a deployment has not opted into is still rejected
`mime_not_allowed` first, safety-scan result notwithstanding.

Tests: `tests/media-mime-sniffer.test.ts` (shape recognition + ReDoS
regression guards), `tests/media-svg-safety.test.ts` (every vector above,
each of the three closures with a reproduced-bypass-shaped adversarial case,
a linear-time guard on the character-reference decoder, and a safe-logo
control case), `tests/media-finalize-decision.test.ts`/
`tests/media-r2-verification.test.ts` (end-to-end wiring).

## Media reference resolution (`GET /api/v1/media/objects`)

This registry previously had **no read surface at all** — only upload sessions
and the enforcement flag. The consequence was that an out-of-process consumer
could see that a post HAS an image (`featured_media_id`, `seo_image_media_id`)
with no way whatsoever to learn its URL; `article-images.ts` in `awcms-astro`
returned `src: undefined` for exactly that reason, and every article shipped
without its image while nothing failed.

`GET /api/v1/media/objects?ids=<uuid>,<uuid>` resolves at most 100 ids in one
pass (gated on `media_library.media.read` — a permission seeded since `sql/052`
while it waited for its surface, ADR-0026 step 5d). The logic is NOT new:
`MediaLibraryPort.resolveMediaReferences` already does the same thing for
in-process consumers. This is the same call, over HTTP, with the same security
rules — only `verified`/`attached` objects, one tenant, not soft-deleted,
resolve.

Ids that do not resolve are **reported** in `unresolved`, not dropped: returning
only the successful ones makes "this resource has no image" and "its image
reference is broken" the same response — the ambiguity that let this
missing-image gap survive unnoticed. An id that is not a uuid is rejected with
400, because "you sent garbage" and "that object may not be referenced" are two
different facts.

Read-only, so machine credentials ([ADR-0049](../../../docs/adr/0049-machine-credentials-and-session-introspection.md))
may hold it.

### Credit/rights fields on the public DTO (Issue #782)

`sql/137` (Issue #615) gave every media object seven rights fields:
`creditLine`, `sourceName`, `rightsNotes`, `copyrightStatus`,
`rightsVerificationStatus`, `rightsVerifiedBy`, `rightsVerifiedAt`. Until
Issue #782, none of them crossed the `GET /api/v1/media/objects` boundary — a
derived news site could render a photo's alt text with no photographer
credit, even though the credit existed on the row all along.

`ResolvedMediaReferenceDTO` (`_shared/ports/media-library-port.ts`) now also
carries `creditLine`, `sourceName`, and `copyrightStatus` — but **only three
of the seven, and only conditionally**:

- **`rightsVerifiedBy`/`rightsVerifiedAt` never cross at all.** They name an
  internal reviewer and a review moment. Same posture
  [ADR-0109](../../../docs/adr/0109-a-byline-is-opted-into-and-it-is-not-your-account-name.md)
  already took for `awcms_tenant_users.public_byline_name`: an internal
  identity must never reach a public, credential-gated surface as a side
  effect of some other field being published.
- **`rightsNotes` never crosses either.** It can hold licensing terms and
  contact details — editorial-internal, not a credit.
- **`creditLine`/`sourceName`/`copyrightStatus` cross ONLY when
  `rightsVerificationStatus === 'verified'`.** On anything else — the default
  `'unverified'`, or an explicit `'rejected'` — all three come back `null`,
  even when the underlying row has them populated. Fail-closed: nobody has
  confirmed the newsroom may print this credit, so the endpoint does not print
  it either. See `domain/media-rights-policy.ts#resolvePublicMediaRightsFields`
  for the pure gate function and its full rationale, and
  `application/media-library-port-adapter.ts`'s `resolveMediaReferences` for
  where it is applied.

This is a widening of data already returned by an existing
`media_library.media.read`-gated route — no new endpoint, no new permission.

### `media_library.media.adjudicate_rights` — splitting the WRITE side (Issue #794)

Issue #782/PR #791 (above) is what turned `rightsVerificationStatus` from a
purely internal editorial flag into the switch that decides whether
`creditLine`/`sourceName`/`copyrightStatus` become public. Until Issue #794,
`PATCH /api/v1/media/objects/{id}` gated the WHOLE rights-metadata form —
`creditLine`, `sourceName`, `copyrightStatus`, `rightsNotes`, AND
`rightsVerificationStatus` — behind the single permission
`media_library.media.update` (`sql/137`, Issue #615). That meant whoever could
type in a photo credit could also, in the same request, self-attest it
`'verified'` and trigger the public disclosure above — no second reviewer, no
distinct authority, no workflow step. A tenant granting `media.update` to a
routine content-editor role for the everyday task of typing credit lines was,
without anyone deciding it, also granting the authority to publish a name —
possibly a third party's, e.g. a freelance photographer's.

`sql/152` adds a ninth media permission, `media_library.media.adjudicate_rights`,
and `PATCH /api/v1/media/objects/{id}` now requires the permission(s) that
match the SHAPE of the request body:

- A request that does **not** include `rightsVerificationStatus` needs only
  `media.update`, exactly as before — no regression for the routine case.
- A request that includes `rightsVerificationStatus` **and nothing else**
  needs `media.adjudicate_rights` ALONE. `media.update` is deliberately not
  also required: a rights reviewer's whole job is the adjudication, not
  editing the credit line it adjudicates, and requiring both would force a
  tenant to also hand the reviewer role edit rights over fields it has no
  business touching — reintroducing, one level up, the exact coupling this
  split exists to remove.
- A request that includes `rightsVerificationStatus` **together with** a
  routine field needs **both** permissions. Either permission missing denies
  the WHOLE request; there is no partial write.

Neither permission is common to every shape the route accepts (a
status-only reviewer never needs `update`), so the primary `authorize` guard
is the ANY-of array form (`tenant-route.ts`) — allowed once the caller holds
AT LEAST ONE of the two, through the real `authorizeInTransaction` chokepoint,
for every caller, valid body or not. The `handler` then makes the field-
group-specific `authorizeInTransaction` call(s) — one for `update` when the
body touches a routine field, one for `adjudicate_rights` when it touches
`rightsVerificationStatus`, run independently — that decide what the ACTUAL
body needs. (An earlier revision of this route picked the permission with a
function of the parsed body instead; that accidentally matched a carve-out in
`tenant-route.ts` meant for exactly two OTHER routes, letting a caller with an
invalid body skip authorization entirely. See PR #797.)

`media_library.media.adjudicate_rights` is seeded (`sql/152`) with no default
grant beyond the standard new-tenant `owner` catalogue inclusion every
tenant-scope permission gets — the same posture `media.update` itself has had
since `sql/137`. No OTHER role, and no EXISTING tenant's `owner`, receives it
without a deliberate grant (the role editor, or
`bun run identity-access:permissions:backfill --tenant <code>`): this is meant
to be an opt-in grant a tenant consciously makes to a designated "rights
reviewer" role, not something that rides along with every content-editor
grant. `sql/152`'s own header has the full seeding rationale, including why
`scope = 'platform'` (ADR-0052/0053's tool for `idn_admin_regions.dataset.*`)
is the wrong fit here — this permission never crosses a tenant boundary.

**Known scope limit, not a defect:** a tenant's default `owner` role receives
EVERY tenant-scope permission, `media.update` and `media.adjudicate_rights`
both — the same "owner = every permission" invariant every other module's
`owner` grant has always had. So this split protects against a CUSTOM role a
tenant deliberately creates with only one of the two; it does not, and is not
meant to, stop the owner account itself from doing either.

`/admin/media`'s rights-editor form still submits every routine field
unconditionally (Issue #615's original design), but now omits
`rightsVerificationStatus` from the body unless it actually changed from the
value the page rendered — otherwise every save through that form, including
one that only fixed a typo in a credit line, would require
`media.adjudicate_rights` too. The rights-verification `<select>` itself is
disabled for a caller who lacks `adjudicate_rights`, so nobody is invited to
change a decision the endpoint would refuse.

## Private objects ([ADR-0186](../../../docs/adr/0186-private-media-objects-are-a-visibility-class-of-the-registry-served-only-by-a-bounded-presigned-get-under-a-separate-download-permission.md), Issue #1745) — slices S1, S2, S3 and S4

The registry has two classes of object, chosen when the row is created and
**never changed** (the `sql/892` trigger refuses any change of `visibility`, for
every role): `public` (served at `publicUrl`) and `private` (no URL of any kind
in the row; bytes live in a separate private bucket).

What S1 ships, and what it does not:

- **Shipped:** `sql/890`-`892`; `visibility` on `NewsMediaObjectView`; `publicUrl`
  is now `string | null`, so every consumer that reads it from the registry row
  is a compile-time decision; `isNewsMediaObjectSafeForPublicReference` takes the
  row's `{ status, visibility }` and is true only for a **public** object in a
  safe status. The port (`resolveMediaReferences`), `isMediaReferenceSafe`, the
  ad-placement and homepage-section write gates, the ad render query and the
  legacy ad ingest all go through it, so a private object is never a public
  reference. `GET /api/v1/media/objects/list` reports `visibility` and a nullable
  `publicUrl`; the frozen public resolver contract does not change (a private
  object never reaches it). `security:readiness` pins the column, the three
  CHECKs and the trigger exactly, and probes them in a rolled-back transaction.
- **Then:** upload sessions with `visibility`, reconcile and purge across two
  buckets (S3, below); the `/admin/media` badge and download action (S4, in
  the `/admin/media` section above).

### Slice S2 — the download link

`POST /api/v1/media/objects/{id}/download-url` (`src/pages/api/v1/media/objects/
[id]/download-url.ts`) mints a short-lived presigned GET for a **private** object
under `media_library.media.download` (the tenth `media.*` key; HIGH-RISK; no
machine credential can perform it, because `download` is in neither of the two
sets a machine may act within). Body `{ "ttlSeconds"?: integer }`; response
`{ url, expiresAt, ttlSeconds }` with `Cache-Control: no-store`. The response is
a **bearer link**: whoever holds `url` can read the object until it lapses, and
it cannot be revoked.

- **Order.** Authorize (`defineTenantRoute`, default deny) → two rate limits →
  readiness → eligibility lookup → audit row in the SAME transaction → commit →
  **only then** sign (`presignDownloadUrl`, a local HMAC). So a link with no audit
  row cannot exist; an audit row whose link was never delivered can (over-audit
  by design). The handler never signs: it hands a plan to the wrapper through a
  `WeakMap` keyed by its own placeholder response.
- **TTL.** `NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS` (default 300) under the
  ceiling `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` (default 900). A
  request above the ceiling is lowered to it and flagged `clamped` in the audit
  row; absent, zero, negative, fractional or non-numeric takes the default.
  Neither is an error, so the response states the TTL really granted.
  900 s is also an ABSOLUTE ceiling in code
  (`NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS`): the environment
  variable can only lower it (effective ceiling `min(env, 900)`); `config:validate`
  refuses a value above 900 and `security:readiness` reports it (critical).
  `isPresignedDownloadTtlTooLong` is a warning when the default is above the
  effective ceiling (the endpoint holds it under regardless).
- **Rate limits** (owner decision 3): 30 a minute per principal and tenant, 10 a
  minute per object, through `checkSharedRateLimit`. They run after authorization
  (the principal is only known then, so no key is a value the caller chose) and
  before the lookup (a 429 is identical for a real and an absent id). When Redis
  is configured but unreachable the limiter counts in-process
  (`onBackendError: "local"`) instead of failing open (audit MEDIUM-2); per
  instance, so up to N times the limit with N replicas until Redis returns. Every
  other caller keeps the fail-open default. The per-object bucket is shared by every principal of the tenant, so one holder can use up an object's 10 a minute for the others for the rest of that minute; that is owner decision 3, recorded here (audit LOW-2), not changed.
- **One answer for "no".** Missing, another tenant's, soft-deleted, a private
  object not yet `verified`, and a private row recorded against a bucket other
  than the configured one all answer the same 404 with the same body. A PUBLIC
  object that is `verified` or `attached` answers 409 `MEDIA_NOT_PRIVATE` (a public
  object in any other status is the same 404). A caller without `media.download` gets
  the ordinary 403 before any object is looked at, so the denial is the same for
  an existing and a missing id.
- **The private bucket (fail closed).** `NEWS_MEDIA_R2_PRIVATE_BUCKET`,
  `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` and `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY`
  (plus the shared `NEWS_MEDIA_R2_ACCOUNT_ID`), with the media R2 block enabled.
  `evaluatePrivateMediaReadiness` refuses (the endpoint answers 503
  `MEDIA_PRIVATE_UNAVAILABLE` for every id, never a link, never a fall back to the
  public bucket) when any is missing, when the private bucket equals the public
  bucket or `sync-storage`'s `R2_BUCKET`, or when the private key pair equals the
  public pair or `sync-storage`'s. The credentials are read only by
  `resolveNewsMediaR2PrivateConfig` (`media-r2-config.ts`) and compared only by
  `private-media-readiness.ts`; no job imports either path (the one job that holds
  the pair since slice S3 reads it in its own file, below), and the allow-list
  grants it to that job alone. The bucket NAME
  is a plain setting (`media-r2-public-config.ts`), so the bucket comparison can
  live in `media-r2-separation.ts` without handing a job a secret.
- **What is signed.** `method: GET` against the private bucket, the stored MIME
  type as `response-content-type`, and `response-content-disposition: attachment`
  fixed by the server; both are part of the signature.
- **What is never stored.** The URL, its signature, the object key, the bucket and
  the filename never reach the audit row, a log line or the idempotency store.
  The endpoint takes no `Idempotency-Key`: a replay mints a new link and writes a
  new audit row (`media.download_url.minted`: object id, granted TTL, `clamped`,
  `actorKind`).
- **`security:readiness`.** `checkPrivateMediaConfigCoherent` passes when no
  private variable is set (private media simply unavailable) and fails on the
  half-way states: partly configured, a shared bucket, a shared key pair
  (`critical`), a download TTL default above the ceiling (`warning`).

**Metadata of private objects (accepted, ADR-0186 Context).**
`GET /api/v1/media/objects/list` (gate `media.read`) lists private objects too and
returns their `objectKey`, `originalFilename`, `checksumSha256`, `altText` and
`caption`, never a URL or bytes. A `media.read` holder is therefore not shut out of
a private object's metadata. This is the bar ADR-0186 accepted; it is recorded
here, not changed, for the S2 security audit.

**Operator steps (the readiness check cannot see these).**

1. Create a separate R2 bucket with **no public domain, no r2.dev address and no
   Cloudflare cache rule** in front of it.
2. Create an R2 API token scoped to that bucket alone (Object Read for this slice;
   S3 needs Object Read, Write **and Delete**, plus listing) and put its key pair
   in the two `NEWS_MEDIA_R2_PRIVATE_*` variables of the web process **and** of
   `news-media:reconcile` (the job env allow-list hands it to that one job; see
   slice S3).
3. Run `bun run security:readiness` and confirm `private media (ADR-0186)
configuration is coherent` passes.

**Open decisions (fail-closed choices made, not asked).** `ttlSeconds` is
returned beside `url` and `expiresAt` (the ADR's outline lists two fields; its
prose says the response states the granted TTL). A private row recorded against a
bucket other than the configured private bucket is refused with the uniform 404
rather than signed.

### Slice S3 — upload sessions and the two-bucket lifecycle

`POST /api/v1/media/news-images/upload-sessions` takes an optional
`visibility: "public" | "private"` (absent or `null` is `public`, so every client
written before ADR-0186 behaves as it did; any other value, `Private` included, is
a 400 and is never coerced). The class is chosen here and never changes (`sql/892`).
There is no new migration: `sql/890`-`893` carry everything S3 needs.

- **Private creation.** The row is written against the **private bucket's name**
  with **no `public_url`**, and the presigned PUT is signed with the **private key
  pair** for the private bucket. The public base URL is never applied to a private
  key and the public pair never signs one. A deployment without a ready private
  bucket (`evaluatePrivateMediaReadiness`: missing variable, bucket equal to the
  public or `sync-storage` bucket, key pair shared) answers **503
  `MEDIA_PRIVATE_UNAVAILABLE`** and writes nothing; it never falls back to the
  public bucket. The refusal is HELD until authorization has answered, so a caller
  without `media.create` gets the ordinary 403 and learns nothing about the
  deployment. The response and the creation audit row carry `visibility` (never a
  URL). Creation has no `Idempotency-Key` today (a retry makes a second
  `pending_upload` row that the reconciliation job expires); the ADR's "visibility
  joins its request fingerprint" therefore has no fingerprint to join.
- **Finalize follows the class the row was created in.**
  `finalizeNewsMediaUploadSession` verifies a private row (HEAD, capped GET, MIME
  sniff, checksum) through the **private client** and a public row through the
  public one. A private row is refused with 503 BEFORE the claim when the private
  bucket is unavailable or the row was recorded against a bucket other than the
  configured private one, so the session stays `pending_upload` and retryable; if
  the private config vanishes between the claim and the read, the claim is
  reverted and the answer is the same 503. It never reads a private key through
  the public client.
- **Never a public reference.** A finalized private object is `verified`, has no
  URL, cannot be `attached` (`sql/892`), and is reported `unresolved` by the
  resolver (S1).
- **Reconcile follows the bucket (`news-media:reconcile`).** The job now runs one
  pass per bucket, each with its own client: public rows against the public
  bucket, private rows against the private bucket with the private client
  (`reconcileBucket` in `media-reconciliation.ts`). Expired pending uploads and
  orphans are deleted through the client of the bucket they were listed in. Each
  bucket is categorised against its OWN listing (a private row whose object only
  exists in the public bucket is orphan-in-DB, not healthy). An object listed
  under a key that a row of the other bucket names is never an orphan (the
  conservative direction). One bucket's outage (`r2ListFailed`) does not stop the
  other's pass. The private bucket is reached only when the job holds it:
  `resolvePrivateMediaJobStorage` (`private-media-job-storage.ts`) requires the
  block enabled, the four settings, a private bucket different from the public
  one and from `sync-storage`'s (names only, a name is not a secret) and a key
  pair different from the public pair. Otherwise private rows are
  **skipped and counted** (`privateRowsSkipped`, printed, and in the job's
  `itemCounts`), nothing is listed in the private bucket, and the public client
  never deletes on their behalf. A private row recorded against a bucket other
  than the configured private one is skipped the same way.
- **Purge.** The registry purge (#1819) removes rows and tombstones the object key
  (bucket-agnostic, a uuid key); it never calls R2. The bytes of a purged private
  row are therefore an orphan in the PRIVATE bucket, held 30 days from the purge
  by the tombstone, then removed by the private client. With no private storage
  handed to the job they are simply left alone.
- **Credentials and the job environment.** `news-media:reconcile` is the ONLY job
  granted `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` / `..._SECRET_ACCESS_KEY` (they
  moved from `WEB_ONLY` to `JOB_SCOPED` in this slice, as S2 announced). It reads
  them in `private-media-job-storage.ts`, which only
  `application/private-reconcile-storage.ts` imports (and only the job script
  imports that: it is the function that builds the private client from the
  private pair and bucket, so a swap for the public pair is a failing test) and
  which names none of `sync-storage`'s credential variables: the job therefore
  does not receive `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` and cannot repeat
  the comparison of the key PAIR with `sync-storage`'s. That comparison stays
  with the web process and `security:readiness`; the bucket NAME comparison is
  made in the job. `blog:publish:scheduled` and every other job
  still receive no private credential (`tests/jobs-env-scoped-reach.test.ts`, both
  directions; `tests/media-private-download-route.test.ts` pins the three readers
  and the single importer).
- **The worker cannot change the class.** `awcms_worker` keeps `UPDATE (status,
updated_at)` only, so it cannot write `visibility`; the integration suite proves
  it as a real login.

**Open decisions (fail-closed choices made, not asked).** (1) The job's own check
omits the comparison of the key pair with `sync-storage`'s pair (it would require
handing the job two more secrets); the bucket names are compared; documented above. (2) A private row recorded against another
bucket is skipped, not reconciled, so a renamed private bucket leaves old rows
alone rather than listing or deleting in the wrong place; an operator who renames
the bucket must re-point or re-create those rows. (3) The public pass is
unchanged for public rows whose `bucket_name` differs from the configured public
bucket (as before S3).

**Byte-identity (verified).** `sql/890` and `sql/891` are byte-for-byte copies
of the downstream files (only the file names differ): `cmp` clean, sha256
`d45f7131712ca7cdd137e8bcc8d42fb68bf097453120d3aa2858426cdfda7116` and
`94a2dafac7a36d936e79d8b5e86b23394026454d9252b95a0c0130f235b245fb`, pinned by
`tests/media-private-visibility.test.ts` because the migration runner compares
checksums (a renamed ledger row with a different file is `Checksum mismatch`).
Corrections go in `892` or later, never in place. The downstream files also
create `idx_awcms_news_media_objects_tenant_private`; `security:readiness` pins
it. The social re-check (`sql/893`) now refuses a non-public object, so it is
defence in depth behind the port.

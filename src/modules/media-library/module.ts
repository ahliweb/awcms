import { defineModule } from "../_shared/module-contract";
import { MEDIA_REGISTRY_RETENTION_DAYS } from "./domain/media-registry-retention";
import {
  MEDIA_ENFORCEMENT_PERMISSION_ACTIVITY_CODE,
  MEDIA_PERMISSION_ACTIVITY_CODE
} from "./domain/media-permissions";

/**
 * The `dataLifecycle` descriptor key of the soft-deleted registry rows (Issue
 * #1819). The purge asks `LegalHoldGuardPort` about exactly this key.
 */
export const MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY =
  "media_library.news_media_objects";

/**
 * ADR-0036 media-library ownership inversion (adapting awcms-micro ADR-0026) —
 * this module OWNS the tenant media registry AND the capability every website
 * module consumes to use it.
 *
 * The registry moved here from `news_portal`: the presigned upload/finalize/
 * cancel flow, MIME sniffing, object-key derivation, R2 config + client,
 * verification, reconciliation, and the 9 media permissions
 * (`media_library.media.*`, migration `052`).
 *
 * `news_portal` no longer provides `news_media` — that capability is retired,
 * and `media_library` is `media-library-port.ts`'s sole provider
 * (`application/media-library-port-adapter.ts`, which imports only this module).
 * The coupling that used to keep media inside `news_portal` lived in the PORT
 * CONTRACT itself (`isFullOnlineR2ModeActiveForTenant`), so renaming the port
 * without splitting the contract would have inverted nothing.
 *
 * The split: "must this tenant's media references be registry-backed?" is a
 * MEDIA question, answered here from this module's own deployment readiness
 * (`domain/managed-media-readiness.ts`) and its own per-tenant flag
 * (`application/media-library-tenant-state.ts`, migration `053`), turned on by
 * `application/enable-managed-media-enforcement.ts` (`POST /api/v1/media/
 * enforcement`, migration `054`). That is what lets a brochure site have managed
 * media without switching on a news portal — the product gap this inversion was
 * written to close.
 *
 * `dependencies` excludes `blog_content` — today's only consumer, and since
 * ADR-0044 the owner of what `news_portal` used to hold — permanently, not
 * incidentally: media must never depend on its own consumers.
 *
 * PORT NOTES vs awcms-micro: this base ports the ownership inversion + the
 * enforcement-enable switch (micro step 5a). The media lifecycle/browser surface
 * (`/api/v1/media/objects/*`, `/admin/media`) SINCE LANDED here — ADR-0056 built
 * `/admin/media`, and `GET /api/v1/media/objects` resolves media references over
 * HTTP — so this module DOES declare `navigation` (see the entry ~40 lines
 * below, which contradicted this paragraph until 8 August 2026). Still absent:
 * the responsive `srcset` render path and the PDF media type, so the allowed
 * MIME set stays the four raster types.
 */
export const mediaLibraryModule = defineModule({
  key: "media_library",
  name: "Media Library",
  version: "0.1.0",
  status: "active",
  description:
    "Tenant-scoped media object registry and upload flow, reusable by every website module (ADR-0036, System Foundation). Owns `awcms_news_media_objects` (migrations 041/042/045) — a generic registry keyed by `module_key` with `owner_resource_type`/`owner_resource_id` references, direct-to-R2 presigned upload with real magic-byte MIME sniffing and server-side SHA-256 checksum verification, orphan lifecycle, and R2 reconciliation (the `news-media:reconcile` job). The table keeps its `news_media` name deliberately (ADR-0036 §3): it is referenced by three migrations and a hard composite FK from `awcms_news_portal_ad_placements`, so renaming would trade a cosmetic annoyance for real risk. Provides the `media_library` capability (`_shared/ports/media-library-port.ts`), whose sole consumer since ADR-0044 is `blog_content` — required, because the ad placements it absorbed from the retired `news_portal` module hold a real FK to a media object, while its post/page media handling no-ops for any tenant that has not switched enforcement on: media reference safety, resolution, and whether managed-media enforcement is active for a tenant (this module's own readiness plus its own per-tenant flag, migration 053) — so a brochure site gets managed media without a news portal. Turning that flag ON is a dedicated, readiness-gated, one-way switch (`POST /api/v1/media/enforcement`, migration 054). This module never transcodes bytes inside a DB transaction (ADR-0006), and is deliberately not a CDN, image proxy, or DAM. STILL ABSENT vs awcms-micro: responsive `srcset` render and the PDF media type. The media lifecycle/browser surface (`/api/v1/media/objects/*`, `/admin/media`) is NO LONGER absent — ADR-0056 built the admin screen and the object endpoints resolve media references over HTTP.",
  dependencies: ["tenant_admin", "identity_access"],
  type: "system",
  isCore: false,
  // ADR-0036 — sole provider of the `media_library` capability
  // (`_shared/ports/media-library-port.ts`, implemented by
  // `application/media-library-port-adapter.ts`, wired at each route's
  // composition root). Since ADR-0044 there is exactly one consumer,
  // `blog_content`, and it declares the capability REQUIRED: the ad placements
  // it absorbed from the retired `news_portal` module hold a real FK to a media
  // object. Its post/page media handling still no-ops when enforcement is off.
  //
  // `consumes` stays empty and must remain so: this module answers media
  // questions from its own registry, its own readiness, and its own per-tenant
  // flag. A System Foundation module consuming a domain capability would be the
  // ADR-0013 §1 inversion this extraction exists to remove.
  capabilities: {
    provides: ["media_library"]
  },
  api: {
    // ADR-0026: this module's own fragment, not the generated bundle (see the
    // same correction in blog-content/module.ts).
    openApiPath: "openapi/modules/media-library.openapi.yaml",
    basePath: "/api/v1/media/news-images",
    // The whole `/api/v1/media` tree, not just the news-images sub-path —
    // `/api/v1/media/enforcement` was falling to `tenant_admin`'s catch-all.
    routes: ["/api/v1/media"]
  },
  // ADR-0056 — ONE entry for eleven activity codes' worth of surface, because
  // this module's screen is the object lifecycle and nothing else. Upload lives
  // wherever a composer needs it (a three-step browser flow, not a button), and
  // the enforcement switch is a tenant-wide one-way policy that belongs on
  // `/admin/security`. A second entry appearing here without a page is what
  // `admin-navigation-registry.test.ts` catches.
  navigation: [
    {
      labelKey: "admin.layout.nav_media",
      path: "/admin/media",
      order: 34,
      requiredPermission: "media_library.media.read"
    }
  ],
  permissions: [
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "create",
      description:
        "Create a pending media object / start a presigned upload session"
    },
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "read",
      description: "Read media object metadata"
    },
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "verify",
      description: "Finalize/verify an uploaded media object"
    },
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "update",
      description:
        "Edit media object metadata — credit line, source, copyright status, and rights notes (NOT the rights verification decision — see adjudicate_rights)"
    },
    // Issue #794 — split OUT of `update` above. `sql/152`'s header has the
    // full reasoning: `rightsVerificationStatus === 'verified'` crosses a
    // public-disclosure line (Issue #782/PR #791) that the routine metadata
    // fields never do, so it earns its own, separately-grantable permission
    // rather than riding on whoever can type a credit line.
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "adjudicate_rights",
      description:
        "Decide whether a media object's usage rights are verified/rejected — the transition that makes its credit line public"
    },
    // No `attach`/`detach` — REVOKED by ADR-0056 §A (`sql/087`). They wrote a
    // relation this module stopped owning at ADR-0036: media attachment is the
    // consumer's FK (`awcms_blog_posts.featured_media_id`), changed under the
    // consumer's permission. Both sat in the catalog, granted to every tenant
    // owner, checked by nothing.
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "delete",
      description: "Soft delete media object metadata"
    },
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "restore",
      description: "Restore a soft-deleted media object"
    },
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "purge",
      description: "Hard purge an already soft-deleted media object"
    },
    {
      activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
      action: "cancel",
      description: "Cancel one's own not-yet-uploaded media upload session"
    },
    // ADR-0036 step 5a (migration `054`) — a separate activity code from `media`
    // on purpose: `media.*` governs individual objects, `enforcement.*` governs a
    // tenant-wide content policy. Folding these into `media.create` would hand
    // the policy switch to every editor who uploads images.
    //
    // There is no `disable` action here, and there must never be — see
    // `application/enable-managed-media-enforcement.ts`: a tenant able to switch
    // its own media validation off is the exploit `sql/043` documents.
    {
      activityCode: MEDIA_ENFORCEMENT_PERMISSION_ACTIVITY_CODE,
      action: "read",
      description:
        "Read whether managed-media enforcement is active for this tenant, and why it can or cannot be enabled"
    },
    {
      activityCode: MEDIA_ENFORCEMENT_PERMISSION_ACTIVITY_CODE,
      action: "enable",
      description:
        "Turn managed-media enforcement ON for this tenant (one-way — there is deliberately no disable)"
    }
  ],
  // ADR-0036 — the media-registry reconciliation job belongs to this module,
  // which OWNS `awcms_news_media_objects`, its orphan lifecycle, and the
  // reconciliation code (`application/media-reconciliation.ts`,
  // `infrastructure/media-r2-client.ts`, `domain/media-r2-config.ts` — the only
  // modules `scripts/news-media-r2-reconcile.ts` imports). `news_portal` first
  // declared it because that is where the registry was born; the inversion moved
  // ownership, so the job declaration follows the table.
  //
  // The `news-media:reconcile` command name is KEPT deliberately (not renamed to
  // `media:reconcile`): the script path, package.json script, and operator SOP
  // docs all reference it, and ADR-0036 §3 keeps the `news_media` naming for the
  // same reason it keeps the table name — a cosmetic rename would trade a naming
  // annoyance for real churn and risk.
  /**
   * ADR-0094 wave 2 (Issue #557) — ADR-0036 kept the `awcms_news_*` names, so
   * the table below is the media registry despite what it is called.
   */
  subjectData: [
    {
      key: "media_library.news_media_objects",
      tableName: "awcms_news_media_objects",
      ownerModuleKey: "media_library",
      subjectColumns: [
        { column: "created_by_tenant_user_id", references: "tenant_user" },
        { column: "deleted_by", references: "tenant_user" }
      ],
      exportable: true,
      // The BYTES are not erased with the uploader, and the descriptor should
      // not imply they are: an image is content the tenant published, often
      // showing other people, and its lifecycle is the orphan sweep this module
      // already owns rather than a subject request.
      erasure: "severed_with_subject_row",
      rationale:
        "Files this person uploaded, with the original filename, alt text and caption they wrote. The metadata is theirs and exports; the object itself belongs to the tenant's published content and is governed by this module's orphan lifecycle, not by an erasure."
    },
    {
      key: "media_library.media_library_tenant_state",
      tableName: "awcms_media_library_tenant_state",
      ownerModuleKey: "media_library",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "A single row per tenant recording whether managed-media enforcement has been switched on. A one-way operational latch with no author column and no person in it."
    }
  ],
  // Issue #1691 (epic #1397, owner decision of 6 Dec 2026, class "Media"): the
  // registry row follows its object and has no clock of its own. Issue #1819
  // (owner decision of 7 Dec 2026, "Purge otomatis 180 hari") adds the one
  // exception: a row that was SOFT-DELETED and is no longer referenced goes 180
  // days after `deleted_at`. The `boundedByDesign` refusal #1691 declared is gone
  // with it: the table now answers the retention question with this descriptor,
  // whose text keeps the live-row reasoning.
  dataLifecycle: [
    {
      key: MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY,
      tableName: "awcms_news_media_objects",
      ownerModuleKey: "media_library",
      scope: "tenant",
      cursorColumn: "deleted_at",
      retentionClass: "operational_queue",
      // `retentionMinDays` is not a suggestion: it is the floor `sql/870`
      // enforces on `awcms_worker` (a RESTRICTIVE DELETE policy on `deleted_at`),
      // and it equals the default and the maximum. The owner decision is a fixed
      // 180 days; lowering it needs a migration, and a longer window is a
      // different decision.
      retentionMinDays: MEDIA_REGISTRY_RETENTION_DAYS,
      retentionMaxDays: MEDIA_REGISTRY_RETENTION_DAYS,
      defaultRetentionDays: MEDIA_REGISTRY_RETENTION_DAYS,
      partition: {
        eligible: false,
        rationale:
          "Growth is authored, not traffic: a row is created only by a holder of `media_library.media.create` starting an upload. The partial (tenant, deleted_at) index over the soft-deleted rows keeps the bounded purge pass cheap without partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "The row is a registry entry plus copyright metadata of an object the tenant removed. Archiving it would preserve exactly what the 180-day purge is decided to drop, and the bytes (the object in R2) are governed by the reconciliation and the operator's R2 backup lifecycle, not by an archive of the row."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Only a row that was soft-deleted (`media.delete`) 180 days ago AND that nothing references any more: no uuid column (ad placements, blog posts and pages, institution logos, seo settings, site profile, social publications), and no jsonb document (blog bodies, homepage sections, blog settings, theme config versions). A row that was never deleted has no clock: the registry row follows its object (#1691), and an age-only `generic` purge would delete live, attached media. The object in R2 is NOT deleted here (ADR-0006): it becomes an orphan-in-R2, which `news-media:reconcile` deletes after its own grace period."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "deleted_at"],
          purpose:
            "awcms_news_media_objects_soft_deleted_idx (sql/870, partial: soft-deleted rows only) for the oldest-first purge pass."
        }
      ],
      batchLimit: 200,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists (archive.archivable is false). A backup taken before the 180-day mark still holds the row for as long as that backup is kept: backup retention is the operator's own control. Restoring a purged row from backup also needs its object: the R2 bytes follow the row only after the reconciliation grace period.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run news-media:reconcile",
        purgeFunctionRef:
          "src/modules/media-library/application/media-registry-purge.ts#purgeMediaRegistryForAllTenants",
        description:
          "A step of the reconciliation job, run before the R2 reconciliation and independent of NEWS_MEDIA_R2_ENABLED (it is a pure database step). Deletes the oldest eligible rows first in bounded passes per tenant; a held or failing tenant never stops the others. An active legal hold covering this descriptor or the whole tenant skips that tenant (LegalHoldGuardPort, ADR-0037). The dry-run planner of data_lifecycle counts by `deleted_at` only and therefore OVER-counts the rows that a reference holds back; `--dry-run` of the job gives the exact figure. On the scheduled path awcms_worker is additionally bound by sql/870 (column-level UPDATE, a status guard trigger, a RESTRICTIVE DELETE floor), pinned by security:readiness."
      }
    }
  ],
  jobs: [
    {
      command: "bun run news-media:reconcile",
      schedule: {
        mode: "cron",
        expression: "0 2 * * *",
        backlog: "bounded"
      },
      purpose:
        "Purge soft-deleted, unreferenced registry rows past 180 days (a pure database step, Issue #1819), then reconcile awcms_news_media_objects metadata against the real R2 bucket contents; clean up expired pending uploads and grace-period-expired orphans (the bytes of a purged row among them) in bounded, race-safe batches (dry-run supported).",
      recommendedSchedule: "Daily via cron/systemd timer.",
      environmentNotes:
        'The registry purge step needs only PostgreSQL and runs whatever NEWS_MEDIA_R2_ENABLED says. The R2 reconciliation step is a no-op when NEWS_MEDIA_R2_ENABLED is not "true"; it requires real network egress to the Cloudflare R2 API.',
      safeInOfflineLan: false
    }
  ]
});

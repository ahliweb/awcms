/**
 * Purge of soft-deleted, unreferenced media registry rows after 180 days (Issue
 * #1819, owner decision of 7 December 2026) against a real PostgreSQL.
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the purge and the `sql/870` floor both compare with the
 * database's `now()`, so a fixture aged on the application clock would be
 * testing the skew between two clocks instead of the rule. Boundaries are probed
 * an hour either side of the 180 days.
 *
 * The scheduled path is run AS `awcms_worker` (a real login, not `SET ROLE` from
 * a superuser), because the point of `sql/870` is what that role cannot do:
 *   - the age the floor rests on (`deleted_at`) is not a column it can write;
 *   - its `status` values are bounded by `awcms_news_media_objects_worker_guard`;
 *   - its DELETE is bounded per row by a RESTRICTIVE policy.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  createLegalHold,
  fetchActiveLegalHoldsForPlanning,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { purgeNewsMediaObject } from "../../src/modules/media-library/application/media-object-directory";
import { reconcileNewsMediaForTenant } from "../../src/modules/media-library/application/media-reconciliation";
import { purgeMediaRegistryForAllTenants } from "../../src/modules/media-library/application/media-registry-purge";
import type { NewsMediaR2Config } from "../../src/modules/media-library/domain/media-r2-config";
import type { NewsMediaR2Client } from "../../src/modules/media-library/infrastructure/media-r2-client";
import {
  MEDIA_PURGE_TOMBSTONE_FLOOR_POLICIES,
  MEDIA_REGISTRY_REFERENCE_FUNCTIONS,
  MEDIA_REGISTRY_RETENTION_FLOOR_POLICIES,
  MEDIA_REGISTRY_RETENTION_TRIGGERS,
  pinInvokerFunction,
  pinPolicyExpression,
  pinTriggerFunction,
  probeMediaRegistryRetentionFloors
} from "../../scripts/security-readiness";

const TENANT_A = "a1819a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1819a00-0000-4000-8000-00000000000b";
const ACTOR = "a1819a00-0000-4000-8000-0000000000cc";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };
const HOURS_PER_DAY = 24;
const days = (n: number): number => n * HOURS_PER_DAY;
const LIFECYCLE_KEY = "media_library.news_media_objects";

async function expectRefused(
  promise: Promise<unknown>,
  what: string,
  code: string
): Promise<void> {
  let error: Error & { errno?: unknown };

  try {
    error = (await assertRejected(promise, what)) as typeof error;
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(String(error.errno), `${what}: ${error.message}`).toBe(code);
}

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_A}, 'tenant-a-1819', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1819', 'Tenant B', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
}

type SeedMedia = {
  tenantId?: string;
  status?: string;
  /** Hours since the soft delete, on the DATABASE clock; omitted = not deleted. */
  deletedHoursAgo?: number;
  /** Minutes since the upload session began, on the DATABASE clock; omitted = just now. */
  createdMinutesAgo?: number;
};

/** Seeded by the superuser: it bypasses RLS, so the row lands where it is told. */
async function seedMedia(input: SeedMedia = {}): Promise<string> {
  const tenantId = input.tenantId ?? TENANT_A;
  const id = crypto.randomUUID();
  const deletedHoursAgo = input.deletedHoursAgo ?? null;

  await getAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, mime_type, status,
       created_by_tenant_user_id, deleted_at, deleted_by, created_at)
    VALUES (${id}, ${tenantId}, 'it',
            ${`news-media/${tenantId}/2026/01/${id}.jpg`},
            ${`https://media.example/${id}.jpg`}, 'image/jpeg',
            ${input.status ?? "verified"}, ${ACTOR},
            CASE WHEN ${deletedHoursAgo}::int IS NULL THEN NULL
                 ELSE now() - make_interval(hours => ${deletedHoursAgo}::int) END,
            CASE WHEN ${deletedHoursAgo}::int IS NULL THEN NULL ELSE ${ACTOR}::uuid END,
            now() - make_interval(mins => ${input.createdMinutesAgo ?? 0}::int))
  `;

  return id;
}

async function objectKeyOf(id: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT object_key FROM awcms_news_media_objects WHERE id = ${id}
  `) as { object_key: string }[];

  return rows[0]!.object_key;
}

async function tombstones(tenantId = TENANT_A): Promise<string[]> {
  const rows = (await getAdminSql()`
    SELECT object_key FROM awcms_news_media_purge_tombstones
    WHERE tenant_id = ${tenantId} ORDER BY object_key
  `) as { object_key: string }[];

  return rows.map((row) => row.object_key);
}

/** A bucket that is a Map: key -> LastModified. Nothing here talks to a network. */
function fakeBucket(objects: Map<string, string>): {
  client: NewsMediaR2Client;
  deleted: string[];
} {
  const deleted: string[] = [];
  const client = {
    presignUploadUrl: () => "",
    headObject: async () => ({ ok: true, exists: false }),
    getObject: async () => ({ ok: false, error: "unused" }),
    listObjects: async () => ({
      ok: true,
      isTruncated: false,
      objects: [...objects.entries()].map(([key, lastModified]) => ({
        key,
        sizeBytes: 1,
        lastModified
      }))
    }),
    deleteObject: async (key: string) => {
      objects.delete(key);
      deleted.push(key);

      return { ok: true };
    }
  } as unknown as NewsMediaR2Client;

  return { client, deleted };
}

const R2_CONFIG = {
  enabled: true,
  accountId: "it",
  bucket: "it",
  publicBaseUrl: "https://media.example",
  presignedUploadTtlSeconds: 300,
  maxUploadBytes: 1_000_000,
  allowedMimeTypes: ["image/jpeg"],
  pendingTtlMinutes: 60,
  orphanGraceDays: 30,
  accessKeyId: "it",
  secretAccessKey: "it"
} as NewsMediaR2Config;

const longAgo = (): string =>
  new Date(Date.now() - 400 * 86_400_000).toISOString();

async function surviving(tenantId = TENANT_A): Promise<Set<string>> {
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_news_media_objects WHERE tenant_id = ${tenantId}
  `) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

const OLD = days(180) + 1;
const YOUNG = days(180) - 1;

const suite = integrationEnabled ? describe : describe.skip;

suite("media registry retention (integration, Issue #1819)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await seedTenants();
  });

  const asWorker = (): Bun.SQL => getWorkerRoleSql();

  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      if (!workerRoleActivated) {
        console.warn(`SKIPPED (awcms_worker is not activated): ${name}`);

        return;
      }

      await body();
    });
  }

  const run = (
    options: Parameters<typeof purgeMediaRegistryForAllTenants>[2] = {},
    guard: LegalHoldGuardPort = noHold
  ) => purgeMediaRegistryForAllTenants(asWorker(), guard, options);

  workerTest(
    "boundary: 180 days minus an hour is kept, plus an hour is purged (as awcms_worker, database clock)",
    async () => {
      const young = await seedMedia({ deletedHoursAgo: YOUNG });
      const old = await seedMedia({ deletedHoursAgo: OLD });
      const live = await seedMedia({});
      const liveAncient = await seedMedia({ status: "verified" });

      const summary = await run();

      expect(summary.purged).toBe(1);
      expect(summary.failedTenants).toEqual([]);

      const kept = await surviving();

      expect(kept.has(old)).toBe(false);
      expect(kept.has(young)).toBe(true);
      // A row that was never soft-deleted has no clock, however old it is.
      expect(kept.has(live)).toBe(true);
      expect(kept.has(liveAncient)).toBe(true);
    }
  );

  workerTest(
    "a row of 179 days is untouched byte for byte, and the purge writes an audit event",
    async () => {
      const young = await seedMedia({ deletedHoursAgo: days(179) });
      const before = (await getAdminSql()`
        SELECT * FROM awcms_news_media_objects WHERE id = ${young}
      `) as Record<string, unknown>[];

      await seedMedia({ deletedHoursAgo: OLD });
      await run();

      const after = (await getAdminSql()`
        SELECT * FROM awcms_news_media_objects WHERE id = ${young}
      `) as Record<string, unknown>[];

      expect(after).toEqual(before);

      const audit = (await getAdminSql()`
        SELECT attributes FROM awcms_audit_events
        WHERE tenant_id = ${TENANT_A}
          AND action = 'news_media.registry.retention_purged'
      `) as { attributes: { purgedCount: number } }[];

      expect(audit.length).toBe(1);
      expect(audit[0]!.attributes.purgedCount).toBe(1);
    }
  );

  workerTest("--dry-run counts exactly and deletes nothing", async () => {
    const old = await seedMedia({ deletedHoursAgo: OLD });

    await seedMedia({ deletedHoursAgo: YOUNG });

    const summary = await run({ dryRun: true });

    expect(summary.purged).toBe(1);
    expect((await surviving()).has(old)).toBe(true);
  });

  describe("a reference holds a row back, wherever it is stored", () => {
    type Reference = {
      label: string;
      seed: (mediaId: string) => Promise<void>;
    };

    const admin = () => getAdminSql();
    const references: Reference[] = [
      {
        label: "awcms_site_profile.logo_media_id",
        seed: async (id) => {
          await admin()`INSERT INTO awcms_site_profile (tenant_id, logo_media_id) VALUES (${TENANT_A}, ${id})`;
        }
      },
      {
        label: "awcms_site_profile.favicon_media_id",
        seed: async (id) => {
          await admin()`INSERT INTO awcms_site_profile (tenant_id, favicon_media_id) VALUES (${TENANT_A}, ${id})`;
        }
      },
      {
        label: "awcms_seo_tenant_settings.default_social_media_id",
        seed: async (id) => {
          await admin()`INSERT INTO awcms_seo_tenant_settings (tenant_id, default_social_media_id) VALUES (${TENANT_A}, ${id})`;
        }
      },
      {
        label: "awcms_seo_tenant_settings.feed_logo_media_id",
        seed: async (id) => {
          await admin()`INSERT INTO awcms_seo_tenant_settings (tenant_id, feed_logo_media_id) VALUES (${TENANT_A}, ${id})`;
        }
      },
      {
        label: "awcms_seo_tenant_settings.organization_logo_media_id",
        seed: async (id) => {
          await admin()`INSERT INTO awcms_seo_tenant_settings (tenant_id, organization_logo_media_id) VALUES (${TENANT_A}, ${id})`;
        }
      },
      {
        label: "awcms_blog_posts.featured_media_id",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_posts (tenant_id, author_tenant_user_id, title, slug, content_json, content_text, featured_media_id)
            VALUES (${TENANT_A}, ${ACTOR}, 't', ${`p-${id}`}, '{}'::jsonb, '', ${id})`;
        }
      },
      {
        label: "awcms_blog_posts.seo_image_media_id",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_posts (tenant_id, author_tenant_user_id, title, slug, content_json, content_text, seo_image_media_id)
            VALUES (${TENANT_A}, ${ACTOR}, 't', ${`p-${id}`}, '{}'::jsonb, '', ${id})`;
        }
      },
      {
        label: "awcms_blog_pages.featured_media_id",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_pages (tenant_id, author_tenant_user_id, title, slug, content_json, content_text, featured_media_id)
            VALUES (${TENANT_A}, ${ACTOR}, 't', ${`g-${id}`}, '{}'::jsonb, '', ${id})`;
        }
      },
      {
        label: "awcms_blog_institutions.logo_media_id",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_institutions (tenant_id, branch, name, slug, logo_media_id)
            VALUES (${TENANT_A}, 'executive', 'n', ${`i-${id}`}, ${id})`;
        }
      },
      {
        label: "awcms_news_portal_ad_placements.media_object_id (foreign key)",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_news_portal_ad_placements (tenant_id, placement_key, name, media_object_id)
            VALUES (${TENANT_A}, 'header_banner', 'n', ${id})`;
        }
      },
      {
        label: "awcms_social_publications.media_object_id",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_social_publications
              (tenant_id, source_kind, trigger_event, state, title, caption, content_hash, approval_required, media_object_id, media_snapshot)
            VALUES (${TENANT_A}, 'manual', 'manual_editor_action', 'ready', 't', 'c', ${"a".repeat(64)}, false, ${id}, '{"x":1}'::jsonb)`;
        }
      },
      {
        label: "a legacy advertisement whose image_url is the row's public_url",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_ads (tenant_id, name, image_url)
            VALUES (${TENANT_A}, 'ad', ${`https://media.example/${id}.jpg`})`;
        }
      },
      {
        label: "a jsonb post body (content_json)",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_posts (tenant_id, author_tenant_user_id, title, slug, content_json, content_text)
            VALUES (${TENANT_A}, ${ACTOR}, 't', ${`b-${id}`}, ${JSON.stringify([{ _type: "gallery", items: [{ mediaObjectId: id }] }])}::text::jsonb, '')`;
        }
      },
      {
        label: "a jsonb post body (body_portable_text, upper-case id)",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_posts (tenant_id, author_tenant_user_id, title, slug, content_json, content_text, body_portable_text)
            VALUES (${TENANT_A}, ${ACTOR}, 't', ${`q-${id}`}, '{}'::jsonb, '', ${JSON.stringify([{ ref: id.toUpperCase() }])}::text::jsonb)`;
        }
      },
      {
        label: "a jsonb page body",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_pages (tenant_id, author_tenant_user_id, title, slug, content_json, content_text)
            VALUES (${TENANT_A}, ${ACTOR}, 't', ${`pg-${id}`}, ${JSON.stringify({ image: id })}::text::jsonb, '')`;
        }
      },
      {
        label: "a jsonb homepage section config",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_news_portal_homepage_sections (tenant_id, section_key, section_type, config_json)
            VALUES (${TENANT_A}, ${`s-${id}`}, 'gallery_block', ${JSON.stringify({ mediaObjectIds: [id] })}::text::jsonb)`;
        }
      },
      {
        label: "a jsonb blog settings document",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_blog_settings (tenant_id, settings)
            VALUES (${TENANT_A}, ${JSON.stringify({ socialPreviewFallbackImageMediaId: id })}::text::jsonb)`;
        }
      },
      {
        label: "a jsonb theme config version",
        seed: async (id) => {
          await admin()`
            INSERT INTO awcms_theming_config_versions (tenant_id, theme_key, theme_version, config, config_hash)
            VALUES (${TENANT_A}, 't', '1', ${JSON.stringify({ assetRefs: { logo: id } })}::text::jsonb, 'h')`;
        }
      }
    ];

    for (const reference of references) {
      workerTest(`${reference.label}`, async () => {
        const held = await seedMedia({ deletedHoursAgo: OLD });
        const free = await seedMedia({ deletedHoursAgo: OLD });

        await reference.seed(held);

        const summary = await run();

        expect(summary.failedTenants).toEqual([]);

        const kept = await surviving();

        // Positive control: the unreferenced twin IS purged, so a purge that
        // refuses everything does not pass this test.
        expect(kept.has(free)).toBe(false);
        expect(kept.has(held)).toBe(true);
      });
    }
  });

  test("as awcms_app (a single-role deployment, NOT bound by the floor) the purge's own SQL still keeps referenced rows", async () => {
    const free = await seedMedia({ deletedHoursAgo: OLD });
    const column = await seedMedia({ deletedHoursAgo: OLD });
    const document = await seedMedia({ deletedHoursAgo: OLD });
    const young = await seedMedia({ deletedHoursAgo: YOUNG });

    await getAdminSql()`
      INSERT INTO awcms_site_profile (tenant_id, logo_media_id)
      VALUES (${TENANT_A}, ${column})
    `;
    await getAdminSql()`
      INSERT INTO awcms_blog_settings (tenant_id, settings)
      VALUES (${TENANT_A}, ${JSON.stringify({ image: document })}::text::jsonb)
    `;

    const summary = await purgeMediaRegistryForAllTenants(
      getRuntimeSql(),
      noHold
    );

    expect(summary.failedTenants).toEqual([]);
    expect(summary.purged).toBe(1);

    const kept = await surviving();

    expect(kept.has(free)).toBe(false);
    expect(kept.has(column)).toBe(true);
    expect(kept.has(document)).toBe(true);
    expect(kept.has(young)).toBe(true);
  });

  workerTest(
    "a reference of ANOTHER tenant does not hold a row back, and one tenant's rows are never another's",
    async () => {
      const mine = await seedMedia({
        tenantId: TENANT_A,
        deletedHoursAgo: OLD
      });
      const theirs = await seedMedia({
        tenantId: TENANT_B,
        deletedHoursAgo: OLD
      });

      // Tenant B points at TENANT A's media id from its own site profile: it
      // cannot reference another tenant's object, and must not hold it.
      await getAdminSql()`
        INSERT INTO awcms_site_profile (tenant_id, logo_media_id)
        VALUES (${TENANT_B}, ${mine})
      `;

      await run();

      expect((await surviving(TENANT_A)).has(mine)).toBe(false);
      expect((await surviving(TENANT_B)).has(theirs)).toBe(false);
    }
  );

  workerTest(
    "a sweep with a LIMIT does not starve: referenced rows older than the batch never block the purgeable ones",
    async () => {
      const blocked: string[] = [];

      for (let index = 0; index < 5; index += 1) {
        // The OLDEST rows, all referenced: ahead of everything in the order.
        const id = await seedMedia({ deletedHoursAgo: days(400) + index });

        await getAdminSql()`
          INSERT INTO awcms_blog_pages (tenant_id, author_tenant_user_id, title, slug, content_json, content_text, featured_media_id)
          VALUES (${TENANT_A}, ${ACTOR}, 't', ${`blocked-${index}`}, '{}'::jsonb, '', ${id})
        `;
        blocked.push(id);
      }

      const purgeable: string[] = [];

      for (let index = 0; index < 7; index += 1) {
        purgeable.push(await seedMedia({ deletedHoursAgo: OLD + index }));
      }

      const summary = await run({ batchLimit: 2 });

      expect(summary.purged).toBe(7);
      expect(summary.tenantsHitPassLimit).toEqual([]);

      const kept = await surviving();

      for (const id of purgeable) expect(kept.has(id)).toBe(false);
      for (const id of blocked) expect(kept.has(id)).toBe(true);
    }
  );

  workerTest(
    "a backlog past the pass bound is reported, not hidden, and the next run continues",
    async () => {
      for (let index = 0; index < 5; index += 1) {
        await seedMedia({ deletedHoursAgo: OLD + index });
      }

      const first = await run({ batchLimit: 2, maxPasses: 2 });

      expect(first.purged).toBe(4);
      expect(first.tenantsHitPassLimit).toEqual([TENANT_A]);

      const second = await run({ batchLimit: 2, maxPasses: 2 });

      expect(second.purged).toBe(1);
      expect(second.tenantsHitPassLimit).toEqual([]);
    }
  );

  workerTest(
    "an active legal hold stops the purge, for the descriptor and for the whole tenant, and a release resumes it",
    async () => {
      const old = await seedMedia({ deletedHoursAgo: OLD });

      for (const key of [LIFECYCLE_KEY, null]) {
        await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
          createLegalHold(tx, TENANT_A, ACTOR, {
            descriptorKey: key,
            scopeDescription: "Preserve data for an ongoing legal matter.",
            reason: "Litigation hold opened 2026-12 - do not purge.",
            authorityReference: "Court order 2026-12-CV-001",
            endsAt: null
          })
        );

        const held = await run({}, legalHoldGuardPortAdapter);

        expect(held.purged).toBe(0);
        expect(held.tenantsHeld).toBeGreaterThanOrEqual(1);
        expect((await surviving()).has(old)).toBe(true);

        await withTenantOrThrow(getRuntimeSql(), TENANT_A, async (tx) => {
          for (const hold of await fetchActiveLegalHoldsForPlanning(
            tx,
            TENANT_A
          )) {
            await releaseLegalHold(tx, TENANT_A, ACTOR, hold.id, {
              releaseReason: "Legal matter concluded 2026-12."
            });
          }
        });
      }

      const released = await run({}, legalHoldGuardPortAdapter);

      expect(released.purged).toBe(1);
      expect((await surviving()).has(old)).toBe(false);
    }
  );

  workerTest("a hold on tenant A does not stop tenant B", async () => {
    const a = await seedMedia({ tenantId: TENANT_A, deletedHoursAgo: OLD });
    const b = await seedMedia({ tenantId: TENANT_B, deletedHoursAgo: OLD });

    await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
      createLegalHold(tx, TENANT_A, ACTOR, {
        descriptorKey: null,
        scopeDescription: "Preserve data for an ongoing legal matter.",
        reason: "Litigation hold opened 2026-12 - do not purge.",
        authorityReference: "Court order 2026-12-CV-001",
        endsAt: null
      })
    );

    await run({}, legalHoldGuardPortAdapter);

    expect((await surviving(TENANT_A)).has(a)).toBe(true);
    expect((await surviving(TENANT_B)).has(b)).toBe(false);
  });

  workerTest(
    "one tenant failing does not stop the others, and the job is told which",
    async () => {
      const a = await seedMedia({ tenantId: TENANT_A, deletedHoursAgo: OLD });
      const b = await seedMedia({ tenantId: TENANT_B, deletedHoursAgo: OLD });
      const failsForA: LegalHoldGuardPort = {
        isDescriptorHeld: async (_tx, tenantId) => {
          if (tenantId === TENANT_A)
            throw new Error("simulated tenant failure");

          return false;
        }
      };

      const summary = await run({}, failsForA);

      resetDatabaseCircuitBreakerForTests();

      expect(summary.failedTenants.map((f) => f.tenantId)).toEqual([TENANT_A]);
      expect(summary.purged).toBe(1);
      expect((await surviving(TENANT_A)).has(a)).toBe(true);
      expect((await surviving(TENANT_B)).has(b)).toBe(false);
    }
  );

  describe("the bytes outlive the row by 30 days from the PURGE (audit HIGH-1)", () => {
    workerTest(
      "purge, then the R2 step of the SAME run: the bytes stay; after 30 days they go",
      async () => {
        const row = await seedMedia({ deletedHoursAgo: OLD });
        const key = await objectKeyOf(row);
        const bucket = new Map([[key, longAgo()]]);
        const { client, deleted } = fakeBucket(bucket);

        const summary = await run();

        expect(summary.purged).toBe(1);
        expect(await tombstones()).toEqual([key]);

        // The object is far older than any grace: its own lastModified alone
        // would let the R2 step delete it right now.
        const sameRun = await reconcileNewsMediaForTenant(
          asWorker(),
          TENANT_A,
          R2_CONFIG,
          client
        );

        expect(sameRun.orphanInR2.eligible).toBe(1);
        expect(sameRun.orphanInR2.heldByPurgeGrace).toBe(1);
        expect(sameRun.orphanInR2.deleted).toBe(0);
        expect(deleted).toEqual([]);
        expect(bucket.has(key)).toBe(true);

        // 29 days after the purge: still held.
        await getAdminSql()`
          UPDATE awcms_news_media_purge_tombstones
          SET purged_at = now() - make_interval(days => 29)
        `;

        const day29 = await reconcileNewsMediaForTenant(
          asWorker(),
          TENANT_A,
          R2_CONFIG,
          client
        );

        expect(day29.orphanInR2.deleted).toBe(0);
        expect(bucket.has(key)).toBe(true);

        // 31 days: the window has closed.
        await getAdminSql()`
          UPDATE awcms_news_media_purge_tombstones
          SET purged_at = now() - make_interval(days => 31)
        `;

        const day31 = await reconcileNewsMediaForTenant(
          asWorker(),
          TENANT_A,
          R2_CONFIG,
          client
        );

        expect(day31.orphanInR2.deleted).toBe(1);
        expect(deleted).toEqual([key]);

        // The next purge run sweeps the expired tombstone.
        const next = await run();

        expect(next.tombstonesSwept).toBe(1);
        expect(await tombstones()).toEqual([]);
      }
    );

    workerTest(
      "an object that was never in the registry still goes by its own age (the existing rule is unchanged)",
      async () => {
        const key = `news-media/${TENANT_A}/2026/01/${crypto.randomUUID()}.jpg`;
        const bucket = new Map([[key, longAgo()]]);
        const { client, deleted } = fakeBucket(bucket);

        const result = await reconcileNewsMediaForTenant(
          asWorker(),
          TENANT_A,
          R2_CONFIG,
          client
        );

        expect(result.orphanInR2.deleted).toBe(1);
        expect(result.orphanInR2.heldByPurgeGrace).toBe(0);
        expect(deleted).toEqual([key]);
      }
    );

    workerTest(
      "a tombstone of another tenant does not hold this tenant's key",
      async () => {
        const key = `news-media/${TENANT_A}/2026/01/${crypto.randomUUID()}.jpg`;

        await getAdminSql()`
          INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key)
          VALUES (${TENANT_B}, ${key})
        `;

        const { client, deleted } = fakeBucket(new Map([[key, longAgo()]]));

        await reconcileNewsMediaForTenant(
          asWorker(),
          TENANT_A,
          R2_CONFIG,
          client
        );

        expect(deleted).toEqual([key]);
      }
    );

    workerTest(
      "the worker cannot shorten the window: no young-tombstone delete, no UPDATE, no own date, no foreign tenant",
      async () => {
        const key = `news-media/${TENANT_A}/2026/01/${crypto.randomUUID()}.jpg`;

        await getAdminSql()`
          INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key)
          VALUES (${TENANT_A}, ${key})
        `;

        const gone = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`DELETE FROM awcms_news_media_purge_tombstones
               WHERE object_key = ${key} RETURNING id`
        )) as unknown[];

        expect(gone).toEqual([]);

        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_news_media_purge_tombstones
                 SET purged_at = now() - interval '999 days' WHERE object_key = ${key}`
          ),
          "the worker back-dating a tombstone",
          "42501"
        );
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key, purged_at)
                 VALUES (${TENANT_A}, 'k2', now() - interval '999 days')`
          ),
          "the worker dating a tombstone itself",
          "42501"
        );
      }
    );

    workerTest("a legal hold on the tombstones stops the sweep", async () => {
      const key = `news-media/${TENANT_A}/2026/01/${crypto.randomUUID()}.jpg`;

      await getAdminSql()`
          INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key, purged_at)
          VALUES (${TENANT_A}, ${key}, now() - make_interval(days => 40))
        `;
      await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        createLegalHold(tx, TENANT_A, ACTOR, {
          descriptorKey: "media_library.news_media_purge_tombstones",
          scopeDescription: "Preserve data for an ongoing legal matter.",
          reason: "Litigation hold opened 2026-12 - do not purge.",
          authorityReference: "Court order 2026-12-CV-001",
          endsAt: null
        })
      );

      const held = await run({}, legalHoldGuardPortAdapter);

      expect(held.tombstonesSwept).toBe(0);
      expect(await tombstones()).toEqual([key]);
    });
  });

  describe("one cutoff per tenant, and a budget of its own (audit MEDIUM-2, MEDIUM-3)", () => {
    workerTest(
      "a row that crosses 180 days AFTER the scan is not deleted although a document still mentions it",
      async () => {
        // Not yet eligible when the plan is taken, eligible a few seconds later.
        const crossing = await seedMedia({});

        await getAdminSql()`
          UPDATE awcms_news_media_objects
          SET deleted_at = now() - make_interval(days => 180) + make_interval(secs => 3),
              deleted_by = ${ACTOR}
          WHERE id = ${crossing}
        `;
        await getAdminSql()`
          INSERT INTO awcms_blog_settings (tenant_id, settings)
          VALUES (${TENANT_A}, ${JSON.stringify({ image: crossing })}::text::jsonb)
        `;
        // Something eligible, so the tenant has a pass at all.
        const eligible = await seedMedia({ deletedHoursAgo: OLD });

        let calls = 0;
        const slowSecondCall: LegalHoldGuardPort = {
          // 1st call: before the plan. 2nd: inside the pass, after the plan.
          isDescriptorHeld: async () => {
            calls += 1;
            if (calls === 2) await Bun.sleep(4500);

            return false;
          }
        };

        const summary = await run({}, slowSecondCall);

        expect(summary.purged).toBe(1);

        const kept = await surviving();

        expect(kept.has(eligible)).toBe(false);
        // Past 180 days by the time the pass ran, but not by the plan's cutoff.
        expect(kept.has(crossing)).toBe(true);
      }
    );

    workerTest(
      "a spent time budget ends the step partial without deleting, and the next run continues",
      async () => {
        const old = await seedMedia({ deletedHoursAgo: OLD });
        const first = await run({ timeBudgetMs: 0 });

        expect(first.aborted).toBe(true);
        expect(first.purged).toBe(0);
        expect((await surviving()).has(old)).toBe(true);

        const second = await run();

        expect(second.aborted).toBe(false);
        expect(second.purged).toBe(1);
      }
    );

    workerTest(
      "the reference columns have partial indexes (a candidate is an index probe, not a table scan)",
      async () => {
        const rows = (await getAdminSql()`
          SELECT indexname FROM pg_indexes
          WHERE schemaname = 'public' AND indexdef LIKE '%IS NOT NULL%'
            AND indexname IN (
              'awcms_blog_posts_featured_media_idx',
              'awcms_blog_posts_seo_image_media_idx',
              'awcms_blog_pages_featured_media_idx',
              'awcms_blog_institutions_logo_media_idx',
              'awcms_social_publications_media_object_idx'
            )
        `) as { indexname: string }[];

        expect(rows.length).toBe(5);
      }
    );
  });

  describe("dry run and audit (audit LOW-5)", () => {
    workerTest(
      "a dry run honours a legal hold: nothing counted, the tenant reported held",
      async () => {
        await seedMedia({ deletedHoursAgo: OLD });
        await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
          createLegalHold(tx, TENANT_A, ACTOR, {
            descriptorKey: null,
            scopeDescription: "Preserve data for an ongoing legal matter.",
            reason: "Litigation hold opened 2026-12 - do not purge.",
            authorityReference: "Court order 2026-12-CV-001",
            endsAt: null
          })
        );

        const summary = await run({ dryRun: true }, legalHoldGuardPortAdapter);

        expect(summary.purged).toBe(0);
        expect(summary.tenantsHeld).toBe(1);
      }
    );

    workerTest(
      "the audit event lists the purged keys, bounded, and the tombstones match them",
      async () => {
        const ids = [
          await seedMedia({ deletedHoursAgo: OLD }),
          await seedMedia({ deletedHoursAgo: OLD + 1 }),
          await seedMedia({ deletedHoursAgo: OLD + 2 })
        ];
        const keys = await Promise.all(ids.map(objectKeyOf));

        await run();

        const audit = (await getAdminSql()`
          SELECT attributes FROM awcms_audit_events
          WHERE tenant_id = ${TENANT_A}
            AND action = 'news_media.registry.retention_purged'
        `) as {
          attributes: {
            objectKeys: string[];
            objectKeysTruncated: boolean;
            bytesGraceDays: number;
          };
        }[];

        expect(audit.length).toBe(1);
        expect([...audit[0]!.attributes.objectKeys].sort()).toEqual(
          [...keys].sort()
        );
        expect(audit[0]!.attributes.objectKeysTruncated).toBe(false);
        expect(audit[0]!.attributes.bytesGraceDays).toBe(30);
        expect(await tombstones()).toEqual([...keys].sort());
      }
    );
  });

  describe("the floor holds WITHOUT the application (awcms_worker, real login)", () => {
    workerTest(
      "the worker cannot write deleted_at, the age the floor rests on",
      async () => {
        const id = await seedMedia({ deletedHoursAgo: days(10) });

        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_news_media_objects
                 SET deleted_at = now() - interval '999 days' WHERE id = ${id}`
          ),
          "the worker back-dating deleted_at",
          "42501"
        );
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_news_media_objects
                 SET created_at = now() - interval '999 days' WHERE id = ${id}`
          ),
          "the worker back-dating created_at",
          "42501"
        );
      }
    );

    workerTest(
      "the worker cannot delete a row under 180 days, a live row, or a referenced one, whatever it asks",
      async () => {
        const young = await seedMedia({ deletedHoursAgo: YOUNG });
        const live = await seedMedia({});
        const referenced = await seedMedia({ deletedHoursAgo: OLD });
        const old = await seedMedia({ deletedHoursAgo: OLD });

        await getAdminSql()`
          INSERT INTO awcms_site_profile (tenant_id, logo_media_id)
          VALUES (${TENANT_A}, ${referenced})
        `;

        const deleted = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`DELETE FROM awcms_news_media_objects
               WHERE id IN (${young}, ${live}, ${referenced}, ${old}) RETURNING id`
        )) as { id: string }[];

        expect(deleted.map((row) => row.id)).toEqual([old]);
      }
    );

    workerTest(
      "the reconciliation's own paths still work: pending -> failed, then the failed row is deleted",
      async () => {
        const pending = await seedMedia({
          status: "pending_upload",
          createdMinutesAgo: 120
        });

        const failed = await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_news_media_objects
               SET status = 'failed', updated_at = now()
               WHERE id = ${pending} AND status IN ('pending_upload', 'uploaded')
                 AND deleted_at IS NULL RETURNING id`
        );

        expect((failed as unknown[]).length).toBe(1);

        const deleted = await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`DELETE FROM awcms_news_media_objects
               WHERE id = ${pending} AND status = 'failed' AND deleted_at IS NULL RETURNING id`
        );

        expect((deleted as unknown[]).length).toBe(1);
      }
    );

    workerTest(
      "the worker cannot fail an upload session that may still be running: the age bound (sql/920, Issue #1841)",
      async () => {
        const fresh = await seedMedia({
          status: "pending_upload",
          createdMinutesAgo: 10
        });
        const justUnder = await seedMedia({
          status: "uploaded",
          createdMinutesAgo: 59
        });
        const justOver = await seedMedia({
          status: "uploaded",
          createdMinutesAgo: 61
        });

        for (const [id, what] of [
          [fresh, "failing a session of 10 minutes"],
          [justUnder, "failing a session of 59 minutes"]
        ] as const) {
          await expectRefused(
            withTenantOrThrow(
              asWorker(),
              TENANT_A,
              (tx) =>
                tx`UPDATE awcms_news_media_objects
                   SET status = 'failed', updated_at = now() WHERE id = ${id}`
            ),
            what,
            "23514"
          );
        }

        // The row stayed what it was, so the failed-row DELETE branch has nothing to take.
        const deleted = await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`DELETE FROM awcms_news_media_objects
               WHERE id IN (${fresh}, ${justUnder}) RETURNING id`
        );

        expect((deleted as unknown[]).length).toBe(0);

        const failed = await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_news_media_objects
               SET status = 'failed', updated_at = now()
               WHERE id = ${justOver} RETURNING id`
        );

        expect((failed as unknown[]).length).toBe(1);
      }
    );

    workerTest(
      "the worker cannot turn a live object into a failed one (the route to the failed-row DELETE branch)",
      async () => {
        const verified = await seedMedia({ status: "verified" });
        const attached = await seedMedia({ status: "uploaded" });

        await getAdminSql()`
          UPDATE awcms_news_media_objects SET deleted_at = now(), deleted_by = ${ACTOR}
          WHERE id = ${attached}
        `;

        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_news_media_objects SET status = 'failed' WHERE id = ${verified}`
          ),
          "the worker failing a verified object",
          "23514"
        );
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_news_media_objects SET status = 'failed' WHERE id = ${attached}`
          ),
          "the worker failing a soft-deleted upload",
          "23514"
        );
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_news_media_objects SET status = 'deleted' WHERE id = ${verified}`
          ),
          "the worker writing any other status",
          "23514"
        );
      }
    );

    workerTest(
      "the worker cannot read the content of a document it only checks for references (column grant)",
      async () => {
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) => tx`SELECT social_links FROM awcms_site_profile`
          ),
          "the worker reading a site profile column outside the grant",
          "42501"
        );
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) => tx`SELECT theme_key FROM awcms_theming_config_versions`
          ),
          "the worker reading theme_key",
          "42501"
        );
      }
    );
  });

  test("the administrator's manual purge (awcms_app) is not bound by the floor and still refuses a held object", async () => {
    const recent = await seedMedia({ deletedHoursAgo: days(2) });
    const held = await seedMedia({ deletedHoursAgo: days(2) });

    await getAdminSql()`
      INSERT INTO awcms_news_portal_ad_placements (tenant_id, placement_key, name, media_object_id)
      VALUES (${TENANT_A}, 'header_banner', 'n', ${held})
    `;

    const ok = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
      purgeNewsMediaObject(tx, TENANT_A, ACTOR, recent)
    );

    expect(ok.ok).toBe(true);

    const refused = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
      purgeNewsMediaObject(tx, TENANT_A, ACTOR, held)
    );

    expect(refused).toEqual({ ok: false, reason: "still_referenced" });
  });

  test("security:readiness pins the policy, the guard and both functions exactly, and its behavioural probe passes", async () => {
    const admin = getAdminSql();

    for (const pin of MEDIA_REGISTRY_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
    }

    for (const pin of MEDIA_PURGE_TOMBSTONE_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
    }

    for (const pin of MEDIA_REGISTRY_RETENTION_TRIGGERS) {
      expect(await pinTriggerFunction(admin, pin)).toBeNull();
    }

    for (const pin of MEDIA_REGISTRY_REFERENCE_FUNCTIONS) {
      expect(await pinInvokerFunction(admin, pin)).toBeNull();
    }

    if (!workerRoleActivated) return;

    const probe = await probeMediaRegistryRetentionFloors(admin);

    expect(probe.finding).toBeUndefined();
    expect(probe.ran).toBe(true);
  });

  test("mutations of the controls turn the pins red", async () => {
    const admin = getAdminSql();
    const findings = async (statements: string[]): Promise<string[]> => {
      try {
        await admin.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);

          const found: string[] = [];
          const db = tx as unknown as Bun.SQL;

          for (const pin of MEDIA_REGISTRY_RETENTION_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(db, pin);

            if (finding) found.push(finding);
          }

          for (const pin of MEDIA_PURGE_TOMBSTONE_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(db, pin);

            if (finding) found.push(finding);
          }

          for (const pin of MEDIA_REGISTRY_RETENTION_TRIGGERS) {
            const finding = await pinTriggerFunction(db, pin);

            if (finding) found.push(finding);
          }

          for (const pin of MEDIA_REGISTRY_REFERENCE_FUNCTIONS) {
            const finding = await pinInvokerFunction(db, pin);

            if (finding) found.push(finding);
          }

          throw Object.assign(new Error("rollback"), { found });
        });
      } catch (error) {
        return (error as { found?: string[] }).found ?? [String(error)];
      }

      return [];
    };
    const policy = (using: string): string[] => [
      `DROP POLICY awcms_news_media_objects_worker_retention_floor ON awcms_news_media_objects`,
      `CREATE POLICY awcms_news_media_objects_worker_retention_floor ON awcms_news_media_objects AS RESTRICTIVE FOR DELETE TO awcms_worker USING (${using})`
    ];
    const kept = `(deleted_at IS NOT NULL AND deleted_at < now() - interval '180 days' AND NOT awcms_media_object_has_column_reference(tenant_id, id)) OR (status = 'failed' AND deleted_at IS NULL)`;

    // Unmutated control: the helper itself reports nothing.
    expect(await findings([])).toEqual([]);
    // A shorter window.
    expect(
      (await findings(policy(kept.replace("180 days", "30 days")))).length
    ).toBeGreaterThan(0);
    // `true OR` widening.
    expect((await findings(policy(`true OR ${kept}`))).length).toBeGreaterThan(
      0
    );
    // The reference clause dropped.
    expect(
      (
        await findings(
          policy(
            kept.replace(
              " AND NOT awcms_media_object_has_column_reference(tenant_id, id)",
              ""
            )
          )
        )
      ).length
    ).toBeGreaterThan(0);
    // The failed branch widened to a soft-deleted row.
    expect(
      (await findings(policy(kept.replace(" AND deleted_at IS NULL)", ")"))))
        .length
    ).toBeGreaterThan(0);
    // Policy gone.
    expect(
      (
        await findings([
          `DROP POLICY awcms_news_media_objects_worker_retention_floor ON awcms_news_media_objects`
        ])
      ).length
    ).toBeGreaterThan(0);
    // The tombstone floor shortened, or gone.
    expect(
      (
        await findings([
          `DROP POLICY awcms_news_media_purge_tombstones_worker_floor ON awcms_news_media_purge_tombstones`,
          `CREATE POLICY awcms_news_media_purge_tombstones_worker_floor ON awcms_news_media_purge_tombstones AS RESTRICTIVE FOR DELETE TO awcms_worker USING (purged_at < now() - interval '1 day')`
        ])
      ).length
    ).toBeGreaterThan(0);
    expect(
      (
        await findings([
          `DROP POLICY awcms_news_media_purge_tombstones_worker_floor ON awcms_news_media_purge_tombstones`
        ])
      ).length
    ).toBeGreaterThan(0);
    // Guard disabled.
    expect(
      (
        await findings([
          `ALTER TABLE awcms_news_media_objects DISABLE TRIGGER awcms_news_media_objects_worker_guard`
        ])
      ).length
    ).toBeGreaterThan(0);
    // Guard reworded.
    expect(
      (
        await findings([
          `CREATE OR REPLACE FUNCTION awcms_news_media_objects_worker_guard() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END; $f$`
        ])
      ).length
    ).toBeGreaterThan(0);
    // Issue #1841 (sql/920): the age bound dropped, or shortened to a minute.
    const guardBody = (ageCondition: string): string =>
      `CREATE OR REPLACE FUNCTION awcms_news_media_objects_worker_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF NEW.status IS DISTINCT FROM OLD.status AND NOT ( NEW.status = 'failed' AND OLD.status IN ('pending_upload', 'uploaded') AND OLD.deleted_at IS NULL${ageCondition} ) THEN RAISE EXCEPTION 'the media reconciliation may only fail an upload session that never completed and is more than one hour old' USING ERRCODE = '23514'; END IF; RETURN NEW; END; $f$`;

    expect(
      await findings([
        guardBody(" AND OLD.created_at < now() - interval '1 hour'")
      ])
    ).toEqual([]);
    expect((await findings([guardBody("")])).length).toBeGreaterThan(0);
    expect(
      (
        await findings([
          guardBody(" AND OLD.created_at < now() - interval '1 minute'")
        ])
      ).length
    ).toBeGreaterThan(0);
    // A reference column dropped from the column function.
    expect(
      (
        await findings([
          `CREATE OR REPLACE FUNCTION awcms_media_object_has_column_reference(p_tenant_id uuid, p_media_object_id uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $f$ SELECT false $f$`
        ])
      ).length
    ).toBeGreaterThan(0);
    // The function made SECURITY DEFINER.
    expect(
      (
        await findings([
          `ALTER FUNCTION awcms_media_registry_document_referenced_ids(uuid, timestamptz) SECURITY DEFINER`
        ])
      ).length
    ).toBeGreaterThan(0);
    // EXECUTE opened to PUBLIC.
    expect(
      (
        await findings([
          `GRANT EXECUTE ON FUNCTION awcms_media_object_has_column_reference(uuid, uuid) TO PUBLIC`
        ])
      ).length
    ).toBeGreaterThan(0);
  });

  test("the behavioural probe turns red when the guard loses its age bound (Issue #1841), then green again", async () => {
    const unbounded = `CREATE OR REPLACE FUNCTION awcms_news_media_objects_worker_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF NEW.status IS DISTINCT FROM OLD.status AND NOT ( NEW.status = 'failed' AND OLD.status IN ('pending_upload', 'uploaded') AND OLD.deleted_at IS NULL ) THEN RAISE EXCEPTION 'x' USING ERRCODE = '23514'; END IF; RETURN NEW; END; $f$`;
    const restore = readFileSync(
      join(
        import.meta.dir,
        "..",
        "..",
        "sql",
        "920_awcms_media_registry_worker_guard_age.sql"
      ),
      "utf8"
    ).match(/CREATE OR REPLACE FUNCTION[\s\S]*?\$function\$;/)![0];

    expect(await probeMediaRegistryRetentionFloors(getAdminSql())).toEqual({
      ran: true
    });

    await getAdminSql().unsafe(unbounded);

    try {
      const probe = await probeMediaRegistryRetentionFloors(getAdminSql());

      expect(probe.ran).toBe(true);
      expect(probe.finding).toContain("a session still running");
    } finally {
      await getAdminSql().unsafe(restore);
    }

    expect(await probeMediaRegistryRetentionFloors(getAdminSql())).toEqual({
      ran: true
    });
  });
});

/**
 * ADR-0186 slice S3 — `news-media:reconcile` and the registry purge follow the
 * bucket of the row, against a real PostgreSQL, AS `awcms_worker` (a real login,
 * not `SET ROLE` from a superuser).
 *
 * Two buckets are modelled as two fakes with their own `Map`, their own client
 * and their own record of what was listed and deleted. The point of every test
 * is a CROSS-check: a private row's bytes are touched by the private client and
 * never by the public one, and the other way round.
 *
 * Each control is held by a test that goes red when the control is removed (the
 * mutation each was proven against is listed in the pull request):
 *
 * - a private row's expired pending upload is deleted through the private client
 *   only; a public one through the public client only;
 * - an orphan is deleted from the bucket it was listed in, with that bucket's
 *   client;
 * - with no private storage handed to the job, private rows are skipped and
 *   counted, nothing is listed in the private bucket, and the public client never
 *   deletes on their behalf;
 * - a private row recorded against another bucket is not acted on;
 * - an object listed under a key another bucket's row names is not an orphan
 *   (the conservative direction);
 * - the purge's tombstone protects a private object for 30 days, then the
 *   private client removes it;
 * - one bucket's outage does not stop the other's pass;
 * - each bucket is categorised against ITS OWN listing.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import {
  reconcileNewsMediaForAllTenants,
  reconcileNewsMediaForTenant
} from "../../src/modules/media-library/application/media-reconciliation";
import { purgeMediaRegistryForAllTenants } from "../../src/modules/media-library/application/media-registry-purge";
import type { NewsMediaR2Config } from "../../src/modules/media-library/domain/media-r2-config";
import type { NewsMediaR2Client } from "../../src/modules/media-library/infrastructure/media-r2-client";

const TENANT_A = "a1745a00-0000-4000-8000-00000000000a";
const ACTOR = "a1745a00-0000-4000-8000-0000000000cc";
const PUBLIC_BUCKET = "pub-1745";
const PRIVATE_BUCKET = "prv-1745";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

const R2_CONFIG = {
  enabled: true,
  accountId: "it",
  bucket: PUBLIC_BUCKET,
  privateBucket: PRIVATE_BUCKET,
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

type Bucket = {
  objects: Map<string, string>;
  client: NewsMediaR2Client;
  deleted: string[];
  listCalls: number;
  failList: boolean;
};

/** A bucket that is a Map: key -> LastModified. Nothing here talks to a network. */
function fakeBucket(): Bucket {
  const bucket: Bucket = {
    objects: new Map(),
    deleted: [],
    listCalls: 0,
    failList: false,
    client: undefined as unknown as NewsMediaR2Client
  };

  bucket.client = {
    presignUploadUrl: () => "",
    presignDownloadUrl: () => "",
    headObject: async () => ({ ok: true, exists: false }),
    getObject: async () => ({ ok: false, error: "unused" }),
    listObjects: async () => {
      bucket.listCalls += 1;

      if (bucket.failList) return { ok: false, error: "simulated outage" };

      return {
        ok: true,
        isTruncated: false,
        objects: [...bucket.objects.entries()].map(([key, lastModified]) => ({
          key,
          sizeBytes: 1,
          lastModified
        }))
      };
    },
    deleteObject: async (key: string) => {
      bucket.objects.delete(key);
      bucket.deleted.push(key);

      return { ok: true };
    }
  } as unknown as NewsMediaR2Client;

  return bucket;
}

type SeedMedia = {
  visibility?: "public" | "private";
  bucket?: string;
  status?: string;
  /** Hours since the soft delete, on the DATABASE clock; omitted = not deleted. */
  deletedHoursAgo?: number;
  /** Minutes since the upload session began, on the DATABASE clock; omitted = just now. */
  createdMinutesAgo?: number;
};

async function seedMedia(input: SeedMedia = {}): Promise<{
  id: string;
  key: string;
}> {
  const visibility = input.visibility ?? "public";
  const bucket =
    input.bucket ?? (visibility === "private" ? PRIVATE_BUCKET : PUBLIC_BUCKET);
  const id = crypto.randomUUID();
  const key = `news-media/${TENANT_A}/2026/01/${id}.jpg`;
  const url =
    visibility === "public" ? `https://media.example/${id}.jpg` : null;
  const deletedHoursAgo = input.deletedHoursAgo ?? null;

  await getAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, visibility,
       mime_type, status, created_by_tenant_user_id, deleted_at, deleted_by,
       created_at)
    VALUES (${id}, ${TENANT_A}, ${bucket}, ${key}, ${url}, ${visibility},
            'image/jpeg', ${input.status ?? "verified"}, ${ACTOR},
            CASE WHEN ${deletedHoursAgo}::int IS NULL THEN NULL
                 ELSE now() - make_interval(hours => ${deletedHoursAgo}::int) END,
            CASE WHEN ${deletedHoursAgo}::int IS NULL THEN NULL ELSE ${ACTOR}::uuid END,
            now() - make_interval(mins => ${input.createdMinutesAgo ?? 0}::int))
  `;

  return { id, key };
}

async function rowExists(id: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT 1 FROM awcms_news_media_objects WHERE id = ${id}
  `) as unknown[];

  return rows.length > 0;
}

function orphanKey(): string {
  return `news-media/${TENANT_A}/2026/01/${crypto.randomUUID()}.jpg`;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("media reconcile follows the bucket of the row (ADR-0186 S3)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT_A}, 'tenant-a-1745s3', 'Tenant A', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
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

  /** Both buckets handed to the job, as the cron job does when private media is ready. */
  function reconcile(
    pub: Bucket,
    priv: Bucket | null,
    options: Parameters<typeof reconcileNewsMediaForTenant>[4] = {}
  ) {
    return reconcileNewsMediaForTenant(
      asWorker(),
      TENANT_A,
      R2_CONFIG,
      pub.client,
      {
        ...options,
        privateStorage: priv
          ? { client: priv.client, bucket: PRIVATE_BUCKET }
          : null
      }
    );
  }

  describe("expired pending uploads", () => {
    workerTest(
      "a private row is deleted from the PRIVATE bucket by the private client; the public client never sees its key",
      async () => {
        const row = await seedMedia({
          visibility: "private",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.objects.set(row.key, new Date().toISOString());

        const result = await reconcile(pub, priv);

        expect(result.expiredPending).toMatchObject({ total: 1, deleted: 1 });
        expect(priv.deleted).toEqual([row.key]);
        expect(pub.deleted).toEqual([]);
        expect(await rowExists(row.id)).toBe(false);
      }
    );

    workerTest(
      "a public row is deleted from the PUBLIC bucket by the public client; the private client never sees its key",
      async () => {
        const row = await seedMedia({
          visibility: "public",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        pub.objects.set(row.key, new Date().toISOString());

        const result = await reconcile(pub, priv);

        expect(result.expiredPending).toMatchObject({ total: 1, deleted: 1 });
        expect(pub.deleted).toEqual([row.key]);
        expect(priv.deleted).toEqual([]);
        expect(await rowExists(row.id)).toBe(false);
      }
    );

    workerTest(
      "both at once: each key goes through its own bucket's client and no other",
      async () => {
        const publicRow = await seedMedia({
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const privateRow = await seedMedia({
          visibility: "private",
          status: "failed",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        const result = await reconcile(pub, priv);

        expect(result.expiredPending).toMatchObject({ total: 2, deleted: 2 });
        expect(pub.deleted).toEqual([publicRow.key]);
        expect(priv.deleted).toEqual([privateRow.key]);
      }
    );

    workerTest(
      "--dry-run reports the private row and deletes nothing in either bucket",
      async () => {
        const row = await seedMedia({
          visibility: "private",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.objects.set(row.key, new Date().toISOString());

        const result = await reconcile(pub, priv, { dryRun: true });

        expect(result.expiredPending.total).toBe(1);
        expect(result.expiredPending.deleted).toBe(0);
        expect(pub.deleted).toEqual([]);
        expect(priv.deleted).toEqual([]);
        expect(await rowExists(row.id)).toBe(true);
      }
    );
  });

  describe("with no private storage handed to the job (fail closed)", () => {
    workerTest(
      "private rows are skipped and COUNTED; the public client never deletes for them and nothing is listed privately",
      async () => {
        const expired = await seedMedia({
          visibility: "private",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const healthy = await seedMedia({ visibility: "private" });
        const publicExpired = await seedMedia({
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        // The private object sits in the PRIVATE bucket; the job was not given it.
        priv.objects.set(expired.key, new Date().toISOString());

        const result = await reconcile(pub, null);

        expect(result.privateRowsSkipped).toBe(2);
        // The public pass is untouched by the absence.
        expect(result.expiredPending).toMatchObject({ total: 1, deleted: 1 });
        expect(pub.deleted).toEqual([publicExpired.key]);
        expect(priv.deleted).toEqual([]);
        expect(priv.listCalls).toBe(0);
        expect(await rowExists(expired.id)).toBe(true);
        expect(await rowExists(healthy.id)).toBe(true);
        // A skipped private row is never reported as an orphan-in-DB either:
        // the public listing says nothing about a private bucket.
        expect(result.orphanInDb).toEqual([]);
      }
    );

    workerTest(
      "an object in the public bucket under a PRIVATE row's key is not deleted by the public pass",
      async () => {
        const privateRow = await seedMedia({ visibility: "private" });
        const pub = fakeBucket();

        // Somebody put the private object's key into the PUBLIC bucket too.
        pub.objects.set(privateRow.key, longAgo());

        const result = await reconcile(pub, null);

        expect(pub.deleted).toEqual([]);
        expect(result.orphanInR2.total).toBe(0);
      }
    );

    workerTest(
      "the totals carry the skipped count across tenants",
      async () => {
        await seedMedia({ visibility: "private" });
        await seedMedia({ visibility: "private" });

        const pub = fakeBucket();
        const summary = await reconcileNewsMediaForAllTenants(
          asWorker(),
          R2_CONFIG,
          pub.client,
          { privateStorage: null }
        );

        expect(summary.totals.privateRowsSkipped).toBe(2);
      }
    );
  });

  describe("a private row recorded against another bucket", () => {
    workerTest(
      "is not acted on through the configured private bucket, and is counted",
      async () => {
        const row = await seedMedia({
          visibility: "private",
          bucket: "some-other-bucket",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.objects.set(row.key, new Date().toISOString());

        const result = await reconcile(pub, priv);

        expect(result.privateRowsSkipped).toBe(1);
        expect(result.expiredPending.total).toBe(0);
        expect(priv.deleted).toEqual([]);
        expect(pub.deleted).toEqual([]);
        expect(await rowExists(row.id)).toBe(true);
      }
    );

    workerTest(
      "its key listed in the private bucket is not an orphan",
      async () => {
        const row = await seedMedia({
          visibility: "private",
          bucket: "some-other-bucket"
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.objects.set(row.key, longAgo());

        const result = await reconcile(pub, priv);

        expect(priv.deleted).toEqual([]);
        expect(result.orphanInR2.total).toBe(0);
      }
    );
  });

  describe("orphans are deleted from the bucket they were listed in", () => {
    workerTest(
      "an orphan of each bucket goes through its own client and no other",
      async () => {
        const publicOrphan = orphanKey();
        const privateOrphan = orphanKey();
        const pub = fakeBucket();
        const priv = fakeBucket();

        pub.objects.set(publicOrphan, longAgo());
        priv.objects.set(privateOrphan, longAgo());

        const result = await reconcile(pub, priv);

        expect(result.orphanInR2).toMatchObject({ total: 2, deleted: 2 });
        expect(pub.deleted).toEqual([publicOrphan]);
        expect(priv.deleted).toEqual([privateOrphan]);
      }
    );

    workerTest(
      "an object listed under a key a row of the OTHER bucket names is not an orphan (conservative)",
      async () => {
        const publicRow = await seedMedia({ visibility: "public" });
        const pub = fakeBucket();
        const priv = fakeBucket();

        pub.objects.set(publicRow.key, new Date().toISOString());
        // The same key shows up in the private bucket's listing.
        priv.objects.set(publicRow.key, longAgo());

        const result = await reconcile(pub, priv);

        expect(priv.deleted).toEqual([]);
        expect(pub.deleted).toEqual([]);
        expect(result.orphanInR2.total).toBe(0);
      }
    );

    workerTest(
      "a young orphan is kept in both buckets (the grace is not bucket-specific)",
      async () => {
        const pub = fakeBucket();
        const priv = fakeBucket();

        pub.objects.set(orphanKey(), new Date().toISOString());
        priv.objects.set(orphanKey(), new Date().toISOString());

        const result = await reconcile(pub, priv);

        expect(result.orphanInR2.total).toBe(2);
        expect(result.orphanInR2.deleted).toBe(0);
        expect(pub.deleted).toEqual([]);
        expect(priv.deleted).toEqual([]);
      }
    );
  });

  describe("each bucket is categorised against its OWN listing", () => {
    workerTest(
      "a private row whose object is only in the PUBLIC bucket is orphan-in-DB, not healthy; a public row's likewise",
      async () => {
        const privateRow = await seedMedia({ visibility: "private" });
        const publicRow = await seedMedia({ visibility: "public" });
        const pub = fakeBucket();
        const priv = fakeBucket();

        // Each object is in the WRONG bucket.
        pub.objects.set(privateRow.key, new Date().toISOString());
        priv.objects.set(publicRow.key, new Date().toISOString());

        const result = await reconcile(pub, priv);

        expect(result.healthyCount).toBe(0);
        expect(result.orphanInDb.map((entry) => entry.id).sort()).toEqual(
          [privateRow.id, publicRow.id].sort()
        );
        // Report-only: nothing is deleted or changed.
        expect(pub.deleted).toEqual([]);
        expect(priv.deleted).toEqual([]);
        expect(await rowExists(privateRow.id)).toBe(true);
        expect(await rowExists(publicRow.id)).toBe(true);
      }
    );

    workerTest(
      "a row whose object is in its own bucket is healthy",
      async () => {
        const privateRow = await seedMedia({ visibility: "private" });
        const publicRow = await seedMedia({ visibility: "public" });
        const pub = fakeBucket();
        const priv = fakeBucket();

        pub.objects.set(publicRow.key, new Date().toISOString());
        priv.objects.set(privateRow.key, new Date().toISOString());

        const result = await reconcile(pub, priv);

        expect(result.healthyCount).toBe(2);
        expect(result.orphanInDb).toEqual([]);
      }
    );
  });

  describe("one bucket's outage does not stop the other's pass", () => {
    workerTest(
      "the private listing fails: the public pass still cleans",
      async () => {
        const publicExpired = await seedMedia({
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const privateExpired = await seedMedia({
          visibility: "private",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.failList = true;

        const result = await reconcile(pub, priv);

        expect(result.r2ListFailed).toBe(true);
        expect(result.r2ListError).toContain("private bucket");
        expect(pub.deleted).toEqual([publicExpired.key]);
        expect(priv.deleted).toEqual([]);
        expect(await rowExists(privateExpired.id)).toBe(true);
      }
    );

    workerTest(
      "the public listing fails: the private pass still cleans",
      async () => {
        const publicExpired = await seedMedia({
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const privateExpired = await seedMedia({
          visibility: "private",
          status: "pending_upload",
          createdMinutesAgo: 600
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        pub.failList = true;

        const result = await reconcile(pub, priv);

        expect(result.r2ListFailed).toBe(true);
        expect(pub.deleted).toEqual([]);
        expect(priv.deleted).toEqual([privateExpired.key]);
        expect(await rowExists(publicExpired.id)).toBe(true);
      }
    );
  });

  describe("the registry purge, then the bytes (30 days from the PURGE)", () => {
    workerTest(
      "a purged private row: its bytes stay in the private bucket for 30 days, then the PRIVATE client removes them",
      async () => {
        const row = await seedMedia({
          visibility: "private",
          deletedHoursAgo: 180 * 24 + 1
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.objects.set(row.key, longAgo());

        const purge = await purgeMediaRegistryForAllTenants(
          asWorker(),
          noHold,
          {}
        );

        expect(purge.purged).toBe(1);
        expect(await rowExists(row.id)).toBe(false);

        // The object is far older than any grace; only the tombstone holds it.
        const sameRun = await reconcile(pub, priv);

        expect(sameRun.orphanInR2.eligible).toBe(1);
        expect(sameRun.orphanInR2.heldByPurgeGrace).toBe(1);
        expect(priv.deleted).toEqual([]);
        expect(priv.objects.has(row.key)).toBe(true);

        await getAdminSql()`
          UPDATE awcms_news_media_purge_tombstones
          SET purged_at = now() - make_interval(days => 31)
        `;

        const later = await reconcile(pub, priv);

        expect(later.orphanInR2.deleted).toBe(1);
        expect(priv.deleted).toEqual([row.key]);
        expect(pub.deleted).toEqual([]);
      }
    );

    workerTest(
      "with no private storage handed to the job a purged private row's bytes are left alone, never removed through the public bucket",
      async () => {
        const row = await seedMedia({
          visibility: "private",
          deletedHoursAgo: 180 * 24 + 1
        });
        const pub = fakeBucket();
        const priv = fakeBucket();

        priv.objects.set(row.key, longAgo());

        await purgeMediaRegistryForAllTenants(asWorker(), noHold, {});
        await getAdminSql()`
          UPDATE awcms_news_media_purge_tombstones
          SET purged_at = now() - make_interval(days => 31)
        `;

        await reconcile(pub, null);

        expect(priv.deleted).toEqual([]);
        expect(pub.deleted).toEqual([]);
        expect(priv.objects.has(row.key)).toBe(true);
      }
    );
  });

  describe("the worker, as a real login, cannot change the class", () => {
    workerTest(
      "awcms_worker cannot write visibility (column grant), so a private row cannot be made public by the job",
      async () => {
        const row = await seedMedia({ visibility: "private" });

        let refused = false;

        try {
          await asWorker().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
            await tx`
              UPDATE awcms_news_media_objects SET visibility = 'public'
              WHERE id = ${row.id}
            `;
          });
        } catch {
          refused = true;
        }

        expect(refused).toBe(true);

        const [after] = (await getAdminSql()`
          SELECT visibility FROM awcms_news_media_objects WHERE id = ${row.id}
        `) as { visibility: string }[];

        expect(after!.visibility).toBe("private");
      }
    );
  });
});

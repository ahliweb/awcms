/**
 * Consumers that must never accept a private media object (ADR-0186 slice S1,
 * Issue #1745): the homepage-section reference gate, the legacy advertisement
 * ingest job, the public resolver `GET /api/v1/media/objects`, and the social
 * dispatcher's dispatch-time re-check. Each is driven against a real PostgreSQL
 * with a public control beside the private object, so a gate that refuses
 * everything fails too.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import { readFileSync } from "node:fs";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  EPHEMERAL_DATABASE_NAME,
  adminUrlForDatabase,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { mediaLibraryPortAdapter } from "../../src/modules/media-library/application/media-library-port-adapter";
import { validateHomepageSectionReferences } from "../../src/modules/blog-content/application/homepage-section-reference-validation";
import {
  SOCIAL_SOURCE_CHECK_FUNCTIONS,
  pinDefinerFunction
} from "../../scripts/security-readiness";
import type { PublicContentPort } from "../../src/modules/_shared/ports/public-content-port";

const TENANT = "a1745000-0000-4000-8000-0000000000c1";
const AUTHOR = "a1745000-0000-4000-8000-0000000000c2";
const BASE = "https://media.example.test";

type Obj = { id: string; objectKey: string };

async function seedTenant(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'media-consumers', 'media-consumers', 'active')
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Uploader') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'media-consumers@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${AUTHOR}, ${TENANT}, ${identity[0]!.id})
  `;
}

async function seedObject(
  visibility: "public" | "private",
  rightsCleared = true
): Promise<Obj> {
  const id = crypto.randomUUID();
  const objectKey = `news-media/${TENANT}/2026/12/${id}.jpg`;
  const url = visibility === "public" ? `${BASE}/${objectKey}` : null;

  await getAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, visibility,
       mime_type, status, created_by_tenant_user_id, copyright_status,
       rights_verification_status, rights_verified_by, rights_verified_at)
    VALUES (${id}, ${TENANT}, 'bucket', ${objectKey}, ${url}, ${visibility},
            'image/jpeg', 'verified', ${AUTHOR},
            ${rightsCleared ? "owned" : "unknown"},
            ${rightsCleared ? "verified" : "unverified"},
            ${rightsCleared ? AUTHOR : null},
            ${rightsCleared ? new Date() : null})
  `;

  return { id, objectKey };
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "private media objects are refused by their consumers (ADR-0186 S1)",
  () => {
    let pub: Obj;
    let priv: Obj;

    beforeAll(async () => {
      await setupIntegrationDatabase();
    });
    afterAll(async () => {
      await teardownIntegrationDatabase();
    });
    beforeEach(async () => {
      await resetDatabase();
      await seedTenant();
      pub = await seedObject("public");
      priv = await seedObject("private");
    });

    test("a homepage gallery section cannot reference a private object", async () => {
      const check = (id: string) =>
        withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
          validateHomepageSectionReferences(
            tx,
            TENANT,
            "gallery_block",
            { mediaObjectIds: [id] },
            {} as PublicContentPort
          )
        );

      expect((await check(pub.id)).valid).toBe(true);

      const refused = await check(priv.id);

      expect(refused.valid).toBe(false);
    });

    test("GET /api/v1/media/objects: a private object is `unresolved`, indistinguishable from a missing one", async () => {
      const missing = crypto.randomUUID();
      const resolved = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        mediaLibraryPortAdapter.resolveMediaReferences(tx, TENANT, [
          pub.id,
          priv.id,
          missing
        ])
      );

      // The route builds `items`/`unresolved` from exactly this map, so a private
      // id and an unknown id fall in the same bucket with no reason attached.
      expect([...resolved.keys()]).toEqual([pub.id]);

      const route = readFileSync(
        "src/pages/api/v1/media/objects/index.ts",
        "utf8"
      );

      expect(route).toContain(
        "unresolved: unique.filter((id) => !resolved.has(id))"
      );
      expect(route).toContain("mediaLibraryPortAdapter.resolveMediaReferences");
    });

    test("the legacy ad ingest job leaves an ad that points at a private object as residue", async () => {
      const admin = getAdminSql();

      for (const [label, object] of [
        ["public", pub],
        ["private", priv]
      ] as const) {
        const adId = crypto.randomUUID();

        await admin`
        INSERT INTO awcms_blog_ads (id, tenant_id, name, image_url, link_url)
        VALUES (${adId}, ${TENANT}, ${`ad ${label}`},
                ${`${BASE}/${object.objectKey}`}, null)
      `;
        await admin`
        INSERT INTO awcms_blog_ad_placements (tenant_id, ad_id, placement_type)
        VALUES (${TENANT}, ${adId}, 'global')
      `;
      }

      const url = adminUrlForDatabase(EPHEMERAL_DATABASE_NAME);
      const run = Bun.spawn(["bun", "scripts/blog-ads-ingest.ts"], {
        env: {
          ...process.env,
          DATABASE_URL: url,
          WORKER_DATABASE_URL: url,
          SETUP_DATABASE_URL: url,
          NEWS_MEDIA_R2_PUBLIC_BASE_URL: BASE
        },
        stdout: "pipe",
        stderr: "pipe"
      });
      const [out, err] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text()
      ]);

      await run.exited;

      const output = `${out}\n${err}`;

      // The public ad is ingestable; the private one is residue, never ingested.
      expect(output).toContain("ingestable=1");
      expect(output).toContain("residue=1");
      expect(output).toContain("reason=unregistered_media_object");
      expect(output).toContain(priv.objectKey);
      expect(output).not.toContain(`mediaObject=${priv.id}`);
    });

    test("the social dispatch re-check answers MEDIA_UNAVAILABLE for a private object that is otherwise fully cleared", async () => {
      const state = (id: string) =>
        getAdminSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
          const rows = (await tx`
          SELECT awcms_social_source_media_state(${TENANT}::uuid, ${id}::uuid) AS state
        `) as { state: string }[];

          return rows[0]!.state;
        });

      expect(await state(pub.id)).toBe("AVAILABLE");
      expect(await state(priv.id)).toBe("MEDIA_UNAVAILABLE");
    });

    test("security:readiness pins the re-check exactly: the reviewed body is clean, one that forgot visibility is red", async () => {
      const pin = SOCIAL_SOURCE_CHECK_FUNCTIONS.find((candidate) =>
        candidate.signature.startsWith("awcms_social_source_media_state")
      )!;

      expect(await pinDefinerFunction(getAdminSql(), pin)).toBeNull();

      class Rollback extends Error {}
      let finding: string | null = null;

      try {
        await getAdminSql().begin(async (tx) => {
          const rows = (await tx`
            SELECT prosrc FROM pg_proc
            WHERE oid = 'awcms_social_source_media_state(uuid,uuid)'::regprocedure
          `) as { prosrc: string }[];
          const body = rows[0]!.prosrc.replace(
            "OR v_visibility IS DISTINCT FROM 'public'",
            ""
          );

          await tx.unsafe(
            `CREATE OR REPLACE FUNCTION awcms_social_source_media_state(p_tenant_id uuid, p_media_object_id uuid) RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $f$${body}$f$`
          );
          finding = await pinDefinerFunction(tx, pin);
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      expect(finding).not.toBeNull();
    });
  }
);

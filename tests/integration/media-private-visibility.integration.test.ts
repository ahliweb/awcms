/**
 * Private media objects (ADR-0186 slice S1, Issue #1745) against a real
 * PostgreSQL: the `visibility` class on the registry, the CHECK that binds
 * `public_url` to it, the set-once trigger, the rule that a private object is
 * never `attached`, and the consequence for every consumer: a private object is
 * never a public reference.
 *
 * The database half is exercised AS the application role (`awcms_app`): the
 * guards are CHECKs and a trigger, so they must bind it, not only a superuser.
 * The readiness half proves each pin and the behavioural probe are clean on the
 * real schema and turn red under each widening (run inside a transaction that is
 * always rolled back, so the schema is restored by construction).
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { mediaLibraryPortAdapter } from "../../src/modules/media-library/application/media-library-port-adapter";
import { isMediaReferenceSafeForTenant } from "../../src/modules/media-library/application/media-reference-safety";
import {
  fetchNewsMediaObjectById,
  fetchNewsMediaObjectByObjectKey,
  listMediaObjects
} from "../../src/modules/media-library/application/media-object-directory";
import { validateAdPlacementMediaReference } from "../../src/modules/blog-content/application/ad-placement-reference-validation";
import {
  fetchAdPlacementById,
  listActiveAdPlacementsForRendering
} from "../../src/modules/blog-content/application/ad-placement-directory";
import {
  pinMediaVisibilityGuards,
  probeMediaVisibilityGuards
} from "../../scripts/lib/media-visibility-guards";

const TENANT = "a1745000-0000-4000-8000-000000000001";
const AUTHOR = "a1745000-0000-4000-8000-0000000000a1";

type Fixture = {
  publicVerified: string;
  privateVerified: string;
  privatePending: string;
  privateKey: string;
  publicPlacement: string;
  privatePlacement: string;
};

let f: Fixture;

async function seedTenant(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'media-private', 'media-private')
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Uploader')
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'media-private@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${AUTHOR}, ${TENANT}, ${identity[0]!.id})
  `;
}

async function seedObject(
  visibility: "public" | "private",
  status: string
): Promise<{ id: string; objectKey: string }> {
  const id = crypto.randomUUID();
  const objectKey = `news-media/${TENANT}/2026/12/${id}.png`;
  const url =
    visibility === "public" ? `https://cdn.example.test/${id}.png` : null;

  await getAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, visibility,
       mime_type, status, created_by_tenant_user_id)
    VALUES (${id}, ${TENANT}, 'bucket', ${objectKey}, ${url}, ${visibility},
            'image/png', ${status}, ${AUTHOR})
  `;

  return { id, objectKey };
}

async function seedPlacement(mediaObjectId: string): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_news_portal_ad_placements
      (tenant_id, placement_key, name, media_object_id)
    VALUES (${TENANT}, 'header_banner', 'p', ${mediaObjectId})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

/** SQLSTATE of a rejected statement (Bun.SQL carries it on `errno`). */
function sqlstate(error: Error): string | undefined {
  const e = error as { errno?: string; code?: string };

  return e.errno ?? e.code;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("private media objects (ADR-0186 S1)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant();

    const pub = await seedObject("public", "verified");
    const priv = await seedObject("private", "verified");
    const pending = await seedObject("private", "pending_upload");

    f = {
      publicVerified: pub.id,
      privateVerified: priv.id,
      privatePending: pending.id,
      privateKey: priv.objectKey,
      publicPlacement: await seedPlacement(pub.id),
      privatePlacement: await seedPlacement(priv.id)
    };
  });

  describe("the registry row", () => {
    test("an unspecified row is public, and a legacy insert still works", async () => {
      const id = crypto.randomUUID();

      await getAdminSql()`
        INSERT INTO awcms_news_media_objects
          (id, tenant_id, bucket_name, object_key, public_url, mime_type,
           created_by_tenant_user_id)
        VALUES (${id}, ${TENANT}, 'b', ${`news-media/${TENANT}/2026/12/${id}.png`},
                'https://cdn.example.test/x.png', 'image/png', ${AUTHOR})
      `;
      const rows = (await getAdminSql()`
        SELECT visibility FROM awcms_news_media_objects WHERE id = ${id}
      `) as { visibility: string }[];

      expect(rows[0]!.visibility).toBe("public");
    });

    test("a private object has no URL, and a URL for one is refused", async () => {
      const row = (await getAdminSql()`
        SELECT public_url, visibility FROM awcms_news_media_objects
        WHERE id = ${f.privateVerified}
      `) as { public_url: string | null; visibility: string }[];

      expect(row[0]).toEqual({ public_url: null, visibility: "private" });

      const id = crypto.randomUUID();
      const error = await assertRejected(
        getRuntimeSql()`SELECT 1`.then(() =>
          withTenantOrThrow(
            getRuntimeSql(),
            TENANT,
            (tx) => tx`
            INSERT INTO awcms_news_media_objects
              (id, tenant_id, bucket_name, object_key, public_url, visibility,
               mime_type, created_by_tenant_user_id)
            VALUES (${id}, ${TENANT}, 'b',
                    ${`news-media/${TENANT}/2026/12/${id}.png`},
                    'https://cdn.example.test/leak.png', 'private',
                    'image/png', ${AUTHOR})
          `
          )
        ),
        "a private row carrying a URL"
      );

      expect(sqlstate(error)).toBe("23514");
    });

    test("a public object without a URL, and an unknown class, are refused (as the application role)", async () => {
      for (const [visibility, url] of [
        ["public", null],
        ["secret", "https://cdn.example.test/x.png"]
      ] as const) {
        const id = crypto.randomUUID();
        const error = await assertRejected(
          withTenantOrThrow(
            getRuntimeSql(),
            TENANT,
            (tx) => tx`
            INSERT INTO awcms_news_media_objects
              (id, tenant_id, bucket_name, object_key, public_url, visibility,
               mime_type, created_by_tenant_user_id)
            VALUES (${id}, ${TENANT}, 'b',
                    ${`news-media/${TENANT}/2026/12/${id}.png`}, ${url},
                    ${visibility}, 'image/png', ${AUTHOR})
          `
          ),
          `${visibility} with url ${url}`
        );

        expect(sqlstate(error)).toBe("23514");
      }
    });

    test("visibility cannot change after creation, in either direction (as the application role)", async () => {
      const flips: [string, string, string | null][] = [
        [f.publicVerified, "private", null],
        [f.privateVerified, "public", "https://cdn.example.test/flip.png"]
      ];

      for (const [id, visibility, url] of flips) {
        const error = await assertRejected(
          withTenantOrThrow(
            getRuntimeSql(),
            TENANT,
            (tx) => tx`
            UPDATE awcms_news_media_objects
            SET visibility = ${visibility}, public_url = ${url}
            WHERE id = ${id}
          `
          ),
          `flipping ${id} to ${visibility}`
        );

        expect(sqlstate(error)).toBe("23514");
        expect(error.message).toContain("set once");
      }

      // Control: writing the same value back, and any other update, is allowed.
      await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        (tx) => tx`
        UPDATE awcms_news_media_objects
        SET visibility = visibility, alt_text = 'ok'
        WHERE id = ${f.privateVerified}
      `
      );
    });

    test("a private object can never be attached; a public one can (as the application role)", async () => {
      const error = await assertRejected(
        withTenantOrThrow(
          getRuntimeSql(),
          TENANT,
          (tx) => tx`
          UPDATE awcms_news_media_objects
          SET status = 'attached', owner_resource_type = 'blog_post',
              owner_resource_id = ${crypto.randomUUID()}
          WHERE id = ${f.privateVerified}
        `
        ),
        "attaching a private object"
      );

      expect(sqlstate(error)).toBe("23514");
      expect(error.message).toContain("private_not_attached");

      await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        (tx) => tx`
        UPDATE awcms_news_media_objects
        SET status = 'attached', owner_resource_type = 'blog_post',
            owner_resource_id = ${crypto.randomUUID()}
        WHERE id = ${f.publicVerified}
      `
      );
    });
  });

  describe("a private object is never a public reference", () => {
    test("the port never resolves it, whatever its status", async () => {
      const resolved = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        mediaLibraryPortAdapter.resolveMediaReferences(tx, TENANT, [
          f.publicVerified,
          f.privateVerified,
          f.privatePending
        ])
      );

      expect([...resolved.keys()]).toEqual([f.publicVerified]);
      expect(resolved.get(f.publicVerified)?.publicUrl).toContain("https://");
    });

    test("the safe-to-reference check says no for a verified private object, yes for a public one", async () => {
      const [priv, pub] = await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => [
          await isMediaReferenceSafeForTenant(tx, TENANT, f.privateVerified),
          await isMediaReferenceSafeForTenant(tx, TENANT, f.publicVerified)
        ]
      );

      expect(priv).toBe(false);
      expect(pub).toBe(true);
    });

    test("an ad placement cannot reference one (write-time gate)", async () => {
      const [priv, pub] = await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => [
          await validateAdPlacementMediaReference(
            tx,
            TENANT,
            f.privateVerified,
            "header_banner"
          ),
          await validateAdPlacementMediaReference(
            tx,
            TENANT,
            f.publicVerified,
            "header_banner"
          )
        ]
      );

      expect(priv.valid).toBe(false);
      expect(pub.valid).toBe(true);
    });

    test("a placement that already points at one (written around the gate) renders nothing and reports itself unreferenceable", async () => {
      const [rendered, privView, pubView] = await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => [
          await listActiveAdPlacementsForRendering(tx, TENANT, "header_banner"),
          await fetchAdPlacementById(tx, TENANT, f.privatePlacement),
          await fetchAdPlacementById(tx, TENANT, f.publicPlacement)
        ]
      );

      expect(rendered.map((ad) => ad.mediaPublicUrl)).toEqual([
        expect.stringContaining("https://cdn.example.test/")
      ]);
      expect(privView?.mediaPubliclyReferenceable).toBe(false);
      expect(privView?.mediaPublicUrl).toBeNull();
      expect(pubView?.mediaPubliclyReferenceable).toBe(true);
    });
  });

  describe("the directory carries the class", () => {
    test("a point lookup and a browse list report visibility and a null URL for a private row", async () => {
      const [point, byKey, list] = await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => [
          await fetchNewsMediaObjectById(tx, TENANT, f.privateVerified),
          await fetchNewsMediaObjectByObjectKey(tx, TENANT, f.privateKey),
          await listMediaObjects(tx, TENANT)
        ]
      );

      expect((point as { visibility: string }).visibility).toBe("private");
      expect((point as { publicUrl: string | null }).publicUrl).toBeNull();
      expect((byKey as { visibility: string }).visibility).toBe("private");

      const items = (
        list as {
          items: { id: string; visibility: string; publicUrl: string | null }[];
        }
      ).items;
      const privateItem = items.find((item) => item.id === f.privateVerified);

      expect(privateItem?.visibility).toBe("private");
      expect(privateItem?.publicUrl).toBeNull();
    });
  });

  describe("security:readiness pins", () => {
    class Rollback extends Error {}

    /** Run `mutate`, then the pins, in a transaction that is always rolled back. */
    async function pinsAfter(mutate: (tx: Bun.SQL) => Promise<unknown>) {
      let findings: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          await mutate(tx);
          findings = await pinMediaVisibilityGuards(tx);
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      return findings;
    }

    test("the reviewed schema is clean (pins and probe)", async () => {
      expect(await pinMediaVisibilityGuards(getAdminSql())).toEqual([]);
      expect(await probeMediaVisibilityGuards(getAdminSql())).toEqual([]);
    });

    test("each widening turns a pin red", async () => {
      const mutations: [string, (tx: Bun.SQL) => Promise<unknown>][] = [
        [
          "drop the visibility class CHECK",
          (tx) =>
            tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_visibility_check"
            )
        ],
        [
          "widen the class CHECK to a third value",
          async (tx) => {
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_visibility_check"
            );
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects ADD CONSTRAINT awcms_news_media_objects_visibility_check CHECK (visibility IN ('public','private','internal'))"
            );
          }
        ],
        [
          "drop the URL binding CHECK",
          (tx) =>
            tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_visibility_public_url_check"
            )
        ],
        [
          "loosen the URL binding with a true OR",
          async (tx) => {
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_visibility_public_url_check"
            );
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects ADD CONSTRAINT awcms_news_media_objects_visibility_public_url_check CHECK (true OR (visibility = 'public' AND public_url IS NOT NULL) OR (visibility = 'private' AND public_url IS NULL))"
            );
          }
        ],
        [
          "make the URL binding NOT VALID",
          async (tx) => {
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_private_not_attached_check"
            );
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects ADD CONSTRAINT awcms_news_media_objects_private_not_attached_check CHECK (visibility = 'public' OR status <> 'attached') NOT VALID"
            );
          }
        ],
        [
          "drop the private-not-attached CHECK",
          (tx) =>
            tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_private_not_attached_check"
            )
        ],
        [
          "restore NOT NULL on public_url",
          async (tx) => {
            // Private rows hold no URL, so NOT NULL needs them gone first.
            await tx.unsafe("DELETE FROM awcms_news_portal_ad_placements");
            await tx.unsafe(
              "DELETE FROM awcms_news_media_objects WHERE visibility = 'private'"
            );
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_visibility_public_url_check"
            );
            await tx.unsafe(
              "ALTER TABLE awcms_news_media_objects ALTER COLUMN public_url SET NOT NULL"
            );
          }
        ],
        [
          "default the class to private",
          (tx) =>
            tx.unsafe(
              "ALTER TABLE awcms_news_media_objects ALTER COLUMN visibility SET DEFAULT 'private'"
            )
        ],
        [
          "disable the set-once trigger",
          (tx) =>
            tx.unsafe(
              "ALTER TABLE awcms_news_media_objects DISABLE TRIGGER awcms_news_media_objects_visibility_set_once"
            )
        ],
        [
          "drop the set-once trigger",
          (tx) =>
            tx.unsafe(
              "DROP TRIGGER awcms_news_media_objects_visibility_set_once ON awcms_news_media_objects"
            )
        ],
        [
          "hollow out the set-once function",
          (tx) =>
            tx.unsafe(
              `CREATE OR REPLACE FUNCTION awcms_news_media_objects_visibility_set_once_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN NEW; END; $f$`
            )
        ],
        [
          "give the set-once trigger a WHEN condition that never holds",
          async (tx) => {
            await tx.unsafe(
              "DROP TRIGGER awcms_news_media_objects_visibility_set_once ON awcms_news_media_objects"
            );
            await tx.unsafe(
              "CREATE TRIGGER awcms_news_media_objects_visibility_set_once BEFORE UPDATE OF visibility ON awcms_news_media_objects FOR EACH ROW WHEN (false) EXECUTE FUNCTION awcms_news_media_objects_visibility_set_once_guard()"
            );
          }
        ],
        [
          "drop the partial private index",
          (tx) =>
            tx.unsafe("DROP INDEX idx_awcms_news_media_objects_tenant_private")
        ],
        [
          "widen the private index to every row",
          async (tx) => {
            await tx.unsafe(
              "DROP INDEX idx_awcms_news_media_objects_tenant_private"
            );
            await tx.unsafe(
              "CREATE INDEX idx_awcms_news_media_objects_tenant_private ON awcms_news_media_objects (tenant_id, id)"
            );
          }
        ],
        [
          "fire the set-once trigger on every update column",
          async (tx) => {
            await tx.unsafe(
              "DROP TRIGGER awcms_news_media_objects_visibility_set_once ON awcms_news_media_objects"
            );
            await tx.unsafe(
              "CREATE TRIGGER awcms_news_media_objects_visibility_set_once BEFORE UPDATE ON awcms_news_media_objects FOR EACH ROW EXECUTE FUNCTION awcms_news_media_objects_visibility_set_once_guard()"
            );
          }
        ]
      ];

      for (const [label, mutate] of mutations) {
        const findings = await pinsAfter(mutate);

        expect(findings.length, `${label} must turn a pin red`).toBeGreaterThan(
          0
        );
      }
    });

    test("the behavioural probe catches a guard whose text is untouched but whose effect is gone", async () => {
      // A pin compares text and shape. These keep the reviewed shape while the
      // behaviour changes: the probe alone must notice.
      let findings: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          // Same function name and trigger, no refusal: the body pin would
          // catch this too, so ALSO prove the probe by itself.
          await tx.unsafe(
            `CREATE OR REPLACE FUNCTION awcms_news_media_objects_visibility_set_once_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN NEW; END; $f$`
          );
          findings = (await probeMediaVisibilityGuards(tx)) ?? [];
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      expect(findings.join(" ")).toContain("flipping a public object");
    });

    test("the probe also catches a loosened CHECK (a private row allowed a URL)", async () => {
      let findings: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            "ALTER TABLE awcms_news_media_objects DROP CONSTRAINT awcms_news_media_objects_visibility_public_url_check"
          );
          findings = (await probeMediaVisibilityGuards(tx)) ?? [];
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      expect(findings.join(" ")).toContain("a private object WITH a URL");
      expect(findings.join(" ")).toContain("a public object WITHOUT a URL");
    });
  });
});

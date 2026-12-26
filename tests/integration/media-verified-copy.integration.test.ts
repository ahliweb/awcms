/**
 * The object a verified media row names is one nobody holds an upload URL for:
 * finalize writes the exact bytes it verified to a new key, switches the row to
 * that key in the transaction that marks it `verified`, and then deletes the
 * uploaded object. The bucket here is a `Map`, so "what is stored at the key the
 * row names" is asserted, not assumed.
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
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { getDatabaseClient } from "../../src/lib/database/client";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { finalizeNewsMediaUploadSession } from "../../src/modules/media-library/application/media-finalize-upload-session";
import { createPendingNewsMediaObject } from "../../src/modules/media-library/application/media-object-directory";
import { reconcileNewsMediaForTenant } from "../../src/modules/media-library/application/media-reconciliation";
import { isValidNewsMediaObjectKey } from "../../src/modules/media-library/domain/media-object-key";
import { resolveNewsMediaR2Config } from "../../src/modules/media-library/domain/media-r2-config";
import type { NewsMediaR2Client } from "../../src/modules/media-library/infrastructure/media-r2-client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT = "48484848-4848-4848-8848-484848484848";
const PRIVATE_BUCKET = "private-bucket-copy";
const DAY_MS = 24 * 60 * 60 * 1000;

const CONFIG = resolveNewsMediaR2Config({
  NEWS_MEDIA_R2_ENABLED: "true",
  NEWS_MEDIA_R2_ACCOUNT_ID: "acctcopy",
  NEWS_MEDIA_R2_BUCKET: "public-bucket-copy",
  NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
  NEWS_MEDIA_R2_PRIVATE_BUCKET: PRIVATE_BUCKET
});

/** A PNG signature plus a marker, so two "images" can be told apart. */
function png(marker: number): Uint8Array {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    marker
  ]);
}

type Hooks = {
  afterGet?: () => void;
  beforePut?: () => Promise<void>;
  failPut?: boolean;
  failDelete?: boolean;
};

class Bucket {
  readonly objects = new Map<
    string,
    { bytes: Uint8Array; type: string; lastModified: Date }
  >();
  hooks: Hooks = {};

  put(key: string, bytes: Uint8Array, type = "image/png") {
    this.objects.set(key, { bytes, type, lastModified: new Date() });
  }

  client(): NewsMediaR2Client {
    return {
      presignUploadUrl: () => "",
      presignDownloadUrl: () => "",
      headObject: async (key) => {
        const object = this.objects.get(key);

        return object
          ? { ok: true, exists: true, sizeBytes: object.bytes.byteLength }
          : { ok: true, exists: false };
      },
      getObject: async (key) => {
        const bytes = this.objects.get(key)!.bytes;
        this.hooks.afterGet?.();

        return { ok: true, sizeExceeded: false, bytes };
      },
      putObject: async ({ objectKey, bytes, mimeType }) => {
        await this.hooks.beforePut?.();
        if (this.hooks.failPut) return { ok: false, error: "refused" };
        this.put(objectKey, bytes, mimeType);

        return { ok: true };
      },
      listObjects: async () => ({
        ok: true,
        isTruncated: false,
        objects: [...this.objects].map(([key, object]) => ({
          key,
          sizeBytes: object.bytes.byteLength,
          lastModified: object.lastModified.toISOString()
        }))
      }),
      deleteObject: async (key) => {
        if (this.hooks.failDelete) return { ok: false, error: "refused" };
        this.objects.delete(key);

        return { ok: true };
      }
    };
  }
}

let publicBucket: Bucket;
let privateBucket: Bucket;
let token: string;
let tenantUserId: string;

type Row = {
  object_key: string;
  public_url: string | null;
  status: string;
  checksum_sha256: string | null;
};

async function row(id: string): Promise<Row> {
  const rows = (await getHandlerAdminSql()`
    SELECT object_key, public_url, status, checksum_sha256
    FROM awcms_news_media_objects WHERE id = ${id}
  `) as Row[];

  return rows[0]!;
}

/** Opens a session and puts `bytes` at its upload key, as the browser does. */
async function upload(
  bytes: Uint8Array,
  visibility: "public" | "private" = "public"
): Promise<{ id: string; uploadKey: string }> {
  const created = await withTenantOrThrow(getDatabaseClient(), TENANT, (tx) =>
    createPendingNewsMediaObject(tx, TENANT, tenantUserId, CONFIG, {
      mimeType: "image/png",
      visibility
    })
  );
  (visibility === "private" ? privateBucket : publicBucket).put(
    created.objectKey,
    bytes
  );

  return { id: created.id, uploadKey: created.objectKey };
}

async function finalize(
  objectId: string,
  idempotencyKey: string = crypto.randomUUID(),
  config = CONFIG
): Promise<{ status: number; body: any }> {
  const response = await finalizeNewsMediaUploadSession(
    {
      tenantId: TENANT,
      objectId,
      tokenHash: hashSessionToken(token),
      held: { kind: "input", idempotencyKey, claimedChecksumSha256: null },
      now: new Date()
    },
    {
      sql: getDatabaseClient(),
      config,
      createR2Client: () => publicBucket.client(),
      createPrivateR2Client: () => privateBucket.client(),
      resolvePrivateConfig: () => ({
        config: {
          enabled: true,
          accountId: "acctcopy",
          bucket: PRIVATE_BUCKET,
          accessKeyId: "unused",
          secretAccessKey: "unused"
        },
        ttl: {
          presignedDownloadTtlSeconds: 300,
          maxPresignedDownloadTtlSeconds: 900
        }
      })
    }
  );

  return { status: response.status, body: await response.json() };
}

suite("a verified media object is a copy of the verified bytes", () => {
  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    await resetHandlerDatabase();
    publicBucket = new Bucket();
    privateBucket = new Bucket();
    token = generateSessionToken();
    tenantUserId = crypto.randomUUID();
    const admin = getHandlerAdminSql();
    const [profile, identity, role] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID()
    ];

    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'verified-copy', 'Verified copy', 'active')
    `;
    await admin`
      INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
      VALUES (${profile}, ${TENANT}, 'person', 'Uploader')
    `;
    await admin`
      INSERT INTO awcms_identities
        (id, tenant_id, profile_id, login_identifier, password_hash, status)
      VALUES (${identity}, ${TENANT}, ${profile}, 'uploader@example.test', 'x', 'active')
    `;
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
      VALUES (${tenantUserId}, ${TENANT}, ${identity}, 'active')
    `;
    await admin`
      INSERT INTO awcms_roles (id, tenant_id, role_code, role_name, is_system)
      VALUES (${role}, ${TENANT}, 'uploader', 'Uploader', false)
    `;
    await admin`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${TENANT}, ${role}, id FROM awcms_permissions
      WHERE module_key = 'media_library' AND activity_code = 'media'
        AND action IN ('create', 'verify')
    `;
    await grantRolePolicy(admin, TENANT, {
      tenantUserId,
      roleId: role,
      grantedByTenantUserId: null
    });
    await admin`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${TENANT}, ${identity}, ${hashSessionToken(token)},
              now() + interval '1 hour')
    `;
  });

  test("the row names a new key holding those bytes, and the upload key no longer matters", async () => {
    const { id, uploadKey } = await upload(png(1));
    const { status, body } = await finalize(id);
    const stored = await row(id);

    expect(status).toBe(200);
    expect(stored.status).toBe("verified");
    expect(stored.object_key).not.toBe(uploadKey);
    expect(isValidNewsMediaObjectKey(TENANT, stored.object_key)).toBe(true);
    expect(stored.public_url).toBe(
      `https://media.example.test/${stored.object_key}`
    );
    expect(body.data.objectKey).toBe(stored.object_key);
    expect(body.data.publicUrl).toBe(stored.public_url);
    expect([...publicBucket.objects.keys()]).toEqual([stored.object_key]);

    // The upload URL is still valid: its holder sends something else.
    publicBucket.put(uploadKey, png(9));

    const served = publicBucket.objects.get(stored.object_key)!;
    expect(served.bytes).toEqual(png(1));
    expect(served.type).toBe("image/png");
  });

  test("bytes that replace the upload while it is being verified are not what is stored", async () => {
    const { id, uploadKey } = await upload(png(1));
    publicBucket.hooks.afterGet = () => publicBucket.put(uploadKey, png(9));
    await finalize(id);
    const stored = await row(id);

    expect(publicBucket.objects.get(stored.object_key)!.bytes).toEqual(png(1));
    expect(stored.checksum_sha256).toBe(
      new Bun.CryptoHasher("sha256").update(png(1)).digest("hex")
    );
  });

  test("a private object is copied inside the private bucket and gets no URL", async () => {
    const { id, uploadKey } = await upload(png(1), "private");
    expect((await finalize(id)).status).toBe(200);
    const stored = await row(id);

    expect(stored.object_key).not.toBe(uploadKey);
    expect(stored.public_url).toBeNull();
    expect([...privateBucket.objects.keys()]).toEqual([stored.object_key]);
    expect(publicBucket.objects.size).toBe(0);
  });

  test("a copy that cannot be written leaves the session open for another try", async () => {
    const { id, uploadKey } = await upload(png(1));
    publicBucket.hooks.failPut = true;
    const refused = await finalize(id);

    expect(refused.status).toBe(502);
    expect(refused.body.error.code).toBe("PROVIDER_ERROR");
    expect(await row(id)).toMatchObject({
      status: "pending_upload",
      object_key: uploadKey
    });
    expect(publicBucket.objects.has(uploadKey)).toBe(true);

    publicBucket.hooks.failPut = false;
    expect((await finalize(id)).status).toBe(200);
    expect((await row(id)).status).toBe("verified");
  });

  // An SVG can pass verification when an operator allows it, and has no object
  // key extension.
  const withSvg = {
    ...CONFIG,
    allowedMimeTypes: [...CONFIG.allowedMimeTypes, "image/svg+xml"]
  };
  const claimSvg = (id: string) => getHandlerAdminSql()`
    UPDATE awcms_news_media_objects SET mime_type = 'image/svg+xml'
    WHERE id = ${id}
  `;

  test("a verified type without a key extension leaves the session open", async () => {
    const { id, uploadKey } = await upload(
      new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/></svg>'
      )
    );
    await claimSvg(id);

    await expect(finalize(id, undefined, withSvg)).rejects.toThrow(
      "No object-key extension mapping"
    );
    expect(await row(id)).toMatchObject({
      status: "pending_upload",
      object_key: uploadKey
    });
    expect([...publicBucket.objects.keys()]).toEqual([uploadKey]);
  });

  test("a rejected upload needs no new key", async () => {
    const { id } = await upload(png(1));
    await claimSvg(id);

    expect((await finalize(id, undefined, withSvg)).status).toBe(422);
    expect((await row(id)).status).toBe("failed");
  });

  test("a copy that throws leaves the session open", async () => {
    const { id } = await upload(png(1));
    publicBucket.hooks.beforePut = async () => {
      throw new Error("connection lost");
    };

    await expect(finalize(id)).rejects.toThrow("connection lost");
    expect((await row(id)).status).toBe("pending_upload");
  });

  test("the audit event names the final key and the upload key", async () => {
    const { id, uploadKey } = await upload(png(1));
    await finalize(id);
    const events = (await getHandlerAdminSql()`
      SELECT attributes FROM awcms_audit_events
      WHERE resource_id = ${id} AND action = 'news_media.object.verified'
    `) as { attributes: Record<string, unknown> }[];

    expect(events.map((event) => event.attributes)).toEqual([
      { objectKey: (await row(id)).object_key, uploadObjectKey: uploadKey }
    ]);
  });

  test("a replay answers the same object and writes no second copy", async () => {
    const { id } = await upload(png(1));
    const key = crypto.randomUUID();
    const first = await finalize(id, key);
    const keys = [...publicBucket.objects.keys()];
    const second = await finalize(id, key);

    expect(second).toEqual(first);
    expect([...publicBucket.objects.keys()]).toEqual(keys);
  });

  test("a rejected upload is not copied", async () => {
    const { id, uploadKey } = await upload(new Uint8Array([1, 2, 3]));

    expect((await finalize(id)).status).toBe(422);
    expect([...publicBucket.objects.keys()]).toEqual([uploadKey]);
    expect(await row(id)).toMatchObject({
      status: "failed",
      object_key: uploadKey
    });
  });

  test("a row that changed in the meantime keeps its key, and the copy is removed", async () => {
    const { id, uploadKey } = await upload(png(1));
    publicBucket.hooks.beforePut = async () => {
      await getHandlerAdminSql()`
        UPDATE awcms_news_media_objects SET status = 'failed' WHERE id = ${id}
      `;
    };

    expect((await finalize(id)).status).toBe(409);
    expect((await row(id)).object_key).toBe(uploadKey);
    expect([...publicBucket.objects.keys()]).toEqual([uploadKey]);
  });

  test("a switch that was rolled back keeps the upload and leaves the session open", async () => {
    const first = await upload(png(1));
    const second = await upload(png(2));
    const sharedKey = crypto.randomUUID();
    // The other request with this Idempotency-Key commits in between.
    publicBucket.hooks.beforePut = async () => {
      publicBucket.hooks.beforePut = undefined;
      expect((await finalize(second.id, sharedKey)).status).toBe(200);
    };
    const lost = await finalize(first.id, sharedKey);

    expect(lost.status).toBe(409);
    expect(lost.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await row(first.id)).toMatchObject({
      status: "pending_upload",
      object_key: first.uploadKey
    });
    expect([...publicBucket.objects.keys()].sort()).toEqual(
      [first.uploadKey, (await row(second.id)).object_key].sort()
    );
    expect((await finalize(first.id)).status).toBe(200);
  });

  test("an upload that could not be deleted does not fail the request, and reconciliation removes it", async () => {
    const { id, uploadKey } = await upload(png(1));
    publicBucket.hooks.failDelete = true;
    expect((await finalize(id)).status).toBe(200);
    const { object_key: finalKey } = await row(id);
    expect(publicBucket.objects.has(uploadKey)).toBe(true);

    publicBucket.hooks.failDelete = false;
    for (const object of publicBucket.objects.values()) {
      object.lastModified = new Date(
        Date.now() - (CONFIG.orphanGraceDays + 1) * DAY_MS
      );
    }
    const result = await reconcileNewsMediaForTenant(
      getDatabaseClient(),
      TENANT,
      CONFIG,
      publicBucket.client()
    );

    expect(result.orphanInR2.deleted).toBe(1);
    expect(result.healthyCount).toBe(1);
    expect([...publicBucket.objects.keys()]).toEqual([finalKey]);
  });
});

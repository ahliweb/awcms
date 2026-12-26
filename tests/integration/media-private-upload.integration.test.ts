/**
 * ADR-0186 slice S3 — an upload session carries `visibility`, and a private
 * object goes to the PRIVATE bucket, is verified through the PRIVATE client and
 * never becomes a public reference. Through the REAL route handler, the real
 * `authorizeInTransaction` chokepoint and a real PostgreSQL (the runtime role,
 * with RLS FORCE).
 *
 * Every control below is held by a test that goes red when the control is
 * removed (the mutation each one was proven against is listed in the pull
 * request):
 *
 * - a private session is written against the private bucket's NAME and has NO
 *   `public_url`; the presigned PUT is signed with the private key pair for the
 *   private bucket;
 * - a deployment without a ready private bucket answers 503 and writes nothing,
 *   and it answers 503 only AFTER authorization (the refusal is no probe);
 * - `visibility` is spelt exactly or refused (a typo never makes a public
 *   object);
 * - finalize verifies a private row with the private client and a public row with
 *   the public one, never the other way round, and a private row whose bucket is
 *   not the configured private bucket is not verified at all;
 * - a finalized private object is not a public reference: the resolver reports
 *   it unresolved.
 *
 * WORLD-2 (harness.ts): the route reaches for `getDatabaseClient()` itself, so
 * this runs against the migrated `DATABASE_URL` database. Skipped without one.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test
} from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as createUploadSession } from "../../src/pages/api/v1/media/news-images/upload-sessions/index";
import { GET as resolveObjects } from "../../src/pages/api/v1/media/objects/index";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { getDatabaseClient } from "../../src/lib/database/client";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { finalizeNewsMediaUploadSession } from "../../src/modules/media-library/application/media-finalize-upload-session";
import { resolveNewsMediaR2Config } from "../../src/modules/media-library/domain/media-r2-config";
import type { ReadyPrivateMediaConfig } from "../../src/modules/media-library/domain/private-media-readiness";
import type { NewsMediaR2Client } from "../../src/modules/media-library/infrastructure/media-r2-client";

const TENANT = "17451746-1745-4745-8745-174517451745";
const PRIVATE_BUCKET = "private-bucket-1745-s3";
const PUBLIC_BUCKET = "public-bucket-1745-s3";

type Persona = {
  profileId: string;
  tenantUserId: string;
  identityId: string;
  roleId: string;
  loginIdentifier: string;
};

const UPLOADER: Persona = {
  profileId: "17451746-0000-4745-8745-174517451100",
  tenantUserId: "17451746-0000-4745-8745-174517451101",
  identityId: "17451746-0000-4745-8745-174517451102",
  roleId: "17451746-0000-4745-8745-174517451103",
  loginIdentifier: "uploader-1745-s3@example.test"
};
/** No `create`: the unauthorised caller. */
const OUTSIDER: Persona = {
  profileId: "17451746-0000-4745-8745-174517451200",
  tenantUserId: "17451746-0000-4745-8745-174517451201",
  identityId: "17451746-0000-4745-8745-174517451202",
  roleId: "17451746-0000-4745-8745-174517451203",
  loginIdentifier: "outsider-1745-s3@example.test"
};
const READER: Persona = {
  profileId: "17451746-0000-4745-8745-174517451300",
  tenantUserId: "17451746-0000-4745-8745-174517451301",
  identityId: "17451746-0000-4745-8745-174517451302",
  roleId: "17451746-0000-4745-8745-174517451303",
  loginIdentifier: "reader-1745-s3@example.test"
};

/** Fixture credentials are built at RUN time (gitleaks scans every commit of a PR). */
const RUN_ID = crypto.randomUUID().replaceAll("-", "");
const PUBLIC_KEY_ID = `pub${RUN_ID.slice(0, 12)}`;
const PUBLIC_SECRET = `pubs${RUN_ID.slice(12)}`;
const PRIVATE_KEY_ID = `prv${RUN_ID.slice(0, 12)}`;
const PRIVATE_SECRET = `prvs${RUN_ID.slice(12)}`;

const ENV_KEYS = [
  "NEWS_MEDIA_R2_ENABLED",
  "NEWS_MEDIA_R2_ACCOUNT_ID",
  "NEWS_MEDIA_R2_ACCESS_KEY_ID",
  "NEWS_MEDIA_R2_SECRET_ACCESS_KEY",
  "NEWS_MEDIA_R2_BUCKET",
  "NEWS_MEDIA_R2_PUBLIC_BASE_URL",
  "NEWS_MEDIA_R2_PRIVATE_BUCKET",
  "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
  "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "REDIS_ENABLED",
  "REDIS_URL"
] as const;

const savedEnv = new Map<string, string | undefined>();

function configureReadyEnv(): void {
  process.env.NEWS_MEDIA_R2_ENABLED = "true";
  process.env.NEWS_MEDIA_R2_ACCOUNT_ID = "acct1745s3";
  process.env.NEWS_MEDIA_R2_ACCESS_KEY_ID = PUBLIC_KEY_ID;
  process.env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY = PUBLIC_SECRET;
  process.env.NEWS_MEDIA_R2_BUCKET = PUBLIC_BUCKET;
  process.env.NEWS_MEDIA_R2_PUBLIC_BASE_URL = "https://media.example.test";
  process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET = PRIVATE_BUCKET;
  process.env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID = PRIVATE_KEY_ID;
  process.env.NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY = PRIVATE_SECRET;
  delete process.env.R2_BUCKET;
  delete process.env.REDIS_ENABLED;
  delete process.env.REDIS_URL;
}

let handlerReady = false;
const sessionTokens = new Map<string, string>();

async function seedPersona(
  persona: Persona,
  roleName: string,
  actions: readonly string[]
): Promise<void> {
  const sql = getHandlerAdminSql();

  await sql`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${persona.profileId}, ${TENANT}, 'person', ${roleName})
  `;
  await sql`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${persona.identityId}, ${TENANT}, ${persona.profileId},
            ${persona.loginIdentifier}, 'not-a-real-hash', 'active')
  `;
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${persona.tenantUserId}, ${TENANT}, ${persona.identityId}, 'active')
  `;
  await sql`
    INSERT INTO awcms_roles (id, tenant_id, role_code, role_name, is_system)
    VALUES (${persona.roleId}, ${TENANT}, ${roleName}, ${roleName}, false)
  `;

  for (const action of actions) {
    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${TENANT}, ${persona.roleId}, p.id
      FROM awcms_permissions p
      WHERE p.module_key = 'media_library'
        AND p.activity_code = 'media'
        AND p.action = ${action}
    `;
  }

  await grantRolePolicy(sql, TENANT, {
    tenantUserId: persona.tenantUserId,
    roleId: persona.roleId,
    grantedByTenantUserId: null
  });

  const token = generateSessionToken();
  sessionTokens.set(persona.tenantUserId, token);

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${TENANT}, ${persona.identityId}, ${hashSessionToken(token)},
            now() + interval '1 hour')
  `;
}

type CreateBody = {
  success?: boolean;
  data?: {
    objectId: string;
    objectKey: string;
    visibility: string;
    presignedUrl: string;
    expiresAt: string;
  };
  error?: { code: string; message: string };
};

async function createSession(persona: Persona, body: Record<string, unknown>) {
  return invoke<CreateBody>(createUploadSession, {
    method: "POST",
    path: "/api/v1/media/news-images/upload-sessions",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": TENANT,
      authorization: `Bearer ${sessionTokens.get(persona.tenantUserId)}`
    },
    body: { mimeType: "image/png", byteSize: 100, ...body }
  });
}

type RowShape = {
  id: string;
  bucket_name: string;
  object_key: string;
  public_url: string | null;
  visibility: string;
  status: string;
};

async function rows(): Promise<RowShape[]> {
  return (await getHandlerAdminSql()`
    SELECT id, bucket_name, object_key, public_url, visibility, status
    FROM awcms_news_media_objects
    WHERE tenant_id = ${TENANT}
    ORDER BY created_at, id
  `) as RowShape[];
}

/** A PNG signature plus filler: the sniffer reads the magic bytes. */
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44,
  0x52
]);

/** A bucket client that only records what it was asked, tagged with its label. */
function recordingClient(
  label: "public" | "private",
  calls: string[]
): NewsMediaR2Client {
  return {
    presignUploadUrl: () => "",
    presignDownloadUrl: () => "",
    headObject: async (key: string) => {
      calls.push(`${label}:head:${key}`);

      return { ok: true, exists: true, sizeBytes: PNG_BYTES.byteLength };
    },
    getObject: async (key: string) => {
      calls.push(`${label}:get:${key}`);

      return { ok: true, sizeExceeded: false, bytes: PNG_BYTES };
    },
    putObject: async ({ objectKey }: { objectKey: string }) => {
      calls.push(`${label}:put:${objectKey}`);

      return { ok: true };
    },
    listObjects: async () => ({ ok: true, isTruncated: false, objects: [] }),
    deleteObject: async (key: string) => {
      calls.push(`${label}:delete:${key}`);

      return { ok: true };
    }
  } as unknown as NewsMediaR2Client;
}

function readyPrivate(bucket = PRIVATE_BUCKET): ReadyPrivateMediaConfig {
  return {
    config: {
      enabled: true,
      accountId: "acct1745s3",
      bucket,
      accessKeyId: PRIVATE_KEY_ID,
      secretAccessKey: PRIVATE_SECRET
    },
    ttl: {
      presignedDownloadTtlSeconds: 300,
      maxPresignedDownloadTtlSeconds: 900
    }
  };
}

async function finalize(
  persona: Persona,
  objectId: string,
  deps: {
    calls: string[];
    resolvePrivateConfig: () => ReadyPrivateMediaConfig | null;
  }
): Promise<{ status: number; body: { error?: { code: string } } }> {
  const response = await finalizeNewsMediaUploadSession(
    {
      tenantId: TENANT,
      objectId,
      tokenHash: hashSessionToken(sessionTokens.get(persona.tenantUserId)!),
      held: {
        kind: "input",
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        claimedChecksumSha256: null
      },
      now: new Date()
    },
    {
      sql: getDatabaseClient(),
      config: resolveNewsMediaR2Config(),
      createR2Client: () => recordingClient("public", deps.calls),
      createPrivateR2Client: () => recordingClient("private", deps.calls),
      resolvePrivateConfig: deps.resolvePrivateConfig
    }
  );

  return {
    status: response.status,
    body: (await response.json()) as { error?: { code: string } }
  };
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip("ADR-0186 S3 — upload sessions carry visibility", () => {
  const logged: string[] = [];
  let logSpy: ReturnType<typeof spyOn> | undefined;
  let errorSpy: ReturnType<typeof spyOn> | undefined;

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (handlerReady) await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    sessionTokens.clear();
    configureReadyEnv();
    await getHandlerAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'media-private-1745-s3', 'media-private-1745-s3', 'active')
    `;
    await seedPersona(UPLOADER, "uploader-1745-s3", ["create", "verify"]);
    await seedPersona(OUTSIDER, "outsider-1745-s3", ["read"]);
    await seedPersona(READER, "reader-1745-s3", ["read"]);
    logged.length = 0;
    logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      }
    );
  });

  afterEach(async () => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
    if (handlerReady) await resetHandlerDatabase();
  });

  describe("POST /api/v1/media/news-images/upload-sessions", () => {
    test("private: the row names the PRIVATE bucket and has no URL; the PUT is signed with the private pair for that bucket", async () => {
      if (!handlerReady) return;

      const res = await createSession(UPLOADER, { visibility: "private" });

      expect(res.status).toBe(200);
      expect(res.body.data!.visibility).toBe("private");

      const [row] = await rows();

      expect(row).toMatchObject({
        visibility: "private",
        bucket_name: PRIVATE_BUCKET,
        public_url: null,
        status: "pending_upload"
      });

      const url = new URL(res.body.data!.presignedUrl);

      expect(url.pathname).toBe(`/${PRIVATE_BUCKET}/${row!.object_key}`);
      expect(url.searchParams.get("X-Amz-Credential")).toContain(
        `${PRIVATE_KEY_ID}/`
      );
      expect(url.searchParams.get("X-Amz-Credential")).not.toContain(
        PUBLIC_KEY_ID
      );
      expect(res.body.data!.presignedUrl).not.toContain(PRIVATE_SECRET);
      expect(res.body.data!.presignedUrl).not.toContain(PUBLIC_SECRET);
    });

    test("public (explicit and default): the public bucket, a public URL, the public pair", async () => {
      if (!handlerReady) return;

      const explicit = await createSession(UPLOADER, { visibility: "public" });
      const implicit = await createSession(UPLOADER, {});

      expect(explicit.status).toBe(200);
      expect(implicit.status).toBe(200);
      expect(implicit.body.data!.visibility).toBe("public");

      for (const row of await rows()) {
        expect(row.visibility).toBe("public");
        expect(row.bucket_name).toBe(PUBLIC_BUCKET);
        expect(row.public_url).toBe(
          `https://media.example.test/${row.object_key}`
        );
      }

      for (const res of [explicit, implicit]) {
        const url = new URL(res.body.data!.presignedUrl);

        expect(url.pathname.startsWith(`/${PUBLIC_BUCKET}/`)).toBe(true);
        expect(url.searchParams.get("X-Amz-Credential")).toContain(
          `${PUBLIC_KEY_ID}/`
        );
      }
    });

    test("the creation audit row records the class and never a URL", async () => {
      if (!handlerReady) return;

      const res = await createSession(UPLOADER, { visibility: "private" });
      const audit = (await getHandlerAdminSql()`
        SELECT attributes::text AS attributes,
               attributes ->> 'visibility' AS visibility, message
        FROM awcms_audit_events
        WHERE action = 'news_media.object.created'
      `) as { attributes: string; visibility: string; message: string }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.visibility).toBe("private");
      expect(audit[0]!.attributes).not.toContain("X-Amz-");
      expect(audit[0]!.message).not.toContain("X-Amz-");
      expect(logged.join("\n")).not.toContain(res.body.data!.presignedUrl);
    });

    test("no private bucket on the deployment: 503, nothing is written, and the public bucket is NOT used instead", async () => {
      if (!handlerReady) return;

      delete process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET;

      const res = await createSession(UPLOADER, { visibility: "private" });

      expect(res.status).toBe(503);
      expect(res.body.error?.code).toBe("MEDIA_PRIVATE_UNAVAILABLE");
      expect(await rows()).toEqual([]);
    });

    test.each([
      ["NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID"],
      ["NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"]
    ])(
      "a missing %s is unavailable too (never a half-configured block)",
      async (name) => {
        if (!handlerReady) return;

        delete process.env[name];

        const res = await createSession(UPLOADER, { visibility: "private" });

        expect(res.status).toBe(503);
        expect(await rows()).toEqual([]);
      }
    );

    test("a private bucket equal to the public one is unavailable (it would be public bytes)", async () => {
      if (!handlerReady) return;

      process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET = PUBLIC_BUCKET;

      const res = await createSession(UPLOADER, { visibility: "private" });

      expect(res.status).toBe(503);
      expect(await rows()).toEqual([]);
    });

    test("a private key pair equal to the public pair is unavailable", async () => {
      if (!handlerReady) return;

      process.env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID = PUBLIC_KEY_ID;

      const res = await createSession(UPLOADER, { visibility: "private" });

      expect(res.status).toBe(503);
      expect(await rows()).toEqual([]);
    });

    test("the refusal is HELD until authorization: a caller without media.create gets 403, not the deployment's configuration", async () => {
      if (!handlerReady) return;

      delete process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET;

      const res = await createSession(OUTSIDER, { visibility: "private" });

      expect(res.status).toBe(403);
      expect(res.body.error?.code).not.toBe("MEDIA_PRIVATE_UNAVAILABLE");
      expect(await rows()).toEqual([]);
    });

    test("an unauthorised caller gets the same answer for private and for public", async () => {
      if (!handlerReady) return;

      const asPrivate = await createSession(OUTSIDER, {
        visibility: "private"
      });
      const asPublic = await createSession(OUTSIDER, { visibility: "public" });

      expect(asPrivate.status).toBe(asPublic.status);
      expect(asPrivate.body).toEqual(asPublic.body);
    });

    test.each([
      ["Private"],
      ["PRIVATE"],
      [" private"],
      ["internal"],
      [""],
      [1],
      [true]
    ])(
      "visibility %p is a 400 and writes nothing (a typo never makes a public object)",
      async (bad) => {
        if (!handlerReady) return;

        const res = await createSession(UPLOADER, { visibility: bad });

        expect(res.status).toBe(400);
        expect(await rows()).toEqual([]);
      }
    );
  });

  describe("finalize follows the class the row was created in", () => {
    async function pendingRow(visibility: "public" | "private") {
      const res = await createSession(UPLOADER, { visibility });

      expect(res.status).toBe(200);

      return res.body.data!;
    }

    test("a private row is verified through the PRIVATE client only, and stays without a URL", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("private");
      const calls: string[] = [];
      const result = await finalize(UPLOADER, created.objectId, {
        calls,
        resolvePrivateConfig: () => readyPrivate()
      });

      expect(result.status).toBe(200);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.startsWith("private:"))).toBe(true);

      const [row] = await rows();

      expect(row).toMatchObject({
        status: "verified",
        visibility: "private",
        public_url: null,
        bucket_name: PRIVATE_BUCKET
      });
    });

    test("a public row is verified through the PUBLIC client only", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("public");
      const calls: string[] = [];
      const result = await finalize(UPLOADER, created.objectId, {
        calls,
        resolvePrivateConfig: () => readyPrivate()
      });

      expect(result.status).toBe(200);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.startsWith("public:"))).toBe(true);
    });

    test("private media unavailable: 503, no client is touched, and the session stays pending (retryable once fixed)", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("private");
      const calls: string[] = [];
      const result = await finalize(UPLOADER, created.objectId, {
        calls,
        resolvePrivateConfig: () => null
      });

      expect(result.status).toBe(503);
      expect(result.body.error?.code).toBe("MEDIA_PRIVATE_UNAVAILABLE");
      expect(calls).toEqual([]);
      expect((await rows())[0]!.status).toBe("pending_upload");
    });

    test("a private row recorded against another bucket is not verified in the configured one", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("private");

      await getHandlerAdminSql()`
        UPDATE awcms_news_media_objects
        SET bucket_name = 'some-other-bucket' WHERE id = ${created.objectId}
      `;

      const calls: string[] = [];
      const result = await finalize(UPLOADER, created.objectId, {
        calls,
        resolvePrivateConfig: () => readyPrivate()
      });

      expect(result.status).toBe(503);
      expect(calls).toEqual([]);
      expect((await rows())[0]!.status).toBe("pending_upload");
    });

    test("the private config vanishing between the claim and the read reverts the claim and falls back to NOTHING", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("private");
      const calls: string[] = [];
      let resolutions = 0;
      const result = await finalize(UPLOADER, created.objectId, {
        calls,
        // Ready for the precheck, gone by the time the client is chosen.
        resolvePrivateConfig: () =>
          ++resolutions === 1 ? readyPrivate() : null
      });

      expect(result.status).toBe(503);
      expect(calls).toEqual([]);
      expect((await rows())[0]!.status).toBe("pending_upload");
    });

    test("audit L2: the bucket is compared AGAIN when the client is chosen: a config that now names another bucket is not verified against", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("private");
      const calls: string[] = [];
      let resolutions = 0;
      const result = await finalize(UPLOADER, created.objectId, {
        calls,
        // The row's bucket for the precheck; a DIFFERENT bucket by the time the
        // client is built (an operator edit between the two resolutions).
        resolvePrivateConfig: () =>
          ++resolutions === 1
            ? readyPrivate()
            : readyPrivate("some-other-private-bucket")
      });

      expect(result.status).toBe(503);
      expect(result.body.error?.code).toBe("MEDIA_PRIVATE_UNAVAILABLE");
      expect(calls).toEqual([]);
      expect((await rows())[0]!.status).toBe("pending_upload");
    });

    test("a finalized private object is NOT a public reference: the resolver reports it unresolved", async () => {
      if (!handlerReady) return;

      const created = await pendingRow("private");
      const publicOne = await pendingRow("public");

      for (const id of [created.objectId, publicOne.objectId]) {
        const result = await finalize(UPLOADER, id, {
          calls: [],
          resolvePrivateConfig: () => readyPrivate()
        });

        expect(result.status).toBe(200);
      }

      const res = await invoke<{
        data?: {
          items: { id: string; publicUrl: string }[];
          unresolved: string[];
        };
      }>(resolveObjects, {
        method: "GET",
        path: `/api/v1/media/objects?ids=${created.objectId},${publicOne.objectId}`,
        headers: {
          "x-awcms-tenant-id": TENANT,
          authorization: `Bearer ${sessionTokens.get(READER.tenantUserId)}`
        }
      });

      expect(res.status).toBe(200);
      expect(res.body.data!.items.map((item) => item.id)).toEqual([
        publicOne.objectId
      ]);
      expect(res.body.data!.unresolved).toEqual([created.objectId]);
    });
  });
});

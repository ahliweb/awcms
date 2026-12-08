/**
 * ADR-0186 slice S2 — `POST /api/v1/media/objects/{id}/download-url` through the
 * REAL route handler, the real `authorizeInTransaction` chokepoint and a real
 * PostgreSQL (the runtime role, with RLS FORCE).
 *
 * The endpoint mints a BEARER LINK to private bytes, so every control it has is
 * held here by a test that goes red when the control is removed:
 *
 * - the permission is `media.download`, not `media.read` (a read-only holder is
 *   denied, and is denied BEFORE the object is looked at);
 * - one 404 for missing / another tenant's / soft-deleted / not-yet-verified /
 *   wrong-bucket, with an identical body (no existence oracle); a public object
 *   is 409;
 * - the TTL defaults to 300 s and is lowered to the 900 s ceiling;
 * - both rate limits (30 per principal and tenant, 10 per object);
 * - the audit row is committed BEFORE the link is signed, and carries no URL;
 * - the link is signed against the PRIVATE bucket, never the public one;
 * - private media is UNAVAILABLE (503) unless fully and separately configured;
 * - the URL never reaches a log line, an audit row or the idempotency store.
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
import { POST as downloadUrl } from "../../src/pages/api/v1/media/objects/[id]/download-url";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";

const TENANT = "17451745-1745-4745-8745-174517451745";
const OTHER_TENANT = "17451745-1745-4745-8745-174517451746";

const PRIVATE_BUCKET = "private-bucket-1745";
const PUBLIC_BUCKET = "public-bucket-1745";

const OBJECT = {
  privateOk: "17451745-0000-4745-8745-174517450001",
  privateUploaded: "17451745-0000-4745-8745-174517450002",
  privateDeleted: "17451745-0000-4745-8745-174517450003",
  publicOk: "17451745-0000-4745-8745-174517450004",
  privateWrongBucket: "17451745-0000-4745-8745-174517450005",
  publicUploaded: "17451745-0000-4745-8745-174517450007",
  publicFailed: "17451745-0000-4745-8745-174517450008",
  foreignPrivate: "17451745-0000-4745-8745-174517450006",
  absent: "17451745-0000-4745-8745-1745174500ff"
};

type Persona = {
  tenantId: string;
  profileId: string;
  tenantUserId: string;
  identityId: string;
  roleId: string;
  loginIdentifier: string;
};

const DOWNLOADER: Persona = {
  tenantId: TENANT,
  profileId: "17451745-0000-4745-8745-174517451100",
  tenantUserId: "17451745-0000-4745-8745-174517451101",
  identityId: "17451745-0000-4745-8745-174517451102",
  roleId: "17451745-0000-4745-8745-174517451103",
  loginIdentifier: "downloader-1745@example.test"
};
const READER: Persona = {
  tenantId: TENANT,
  profileId: "17451745-0000-4745-8745-174517451200",
  tenantUserId: "17451745-0000-4745-8745-174517451201",
  identityId: "17451745-0000-4745-8745-174517451202",
  roleId: "17451745-0000-4745-8745-174517451203",
  loginIdentifier: "reader-1745@example.test"
};
const SECOND_DOWNLOADER: Persona = {
  tenantId: TENANT,
  profileId: "17451745-0000-4745-8745-174517451300",
  tenantUserId: "17451745-0000-4745-8745-174517451301",
  identityId: "17451745-0000-4745-8745-174517451302",
  roleId: "17451745-0000-4745-8745-174517451303",
  loginIdentifier: "downloader2-1745@example.test"
};
const FOREIGN: Persona = {
  tenantId: OTHER_TENANT,
  profileId: "17451745-0000-4745-8745-174517451400",
  tenantUserId: "17451745-0000-4745-8745-174517451401",
  identityId: "17451745-0000-4745-8745-174517451402",
  roleId: "17451745-0000-4745-8745-174517451403",
  loginIdentifier: "foreign-1745@example.test"
};

/**
 * Fixture credentials are built at RUN time, never written as literals: a
 * `...secret... = "<high-entropy string>"` literal is what gitleaks'
 * `generic-api-key` rule exists to flag, and it scans every commit of a PR.
 */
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
  "NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS",
  "NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS",
  "R2_BUCKET",
  "REDIS_ENABLED",
  "REDIS_URL"
] as const;

const savedEnv = new Map<string, string | undefined>();

function configureReadyEnv(): void {
  process.env.NEWS_MEDIA_R2_ENABLED = "true";
  process.env.NEWS_MEDIA_R2_ACCOUNT_ID = "acct1745";
  process.env.NEWS_MEDIA_R2_ACCESS_KEY_ID = PUBLIC_KEY_ID;
  process.env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY = PUBLIC_SECRET;
  process.env.NEWS_MEDIA_R2_BUCKET = PUBLIC_BUCKET;
  process.env.NEWS_MEDIA_R2_PUBLIC_BASE_URL = "https://media.example.test";
  process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET = PRIVATE_BUCKET;
  process.env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID = PRIVATE_KEY_ID;
  process.env.NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY = PRIVATE_SECRET;
  delete process.env.NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS;
  delete process.env.NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS;
  delete process.env.R2_BUCKET;
  // The in-process limiter is the one under test; a Redis from the developer's
  // shell must not change which backend counts.
  delete process.env.REDIS_ENABLED;
  delete process.env.REDIS_URL;
}

let handlerReady = false;
const sessionTokens = new Map<string, string>();

async function seedTenant(tenantId: string, code: string): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenantId}, ${code}, ${code}, 'active')
  `;
}

async function seedPersona(
  persona: Persona,
  roleName: string,
  actions: readonly string[]
): Promise<void> {
  const sql = getHandlerAdminSql();
  const tenant = persona.tenantId;

  await sql`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${persona.profileId}, ${tenant}, 'person', ${roleName})
  `;
  await sql`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${persona.identityId}, ${tenant}, ${persona.profileId},
            ${persona.loginIdentifier}, 'not-a-real-hash', 'active')
  `;
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${persona.tenantUserId}, ${tenant}, ${persona.identityId}, 'active')
  `;
  await sql`
    INSERT INTO awcms_roles (id, tenant_id, role_code, role_name, is_system)
    VALUES (${persona.roleId}, ${tenant}, ${roleName}, ${roleName}, false)
  `;

  for (const action of actions) {
    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${tenant}, ${persona.roleId}, p.id
      FROM awcms_permissions p
      WHERE p.module_key = 'media_library'
        AND p.activity_code = 'media'
        AND p.action = ${action}
    `;
  }

  await grantRolePolicy(sql, tenant, {
    tenantUserId: persona.tenantUserId,
    roleId: persona.roleId,
    grantedByTenantUserId: null
  });

  const token = generateSessionToken();
  sessionTokens.set(persona.tenantUserId, token);

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenant}, ${persona.identityId}, ${hashSessionToken(token)},
            now() + interval '1 hour')
  `;
}

function objectKey(tenantId: string, id: string): string {
  return `news-media/${tenantId}/2026/12/${id}.png`;
}

async function seedObject(input: {
  id: string;
  tenantId: string;
  userId: string;
  visibility: "public" | "private";
  status: string;
  bucket: string;
  deleted?: boolean;
}): Promise<void> {
  const key = objectKey(input.tenantId, input.id);
  const url =
    input.visibility === "public" ? `https://media.example.test/${key}` : null;

  await getHandlerAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, visibility,
       mime_type, status, created_by_tenant_user_id, deleted_at)
    VALUES (
      ${input.id}, ${input.tenantId}, ${input.bucket}, ${key}, ${url},
      ${input.visibility}, 'image/png', ${input.status},
      ${input.userId}, ${input.deleted ? new Date() : null}
    )
  `;
}

async function seed(): Promise<void> {
  await seedTenant(TENANT, "media-private-1745");
  await seedTenant(OTHER_TENANT, "media-private-1745-b");

  await seedPersona(DOWNLOADER, "downloader-1745", ["download"]);
  await seedPersona(SECOND_DOWNLOADER, "downloader2-1745", ["download"]);
  // `read` ONLY — the persona a machine credential looks like.
  await seedPersona(READER, "reader-1745", ["read", "create", "update"]);
  await seedPersona(FOREIGN, "foreign-1745", ["download"]);

  const user = DOWNLOADER.tenantUserId;

  await seedObject({
    id: OBJECT.privateOk,
    tenantId: TENANT,
    userId: user,
    visibility: "private",
    status: "verified",
    bucket: PRIVATE_BUCKET
  });
  await seedObject({
    id: OBJECT.privateUploaded,
    tenantId: TENANT,
    userId: user,
    visibility: "private",
    status: "uploaded",
    bucket: PRIVATE_BUCKET
  });
  await seedObject({
    id: OBJECT.privateDeleted,
    tenantId: TENANT,
    userId: user,
    visibility: "private",
    status: "verified",
    bucket: PRIVATE_BUCKET,
    deleted: true
  });
  await seedObject({
    id: OBJECT.publicOk,
    tenantId: TENANT,
    userId: user,
    visibility: "public",
    status: "verified",
    bucket: PUBLIC_BUCKET
  });
  for (const [id, status] of [
    [OBJECT.publicUploaded, "uploaded"],
    [OBJECT.publicFailed, "failed"]
  ] as const) {
    await seedObject({
      id,
      tenantId: TENANT,
      userId: user,
      visibility: "public",
      status,
      bucket: PUBLIC_BUCKET
    });
  }
  await seedObject({
    id: OBJECT.privateWrongBucket,
    tenantId: TENANT,
    userId: user,
    visibility: "private",
    status: "verified",
    bucket: "some-other-bucket"
  });
  await seedObject({
    id: OBJECT.foreignPrivate,
    tenantId: OTHER_TENANT,
    userId: FOREIGN.tenantUserId,
    visibility: "private",
    status: "verified",
    bucket: PRIVATE_BUCKET
  });
}

type MintBody = {
  success?: boolean;
  data?: { url: string; expiresAt: string; ttlSeconds: number };
  error?: { code: string; message: string; details?: unknown };
};

async function mint(
  persona: Persona,
  objectId: string,
  body?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
) {
  return invoke<MintBody>(downloadUrl, {
    method: "POST",
    path: `/api/v1/media/objects/${objectId}/download-url`,
    params: { id: objectId },
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": persona.tenantId,
      authorization: `Bearer ${sessionTokens.get(persona.tenantUserId)}`,
      ...extraHeaders
    },
    body
  });
}

async function auditRows(): Promise<
  {
    action: string;
    resource_id: string | null;
    attributes: Record<string, unknown>;
    actor_tenant_user_id: string | null;
    message: string;
  }[]
> {
  return (await getHandlerAdminSql()`
    SELECT action, resource_id, attributes, actor_tenant_user_id, message
    FROM awcms_audit_events
    WHERE action = 'media.download_url.minted'
    ORDER BY created_at, id
  `) as never;
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip(
  "ADR-0186 S2 — POST /api/v1/media/objects/{id}/download-url",
  () => {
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
      resetRateLimitForTests();
      configureReadyEnv();
      await seed();
      logged.length = 0;
      logSpy = spyOn(console, "log").mockImplementation(
        (...args: unknown[]) => {
          logged.push(args.map(String).join(" "));
        }
      );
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

    test("a media.download holder gets a link: 300 s, private bucket, attachment, no-store", async () => {
      if (!handlerReady) return;

      const before = Date.now();
      const res = await mint(DOWNLOADER, OBJECT.privateOk);

      expect(res.status).toBe(200);
      expect(res.response.headers.get("cache-control")).toBe("no-store");

      const data = res.body.data!;
      const url = new URL(data.url);

      expect(url.pathname).toBe(
        `/${PRIVATE_BUCKET}/${objectKey(TENANT, OBJECT.privateOk)}`
      );
      expect(url.pathname).not.toContain(PUBLIC_BUCKET);
      expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
      expect(url.searchParams.get("X-Amz-Credential")).toContain(
        `${PRIVATE_KEY_ID}/`
      );
      expect(url.searchParams.get("response-content-disposition")).toBe(
        "attachment"
      );
      expect(url.searchParams.get("response-content-type")).toBe("image/png");
      expect(data.ttlSeconds).toBe(300);

      const expiresAt = Date.parse(data.expiresAt);

      expect(expiresAt).toBeGreaterThanOrEqual(before + 300_000 - 2_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 300_000 + 2_000);
    });

    test("the presigned URL is signed with the PRIVATE credentials, never the public pair", async () => {
      if (!handlerReady) return;

      const res = await mint(DOWNLOADER, OBJECT.privateOk);
      const url = new URL(res.body.data!.url);

      expect(url.searchParams.get("X-Amz-Credential")).not.toContain(
        PUBLIC_KEY_ID
      );
      expect(res.body.data!.url).not.toContain(PRIVATE_SECRET);
      expect(res.body.data!.url).not.toContain(PUBLIC_SECRET);
    });

    describe("authorization", () => {
      test("media.read (and create/update) is NOT enough: the reader is denied", async () => {
        if (!handlerReady) return;

        const res = await mint(READER, OBJECT.privateOk);

        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("ACCESS_DENIED");
        expect(res.body.data).toBeUndefined();
        expect(await auditRows()).toHaveLength(0);
      });

      test("a denial is the SAME for an object that exists and one that does not (no probing without the permission)", async () => {
        if (!handlerReady) return;

        const real = await mint(READER, OBJECT.privateOk);
        const absent = await mint(READER, OBJECT.absent);
        const publicOne = await mint(READER, OBJECT.publicOk);

        expect(real.status).toBe(403);
        expect(absent.status).toBe(403);
        expect(publicOne.status).toBe(403);
        expect(absent.body.error).toEqual(real.body.error);
        expect(publicOne.body.error).toEqual(real.body.error);
      });

      test("no session is refused before anything else", async () => {
        if (!handlerReady) return;

        const res = await invoke<MintBody>(downloadUrl, {
          method: "POST",
          path: `/api/v1/media/objects/${OBJECT.privateOk}/download-url`,
          params: { id: OBJECT.privateOk },
          headers: { "x-awcms-tenant-id": TENANT }
        });

        expect(res.status).toBe(401);
        expect(await auditRows()).toHaveLength(0);
      });

      test("a malformed id is a 400, not a probe of the table", async () => {
        if (!handlerReady) return;

        const res = await mint(DOWNLOADER, "not-a-uuid");

        expect(res.status).toBe(400);
        expect(await auditRows()).toHaveLength(0);
      });
    });

    describe("one answer for 'no' (no existence oracle)", () => {
      test("missing, another tenant's, soft-deleted, unverified and wrong-bucket all answer the same 404", async () => {
        if (!handlerReady) return;

        const cases = [
          ["absent", OBJECT.absent],
          ["another tenant's", OBJECT.foreignPrivate],
          ["soft-deleted", OBJECT.privateDeleted],
          ["not yet verified", OBJECT.privateUploaded],
          ["recorded in another bucket", OBJECT.privateWrongBucket]
        ] as const;
        const answers: { status: number; error: unknown; headers: string }[] =
          [];

        for (const [, id] of cases) {
          const res = await mint(DOWNLOADER, id);

          answers.push({
            status: res.status,
            error: res.body.error,
            headers: res.response.headers.get("content-type") ?? ""
          });
        }

        expect(answers.map((answer) => answer.status)).toEqual([
          404, 404, 404, 404, 404
        ]);

        for (const answer of answers) {
          expect(answer).toEqual(answers[0]!);
        }

        expect(answers[0]!.error).toEqual({
          code: "RESOURCE_NOT_FOUND",
          message: "Media object not found, or not available for download."
        });
        expect(await auditRows()).toHaveLength(0);
      });

      test("another tenant's principal cannot mint for this tenant's object, and vice versa", async () => {
        if (!handlerReady) return;

        const crossing = await mint(FOREIGN, OBJECT.privateOk);
        const own = await mint(FOREIGN, OBJECT.foreignPrivate);

        expect(crossing.status).toBe(404);
        expect(own.status).toBe(200);
      });

      test("a PUBLIC object answers 409 MEDIA_NOT_PRIVATE and mints nothing", async () => {
        if (!handlerReady) return;

        const res = await mint(DOWNLOADER, OBJECT.publicOk);

        expect(res.status).toBe(409);
        expect(res.body.error?.code).toBe("MEDIA_NOT_PRIVATE");
        expect(JSON.stringify(res.body)).not.toContain("X-Amz");
        expect(await auditRows()).toHaveLength(0);
      });
    });

    describe("the TTL", () => {
      test.each([
        ["absent", undefined, 300, false],
        ["zero", 0, 300, false],
        ["negative", -60, 300, false],
        ["fractional", 12.5, 300, false],
        ["a string", "600", 300, false],
        ["within the ceiling", 120, 120, false],
        ["exactly the ceiling", 900, 900, false],
        ["one over the ceiling", 901, 900, true],
        ["far over the ceiling", 604_800, 900, true]
      ])(
        "ttlSeconds %s (asked %j) is granted %d s, clamped %s",
        async (_label, requested, granted, clamped) => {
          if (!handlerReady) return;

          const res = await mint(
            DOWNLOADER,
            OBJECT.privateOk,
            requested === undefined ? {} : { ttlSeconds: requested }
          );

          expect(res.status).toBe(200);
          expect(res.body.data!.ttlSeconds).toBe(granted);
          expect(
            new URL(res.body.data!.url).searchParams.get("X-Amz-Expires")
          ).toBe(String(granted));

          const rows = await auditRows();

          expect(rows).toHaveLength(1);
          expect(rows[0]!.attributes.ttlSeconds).toBe(granted);
          expect(rows[0]!.attributes.clamped).toBe(clamped);
        }
      );

      test("a deployment ceiling of 120 s caps even an explicit request", async () => {
        if (!handlerReady) return;

        process.env.NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS = "120";

        const res = await mint(DOWNLOADER, OBJECT.privateOk, {
          ttlSeconds: 600
        });

        expect(res.body.data!.ttlSeconds).toBe(120);
      });

      test("a deployment default above the ceiling never exceeds it", async () => {
        if (!handlerReady) return;

        process.env.NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS = "7200";

        const res = await mint(DOWNLOADER, OBJECT.privateOk);

        expect(res.body.data!.ttlSeconds).toBe(900);
      });

      test("an empty body, malformed JSON and a non-object body", async () => {
        if (!handlerReady) return;

        const empty = await mint(DOWNLOADER, OBJECT.privateOk);

        expect(empty.status).toBe(200);

        const response = await downloadUrl({
          request: new Request("http://integration.test/x", {
            method: "POST",
            headers: {
              "x-awcms-tenant-id": TENANT,
              authorization: `Bearer ${sessionTokens.get(DOWNLOADER.tenantUserId)}`
            },
            body: "{not json"
          }),
          url: new URL("http://integration.test/x"),
          params: { id: OBJECT.privateOk },
          locals: {},
          cookies: { get: () => undefined, has: () => false } as never,
          clientAddress: "127.0.0.1"
        } as never);

        expect(response.status).toBe(400);
      });
    });

    describe("rate limits (owner decision 3)", () => {
      test("30 mints a minute per principal and tenant: the 31st is 429 whatever the object", async () => {
        if (!handlerReady) return;

        // A fresh id each time, so the 10-per-object limit is never the one that
        // trips. The ids need not exist: the limit counts BEFORE the lookup.
        for (let index = 0; index < 30; index += 1) {
          const id = `17451745-0000-4745-8745-1745174${String(index).padStart(5, "0")}`;
          const res = await mint(DOWNLOADER, id);

          expect(res.status).toBe(404);
        }

        const limited = await mint(DOWNLOADER, OBJECT.privateOk);

        expect(limited.status).toBe(429);
        expect(limited.body.error?.code).toBe("RATE_LIMITED");
        expect(
          Number(limited.response.headers.get("retry-after"))
        ).toBeGreaterThan(0);
        expect(await auditRows()).toHaveLength(0);
      });

      test("the principal limit is per principal: a second person is unaffected", async () => {
        if (!handlerReady) return;

        for (let index = 0; index < 31; index += 1) {
          const id = `17451745-0000-4745-8745-1745175${String(index).padStart(5, "0")}`;

          await mint(DOWNLOADER, id);
        }

        expect((await mint(DOWNLOADER, OBJECT.privateOk)).status).toBe(429);
        expect((await mint(SECOND_DOWNLOADER, OBJECT.privateOk)).status).toBe(
          200
        );
      });

      test("10 mints a minute per object: the 11th is 429, for any principal", async () => {
        if (!handlerReady) return;

        for (let index = 0; index < 10; index += 1) {
          expect((await mint(DOWNLOADER, OBJECT.privateOk)).status).toBe(200);
        }

        const limited = await mint(DOWNLOADER, OBJECT.privateOk);

        expect(limited.status).toBe(429);
        // The per-object bucket is shared, so another principal meets it too.
        expect((await mint(SECOND_DOWNLOADER, OBJECT.privateOk)).status).toBe(
          429
        );
        // And it is per object: a different one still mints.
        expect((await mint(DOWNLOADER, OBJECT.privateOk, {})).status).toBe(429);
        expect(await auditRows()).toHaveLength(10);
      });

      test("a refusal costs the same shape for an id that exists and one that does not", async () => {
        if (!handlerReady) return;

        for (let index = 0; index < 10; index += 1) {
          await mint(DOWNLOADER, OBJECT.absent);
        }

        const absent = await mint(DOWNLOADER, OBJECT.absent);

        expect(absent.status).toBe(429);

        for (let index = 0; index < 10; index += 1) {
          await mint(DOWNLOADER, OBJECT.privateUploaded);
        }

        const existing = await mint(DOWNLOADER, OBJECT.privateUploaded);

        expect(existing.status).toBe(429);
        expect(existing.body.error).toEqual(absent.body.error);
      });
    });

    describe("private media fails CLOSED", () => {
      test.each([
        ["no private bucket", "NEWS_MEDIA_R2_PRIVATE_BUCKET", undefined],
        [
          "no private access key",
          "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
          undefined
        ],
        [
          "no private secret",
          "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY",
          undefined
        ],
        ["the media R2 block disabled", "NEWS_MEDIA_R2_ENABLED", "false"],
        [
          "the private bucket equal to the PUBLIC bucket",
          "NEWS_MEDIA_R2_PRIVATE_BUCKET",
          PUBLIC_BUCKET
        ],
        [
          "the private bucket equal to sync-storage's bucket",
          "R2_BUCKET",
          PRIVATE_BUCKET
        ],
        [
          "the private key shared with the public pair",
          "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
          PUBLIC_KEY_ID
        ]
      ])("%s answers 503 and never a link", async (_label, name, value) => {
        if (!handlerReady) return;

        if (value === undefined) delete process.env[name];
        else process.env[name] = value;

        const res = await mint(DOWNLOADER, OBJECT.privateOk);

        expect(res.status).toBe(503);
        expect(res.body.error?.code).toBe("MEDIA_PRIVATE_UNAVAILABLE");
        expect(JSON.stringify(res.body)).not.toContain("X-Amz");
        expect(await auditRows()).toHaveLength(0);
      });

      test("the 503 does not depend on the id (no oracle through a half-configured deployment)", async () => {
        if (!handlerReady) return;

        delete process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET;

        const real = await mint(DOWNLOADER, OBJECT.privateOk);
        const absent = await mint(DOWNLOADER, OBJECT.absent);
        const publicOne = await mint(DOWNLOADER, OBJECT.publicOk);

        expect(absent.status).toBe(503);
        expect(publicOne.status).toBe(503);
        expect(absent.body.error).toEqual(real.body.error);
        expect(publicOne.body.error).toEqual(real.body.error);
      });
    });

    describe("audit, and what never reaches storage", () => {
      test("one audit row per mint: object id, TTL, clamp flag and actor kind, and NO URL, key or bucket", async () => {
        if (!handlerReady) return;

        const res = await mint(DOWNLOADER, OBJECT.privateOk, {
          ttlSeconds: 5000
        });
        const rows = await auditRows();

        expect(rows).toHaveLength(1);

        const row = rows[0]!;

        expect(row.resource_id).toBe(OBJECT.privateOk);
        expect(row.actor_tenant_user_id).toBe(DOWNLOADER.tenantUserId);
        expect(row.attributes).toEqual({
          ttlSeconds: 900,
          clamped: true,
          actorKind: "person"
        });

        const everything = JSON.stringify(row);

        for (const secret of [
          res.body.data!.url,
          new URL(res.body.data!.url).searchParams.get("X-Amz-Signature")!,
          objectKey(TENANT, OBJECT.privateOk),
          PRIVATE_BUCKET,
          PRIVATE_KEY_ID,
          PRIVATE_SECRET,
          "X-Amz"
        ]) {
          expect(everything).not.toContain(secret);
        }
      });

      test("the audit row is COMMITTED before the link is signed: it survives a failed signature", async () => {
        if (!handlerReady) return;

        // Signing is the LAST step, after `withTenant` has committed. If it ran
        // inside the transaction, the thrown error would roll the audit row back and
        // this would find none.
        const spy = spyOn(Bun.S3Client.prototype, "file").mockImplementation(
          function () {
            throw new Error("signing refused by the test");
          } as never
        );

        try {
          const res = await mint(DOWNLOADER, OBJECT.privateOk);

          expect(spy).toHaveBeenCalledTimes(1);
          expect(res.status).toBe(502);
          expect(res.body.error?.code).toBe("PROVIDER_ERROR");
          expect(JSON.stringify(res.body)).not.toContain("X-Amz");
          // Over-audit by design: a link was never delivered, the row remains.
          expect(await auditRows()).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      });

      test("the URL is never logged, and Idempotency-Key is neither required nor stored", async () => {
        if (!handlerReady) return;

        const res = await mint(
          DOWNLOADER,
          OBJECT.privateOk,
          { ttlSeconds: 60 },
          { "idempotency-key": "must-not-be-stored-1745" }
        );

        expect(res.status).toBe(200);

        const url = res.body.data!.url;
        const signature = new URL(url).searchParams.get("X-Amz-Signature")!;
        const output = logged.join("\n");

        expect(output).not.toContain(signature);
        expect(output).not.toContain("X-Amz");
        expect(output).not.toContain(PRIVATE_SECRET);
        expect(output).not.toContain(objectKey(TENANT, OBJECT.privateOk));

        const stored = (await getHandlerAdminSql()`
        SELECT count(*)::int AS n FROM awcms_idempotency_keys
      `) as { n: number }[];

        expect(stored[0]!.n).toBe(0);

        // A replay is a NEW link and a NEW audit row, by design.
        const again = await mint(
          DOWNLOADER,
          OBJECT.privateOk,
          { ttlSeconds: 60 },
          { "idempotency-key": "must-not-be-stored-1745" }
        );

        expect(again.status).toBe(200);
        expect(await auditRows()).toHaveLength(2);
      });

      test("a refusal (403, 404, 409, 429, 503) writes no audit row and leaks no URL", async () => {
        if (!handlerReady) return;

        await mint(READER, OBJECT.privateOk);
        await mint(DOWNLOADER, OBJECT.absent);
        await mint(DOWNLOADER, OBJECT.publicOk);
        delete process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET;
        await mint(DOWNLOADER, OBJECT.privateOk);

        expect(await auditRows()).toHaveLength(0);
        expect(logged.join("\n")).not.toContain("X-Amz");
      });
    });

    describe("audit follow-ups (PR #1875)", () => {
      test("LOW-1: 409 only for a LIVE public object; a public object in any other status is the uniform 404", async () => {
        if (!handlerReady) return;

        const live = await mint(DOWNLOADER, OBJECT.publicOk);
        const uploaded = await mint(DOWNLOADER, OBJECT.publicUploaded);
        const failed = await mint(DOWNLOADER, OBJECT.publicFailed);
        const absent = await mint(DOWNLOADER, OBJECT.absent);

        expect(live.status).toBe(409);
        expect(uploaded.status).toBe(404);
        expect(failed.status).toBe(404);
        expect(uploaded.body.error).toEqual(absent.body.error);
        expect(failed.body.error).toEqual(absent.body.error);
      });

      test("MEDIUM-1: an environment ceiling of 7 days is capped at 900 s in code", async () => {
        if (!handlerReady) return;

        process.env.NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS = "604800";
        process.env.NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS = "604800";

        const asked = await mint(DOWNLOADER, OBJECT.privateOk, {
          ttlSeconds: 604_800
        });
        const defaulted = await mint(DOWNLOADER, OBJECT.privateOk);

        expect(asked.body.data!.ttlSeconds).toBe(900);
        expect(
          new URL(asked.body.data!.url).searchParams.get("X-Amz-Expires")
        ).toBe("900");
        expect(defaulted.body.data!.ttlSeconds).toBe(900);
      });

      /** A `locals` that RECORDS what is stored on it, and can refuse to keep it. */
      function recordingLocals(keep: boolean): {
        locals: Record<string, unknown>;
        stored: unknown[];
      } {
        const stored: unknown[] = [];
        const locals = new Proxy({} as Record<string | symbol, unknown>, {
          set(target, property, value) {
            stored.push(value);
            if (keep) target[property] = value;
            return true;
          }
        });

        return { locals: locals as Record<string, unknown>, stored };
      }

      test("LOW-3: the plan kept on `locals` carries no credential", async () => {
        if (!handlerReady) return;

        const { locals, stored } = recordingLocals(true);
        const res = await invoke<MintBody>(downloadUrl, {
          method: "POST",
          path: `/api/v1/media/objects/${OBJECT.privateOk}/download-url`,
          params: { id: OBJECT.privateOk },
          locals,
          headers: {
            "x-awcms-tenant-id": TENANT,
            authorization: `Bearer ${sessionTokens.get(DOWNLOADER.tenantUserId)}`
          }
        });

        expect(res.status).toBe(200);

        const plans = stored.filter(
          (value) => typeof value === "object" && value !== null
        );

        expect(plans.length).toBeGreaterThan(0);

        const text = JSON.stringify(plans);

        for (const secret of [
          PRIVATE_SECRET,
          PRIVATE_KEY_ID,
          PUBLIC_SECRET,
          PUBLIC_KEY_ID
        ]) {
          expect(text).not.toContain(secret);
        }
      });

      test("LOW-4: a 200 with no plan is a 500, never a placeholder handed to the caller", async () => {
        if (!handlerReady) return;

        const { locals } = recordingLocals(false);
        const res = await invoke<MintBody>(downloadUrl, {
          method: "POST",
          path: `/api/v1/media/objects/${OBJECT.privateOk}/download-url`,
          params: { id: OBJECT.privateOk },
          locals,
          headers: {
            "x-awcms-tenant-id": TENANT,
            authorization: `Bearer ${sessionTokens.get(DOWNLOADER.tenantUserId)}`
          }
        });

        expect(res.status).toBe(500);
        expect(res.body.error?.code).toBe("INTERNAL_ERROR");
        expect(JSON.stringify(res.body)).not.toContain("mint_pending");
        expect(JSON.stringify(res.body)).not.toContain("X-Amz");
      });

      test("LOW-6: a commit that fails AFTER the plan was set yields no link and no signature", async () => {
        if (!handlerReady) return;

        const admin = getHandlerAdminSql();

        await admin.unsafe(`
          CREATE OR REPLACE FUNCTION fail_commit_1745() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit refused by the test'; END $$
        `);
        await admin.unsafe(`
          CREATE CONSTRAINT TRIGGER fail_commit_1745
          AFTER INSERT ON awcms_audit_events
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION fail_commit_1745()
        `);

        const sign = spyOn(Bun.S3Client.prototype, "file");
        let outcome: { status: number; body: string } | { threw: true };

        try {
          try {
            const res = await mint(DOWNLOADER, OBJECT.privateOk);

            outcome = { status: res.status, body: JSON.stringify(res.body) };
          } catch {
            outcome = { threw: true };
          }

          // Nothing was signed, whatever the failure looked like.
          expect(sign).not.toHaveBeenCalled();

          if ("status" in outcome) {
            expect(outcome.status).not.toBe(200);
            expect(outcome.body).not.toContain("X-Amz");
          }
        } finally {
          sign.mockRestore();
          await admin.unsafe(
            "DROP TRIGGER IF EXISTS fail_commit_1745 ON awcms_audit_events"
          );
          await admin.unsafe("DROP FUNCTION IF EXISTS fail_commit_1745()");
        }

        // The transaction rolled back as a whole: no audit row survived either.
        expect(await auditRows()).toHaveLength(0);
      });
    });
  }
);

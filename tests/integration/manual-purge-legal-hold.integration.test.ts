/**
 * Manual purge endpoints respect an active legal hold (Issue #2107), through the
 * REAL route handlers against a real PostgreSQL (WORLD 2, harness.ts).
 *
 * `POST /api/v1/blog/{posts,pages,institutions}/{id}/purge` and
 * `POST /api/v1/media/objects/{id}/purge` hard-delete a row and used to skip the
 * legal-hold guard the scheduled sweeps already consult. The proof here:
 *
 *   1. A held post, page, institution and media object is refused with
 *      `409 LEGAL_HOLD_ACTIVE`, stays in the table, and the refusal is audited at
 *      `warning` without the resource's title or key.
 *   2. The refusal is not stored for idempotent replay: after the hold is
 *      released the SAME Idempotency-Key purges the row.
 *   3. A hold scoped to an unrelated descriptor does not block the purge, so the
 *      guard does not turn every purge into a refusal.
 *   4. A hold that is created (exclusive retention lock taken) but not yet
 *      committed when the purge starts makes the purge WAIT on the shared lock,
 *      and once the hold commits the purge is refused. Two real sessions, no
 *      sleeps: the waiter is observed through `pg_locks`.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { TENANT_RETENTION_LOCK_NAMESPACE } from "../../src/lib/database/tenant-retention-lock";
import {
  createLegalHold,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import {
  BLOG_INSTITUTIONS_LIFECYCLE_KEY,
  BLOG_PAGES_LIFECYCLE_KEY,
  BLOG_POSTS_LIFECYCLE_KEY
} from "../../src/modules/blog-content/domain/blog-lifecycle-keys";
import { MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY } from "../../src/modules/media-library/module";
import { POST as institutionPurge } from "../../src/pages/api/v1/blog/institutions/[id]/purge";
import { POST as pagePurge } from "../../src/pages/api/v1/blog/pages/[id]/purge";
import { POST as postPurge } from "../../src/pages/api/v1/blog/posts/[id]/purge";
import { POST as mediaPurge } from "../../src/pages/api/v1/media/objects/[id]/purge";

const TENANT = "21072107-2107-4107-8107-210721072107";
const PROFILE = "21072107-0000-4107-8107-210721072101";
const IDENTITY = "21072107-0000-4107-8107-210721072102";
const OPERATOR = "21072107-0000-4107-8107-210721072103";

const SECRET_TITLE = "Confidential Settlement Memo";

let handlerReady = false;
let sessionToken = "";

async function seed(): Promise<void> {
  const sql = getHandlerAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'purge-hold-2107', 'Purge Hold 2107', 'active')
  `;
  await sql`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${PROFILE}, ${TENANT}, 'person', 'Operator')
  `;
  await sql`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${IDENTITY}, ${TENANT}, ${PROFILE}, 'operator-2107@example.test',
            'not-a-real-hash', 'active')
  `;
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${OPERATOR}, ${TENANT}, ${IDENTITY}, 'active')
  `;

  sessionToken = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${TENANT}, ${IDENTITY}, ${hashSessionToken(sessionToken)},
            now() + interval '1 hour', 'aal1', now())
  `;

  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, 'purge-operator', 'Purge Operator') RETURNING id
  `) as { id: string }[];

  const granted = (await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${role[0]!.id}, id FROM awcms_permissions
    WHERE action = 'purge'
      AND ((module_key = 'blog_content'
            AND activity_code IN ('posts', 'pages', 'institutions'))
        OR (module_key = 'media_library' AND activity_code = 'media'))
    RETURNING permission_id
  `) as { permission_id: string }[];

  expect(granted).toHaveLength(4);

  await withTenantOrThrow(getHandlerDatabaseClient(), TENANT, (tx) =>
    grantRolePolicy(tx, TENANT, {
      tenantUserId: OPERATOR,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "manual purge legal hold fixture"
    })
  );
}

function headers(idempotencyKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-awcms-tenant-id": TENANT,
    authorization: `Bearer ${sessionToken}`,
    "idempotency-key": idempotencyKey
  };
}

type Resource = {
  name: string;
  table: string;
  route: Parameters<typeof invoke>[0];
  pathFor: (id: string) => string;
  seed: () => Promise<string>;
  /** The registered descriptor key a hold can be scoped to. */
  scopedKey: string | null;
  auditAction: string;
};

async function seedPost(): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    INSERT INTO awcms_blog_posts
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
       status, visibility, locale, deleted_at, deleted_by)
    VALUES (${TENANT}, ${OPERATOR}, ${SECRET_TITLE}, 'confidential-memo', '{}'::jsonb,
            '', 'draft', 'public', 'en', now(), ${OPERATOR})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedPage(): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    INSERT INTO awcms_blog_pages
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
       body_portable_text, status, visibility, locale, deleted_at, deleted_by)
    VALUES (${TENANT}, ${OPERATOR}, ${SECRET_TITLE}, 'confidential-page', '{}'::jsonb,
            '', '[]'::jsonb, 'draft', 'public', 'en', now(), ${OPERATOR})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedInstitution(): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    INSERT INTO awcms_blog_institutions
      (tenant_id, name, slug, branch, deleted_at, deleted_by)
    VALUES (${TENANT}, ${SECRET_TITLE}, 'confidential-body', 'legislative',
            now(), ${OPERATOR})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedMedia(): Promise<string> {
  const id = crypto.randomUUID();

  await getHandlerAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, mime_type, status,
       created_by_tenant_user_id, deleted_at, deleted_by)
    VALUES (${id}, ${TENANT}, 'it', ${`news-media/${TENANT}/2026/01/${id}.jpg`},
            ${`https://media.example/${id}.jpg`}, 'image/jpeg', 'verified',
            ${OPERATOR}, now(), ${OPERATOR})
  `;

  return id;
}

const RESOURCES: Resource[] = [
  {
    name: "blog post",
    table: "awcms_blog_posts",
    route: postPurge,
    pathFor: (id) => `/api/v1/blog/posts/${id}/purge`,
    seed: seedPost,
    scopedKey: BLOG_POSTS_LIFECYCLE_KEY,
    auditAction: "blog.post.purge_refused_legal_hold"
  },
  {
    name: "blog page",
    table: "awcms_blog_pages",
    route: pagePurge,
    pathFor: (id) => `/api/v1/blog/pages/${id}/purge`,
    seed: seedPage,
    scopedKey: BLOG_PAGES_LIFECYCLE_KEY,
    auditAction: "blog.page.purge_refused_legal_hold"
  },
  {
    name: "blog institution",
    table: "awcms_blog_institutions",
    route: institutionPurge,
    pathFor: (id) => `/api/v1/blog/institutions/${id}/purge`,
    seed: seedInstitution,
    scopedKey: BLOG_INSTITUTIONS_LIFECYCLE_KEY,
    auditAction: "blog.institution.purge_refused_legal_hold"
  },
  {
    name: "media object",
    table: "awcms_news_media_objects",
    route: mediaPurge,
    pathFor: (id) => `/api/v1/media/objects/${id}/purge`,
    seed: seedMedia,
    scopedKey: MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY,
    auditAction: "news_media.object.purge_refused_legal_hold"
  }
];

function purge(resource: Resource, id: string, idempotencyKey: string) {
  return invoke<{
    success: boolean;
    error?: { code: string; message: string };
  }>(resource.route, {
    method: "POST",
    path: resource.pathFor(id),
    params: { id },
    headers: headers(idempotencyKey)
  });
}

async function rowExists(resource: Resource, id: string): Promise<boolean> {
  const rows = (await getHandlerAdminSql().unsafe(
    `SELECT 1 FROM ${resource.table} WHERE tenant_id = $1 AND id = $2`,
    [TENANT, id]
  )) as unknown[];

  return rows.length === 1;
}

function holdInput(descriptorKey: string | null) {
  return {
    descriptorKey,
    scopeDescription: "Preserve data for an ongoing legal matter.",
    reason: "Litigation hold opened 2026-12 - do not purge.",
    authorityReference: "Court order 2026-12-CV-2107",
    endsAt: null
  };
}

async function createHold(descriptorKey: string | null): Promise<string> {
  const result = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    TENANT,
    (tx) => createLegalHold(tx, TENANT, OPERATOR, holdInput(descriptorKey))
  );

  if (!result.ok) {
    throw new Error(`hold was not created: ${JSON.stringify(result.errors)}`);
  }

  return result.hold.id;
}

async function releaseHold(holdId: string): Promise<void> {
  const result = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    TENANT,
    (tx) =>
      releaseLegalHold(tx, TENANT, OPERATOR, holdId, {
        releaseReason: "The matter was settled and closed."
      })
  );

  expect(result.ok).toBe(true);
}

async function refusalAudit(resource: Resource, id: string) {
  return (await getHandlerAdminSql()`
    SELECT severity, message, attributes, resource_id, actor_tenant_user_id
    FROM awcms_audit_events
    WHERE tenant_id = ${TENANT} AND action = ${resource.auditAction}
      AND resource_id = ${id}
  `) as {
    severity: string;
    message: string;
    attributes: Record<string, unknown>;
    resource_id: string;
    actor_tenant_user_id: string;
  }[];
}

async function waitForShareLockWaiter(): Promise<void> {
  const admin = getHandlerAdminSql();
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    const rows = (await admin`
      SELECT count(*)::int AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND NOT granted
        AND mode = 'ShareLock'
        AND classid::bigint = ${TENANT_RETENTION_LOCK_NAMESPACE}
        AND objid::bigint = hashtext(${TENANT}::uuid::text)::bigint & 4294967295
    `) as { waiting: number }[];

    if ((rows[0]?.waiting ?? 0) > 0) {
      return;
    }

    await Bun.sleep(20);
  }

  throw new Error("the purge never waited on the shared retention lock");
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip("manual purge endpoints honor legal holds (Issue #2107)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    if (handlerReady) await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    await seed();
  });

  afterEach(async () => {
    if (handlerReady) await resetHandlerDatabase();
  });

  for (const resource of RESOURCES) {
    describe(resource.name, () => {
      test("a tenant-wide hold refuses the purge, deletes nothing, audits at warning, and is not replayed after release", async () => {
        if (!handlerReady) return;

        const id = await resource.seed();
        const holdId = await createHold(null);

        const refused = await purge(resource, id, "key-held-1");

        expect(refused.status).toBe(409);
        expect(refused.body.error?.code).toBe("LEGAL_HOLD_ACTIVE");
        expect(await rowExists(resource, id)).toBe(true);

        const audit = await refusalAudit(resource, id);

        expect(audit).toHaveLength(1);
        expect(audit[0]!.severity).toBe("warning");
        expect(audit[0]!.actor_tenant_user_id).toBe(OPERATOR);
        // No content of the held resource, and no object key, leaks into the row.
        expect(JSON.stringify(audit[0])).not.toContain(SECRET_TITLE);
        expect(JSON.stringify(audit[0])).not.toContain("confidential");

        // A repeat while the hold stands is refused again, still nothing deleted.
        const again = await purge(resource, id, "key-held-1");

        expect(again.status).toBe(409);
        expect(again.body.error?.code).toBe("LEGAL_HOLD_ACTIVE");
        expect(await rowExists(resource, id)).toBe(true);

        // The refusal was NOT stored for replay: once the hold is released the
        // very same Idempotency-Key purges the row.
        await releaseHold(holdId);

        const purged = await purge(resource, id, "key-held-1");

        expect(purged.status).toBe(200);
        expect(await rowExists(resource, id)).toBe(false);
      });

      test("an unheld resource still purges", async () => {
        if (!handlerReady) return;

        const id = await resource.seed();
        const purged = await purge(resource, id, "key-unheld-1");

        expect(purged.status).toBe(200);
        expect(await rowExists(resource, id)).toBe(false);
        expect(await refusalAudit(resource, id)).toHaveLength(0);
      });

      test("a hold scoped to an unrelated descriptor does not block the purge", async () => {
        if (!handlerReady) return;

        // The sync inbox descriptor has nothing to do with blog or media rows.
        await createHold("sync_storage.sync_inbox");

        const id = await resource.seed();
        const purged = await purge(resource, id, "key-other-scope");

        expect(purged.status).toBe(200);
        expect(await rowExists(resource, id)).toBe(false);
      });

      if (resource.scopedKey) {
        test("a hold scoped to its own descriptor refuses the purge", async () => {
          if (!handlerReady) return;

          const id = await resource.seed();

          await createHold(resource.scopedKey);

          const refused = await purge(resource, id, "key-scoped-1");

          expect(refused.status).toBe(409);
          expect(refused.body.error?.code).toBe("LEGAL_HOLD_ACTIVE");
          expect(await rowExists(resource, id)).toBe(true);
        });
      }

      test("a hold being committed concurrently is honored: the purge waits for it, then refuses", async () => {
        if (!handlerReady) return;

        const id = await resource.seed();

        let holdEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          holdEntered = resolve;
        });
        let commitHold!: () => void;
        const mayCommit = new Promise<void>((resolve) => {
          commitHold = resolve;
        });

        // Session 1: creates the hold (takes the EXCLUSIVE retention lock) and
        // stays open, uncommitted.
        const holdSession = withTenantOrThrow(
          getHandlerDatabaseClient(),
          TENANT,
          async (tx) => {
            const created = await createLegalHold(
              tx,
              TENANT,
              OPERATOR,
              holdInput(null)
            );

            holdEntered();
            await mayCommit;

            return created;
          }
        );

        await entered;

        // Session 2: the purge request. Without the guard it would not wait for
        // anything and would delete the row; with it the request blocks on the
        // shared retention lock.
        let purgeSettled = false;
        const purgeRequest = purge(resource, id, "key-concurrent-1").finally(
          () => {
            purgeSettled = true;
          }
        );

        await waitForShareLockWaiter();

        expect(purgeSettled).toBe(false);
        expect(await rowExists(resource, id)).toBe(true);

        commitHold();

        expect((await holdSession).ok).toBe(true);

        const refused = await purgeRequest;

        expect(refused.status).toBe(409);
        expect(refused.body.error?.code).toBe("LEGAL_HOLD_ACTIVE");
        expect(await rowExists(resource, id)).toBe(true);
      });
    });
  }
});

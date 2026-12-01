/**
 * Cross-tenant parent references resolve exactly like a missing id.
 *
 * Several tables reference a parent row through a single-column foreign key
 * (`child.parent_id -> parent(id)`), which the database checks for existence
 * but not for tenant ownership. The application therefore resolves every such
 * parent inside the caller's tenant BEFORE writing. This file pins that
 * behaviour for the priority paths: tenant A names an id that belongs to
 * tenant B, and the answer must be indistinguishable from naming an id that
 * does not exist at all (same status, code, message), with nothing written.
 *
 * ## Why the connection is a superuser
 *
 * The handler admin connection bypasses RLS, so the explicit
 * `tenant_id = ${tenantId}` predicate in each lookup is the ONLY thing that
 * keeps tenant B's row out of reach. Under a role subject to RLS the policy
 * would hide the row too and a deleted predicate would go unnoticed. The
 * mutation check recorded in the PR (delete the predicate, watch the matching
 * test turn red) relies on exactly this.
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
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { getRegisteredCommentableResources } from "../../src/modules/comments/presentation/commentable-resources";
import { resolvePublishedCommentableResource } from "../../src/modules/comments/application/commentable-resource-engine";
import { submitComment } from "../../src/modules/comments/application/comment-service";
import { getOrCreateThread } from "../../src/modules/comments/application/comment-thread-directory";
import { DEFAULT_COMMENT_SETTINGS } from "../../src/modules/comments/domain/comment-settings";
import { grantPermissionToRole } from "../../src/modules/identity-access/application/role-admin";
import { rollbackThemeVersion } from "../../src/modules/theming/application/theme-service";
import {
  startWorkflowInstance,
  WorkflowDefinitionNotActiveError
} from "../../src/modules/workflow-approval/application/workflow-instance";
import { POST as pagesPost } from "../../src/pages/api/v1/blog/pages/index";
import { POST as postsPost } from "../../src/pages/api/v1/blog/posts/index";
import { POST as termsPost } from "../../src/pages/api/v1/blog/terms/index";

const TENANT_A = "17a17a17-1a17-4a17-8a17-17a17a17a001";
const TENANT_B = "17a17a17-1a17-4a17-8a17-17a17a17b002";
const PROFILE_A = "17a17a17-0000-4a17-8a17-17a17a17a101";
const IDENTITY_A = "17a17a17-0000-4a17-8a17-17a17a17a102";
const EDITOR_A = "17a17a17-0000-4a17-8a17-17a17a17a103";
const PROFILE_B = "17a17a17-0000-4a17-8a17-17a17a17b101";
const IDENTITY_B = "17a17a17-0000-4a17-8a17-17a17a17b102";
const EDITOR_B = "17a17a17-0000-4a17-8a17-17a17a17b103";
const MISSING = "17a17a17-ffff-4a17-8a17-17a17a17ffff";

const settings = {
  ...DEFAULT_COMMENT_SETTINGS,
  minSubmitSeconds: 0,
  blockedTerms: []
};

let handlerReady = false;
let sessionToken = "";
let roleA = "";
let roleB = "";

async function seedTenant(
  id: string,
  code: string,
  profile: string,
  identity: string,
  tenantUser: string
): Promise<void> {
  const sql = getHandlerAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${id}, ${code}, ${code}, 'active')
  `;
  await sql`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${profile}, ${id}, 'person', ${code})
  `;
  await sql`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${identity}, ${id}, ${profile}, ${code + "@example.test"},
            'not-a-real-hash', 'active')
  `;
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${tenantUser}, ${id}, ${identity}, 'active')
  `;
}

async function seed(): Promise<void> {
  const sql = getHandlerAdminSql();

  await seedTenant(TENANT_A, "xt-a", PROFILE_A, IDENTITY_A, EDITOR_A);
  await seedTenant(TENANT_B, "xt-b", PROFILE_B, IDENTITY_B, EDITOR_B);

  sessionToken = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${TENANT_A}, ${IDENTITY_A}, ${hashSessionToken(sessionToken)},
            now() + interval '1 hour', 'aal1', now())
  `;

  const ra = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT_A}, 'xt-editor', 'Editor A') RETURNING id
  `) as { id: string }[];
  const rb = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT_B}, 'xt-editor', 'Editor B') RETURNING id
  `) as { id: string }[];

  roleA = ra[0]!.id;
  roleB = rb[0]!.id;

  // Every tenant-scoped permission: this file tests parent resolution, not
  // authorization, so the editor may reach every blog route used below.
  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT_A}, ${roleA}, id FROM awcms_permissions
    WHERE scope <> 'platform' AND module_key = 'blog_content'
  `;
  await withTenantOrThrow(getHandlerDatabaseClient(), TENANT_A, (tx) =>
    grantRolePolicy(tx, TENANT_A, {
      tenantUserId: EDITOR_A,
      roleId: roleA,
      grantedByTenantUserId: null,
      reason: "cross-tenant parent reference fixture"
    })
  );
}

function headers(): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-awcms-tenant-id": TENANT_A,
    authorization: `Bearer ${sessionToken}`
  };
}

type Answer = { status: number; body: unknown };

/** The part of a failure answer a caller can observe, minus per-request noise. */
function observable(r: { status: number; body: unknown }): Answer {
  const body = r.body as {
    error?: { code?: string; message?: string };
  } | null;

  return {
    status: r.status,
    body: { code: body?.error?.code, message: body?.error?.message }
  };
}

async function count(table: string, column: string, id: string) {
  const rows = (await getHandlerAdminSql().unsafe(
    `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND ${column} = $2`,
    [TENANT_A, id]
  )) as { n: number }[];

  return rows[0]!.n;
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip("cross-tenant parent references behave like missing ids", () => {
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

  async function post(
    handler: Parameters<typeof invoke>[0],
    path: string,
    body: Record<string, unknown>
  ): Promise<Answer> {
    const r = await invoke(handler, {
      method: "POST",
      path,
      headers: headers(),
      body
    });

    return observable(r);
  }

  test("blog terms: parentId owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();
    const other = (await sql`
      INSERT INTO awcms_blog_terms (tenant_id, taxonomy_type, name, slug)
      VALUES (${TENANT_B}, 'category', 'B parent', 'b-parent') RETURNING id
    `) as { id: string }[];

    const create = (parentId: string) =>
      post(termsPost, "/api/v1/blog/terms", {
        taxonomyType: "category",
        name: "Child",
        slug: "child",
        parentId
      });

    const foreign = await create(other[0]!.id);
    const missing = await create(MISSING);

    expect(missing.status).toBe(400);
    expect(foreign).toEqual(missing);
    expect(await count("awcms_blog_terms", "parent_id", other[0]!.id)).toBe(0);
  });

  test("blog pages: parentPageId owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();
    const other = (await sql`
      INSERT INTO awcms_blog_pages
        (tenant_id, author_tenant_user_id, title, slug, content_json, content_text, status, visibility, locale)
      VALUES (${TENANT_B}, ${EDITOR_B}, 'B page', 'b-page', '{}'::jsonb, 'x', 'draft', 'public', 'en')
      RETURNING id
    `) as { id: string }[];

    const create = (parentPageId: string) =>
      post(pagesPost, "/api/v1/blog/pages", {
        title: "Child page",
        slug: "child-page",
        bodyPortableText: [],
        parentPageId
      });

    const foreign = await create(other[0]!.id);
    const missing = await create(MISSING);

    expect(missing.status).toBe(400);
    expect(foreign).toEqual(missing);
    expect(
      await count("awcms_blog_pages", "parent_page_id", other[0]!.id)
    ).toBe(0);
  });

  test("blog posts: termIds and institutionIds owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();
    const term = (await sql`
      INSERT INTO awcms_blog_terms (tenant_id, taxonomy_type, name, slug)
      VALUES (${TENANT_B}, 'category', 'B term', 'b-term') RETURNING id
    `) as { id: string }[];
    const inst = (await sql`
      INSERT INTO awcms_blog_institutions (tenant_id, branch, name, slug)
      VALUES (${TENANT_B}, 'legislative', 'B institution', 'b-institution') RETURNING id
    `) as { id: string }[];

    for (const [field, id] of [
      ["termIds", term[0]!.id],
      ["institutionIds", inst[0]!.id]
    ] as const) {
      const create = (value: string) =>
        post(postsPost, "/api/v1/blog/posts", {
          title: "Post",
          slug: `post-${field.toLowerCase()}`,
          bodyPortableText: [],
          [field]: [value]
        });

      const foreign = await create(id);
      const missing = await create(MISSING);

      expect(missing.status).toBe(400);
      expect(foreign).toEqual(missing);
    }

    expect(await count("awcms_blog_post_terms", "term_id", term[0]!.id)).toBe(
      0
    );
    expect(
      await count("awcms_blog_post_institutions", "institution_id", inst[0]!.id)
    ).toBe(0);
  });

  test("comments: a parent comment or resource owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();

    const insertPost = async (tenantId: string, slug: string) => {
      const rows = (await sql`
        INSERT INTO awcms_blog_posts
          (tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
           status, visibility, locale, published_at)
        VALUES (${tenantId}, ${tenantId === TENANT_A ? EDITOR_A : EDITOR_B},
                ${slug}, ${slug}, '{}'::jsonb, 'body', 'published', 'public', 'en',
                now() - interval '1 day')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    };

    const postA = await insertPost(TENANT_A, "post-a");
    const postB = await insertPost(TENANT_B, "post-b");

    const resolve = (
      tx: Bun.SQL,
      tenantId: string,
      tenantCode: string,
      postId: string
    ) =>
      resolvePublishedCommentableResource(
        tx,
        tenantId,
        {
          resourceType: "blog_post",
          resourceId: postId,
          locale: "en",
          tenantCode
        },
        getRegisteredCommentableResources()
      );

    const submit = async (
      tenantId: string,
      tenantCode: string,
      postId: string,
      parentId: string | null
    ) =>
      sql.begin(async (tx) => {
        const resolved = await resolve(tx, tenantId, tenantCode, postId);
        if (!resolved) return null;
        const thread = await getOrCreateThread(
          tx,
          tenantId,
          resolved,
          settings
        );

        return submitComment(tx, tenantId, resolved, thread, settings, {
          body: `comment ${crypto.randomUUID()}`,
          parentId,
          authorKind: "anonymous",
          authorUserId: null,
          authorDisplayName: "Visitor",
          authorEmail: "visitor@example.com",
          honeypot: "",
          elapsedMs: 10000,
          ipHash: "iphash",
          userAgentHash: "uahash"
        });
      });

    // Tenant B's comment is the foreign parent.
    const bComment = await submit(TENANT_B, "xt-b", postB, null);
    expect(bComment).toMatchObject({ accepted: true });
    const foreignParent = (bComment as { commentId: string }).commentId;

    // Parent comment of another tenant == a parent that does not exist.
    const foreign = await submit(TENANT_A, "xt-a", postA, foreignParent);
    const missing = await submit(TENANT_A, "xt-a", postA, MISSING);

    expect(missing).toEqual({ accepted: false, reason: "depth_exceeded" });
    expect(foreign).toEqual(missing);
    expect(
      await count("awcms_comments_comments", "parent_id", foreignParent)
    ).toBe(0);

    // Thread / resource of another tenant == a resource that does not exist.
    const foreignResource = await submit(TENANT_A, "xt-a", postB, null);
    const missingResource = await submit(TENANT_A, "xt-a", MISSING, null);

    expect(missingResource).toBeNull();
    expect(foreignResource).toBeNull();
  });

  test("theming: rollback target owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();
    const other = (await sql`
      INSERT INTO awcms_theming_config_versions
        (tenant_id, theme_key, theme_version, status, version_number, config,
         config_hash, created_by, published_at, published_by)
      VALUES (${TENANT_B}, 'default', '1.0.0', 'published', 1, '{}'::jsonb,
              'hash-b', ${EDITOR_B}, now(), ${EDITOR_B})
      RETURNING id
    `) as { id: string }[];

    const rollback = (target: string) =>
      sql.begin((tx) =>
        rollbackThemeVersion(tx, TENANT_A, EDITOR_A, target, async () => {})
      );

    const foreign = await rollback(other[0]!.id);
    const missing = await rollback(MISSING);

    expect(missing).toMatchObject({ ok: false, code: "INVALID_TARGET" });
    expect(foreign).toEqual(missing);

    const pointers = (await sql`
      SELECT count(*)::int AS n FROM awcms_theming_tenant_state
      WHERE tenant_id = ${TENANT_A} AND active_version_id IS NOT NULL
    `) as { n: number }[];

    expect(pointers[0]!.n).toBe(0);
  });

  test("workflow: a definition owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();
    const graph = {
      startNodeId: "approval",
      nodes: [
        {
          id: "approval",
          type: "approval",
          name: "Approval",
          assigneeTenantUserIds: [EDITOR_B],
          quorumRule: "any",
          onApprove: "end_ok",
          onReject: "end_no"
        },
        { id: "end_ok", type: "end", outcome: "approved" },
        { id: "end_no", type: "end", outcome: "rejected" }
      ]
    };

    await sql`
      INSERT INTO awcms_workflow_definitions
        (tenant_id, workflow_key, name, version, lifecycle_status, graph, facts_schema)
      VALUES (${TENANT_B}, 'wf.b-only', 'B only', 1, 'active', ${graph}::jsonb, '[]'::jsonb)
    `;

    const start = async (workflowKey: string) => {
      try {
        await sql.begin((tx) =>
          startWorkflowInstance(tx, {
            tenantId: TENANT_A,
            workflowKey,
            resourceType: "document",
            resourceId: crypto.randomUUID(),
            requestedByTenantUserId: EDITOR_A
          })
        );

        return "started";
      } catch (error) {
        expect(error).toBeInstanceOf(WorkflowDefinitionNotActiveError);

        return (error as Error).message.replace(workflowKey, "<key>");
      }
    };

    const foreign = await start("wf.b-only");
    const missing = await start("wf.does-not-exist");

    expect(missing).not.toBe("started");
    expect(foreign).toBe(missing);
    expect(await count("awcms_workflow_instances", "tenant_id", TENANT_A)).toBe(
      0
    );
  });

  test("identity: granting a permission through a role owned by another tenant", async () => {
    if (!handlerReady) return;
    const sql = getHandlerAdminSql();
    const permission = (await sql`
      SELECT id FROM awcms_permissions
      WHERE scope <> 'platform' AND module_key = 'blog_content' LIMIT 1
    `) as { id: string }[];

    const grant = (role: string) =>
      sql.begin((tx) =>
        grantPermissionToRole(tx, TENANT_A, EDITOR_A, role, permission[0]!.id)
      );

    const foreign = await grant(roleB);
    const missing = await grant(MISSING);

    expect(missing).toEqual({ outcome: "role_not_found" });
    expect(foreign).toEqual(missing);
    expect(await count("awcms_role_permissions", "role_id", roleB)).toBe(0);
  });
});

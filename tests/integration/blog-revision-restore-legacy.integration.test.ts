/**
 * Restoring a revision written before ADR-0100 (Issue #2219), through the real
 * route handler. Such a revision has an empty canonical body and its text in
 * `content_json.blocks`, which the route converts. The result used to be stored
 * without a check: a body no save accepts, an empty article, or a 500.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as restoreRevision } from "../../src/pages/api/v1/blog/posts/[id]/revisions/[revisionId]/restore";

const TENANT = "22190000-1311-4311-8311-131131131131";
const PROFILE = "22190000-0000-4311-8311-131131131101";
const IDENTITY = "22190000-0000-4311-8311-131131131102";
const EDITOR = "22190000-0000-4311-8311-131131131103";
const POST_ID = "22190000-0000-4311-8311-131131131901";
const REVISION_ID = "22190000-0000-4311-8311-131131131801";

const CURRENT_BODY = [
  {
    _type: "block",
    _key: "k1",
    style: "normal",
    markDefs: [],
    children: [{ _type: "span", _key: "s1", text: "Current text", marks: [] }]
  }
];

let handlerReady = false;
let sessionToken = "";
let keySeq = 0;

async function seed(): Promise<void> {
  const sql = getHandlerAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'blog-rev-restore', 'Blog Revision Restore', 'active')
  `;
  await sql`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${PROFILE}, ${TENANT}, 'person', 'Editor')
  `;
  await sql`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${IDENTITY}, ${TENANT}, ${PROFILE}, 'editor-restore@example.test',
            'not-a-real-hash', 'active')
  `;
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${EDITOR}, ${TENANT}, ${IDENTITY}, 'active')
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
    VALUES (${TENANT}, 'blog-publisher', 'Blog Publisher') RETURNING id
  `) as { id: string }[];

  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${role[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'blog_content' AND activity_code = 'revisions'
      AND action = 'restore'
  `;

  await withTenantOrThrow(getHandlerDatabaseClient(), TENANT, (tx) =>
    grantRolePolicy(tx, TENANT, {
      tenantUserId: EDITOR,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "blog restore fixture"
    })
  );

  await sql`
    INSERT INTO awcms_blog_posts
      (id, tenant_id, author_tenant_user_id, title, slug, content_json,
       content_text, body_portable_text, status, visibility, locale)
    VALUES
      (${POST_ID}, ${TENANT}, ${EDITOR}, 'Current title', 'a-post',
       '{}'::jsonb, 'Current text', ${CURRENT_BODY}::jsonb, 'published',
       'public', 'id')
  `;
}

/** A revision as it was stored before the cutover: blocks, no canonical body. */
async function addLegacyRevision(blocks: unknown[]): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_blog_revisions
      (id, tenant_id, resource_type, resource_id, revision_number, title,
       content_json, content_text, body_portable_text, status,
       created_by_tenant_user_id)
    VALUES
      (${REVISION_ID}, ${TENANT}, 'post', ${POST_ID}, 1, 'Old title',
       ${{ blocks }}, 'Old text', '[]'::jsonb, 'published', ${EDITOR})
  `;
}

type RestoreBody = {
  error: { code: string; details: { field: string }[] };
  data: { title: string; bodyPortableText: unknown };
};

function restore() {
  return invoke<RestoreBody>(restoreRevision, {
    method: "POST",
    path: `/api/v1/blog/posts/${POST_ID}/revisions/${REVISION_ID}/restore`,
    params: { id: POST_ID, revisionId: REVISION_ID },
    headers: {
      "x-awcms-tenant-id": TENANT,
      authorization: `Bearer ${sessionToken}`,
      "idempotency-key": `restore-${(keySeq += 1)}`
    }
  });
}

/** Everything a refused restore must leave as it was. */
async function state(): Promise<unknown> {
  const sql = getHandlerAdminSql();

  return {
    post: await sql`SELECT * FROM awcms_blog_posts WHERE id = ${POST_ID}`,
    revisions: await sql`
      SELECT * FROM awcms_blog_revisions
      WHERE tenant_id = ${TENANT} ORDER BY revision_number
    `
  };
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip("restoring a legacy revision (#2219)", () => {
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

  for (const [name, blocks, field] of [
    [
      "a body no save would accept (level 7 heading)",
      [{ type: "heading", level: 7, text: "Too deep" }],
      "body_portable_text"
    ],
    [
      "only blocks of an unknown type, which would empty the article",
      [{ type: "ordered_list", items: ["one"] }],
      "content_json.blocks[0].type"
    ],
    [
      "a broken block the converter throws on (list without items)",
      [{ type: "list" }],
      "content_json.blocks"
    ],
    ["a block that is not an object", [null], "content_json.blocks[0].type"]
  ] as const) {
    test(`is refused with 422 and changes nothing: ${name}`, async () => {
      if (!handlerReady) return;

      await addLegacyRevision([...blocks]);
      const before = await state();

      const res = await restore();

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("REVISION_BODY_NOT_RESTORABLE");
      expect(res.body.error.details[0]!.field.startsWith(field)).toBe(true);
      expect(await state()).toEqual(before);
    });
  }

  test("a valid legacy revision is restored with its text", async () => {
    if (!handlerReady) return;

    await addLegacyRevision([{ type: "paragraph", text: "Old text" }]);

    const res = await restore();

    expect(res.status).toBe(200);
    expect(res.body.data.title).toBe("Old title");
    expect(JSON.stringify(res.body.data.bodyPortableText)).toContain(
      "Old text"
    );
  });

  test("a legacy revision that had no blocks is still restored", async () => {
    if (!handlerReady) return;

    await addLegacyRevision([]);

    const res = await restore();

    expect(res.status).toBe(200);
  });
});

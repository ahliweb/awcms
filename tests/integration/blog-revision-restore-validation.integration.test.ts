/**
 * Revision restore re-validates the restored body (ADR-0100), through the real
 * route handler: duplicate `_key`s in an old revision are repaired (200, unique
 * keys stored); an invisible character is refused (422) and the post does not
 * change.
 *
 * MUTATION PROOFS: writing `rawRestoredBody` instead of the repaired body makes
 * the first test RED; removing the validation makes the second RED.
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
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as restore } from "../../src/pages/api/v1/blog/posts/[id]/revisions/[revisionId]/restore";

const TENANT = "13213213-1321-4321-8321-132132132132";
const PROFILE = "13213213-0000-4321-8321-132132132101";
const IDENTITY = "13213213-0000-4321-8321-132132132102";
const EDITOR = "13213213-0000-4321-8321-132132132103";
const POST_ID = "13213213-0000-4321-8321-132132132901";
const REV_DUP = "13213213-0000-4321-8321-132132132911";
const REV_ZWSP = "13213213-0000-4321-8321-132132132912";

const span = (key: string, text: string) => ({
  _type: "span",
  _key: key,
  text,
  marks: []
});
const block = (key: string, text: string) => ({
  _type: "block",
  _key: key,
  style: "normal",
  markDefs: [],
  children: [span(`${key}s`, text)]
});

const CURRENT = [block("c0", "Current")];
const DUP_BODY = [block("b1", "One"), block("b1", "Two")];
const ZWSP_BODY = [block("b1", "Bad\u200Btext")];

let handlerReady = false;
let sessionToken = "";
let keySeq = 0;

async function seed(): Promise<void> {
  const sql = getHandlerAdminSql();

  await sql`INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'blog-rev-restore', 'Blog Revision Restore', 'active')`;
  await sql`INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${PROFILE}, ${TENANT}, 'person', 'Editor')`;
  await sql`INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${IDENTITY}, ${TENANT}, ${PROFILE}, 'editor-restore@example.test',
            'not-a-real-hash', 'active')`;
  await sql`INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${EDITOR}, ${TENANT}, ${IDENTITY}, 'active')`;

  sessionToken = generateSessionToken();

  await sql`INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${TENANT}, ${IDENTITY}, ${hashSessionToken(sessionToken)},
            now() + interval '1 hour', 'aal1', now())`;

  const role =
    (await sql`INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, 'blog-restorer', 'Blog Restorer') RETURNING id`) as {
      id: string;
    }[];

  await sql`INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${role[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'blog_content' AND activity_code = 'revisions'
      AND action = 'restore'`;

  await withTenantOrThrow(getHandlerDatabaseClient(), TENANT, (tx) =>
    grantRolePolicy(tx, TENANT, {
      tenantUserId: EDITOR,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "blog revision restore fixture"
    })
  );

  await sql`INSERT INTO awcms_blog_posts
      (id, tenant_id, author_tenant_user_id, title, slug, content_json,
       content_text, body_portable_text, status, visibility, locale)
    VALUES (${POST_ID}, ${TENANT}, ${EDITOR}, 'A post', 'a-post', '{}'::jsonb,
       'Current', ${CURRENT}::jsonb, 'draft', 'public', 'id')`;

  for (const [id, n, body] of [
    [REV_DUP, 1, DUP_BODY],
    [REV_ZWSP, 2, ZWSP_BODY]
  ] as const) {
    await sql`INSERT INTO awcms_blog_revisions
        (id, tenant_id, resource_type, resource_id, revision_number, title,
         content_json, content_text, body_portable_text, status,
         created_by_tenant_user_id)
      VALUES (${id}, ${TENANT}, 'post', ${POST_ID}, ${n}, 'Old title',
         '{}'::jsonb, 'old', ${body}::jsonb, 'draft', ${EDITOR})`;
  }
}

function headers(): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-awcms-tenant-id": TENANT,
    authorization: `Bearer ${sessionToken}`,
    "idempotency-key": `restore-${(keySeq += 1)}`
  };
}

async function storedBody(): Promise<{ _key: string }[]> {
  const rows = (await getHandlerAdminSql()`
    SELECT body_portable_text FROM awcms_blog_posts
    WHERE tenant_id = ${TENANT} AND id = ${POST_ID}
  `) as { body_portable_text: { _key: string }[] }[];
  return rows[0]!.body_portable_text;
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip("blog revision restore re-validates the body", () => {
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

  test("a revision with duplicate keys restores with unique keys", async () => {
    if (!handlerReady) return;

    const res = await invoke(restore, {
      method: "POST",
      path: `/api/v1/blog/posts/${POST_ID}/revisions/${REV_DUP}/restore`,
      params: { id: POST_ID, revisionId: REV_DUP },
      headers: headers()
    });

    expect(res.status).toBe(200);
    const keys = (await storedBody()).map((n) => n._key);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  test("a revision with an invisible character is refused and the post is unchanged", async () => {
    if (!handlerReady) return;

    const res = await invoke(restore, {
      method: "POST",
      path: `/api/v1/blog/posts/${POST_ID}/revisions/${REV_ZWSP}/restore`,
      params: { id: POST_ID, revisionId: REV_ZWSP },
      headers: headers()
    });

    expect(res.status).toBe(422);
    expect(await storedBody()).toEqual(CURRENT);
  });
});

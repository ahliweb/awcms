/**
 * The two public comment forms: what the field `website` does to a submission,
 * and that the answer is the same in every case (Issue #2396).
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
import type { APIRoute } from "astro";

import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as reply } from "../../src/pages/api/v1/comments/[id]/replies";
import { POST as submit } from "../../src/pages/api/v1/comments/index";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const TENANT = crypto.randomUUID();
const POST_ID = crypto.randomUUID();

const suite = integrationEnabled ? describe : describe.skip;

suite("the public comment forms", () => {
  const tenantBefore = process.env.PUBLIC_DEFAULT_TENANT_ID;
  let parentId = "";

  const send = (form: string, fields: object) =>
    invoke<{ data: object }>((form === "reply" ? reply : submit) as APIRoute, {
      method: "POST",
      path:
        form === "reply"
          ? `/api/v1/comments/${parentId}/replies`
          : "/api/v1/comments",
      params: form === "reply" ? { id: parentId } : {},
      headers: {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID()
      },
      body: {
        resourceType: "blog_post",
        resourceId: POST_ID,
        locale: "en",
        // Two with the same text would be duplicates.
        body: `A question ${crypto.randomUUID()}`,
        ...fields
      },
      locals: { correlationId: crypto.randomUUID() }
    });

  const stored = async () => {
    const rows = (await getHandlerAdminSql()`
      SELECT id FROM awcms_comments_comments WHERE tenant_id = ${TENANT}
      ORDER BY created_at
    `) as { id: string }[];
    return rows.map(({ id }) => id);
  };

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    process.env.PUBLIC_DEFAULT_TENANT_ID = TENANT;

    const admin = getHandlerAdminSql();
    await admin`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${TENANT}, 'comment-form', 'Comment Form', 'Comment Form', 'active', 'en', 'light')
    `;
    await admin`
      INSERT INTO awcms_comments_settings (tenant_id, min_submit_seconds)
      VALUES (${TENANT}, 0)
    `;
    await admin`
      INSERT INTO awcms_blog_posts
        (id, tenant_id, author_tenant_user_id, title, slug, content_json,
         content_text, status, visibility, locale, published_at)
      VALUES (${POST_ID}, ${TENANT}, ${crypto.randomUUID()}, 'A post', 'a-post',
              '{}'::jsonb, 'text', 'published', 'public', 'en', now())
    `;
    await send("comment", {});
    parentId = (await stored())[0]!;
  });

  beforeEach(() => resetRateLimitForTests());

  afterAll(async () => {
    if (tenantBefore === undefined) delete process.env.PUBLIC_DEFAULT_TENANT_ID;
    else process.env.PUBLIC_DEFAULT_TENANT_ID = tenantBefore;
    await teardownHandlerDatabase();
  });

  describe.each(["comment", "reply"])("a %s", (form) => {
    test.each([undefined, null, "", "  "])(
      "is kept when website is %j",
      async (website) => {
        const before = await stored();
        const { status } = await send(form, { website });

        expect(status).toBe(200);
        expect(await stored()).toHaveLength(before.length + 1);
      }
    );

    test.each(
      ["https://example.com", 7, true, false, ["x"], [], {}].map((one) => [one])
    )(
      "is not kept when website is %j, and the answer does not tell",
      async (website) => {
        const kept = await send(form, {});
        const before = await stored();
        const answer = await send(form, { website });

        expect(answer.status).toBe(200);
        expect(answer.body).toEqual(kept.body);
        expect(await stored()).toEqual(before);
      }
    );
  });
});

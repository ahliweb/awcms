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
import { POST as report } from "../../src/pages/api/v1/comments/[id]/report";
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

    test.each<[string, unknown]>([
      ["body", 7],
      ["body", null],
      ["authorDisplayName", 7],
      ["authorEmail", ["reader@example.com"]],
      ["timingToken", 7]
    ])("is refused with %s %j, by name", async (field, value) => {
      const before = await stored();
      const answer = await send(form, { [field]: value });

      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).toContain(
        `${field} must be a string`
      );
      expect(await stored()).toEqual(before);
    });

    test("is kept when the fields that may be null are null", async () => {
      const before = await stored();
      const { status } = await send(form, {
        parentId: null,
        authorDisplayName: null,
        authorEmail: null,
        timingToken: null
      });

      expect(status).toBe(200);
      expect(await stored()).toHaveLength(before.length + 1);
    });
  });

  test.each<[string, unknown, string]>([
    ["resourceType", 7, "resourceType must be a string."],
    ["resourceType", null, "resourceType must be a string."],
    ["locale", 7, "locale must be a string."],
    ["locale", null, "locale must be a string."],
    ["parentId", 7, "parentId must be a string or null."],
    ["subscribeToReplies", "true", "subscribeToReplies must be a boolean."],
    ["subscribeToReplies", null, "subscribeToReplies must be a boolean."]
  ])("a comment is refused with %s %j", async (field, value, message) => {
    const before = await stored();
    const answer = await send("comment", { [field]: value });

    expect(answer.status).toBe(400);
    expect(JSON.stringify(answer.body)).toContain(message);
    expect(await stored()).toEqual(before);
  });

  describe("a report", () => {
    const flag = (body: object) =>
      invoke(report as APIRoute, {
        method: "POST",
        path: `/api/v1/comments/${parentId}/report`,
        params: { id: parentId },
        headers: { "content-type": "application/json" },
        body,
        locals: { correlationId: crypto.randomUUID() }
      });
    const reports = async () =>
      (await getHandlerAdminSql()`
        SELECT reason_code AS reason, detail FROM awcms_comments_reports
        WHERE tenant_id = ${TENANT} ORDER BY created_at
      `) as { reason: string; detail: string | null }[];

    test.each<[object, string]>([
      [{ reason: "rude" }, "reason must be one of"],
      [{ reason: 7 }, "reason must be one of"],
      [{ reason: null }, "reason must be one of"],
      [{ reason: "spam", detail: 7 }, "detail must be a string or null."]
    ])("is refused with %j", async (body, message) => {
      const answer = await flag(body);

      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).toContain(message);
      expect(await reports()).toEqual([]);
    });

    test("is kept with a known reason and without a detail", async () => {
      expect((await flag({ reason: "abuse", detail: null })).status).toBe(200);
      expect(await reports()).toEqual([{ reason: "abuse", detail: null }]);
    });
  });
});

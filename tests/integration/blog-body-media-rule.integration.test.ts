/**
 * A tenant with managed media may only show verified images in an article. The
 * media rule covers every body format: the canonical body (`bodyPortableText`)
 * and the blocks of `contentJson`, when an article is saved, published,
 * published by the schedule, or restored from a revision. What was stored
 * before the tenant turned managed media on stays readable.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIContext, APIRoute } from "astro";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { publishDueScheduledPosts } from "../../src/modules/blog-content/application/blog-scheduled-publish";
import { mediaLibraryPortAdapter } from "../../src/modules/media-library/application/media-library-port-adapter";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { PATCH as changePage } from "../../src/pages/api/v1/blog/pages/[id]";
import { POST as publishPage } from "../../src/pages/api/v1/blog/pages/[id]/publish";
import { GET as pageChecklist } from "../../src/pages/api/v1/blog/pages/[id]/quality-checklist";
import { POST as createPage } from "../../src/pages/api/v1/blog/pages/index";
import { PATCH as changePost } from "../../src/pages/api/v1/blog/posts/[id]";
import { POST as publishPost } from "../../src/pages/api/v1/blog/posts/[id]/publish";
import { GET as postChecklist } from "../../src/pages/api/v1/blog/posts/[id]/quality-checklist";
import { POST as restorePost } from "../../src/pages/api/v1/blog/posts/[id]/revisions/[revisionId]/restore";
import { POST as schedulePost } from "../../src/pages/api/v1/blog/posts/[id]/schedule";
import { POST as createPost } from "../../src/pages/api/v1/blog/posts/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { GET as readPage } from "../../src/pages/blog/[tenantCode]/pages/[slug]";
import { GET as readPost } from "../../src/pages/blog/[tenantCode]/[slug]";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const TENANT_CODE = "one-media-rule-co";
const VERIFIED = crypto.randomUUID();
const NOT_VERIFIED = crypto.randomUUID();
const PHOTO_URL = "https://photos.example.com/harbour.jpg";

const MANAGED_MEDIA: Record<string, string> = {
  NEWS_MEDIA_R2_ENABLED: "true",
  NEWS_MEDIA_R2_ACCOUNT_ID: "acct",
  NEWS_MEDIA_R2_ACCESS_KEY_ID: "news-key",
  NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "news-secret",
  NEWS_MEDIA_R2_BUCKET: "news-media-bucket",
  NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test"
};
const priorEnv: Record<string, string | undefined> = {};

const KINDS = {
  page: {
    path: "/api/v1/blog/pages",
    table: "awcms_blog_pages",
    create: createPage,
    change: changePage,
    publish: publishPage,
    checklist: pageChecklist,
    read: readPage
  },
  post: {
    path: "/api/v1/blog/posts",
    table: "awcms_blog_posts",
    create: createPost,
    change: changePost,
    publish: publishPost,
    checklist: postChecklist,
    read: readPost
  }
};
type Kind = keyof typeof KINDS;
const BOTH: Kind[] = ["post", "page"];

const text = {
  _type: "block",
  _key: "a",
  style: "normal",
  markDefs: [],
  children: [{ _type: "span", _key: "b", text: "The harbour.", marks: [] }]
};
const gallery = (item: object) => [
  text,
  { _type: "gallery", _key: "g", items: [item] }
];
const image = (fields: object) => gallery({ mediaType: "image", ...fields });
const video = (thumbnailMediaObjectId: string) => [
  text,
  {
    _type: "videoNews",
    _key: "v",
    provider: "youtube",
    videoId: "dQw4w9WgXcQ",
    title: "The harbour",
    thumbnailMediaObjectId
  }
];

type Answer = {
  data: { id: string; qualityChecklist: { passed: boolean } };
  error: {
    code: string;
    details: {
      field: string;
      message: string;
      reason?: string;
      blockIndex?: number;
      itemIndex?: number;
    }[];
  };
};

const suite = integrationEnabled ? describe : describe.skip;

suite("the media rule covers every body format", () => {
  let owner: Record<string, string>;
  let tenantId = "";

  const send = (
    handler: APIRoute,
    method: "GET" | "PATCH" | "POST",
    path: string,
    body?: object,
    params: Record<string, string> = {}
  ) =>
    invoke<Answer>(handler, {
      method,
      path,
      params,
      headers: { ...owner, "idempotency-key": crypto.randomUUID() },
      body,
      locals: { correlationId: crypto.randomUUID() }
    });
  const create = (kind: Kind, bodyPortableText: unknown, fields = {}) =>
    send(KINDS[kind].create, "POST", KINDS[kind].path, {
      title: "The harbour",
      slug: `harbour-${crypto.randomUUID()}`,
      bodyPortableText,
      ...fields
    });
  const on = (kind: Kind, id: string) => `${KINDS[kind].path}/${id}`;
  const change = (kind: Kind, id: string, fields: object) =>
    send(KINDS[kind].change, "PATCH", on(kind, id), fields, { id });
  const publish = (kind: Kind, id: string) =>
    send(KINDS[kind].publish, "POST", `${on(kind, id)}/publish`, {}, { id });

  /** Sets managed media for the tenant directly. The API has no way back. */
  const managedMedia = async (active: boolean) => {
    const sql = getHandlerAdminSql();

    await sql`DELETE FROM awcms_media_library_tenant_state WHERE tenant_id = ${tenantId}`;
    if (active) {
      await sql`
        INSERT INTO awcms_media_library_tenant_state
          (tenant_id, managed_media_enforced_at)
        VALUES (${tenantId}, now())
      `;
    }
  };

  /** A draft with a photo by address, from before managed media. */
  const earlier = async (kind: Kind) => {
    await managedMedia(false);
    const created = await create(kind, image({ url: PHOTO_URL }));
    await managedMedia(true);

    expect(created.status).toBe(200);
    return created.body.data.id;
  };

  const row = async (kind: Kind, id: string) =>
    (
      (await getHandlerAdminSql().unsafe(
        `SELECT to_jsonb(t) AS row FROM ${KINDS[kind].table} t WHERE id = $1`,
        [id]
      )) as { row: Record<string, unknown> }[]
    )[0]!.row;
  const count = async (kind: Kind) =>
    (
      (await getHandlerAdminSql().unsafe(
        `SELECT count(*)::int AS n FROM ${KINDS[kind].table}`
      )) as { n: number }[]
    )[0]!.n;

  const fields = (answer: { body: Answer }) =>
    answer.body.error?.details?.map((one) => one.field);
  const expectRefused = (
    answer: { status: number; body: Answer },
    ...named: string[]
  ) => {
    expect(answer.status).toBe(422);
    expect(answer.body.error.code).toBe("NEWS_MEDIA_REFERENCE_INVALID");
    expect(fields(answer)).toEqual(
      named.length > 0 ? named : ["bodyPortableText"]
    );
  };
  const expectBlocked = (answer: { status: number; body: Answer }) => {
    expect(answer.status).toBe(422);
    expect(answer.body.error.code).toBe("CONTENT_QUALITY_CHECKLIST_BLOCKED");
    expect(fields(answer)).toEqual(["no_external_image_url"]);
    expect(answer.body.error.details[0]!.message).toStartWith(
      "1 gallery image item(s)"
    );
  };

  beforeAll(async () => {
    for (const [name, value] of Object.entries(MANAGED_MEDIA)) {
      priorEnv[name] = process.env[name];
      process.env[name] = value;
    }

    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const loginIdentifier = "media-rule-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "One Media Rule Co",
          tenantCode: TENANT_CODE,
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: loginIdentifier,
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );
    tenantId = setup.body.data.tenantId;
    const tenant = {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    };
    const login = await invoke<{ data: { token: string } }>(authLogin, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: tenant,
      body: { loginIdentifier, password: OWNER_PASSWORD },
      cookies: createCookieJar()
    });
    owner = { ...tenant, authorization: `Bearer ${login.body.data.token}` };

    for (const [id, status] of [
      [VERIFIED, "verified"],
      [NOT_VERIFIED, "pending_upload"]
    ] as const) {
      const objectKey = `news-media/${tenantId}/2026/07/${id}.jpg`;
      await getHandlerAdminSql()`
        INSERT INTO awcms_news_media_objects
          (id, tenant_id, bucket_name, object_key, public_url, mime_type,
           status, alt_text, created_by_tenant_user_id)
        VALUES (${id}, ${tenantId}, 'test-bucket', ${objectKey},
                ${`https://media.example.test/${objectKey}`}, 'image/jpeg',
                ${status}, 'The harbour', ${crypto.randomUUID()})
      `;
    }

    await managedMedia(true);
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await teardownHandlerDatabase();
  });

  const refused: [string, unknown][] = [
    ["an image by address", image({ url: PHOTO_URL })],
    ["an image by a local path", image({ url: "/uploads/harbour.jpg" })],
    ["an image that is not verified", image({ mediaObjectId: NOT_VERIFIED })],
    [
      "an image that is not known",
      image({ mediaObjectId: crypto.randomUUID() })
    ],
    ["an image id that is not a UUID", image({ mediaObjectId: "harbour" })],
    ["a video thumbnail that is not verified", video(NOT_VERIFIED)],
    ["a video thumbnail that is not a UUID", video("harbour")]
  ];
  const everyRefusal = BOTH.flatMap((kind) =>
    refused.map(([name, body]) => [kind, name, body] as const)
  );

  test.each(everyRefusal)(
    "a new %s is not saved with %s in its body",
    async (kind, _name, body) => {
      const before = await count(kind);

      expectRefused(await create(kind, body));
      expect(await count(kind)).toBe(before);
    }
  );

  test.each(everyRefusal)(
    "a stored %s is not changed to %s in its body",
    async (kind, _name, body) => {
      const { id } = (await create(kind, [text])).body.data;
      const before = await row(kind, id);

      expectRefused(await change(kind, id, { bodyPortableText: body }));
      expect(await row(kind, id)).toEqual(before);
    }
  );

  test.each(BOTH)(
    "a gallery item of a %s that is not a video counts as an image",
    async (kind) => {
      const { id } = (await create(kind, [text])).body.data;

      for (const item of [
        { mediaType: "photo", url: PHOTO_URL },
        { url: PHOTO_URL }
      ]) {
        expectRefused(
          await change(kind, id, {
            contentJson: { blocks: [{ type: "gallery", items: [item] }] }
          }),
          "contentJson"
        );
      }
    }
  );

  test.each(BOTH)(
    "a %s is saved, changed and published with verified media in its body",
    async (kind) => {
      const media = [
        ...image({ mediaObjectId: VERIFIED, url: null }),
        ...video(VERIFIED).slice(1)
      ];
      const created = await create(kind, media);
      const { id } = created.body.data;

      expect(created.status).toBe(200);
      expect((await change(kind, id, { bodyPortableText: media })).status).toBe(
        200
      );
      expect((await publish(kind, id)).status).toBe(200);
    }
  );

  test.each(BOTH)(
    "a %s keeps a video by address: the media library holds images only",
    async (kind) => {
      const created = await create(
        kind,
        gallery({ mediaType: "video", url: "https://v.example.com/a.mp4" })
      );

      expect(created.status).toBe(200);
    }
  );

  test.each(BOTH)(
    "a refused save of a %s says which block and why, and works without that block",
    async (kind) => {
      const id = await earlier(kind);
      const rewritten = {
        ...text,
        children: [{ ...text.children[0]!, text: "The harbour at dawn." }]
      };

      const refusedSave = await change(kind, id, {
        bodyPortableText: [rewritten, image({ url: PHOTO_URL })[1]]
      });
      expectRefused(refusedSave);
      expect(refusedSave.body.error.details[0]).toMatchObject({
        reason: "raw_url_not_allowed",
        blockIndex: 1,
        itemIndex: 0
      });

      const saved = await change(kind, id, { bodyPortableText: [rewritten] });
      expect(saved.status).toBe(200);
      expect((await row(kind, id)).body_portable_text).toEqual([rewritten]);
    }
  );

  test("both formats of one request are named when both break the rule", async () => {
    const item = { mediaType: "image", url: PHOTO_URL };
    const answer = await create("post", image({ url: PHOTO_URL }), {
      contentJson: { blocks: [{ type: "gallery", items: [item] }] }
    });

    expect(answer.status).toBe(422);
    expect(fields(answer)?.sort()).toEqual(["bodyPortableText", "contentJson"]);
  });

  test("a tenant without managed media saves and publishes an image by address as before", async () => {
    await managedMedia(false);
    const created = await create("post", image({ url: PHOTO_URL }));
    const published = await publish("post", created.body.data.id);
    await managedMedia(true);

    expect(created.status).toBe(200);
    expect(published.status).toBe(200);
  });

  test.each(BOTH)("an earlier %s is not published as it is", async (kind) => {
    const id = await earlier(kind);

    expectBlocked(await publish(kind, id));
    expect(await row(kind, id)).toMatchObject({ status: "draft" });
  });

  test.each(BOTH)(
    "the check before publishing reads the body of a %s and its contentJson",
    async (kind) => {
      const id = await earlier(kind);
      const saved = await change(kind, id, { contentJson: { note: "summer" } });
      expect(saved.status).toBe(200);

      expectBlocked(await publish(kind, id));
      const checklist = await send(
        KINDS[kind].checklist,
        "GET",
        `${on(kind, id)}/quality-checklist`,
        undefined,
        { id }
      );
      expect(checklist.body.data.qualityChecklist.passed).toBe(false);
    }
  );

  test("the schedule reads the body too", async () => {
    const id = await earlier("post");
    await change("post", id, { contentJson: { note: "summer" } });

    expectBlocked(
      await send(
        schedulePost,
        "POST",
        `${on("post", id)}/schedule`,
        { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() },
        { id }
      )
    );
    expect(await row("post", id)).toMatchObject({ status: "draft" });
  });

  test("the scheduled publish reads the body too", async () => {
    const id = await earlier("post");
    await change("post", id, { contentJson: { note: "summer" } });

    // Scheduled before managed media was turned on.
    await getHandlerAdminSql()`
      UPDATE awcms_blog_posts
      SET status = 'scheduled', scheduled_at = now() - interval '1 minute'
      WHERE id = ${id}
    `;
    const swept = await publishDueScheduledPosts(
      getHandlerDatabaseClient(),
      tenantId,
      mediaLibraryPortAdapter
    );

    expect(swept).toMatchObject({ publishedCount: 0, blockedPostIds: [id] });
    expect(await row("post", id)).toMatchObject({ status: "scheduled" });
  });

  test.each<[string, unknown[], object]>([
    ["an image by address in its body", image({ url: PHOTO_URL }), {}],
    ["a thumbnail that is not verified in its body", video(NOT_VERIFIED), {}],
    [
      "an image by address in the blocks its empty body is made from",
      [],
      {
        blocks: [
          { type: "paragraph", text: "The harbour." },
          { type: "gallery", items: [{ mediaType: "image", url: PHOTO_URL }] }
        ]
      }
    ]
  ])("a revision with %s is not restored", async (_name, body, envelope) => {
    const { id } = (await create("post", [text])).body.data;
    const before = await row("post", id);
    const revisionId = crypto.randomUUID();

    await getHandlerAdminSql()`
      INSERT INTO awcms_blog_revisions
        (id, tenant_id, resource_type, resource_id, revision_number, title,
         content_json, content_text, body_portable_text, status,
         created_by_tenant_user_id)
      VALUES (${revisionId}, ${tenantId}, 'post', ${id}, 900, 'Earlier',
              ${{ note: "summer", ...envelope }}, 'The harbour.',
              ${body}::jsonb, 'draft',
              ${before.author_tenant_user_id as string})
    `;

    expectRefused(
      await send(
        restorePost,
        "POST",
        `${on("post", id)}/revisions/${revisionId}/restore`,
        {},
        { id, revisionId }
      ),
      "bodyPortableText",
      ...("blocks" in envelope ? ["contentJson"] : [])
    );
    expect(await row("post", id)).toEqual(before);
  });

  test.each(BOTH)(
    "an earlier published %s stays readable, and its other fields can change",
    async (kind) => {
      await managedMedia(false);
      const { id } = (await create(kind, image({ url: PHOTO_URL }))).body.data;
      const published = await publish(kind, id);
      await managedMedia(true);
      const changed = await change(kind, id, { title: "The old harbour" });

      expect([published.status, changed.status]).toEqual([200, 200]);

      const slug = (await row(kind, id)).slug as string;
      const url = new URL(
        `http://integration.test/blog/${TENANT_CODE}/${kind === "page" ? "pages/" : ""}${slug}`
      );
      const answer = await KINDS[kind].read({
        request: new Request(url),
        url,
        params: { tenantCode: TENANT_CODE, slug },
        locals: {},
        cookies: createCookieJar(),
        clientAddress: "127.0.0.1"
      } as unknown as APIContext);

      expect(answer.status).toBe(200);
      expect(await answer.text()).toContain(PHOTO_URL);
    }
  );
});

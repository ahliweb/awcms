/**
 * An optional field of the blog and news portal routes with a value of a wrong
 * type gets a 400 that names it. A field that is missing keeps its default
 * (Issue #2396).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { PATCH as changeMenu } from "../../src/pages/api/v1/blog/menus/[id]";
import { POST as createMenu } from "../../src/pages/api/v1/blog/menus/index";
import { PATCH as changePage } from "../../src/pages/api/v1/blog/pages/[id]";
import { POST as createPage } from "../../src/pages/api/v1/blog/pages/index";
import { PATCH as changePost } from "../../src/pages/api/v1/blog/posts/[id]";
import { POST as createPost } from "../../src/pages/api/v1/blog/posts/index";
import { POST as createTemplate } from "../../src/pages/api/v1/blog/templates/index";
import { PATCH as changeWidget } from "../../src/pages/api/v1/blog/widgets/[id]";
import { POST as createWidget } from "../../src/pages/api/v1/blog/widgets/index";
import { POST as createAd } from "../../src/pages/api/v1/news-portal/ad-placements/index";
import { POST as createSection } from "../../src/pages/api/v1/news-portal/homepage-sections/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const MEDIA_ID = crypto.randomUUID();

const ROUTES = {
  ad: [
    "/api/v1/news-portal/ad-placements",
    createAd,
    "awcms_news_portal_ad_placements"
  ],
  menu: ["/api/v1/blog/menus", createMenu, "awcms_blog_menus"],
  page: ["/api/v1/blog/pages", createPage, "awcms_blog_pages"],
  post: ["/api/v1/blog/posts", createPost, "awcms_blog_posts"],
  section: [
    "/api/v1/news-portal/homepage-sections",
    createSection,
    "awcms_news_portal_homepage_sections"
  ],
  template: ["/api/v1/blog/templates", createTemplate, "awcms_blog_templates"],
  widget: ["/api/v1/blog/widgets", createWidget, "awcms_blog_widgets"]
} as unknown as Record<
  string,
  [path: string, handler: APIRoute, table: string]
>;

const CHANGES = {
  menu: changeMenu,
  page: changePage,
  post: changePost,
  widget: changeWidget
} as unknown as Record<string, APIRoute>;

const article = () => ({
  title: "Opening hours",
  slug: `opening-hours-${crypto.randomUUID()}`,
  bodyPortableText: [
    {
      _type: "block",
      _key: "a",
      style: "normal",
      markDefs: [],
      children: [{ _type: "span", _key: "b", text: "Open.", marks: [] }]
    }
  ]
});
const menuItem = (fields: object = {}) => ({
  id: crypto.randomUUID(),
  label: "Home",
  linkType: "url",
  url: "https://example.com/",
  ...fields
});

/** The fields without a default. */
const required: Record<string, () => object> = {
  ad: () => ({
    placementKey: "sidebar_top",
    name: "Banner",
    mediaObjectId: MEDIA_ID
  }),
  menu: () => ({ key: `menu-${crypto.randomUUID()}`, name: "Main" }),
  page: article,
  post: article,
  section: () => ({
    sectionKey: `s-${crypto.randomUUID()}`,
    sectionType: "latest_posts",
    config: {}
  }),
  template: () => ({
    key: `t-${crypto.randomUUID()}`,
    name: "Two columns",
    layoutJson: { columns: 2, sidebarPosition: "right" }
  }),
  widget: () => ({ position: "sidebar", title: "Contact" })
};

const suite = integrationEnabled ? describe : describe.skip;

suite("the optional fields of the blog routes", () => {
  let owner: Record<string, string>;

  const send = (
    handler: APIRoute,
    method: "PATCH" | "POST",
    path: string,
    body: object,
    params: Record<string, string> = {}
  ) =>
    invoke<{ data: Record<string, unknown> & { id: string } }>(handler, {
      method,
      path,
      params,
      headers: { ...owner, "idempotency-key": crypto.randomUUID() },
      body,
      locals: { correlationId: crypto.randomUUID() }
    });
  const create = (name: string, fields: object = {}) =>
    send(ROUTES[name]![1], "POST", ROUTES[name]![0], {
      ...required[name]!(),
      ...fields
    });
  const change = (name: string, id: string, fields: object) =>
    send(CHANGES[name]!, "PATCH", `${ROUTES[name]![0]}/${id}`, fields, { id });

  const rows = async (name: string) =>
    (await getHandlerAdminSql().unsafe(
      `SELECT to_jsonb(t) AS row FROM ${ROUTES[name]![2]} t ORDER BY id`
    )) as { row: Record<string, unknown> }[];
  const row = async (name: string, id: string) =>
    (await rows(name)).find((one) => one.row.id === id)!.row;

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const loginIdentifier = "blog-fields-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Blog Fields Co",
          tenantCode: "blog-fields-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: loginIdentifier,
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );
    const { tenantId } = setup.body.data;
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

    const objectKey = `news-media/${tenantId}/2026/07/${MEDIA_ID}.jpg`;
    await getHandlerAdminSql()`
      INSERT INTO awcms_news_media_objects
        (id, tenant_id, bucket_name, object_key, public_url, mime_type, status,
         alt_text, created_by_tenant_user_id)
      VALUES (${MEDIA_ID}, ${tenantId}, 'test-bucket', ${objectKey},
              ${`https://media.example.test/${objectKey}`}, 'image/jpeg',
              'verified', 'Banner', ${crypto.randomUUID()})
    `;
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  test.each<[string, string, unknown, string]>([
    ["ad", "isActive", "false", "isActive must be a boolean."],
    ["ad", "isActive", null, "isActive must be a boolean."],
    ["section", "isEnabled", "false", "isEnabled must be a boolean."],
    ["section", "isEnabled", null, "isEnabled must be a boolean."],
    ["template", "isActive", "false", "isActive must be a boolean."],
    ["template", "isActive", null, "isActive must be a boolean."],
    ["widget", "isActive", "false", "isActive must be a boolean."],
    ["widget", "isActive", null, "isActive must be a boolean."],
    ["widget", "bodyText", 7, "bodyText must be a string."],
    ["widget", "bodyText", null, "bodyText must be a string."],
    ["widget", "sortOrder", 1.5, "sortOrder must be an integer"]
  ])("%s is not created with %s = %j", async (name, field, value, message) => {
    const before = await rows(name);
    const response = await create(name, { [field]: value });

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(message);
    expect(await rows(name)).toEqual(before);
  });

  test("a widget is not changed with a sortOrder that is not an integer", async () => {
    const { id } = (await create("widget")).body.data;
    const response = await change("widget", id, { sortOrder: 1.5 });

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(
      "sortOrder must be an integer"
    );
    expect(await row("widget", id)).toMatchObject({ sort_order: 0 });
  });

  test.each<[string, object, object]>([
    ["ad", {}, { is_active: true }],
    ["ad", { isActive: false }, { is_active: false }],
    ["section", {}, { is_enabled: true }],
    ["section", { isEnabled: false }, { is_enabled: false }],
    ["template", {}, { is_active: true }],
    ["template", { isActive: false }, { is_active: false }],
    ["widget", {}, { is_active: true, body_text: "" }],
    [
      "widget",
      { isActive: false, bodyText: "Call us." },
      { is_active: false, body_text: "Call us." }
    ]
  ])("%s is created with %j", async (name, fields, stored) => {
    const response = await create(name, fields);

    expect(response.status).toBe(200);
    expect(await row(name, response.body.data.id)).toMatchObject(stored);
  });

  test.each([["1"], [1.5], [null]])(
    "a menu is neither created nor changed with sortOrder = %j",
    async (sortOrder) => {
      const { id } = (await create("menu", { items: [menuItem()] })).body.data;
      const items = () =>
        getHandlerAdminSql()`SELECT to_jsonb(i) FROM awcms_blog_menu_items i`;
      const before = [await rows("menu"), [...(await items())]];
      const wrong = () => ({ items: [menuItem(), menuItem({ sortOrder })] });

      for (const response of [
        await create("menu", wrong()),
        await change("menu", id, wrong())
      ]) {
        expect(response.status).toBe(400);
        expect(JSON.stringify(response.body)).toContain("items[1].sortOrder");
      }
      expect([await rows("menu"), [...(await items())]]).toEqual(before);
    }
  );

  test("a menu item without sortOrder takes its place in the list", async () => {
    const response = await create("menu", {
      items: [menuItem({ sortOrder: 7 }), menuItem()]
    });
    const stored = await getHandlerAdminSql()`
      SELECT sort_order FROM awcms_blog_menu_items
      WHERE menu_id = ${response.body.data.id} ORDER BY sort_order
    `;

    expect(
      stored.map((item: { sort_order: number }) => item.sort_order)
    ).toEqual([1, 7]);
  });

  const image = { mediaType: "image", url: "https://example.com/a.jpg" };
  const gallery = (...items: unknown[]) => [
    { type: "paragraph", text: "Before" },
    { type: "gallery", items }
  ];

  describe.each(["page", "post"])("the blocks of a %s", (name) => {
    test.each<[unknown, string]>([
      ["none", "contentJson.blocks must be an array."],
      [null, "contentJson.blocks must be an array."],
      [
        [{ type: "paragraph", text: "A" }, "B"],
        "contentJson.blocks[1] must be an object."
      ],
      [[null], "contentJson.blocks[0] must be an object."],
      [[{ type: 7 }], "contentJson.blocks[0].type must be a string."],
      [
        [{ type: "gallery", items: image }],
        "contentJson.blocks[0].items must be an array."
      ],
      [
        gallery(image, "https://example.com/b.jpg"),
        "contentJson.blocks[1].items[1] must be an object."
      ],
      [
        gallery({ ...image, mediaType: 7 }),
        "contentJson.blocks[1].items[0].mediaType must be a string."
      ],
      [
        gallery({ ...image, mediaType: null }),
        "contentJson.blocks[1].items[0].mediaType must be a string."
      ],
      [
        gallery({ ...image, url: 7 }),
        "contentJson.blocks[1].items[0].url must be a string."
      ]
    ])("are refused: %j", async (blocks, message) => {
      const { id } = (await create(name)).body.data;
      const before = await rows(name);

      for (const response of [
        await create(name, { contentJson: { blocks } }),
        await change(name, id, { contentJson: { blocks } })
      ]) {
        expect(response.status).toBe(400);
        expect(JSON.stringify(response.body)).toContain(message);
      }
      expect(await rows(name)).toEqual(before);
    });

    test.each([7, null, true, [[MEDIA_ID]], { id: MEDIA_ID }])(
      "are refused in both formats when the thumbnail of a video is %j",
      async (thumbnailMediaObjectId) => {
        const { id } = (await create(name)).body.data;
        const before = await rows(name);
        const video = {
          provider: "youtube",
          videoId: "dQw4w9WgXcQ",
          thumbnailMediaObjectId
        };

        for (const [field, body] of [
          [
            "contentJson.blocks[0]",
            { contentJson: { blocks: [{ type: "video_news", ...video }] } }
          ],
          [
            "bodyPortableText[0]",
            { bodyPortableText: [{ _type: "videoNews", _key: "v", ...video }] }
          ]
        ] as const) {
          for (const response of [
            await create(name, body),
            await change(name, id, body)
          ]) {
            expect(response.status).toBe(400);
            expect(JSON.stringify(response.body)).toContain(
              `"field":"${field}.thumbnailMediaObjectId","message":"thumbnailMediaObjectId must be a string."`
            );
          }
        }
        expect(await rows(name)).toEqual(before);
      }
    );

    test.each<[string, unknown[], string]>([
      ["title", [7, null, true, ["A"], { a: "b" }], "must be a string"],
      ["caption", [7, null, true, ["A"], { a: "b" }], "must be a string"],
      ["sourceLabel", [7, null, true, ["A"], { a: "b" }], "must be a string"],
      ["durationSeconds", ["90", null, true, [90]], "must be a n"]
    ])(
      "are refused in both formats when the %s of a video has a wrong type",
      async (field, values, message) => {
        const { id } = (await create(name)).body.data;
        const before = await rows(name);

        for (const value of values) {
          const video = {
            provider: "youtube",
            videoId: "dQw4w9WgXcQ",
            [field]: value
          };

          for (const [path, body] of [
            [
              "contentJson.blocks[0]",
              { contentJson: { blocks: [{ type: "video_news", ...video }] } }
            ],
            [
              "bodyPortableText[0]",
              {
                bodyPortableText: [{ _type: "videoNews", _key: "v", ...video }]
              }
            ]
          ] as const) {
            for (const response of [
              await create(name, body),
              await change(name, id, body)
            ]) {
              expect(response.status).toBe(400);
              expect(JSON.stringify(response.body)).toContain(
                `"field":"${path}.${field}","message":"${field} ${message}`
              );
            }
          }
        }
        expect(await rows(name)).toEqual(before);
      }
    );

    test("are refused in both formats when a gallery caption is not a string", async () => {
      const { id } = (await create(name)).body.data;
      const before = await rows(name);

      for (const caption of [7, true, ["A"], { a: "b" }]) {
        const items = [
          { mediaType: "image", mediaObjectId: MEDIA_ID, caption }
        ];

        for (const [field, body] of [
          [
            "contentJson.blocks[0].items[0].caption",
            { contentJson: { blocks: [{ type: "gallery", items }] } }
          ],
          [
            "bodyPortableText[0].items[0].caption",
            { bodyPortableText: [{ _type: "gallery", _key: "g", items }] }
          ]
        ] as const) {
          for (const response of [
            await create(name, body),
            await change(name, id, body)
          ]) {
            expect(response.status).toBe(400);
            expect(JSON.stringify(response.body)).toContain(
              `"field":"${field}"`
            );
          }
        }
      }
      expect(await rows(name)).toEqual(before);
    });

    test("keep the optional fields of a video", async () => {
      const video = {
        _type: "videoNews",
        _key: "v",
        provider: "youtube",
        videoId: "dQw4w9WgXcQ",
        title: "A title",
        caption: "",
        sourceLabel: "A source",
        durationSeconds: 90
      };
      const created = await create(name, { bodyPortableText: [video] });

      expect(created.status).toBe(200);
      expect(JSON.stringify(created.body)).toContain('"durationSeconds":90');
    });

    test.each<[object]>([
      [{}],
      [{ blocks: [] }],
      [
        {
          blocks: [
            { type: "paragraph", text: "One" },
            { type: "paragraph", text: "Two" }
          ]
        }
      ],
      [{ blocks: [{ text: "without a type" }] }],
      [{ blocks: [{ type: "list", ordered: true, items: ["A", "B"] }] }],
      [{ blocks: gallery(image) }],
      [
        {
          blocks: gallery({
            mediaType: "image",
            mediaObjectId: MEDIA_ID,
            url: null
          })
        }
      ],
      [{ sidecar: { blocks: "of another program" } }]
    ])("are stored: %j", async (contentJson) => {
      const { id } = (await create(name, { contentJson })).body.data;
      const response = await change(name, id, { contentJson });

      expect(response.status).toBe(200);
      expect(await row(name, id)).toMatchObject({ content_json: contentJson });
    });

    test("what the API returns can be sent back", async () => {
      const { id } = (
        await create(name, {
          bodyPortableText: [
            ...article().bodyPortableText,
            {
              _type: "gallery",
              _key: "g",
              items: [
                { mediaType: "image", mediaObjectId: MEDIA_ID, url: null }
              ]
            }
          ]
        })
      ).body.data;
      const { content_json: contentJson } = await row(name, id);
      const response = await change(name, id, { contentJson });

      expect(response.status).toBe(200);
      expect(await row(name, id)).toMatchObject({ content_json: contentJson });
    });
  });
});

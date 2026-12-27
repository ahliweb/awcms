/**
 * `GET /api/v1/blog/pages/public/{slug}` answers the body in two shapes and the
 * address of every image in them. The shapes can hold different images: a
 * PATCH that sends only `contentJson` leaves `bodyPortableText` as it was.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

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
import { PATCH as changePage } from "../../src/pages/api/v1/blog/pages/[id]";
import { POST as createPage } from "../../src/pages/api/v1/blog/pages/index";
import { GET as readPage } from "../../src/pages/api/v1/blog/pages/public/[slug]";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const [IN_TEXT, IN_VIDEO, IN_JSON] = [1, 2, 3].map(() => crypto.randomUUID());

const suite = integrationEnabled ? describe : describe.skip;

suite("the images of a public page", () => {
  let owner: Record<string, string>;
  let tenantId: string;

  const seedImage = async (
    id: string,
    of: { tenant?: string; visibility?: "public" | "private" } = {}
  ) => {
    const { tenant = tenantId, visibility = "public" } = of;
    const objectKey = `news-media/${tenant}/2026/12/${id}.jpg`;
    const url =
      visibility === "public"
        ? `https://media.example.test/${objectKey}`
        : null;
    await getHandlerAdminSql()`
      INSERT INTO awcms_news_media_objects
        (id, tenant_id, bucket_name, object_key, public_url, mime_type,
         status, visibility, alt_text, created_by_tenant_user_id)
      VALUES (${id}, ${tenant}, 'test-bucket', ${objectKey}, ${url},
              'image/jpeg', 'verified', ${visibility}, 'Photo',
              ${crypto.randomUUID()})
    `;
  };

  /** A published page as it is stored, past the checks of the API. */
  const seedPage = (slug: string, bodyPortableText: unknown) =>
    getHandlerAdminSql()`
      INSERT INTO awcms_blog_pages
        (tenant_id, author_tenant_user_id, title, slug, content_json,
         content_text, body_portable_text, status, visibility, locale,
         published_at)
      SELECT ${tenantId}, id, ${slug}, ${slug},
             ${{ blocks: [{ type: "gallery", items: [{ mediaType: "image", mediaObjectId: IN_JSON }] }] }}::jsonb,
             '', (${JSON.stringify(bodyPortableText)}::text)::jsonb, 'published', 'public', 'en',
             now() - interval '1 hour'
      FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
    `;

  const readMedia = async (slug: string) => {
    const read = await invoke<{
      data: { resolvedMedia: Record<string, { publicUrl: string }> };
    }>(readPage, {
      method: "GET",
      path: `/api/v1/blog/pages/public/${slug}`,
      params: { slug },
      headers: owner
    });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    return Object.keys(read.body.data.resolvedMedia).sort();
  };

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const loginIdentifier = "page-media-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Page Media Co",
          tenantCode: "page-media-co",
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

    for (const id of [IN_TEXT, IN_VIDEO, IN_JSON]) await seedImage(id!);
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  test("both shapes of the body get the address of their images", async () => {
    const created = await invoke<{ data: { id: string } }>(createPage, {
      method: "POST",
      path: "/api/v1/blog/pages",
      headers: { ...owner, "idempotency-key": crypto.randomUUID() },
      body: {
        title: "About us",
        slug: "about-us",
        bodyPortableText: [
          {
            _type: "gallery",
            _key: "g1",
            items: [
              {
                mediaType: "image",
                mediaObjectId: IN_TEXT,
                altText: "Photo"
              }
            ]
          },
          {
            _type: "videoNews",
            _key: "v1",
            provider: "youtube",
            videoId: "abcdefghijk",
            title: "A clip",
            thumbnailMediaObjectId: IN_VIDEO
          }
        ]
      }
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const { id } = created.body.data;

    const changed = await invoke(changePage, {
      method: "PATCH",
      path: `/api/v1/blog/pages/${id}`,
      params: { id },
      headers: owner,
      body: {
        contentJson: {
          blocks: [
            {
              type: "gallery",
              items: [
                { mediaType: "image", mediaObjectId: IN_JSON, altText: "Photo" }
              ]
            }
          ]
        }
      }
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    await getHandlerAdminSql()`
      UPDATE awcms_blog_pages
      SET status = 'published', published_at = now() - interval '1 hour'
      WHERE id = ${id}
    `;

    const read = await invoke<{
      data: {
        bodyPortableText: { _type: string }[];
        resolvedMedia: Record<string, { publicUrl: string }>;
      };
    }>(readPage, {
      method: "GET",
      path: "/api/v1/blog/pages/public/about-us",
      params: { slug: "about-us" },
      headers: owner
    });
    expect(read.status).toBe(200);
    expect(read.body.data.bodyPortableText.map((node) => node._type)).toEqual([
      "gallery",
      "videoNews"
    ]);
    expect(Object.keys(read.body.data.resolvedMedia).sort()).toEqual(
      [IN_TEXT!, IN_VIDEO!, IN_JSON!].sort()
    );
  });

  test("a private image and one of another tenant get no address", async () => {
    const other = crypto.randomUUID();
    const [ofOther, hidden] = [crypto.randomUUID(), crypto.randomUUID()];
    await getHandlerAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${other}, 'page-media-other', 'Other')
    `;
    await seedImage(ofOther, { tenant: other });
    await seedImage(hidden, { visibility: "private" });
    await seedPage("refused-images", [
      {
        _type: "gallery",
        _key: "g1",
        items: [IN_TEXT, ofOther, hidden].map((mediaObjectId) => ({
          mediaType: "image",
          mediaObjectId
        }))
      }
    ]);

    expect(await readMedia("refused-images")).toEqual(
      [IN_TEXT!, IN_JSON!].sort()
    );
  });

  test.each([
    ["an object", { _type: "gallery" }],
    ["a text", "gallery"]
  ])(
    "a stored bodyPortableText that is %s does not break the page",
    async (name, body) => {
      const slug = name.replace(" ", "-");
      await seedPage(slug, body);

      expect(await readMedia(slug)).toEqual([IN_JSON!]);
    }
  );
});

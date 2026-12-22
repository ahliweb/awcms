/**
 * Issue #2212 against a real PostgreSQL: the Portable Text backfill stores only
 * bodies the write path would accept, and says how many rows it left alone.
 *
 * Run as the application role under FORCE RLS (`getRuntimeSql()`), which is the
 * connection the job uses when `WORKER_DATABASE_URL` is not set.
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
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { backfillPortableTextForTenant } from "../../src/modules/blog-content/application/portable-text-backfill";

const TENANT = "a2212000-0000-4000-8000-00000000000a";
const AUTHOR = "a2212000-0000-4000-8000-000000000001";

const suite = integrationEnabled ? describe : describe.skip;

type Table = "awcms_blog_posts" | "awcms_blog_pages";

/** Seeded in call order: each row is one minute newer than the previous one. */
let seeded = 0;

function rowId(lead: string, n: number): string {
  return `${lead}2212000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

async function seed(
  contentJson: unknown,
  options: { table?: Table; id?: string; contentText?: string } = {}
): Promise<string> {
  const admin = getAdminSql();
  seeded += 1;
  const id = options.id ?? rowId("c", seeded);
  const text = options.contentText ?? "client text";
  const slug = `row-${seeded}`;
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, seeded)).toISOString();

  if ((options.table ?? "awcms_blog_posts") === "awcms_blog_posts") {
    await admin`
      INSERT INTO awcms_blog_posts
        (id, tenant_id, author_tenant_user_id, title, slug, content_json, content_text, created_at)
      VALUES (${id}, ${TENANT}, ${AUTHOR}, ${slug}, ${slug}, ${contentJson}::jsonb, ${text}, ${createdAt})
    `;
  } else {
    await admin`
      INSERT INTO awcms_blog_pages
        (id, tenant_id, author_tenant_user_id, title, slug, content_json, content_text, created_at)
      VALUES (${id}, ${TENANT}, ${AUTHOR}, ${slug}, ${slug}, ${contentJson}::jsonb, ${text}, ${createdAt})
    `;
  }

  return id;
}

async function stored(
  id: string
): Promise<{ body: unknown; contentText: string }> {
  const rows = (await getAdminSql()`
    SELECT body_portable_text AS body, content_text FROM awcms_blog_posts WHERE id = ${id}
    UNION ALL
    SELECT body_portable_text AS body, content_text FROM awcms_blog_pages WHERE id = ${id}
  `) as { body: unknown; content_text: string }[];

  return { body: rows[0]!.body, contentText: rows[0]!.content_text };
}

function run(options: { commit: boolean; batchLimit?: number }) {
  return backfillPortableTextForTenant(getRuntimeSql(), TENANT, options);
}

const paragraph = (text: string) => ({ blocks: [{ type: "paragraph", text }] });

suite("Portable Text backfill (Issue #2212)", () => {
  beforeAll(setupIntegrationDatabase);
  afterAll(teardownIntegrationDatabase);

  beforeEach(async () => {
    await resetDatabase();
    seeded = 0;

    const admin = getAdminSql();
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'backfill-2212', 'Backfill 2212')
    `;
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT}, 'person', 'Author')
      RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT}, ${profile[0]!.id}, 'author@example.test', 'x')
      RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${AUTHOR}, ${TENANT}, ${identity[0]!.id})
    `;
  });

  test("converts a valid body and derives its search text", async () => {
    const post = await seed(paragraph("Halo dunia"));
    const page = await seed(paragraph("Tentang kami"), {
      table: "awcms_blog_pages"
    });

    expect(await run({ commit: true })).toEqual({
      scanned: 2,
      converted: 2,
      skippedNoBlocks: 0,
      skippedInvalid: 0,
      partial: false
    });
    expect(await stored(post)).toEqual({
      body: [
        {
          _type: "block",
          _key: "b0",
          style: "normal",
          children: [
            { _type: "span", _key: "b0s0", text: "Halo dunia", marks: [] }
          ],
          markDefs: []
        }
      ],
      contentText: "Halo dunia"
    });
    expect((await stored(page)).contentText).toBe("Tentang kami");
  });

  test("leaves a body the write path would refuse as it is, and counts it", async () => {
    const refused = [
      await seed({ blocks: [{ type: "heading", level: 7, text: "Judul" }] }),
      await seed(paragraph("<script>alert(1)</script>")),
      await seed({ blocks: [{ type: "list", ordered: false }] }),
      await seed({ blocks: [null] }),
      await seed(
        { blocks: [{ type: "paragraph" }] },
        { table: "awcms_blog_pages" }
      )
    ];
    const accepted = await seed(paragraph("Isi yang sah"));

    expect(await run({ commit: true })).toEqual({
      scanned: 6,
      converted: 1,
      skippedNoBlocks: 0,
      skippedInvalid: 5,
      partial: false
    });
    for (const id of refused) {
      expect(await stored(id)).toEqual({
        body: [],
        contentText: "client text"
      });
    }
    expect((await stored(accepted)).contentText).toBe("Isi yang sah");
  });

  test("does not blank the search text of a body with no known block", async () => {
    const id = await seed(
      { blocks: [{ type: "iframe_embed", src: "https://example.test" }] },
      { contentText: "still searchable" }
    );

    expect(await run({ commit: true })).toEqual({
      scanned: 1,
      converted: 0,
      skippedNoBlocks: 1,
      skippedInvalid: 0,
      partial: false
    });
    expect(await stored(id)).toEqual({
      body: [],
      contentText: "still searchable"
    });
  });

  test("skipped rows do not use up the batch", async () => {
    await seed(paragraph("<script>1</script>"), { id: rowId("1", 1) });
    await seed({ sidecar: true }, { id: rowId("1", 2) });
    const first = await seed(paragraph("Satu"), { id: rowId("e", 1) });
    const second = await seed(paragraph("Dua"), { id: rowId("e", 2) });

    const firstRun = await run({ commit: true, batchLimit: 1 });
    expect(firstRun).toMatchObject({ converted: 1, partial: true });
    expect((await stored(first)).contentText).toBe("Satu");
    expect((await stored(second)).contentText).toBe("client text");

    const secondRun = await run({ commit: true, batchLimit: 1 });
    expect(secondRun).toMatchObject({ converted: 1, partial: true });
    expect((await stored(second)).contentText).toBe("Dua");

    // Only the two skipped rows are left: the job is finished, not "partial".
    expect(await run({ commit: true, batchLimit: 1 })).toMatchObject({
      scanned: 2,
      converted: 0,
      partial: false
    });
  });

  test("a dry run counts the same rows and writes nothing", async () => {
    const valid = await seed(paragraph("Halo"));
    await seed(paragraph("<script>1</script>"));

    expect(await run({ commit: false })).toEqual({
      scanned: 2,
      converted: 1,
      skippedNoBlocks: 0,
      skippedInvalid: 1,
      partial: false
    });
    expect(await stored(valid)).toEqual({
      body: [],
      contentText: "client text"
    });
  });
});

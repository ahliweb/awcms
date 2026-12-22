/**
 * Issue #2212 against a real PostgreSQL: the Portable Text backfill stores only
 * bodies the write path would accept, and says how many rows it left alone.
 *
 * Run as the application role under FORCE RLS (`getRuntimeSql()`), the role the
 * command connects as.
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
  appRoleUrlForDatabase,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated,
  workerRoleUrlForDatabase
} from "./harness";
import {
  getLogSink,
  setLogSink,
  type LogEntry
} from "../../src/lib/logging/logger";
import {
  backfillPortableTextForTenant,
  type PortableTextBackfillOptions
} from "../../src/modules/blog-content/application/portable-text-backfill";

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

function run(options: PortableTextBackfillOptions) {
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
      // The converter would drop the second block without a word.
      await seed({
        blocks: [
          { type: "paragraph", text: "Kept" },
          { type: "ordered_list", items: ["Lost"] }
        ]
      }),
      // Valid for the validator, but not for the search-text derivation.
      await seed({
        blocks: [
          {
            type: "gallery",
            items: [{ mediaType: "image", url: "/a.jpg", caption: 5 }]
          }
        ]
      }),
      await seed({
        blocks: [
          { type: "video_news", provider: "youtube", videoId: "x", title: 5 }
        ]
      }),
      await seed(
        { blocks: [{ type: "paragraph" }] },
        { table: "awcms_blog_pages" }
      )
    ];
    const accepted = await seed(paragraph("Isi yang sah"));

    expect(await run({ commit: true })).toEqual({
      scanned: 9,
      converted: 1,
      skippedNoBlocks: 0,
      skippedInvalid: 8,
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

  test("does not blank the search text of a row that has no blocks", async () => {
    const id = await seed({ blocks: [] }, { contentText: "still searchable" });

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

    // The batch is full again, but nothing is behind it.
    const secondRun = await run({ commit: true, batchLimit: 1 });
    expect(secondRun).toMatchObject({ converted: 1, partial: false });
    expect((await stored(second)).contentText).toBe("Dua");

    // Only the two skipped rows are left: the job is finished, not "partial".
    expect(await run({ commit: true, batchLimit: 1 })).toMatchObject({
      scanned: 2,
      converted: 0,
      partial: false
    });
  });

  test("skipped rows do not hide the pages behind them either", async () => {
    const table = "awcms_blog_pages";
    await seed({ sidecar: true }, { table, id: rowId("1", 1) });
    const page = await seed(paragraph("Kontak"), { table, id: rowId("e", 1) });

    expect(await run({ commit: true, batchLimit: 1 })).toMatchObject({
      converted: 1
    });
    expect((await stored(page)).contentText).toBe("Kontak");
  });

  test("stops before the next page when the job is aborted, and says so", async () => {
    const id = await seed(paragraph("Satu"));

    expect(
      await run({ commit: true, signal: AbortSignal.abort() })
    ).toMatchObject({ scanned: 0, converted: 0, partial: true });
    expect((await stored(id)).contentText).toBe("client text");
  });

  test("the command converts pages, which awcms_worker may only read", async () => {
    expect(workerRoleActivated).toBe(true);
    const page = await seed(paragraph("Kontak"), { table: "awcms_blog_pages" });

    const command = Bun.spawnSync(
      ["bun", "scripts/blog-portable-text-backfill.ts", "--commit"],
      {
        env: {
          ...process.env,
          DATABASE_URL: appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME),
          WORKER_DATABASE_URL: workerRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME)
        },
        stdout: "pipe",
        stderr: "pipe"
      }
    );
    const output = `${command.stdout}\n${command.stderr}`;

    expect(output).not.toContain("permission denied");
    expect(command.exitCode, output).toBe(0);
    expect((await stored(page)).contentText).toBe("Kontak");
  });

  test("a dry run counts every row, past the batch limit, and writes nothing", async () => {
    const valid = [
      await seed(paragraph("Satu")),
      await seed(paragraph("Dua")),
      await seed(paragraph("Tiga"))
    ];
    await seed(paragraph("<script>1</script>"));

    expect(await run({ commit: false, batchLimit: 1 })).toEqual({
      scanned: 4,
      converted: 3,
      skippedNoBlocks: 0,
      skippedInvalid: 1,
      partial: false
    });
    for (const id of valid) {
      expect(await stored(id)).toEqual({
        body: [],
        contentText: "client text"
      });
    }
  });

  test("leaves a body with an invisible character to its author", async () => {
    const id = await seed(paragraph("Isi\u200b lama"));

    expect((await run({ commit: true })).skippedInvalid).toBe(1);
    expect(await stored(id)).toEqual({ body: [], contentText: "client text" });
  });

  test("names each refused row in the log, without its content", async () => {
    const post = await seed(paragraph("<script>rahasia</script>"));
    const page = await seed(
      { blocks: [{ type: "heading", level: 7, text: "rahasia" }] },
      { table: "awcms_blog_pages" }
    );
    const entries: LogEntry[] = [];
    const previous = getLogSink();
    setLogSink((entry) => entries.push(entry));

    try {
      await run({ commit: true });
    } finally {
      setLogSink(previous);
    }

    const refused = entries.filter(
      (entry) =>
        entry.message === "blog-content.portable-text.backfill-row-refused"
    );
    expect(
      refused.map(({ level, table, rowId: id, field }) => ({
        level,
        table,
        id,
        field
      }))
    ).toEqual([
      {
        level: "warning",
        table: "awcms_blog_posts",
        id: post,
        field: "bodyPortableText"
      },
      {
        level: "warning",
        table: "awcms_blog_pages",
        id: page,
        field: "bodyPortableText[0].style"
      }
    ]);
    expect(JSON.stringify(entries)).not.toContain("rahasia");
  });
});

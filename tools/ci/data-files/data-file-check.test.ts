import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  categoryOf,
  countInsertedRows,
  judge,
  parseExceptions,
  sqlHasData
} from "./data-file-check";

const values = (n: number): string =>
  Array.from({ length: n }, (_, i) => `(${i}, 'Sample ${i}')`).join(", ");

describe("countInsertedRows", () => {
  test("counts every value list, also over several statements", () => {
    expect(
      countInsertedRows(
        "INSERT INTO a (id, name) VALUES (1, 'x'), (2, 'y');\nREPLACE INTO a VALUES (3, 'z');"
      )
    ).toBe(3);
  });
  test("accepts the T-SQL form without INTO", () => {
    expect(
      countInsertedRows("INSERT [dbo].[Member] ([Id], [Name]) VALUES (1, N'x')")
    ).toBe(1);
  });
  test("ignores brackets, quotes and keywords inside strings and comments", () => {
    expect(
      countInsertedRows(
        "-- INSERT INTO a VALUES (9)\n/* VALUES (8) */ INSERT INTO a VALUES (1, 'it''s (not) a row; VALUES (2)', \"q\")"
      )
    ).toBe(1);
    expect(
      countInsertedRows(
        "INSERT INTO a VALUES (1, 'back\\'slash (2)'), (2, 'b')"
      )
    ).toBe(2);
  });
  test("does not count statements without literal rows", () => {
    expect(
      countInsertedRows("INSERT INTO a SELECT id FROM b WHERE id IN (1, 2);")
    ).toBe(0);
    expect(countInsertedRows("SELECT * FROM (VALUES (1), (2)) v;")).toBe(0);
    expect(
      countInsertedRows(
        "CREATE TABLE a (id int CHECK (id > 0)); ALTER TABLE a ADD COLUMN b text;"
      )
    ).toBe(0);
  });
  test("one quote that is hard to read does not hide the rows after it", () => {
    expect(
      countInsertedRows(
        "INSERT INTO a VALUES (1, 'C:\\');\nINSERT INTO a VALUES (2, 'x'), (3, 'y');"
      )
    ).toBe(3);
    expect(
      countInsertedRows(
        "INSERT INTO a VALUES (1, 'say \\'hi\\', ok'), (2, 'it\\'s');\nINSERT INTO a VALUES (3, 'x');"
      )
    ).toBe(3);
    expect(
      countInsertedRows("# the shop's data\nINSERT INTO a VALUES (1, 'x');")
    ).toBe(1);
  });
  test("does not count query templates or statements in function bodies", () => {
    for (const row of [
      "$1, $2, 'active'",
      "?, ?, 0",
      ":name, :email",
      "@name, 1",
      "%s, %(email)s",
      "{{name}}, 1",
      "${name}, 1",
      "sqlc.arg('name'), 1"
    ])
      expect(
        countInsertedRows(`INSERT INTO users (a, b, c) VALUES (${row});`)
      ).toBe(0);
    expect(
      countInsertedRows(
        "CREATE FUNCTION audit() RETURNS trigger AS $$ BEGIN INSERT INTO log VALUES (NEW.id, 'update', now()); RETURN NEW; END $$ LANGUAGE plpgsql;"
      )
    ).toBe(0);
    expect(
      countInsertedRows("CREATE OR REPLACE VIEW v AS VALUES (1, 'x');")
    ).toBe(0);
  });
  test("counts the ways a dump or a seed writes a value", () => {
    const row =
      "(1, -2.5e3, 0xAB12, NULL, true, DEFAULT, now(), CURRENT_TIMESTAMP, DATE '2020-01-01', '{\"a\": [1]}'::jsonb, 'x'::character varying(10), N'x', _binary 'x', CAST(N'2020' AS DateTime), $$it's (text$$, $t$a$t$)";
    expect(countInsertedRows(`INSERT INTO a VALUES ${row}, ${row};`)).toBe(2);
  });
  test("stops at clauses that follow the rows", () => {
    expect(
      countInsertedRows(
        "INSERT INTO a (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET n = (2);"
      )
    ).toBe(1);
    expect(
      countInsertedRows(
        "INSERT INTO a (id) VALUES (1) ON DUPLICATE KEY UPDATE n = VALUES(n);"
      )
    ).toBe(1);
  });
});

describe("sqlHasData", () => {
  test("flags any inserted row outside a migration folder", () => {
    expect(
      sqlHasData("backup.sql", "INSERT INTO members VALUES (1, 'x');")
    ).toBe(true);
    expect(
      sqlHasData("docs/schema.sql", "CREATE TABLE members (id int);")
    ).toBe(false);
  });
  test("flags COPY data in every folder", () => {
    const copy = "COPY public.members (id, name) FROM stdin;\n1\tx\n\\.\n";
    expect(sqlHasData("backup.sql", copy)).toBe(true);
    expect(sqlHasData("sql/010_members.sql", copy)).toBe(true);
  });
  test("lets migrations seed up to 100 rows", () => {
    for (const folder of [
      "migrations",
      "supabase/migrations",
      "server/repair-migration",
      "apps/cms/sql",
      "application/sqlscripts"
    ]) {
      expect(
        sqlHasData(
          `${folder}/010_seed.sql`,
          `INSERT INTO permissions VALUES ${values(100)};`
        )
      ).toBe(false);
      expect(
        sqlHasData(
          `${folder}/010_seed.sql`,
          `INSERT INTO permissions VALUES ${values(101)};`
        )
      ).toBe(true);
    }
  });
  test("a dump with rows is never a migration, a schema-only dump is fine", () => {
    for (const header of [
      "-- MySQL dump 10.13",
      "-- MariaDB dump 10.19",
      "-- PostgreSQL database dump",
      "-- phpMyAdmin SQL Dump"
    ]) {
      expect(
        sqlHasData(
          "migrations/001.sql",
          `${header}\nINSERT INTO members VALUES (1, 'x');`
        )
      ).toBe(true);
      expect(
        sqlHasData(
          "migrations/001.sql",
          `${header}\nCREATE TABLE members (id int);`
        )
      ).toBe(false);
    }
  });
});

describe("categoryOf", () => {
  const none = (): string => {
    throw new Error("content must not be read");
  };
  test("names the category from the extension without reading the file", () => {
    expect(categoryOf("data/app.SQLite3", none)).toBe("database");
    expect(categoryOf("old/site.bak", none)).toBe("database");
    expect(categoryOf("members.csv", none)).toBe("table");
    expect(categoryOf("report.XLSX", none)).toBe("table");
    expect(categoryOf("dump.sql.gz", none)).toBe("archive");
    expect(categoryOf("src/index.ts", none)).toBeUndefined();
    expect(categoryOf("csv", none)).toBeUndefined();
  });
  test("reads SQL files, and flags SQL that only exists as a Git LFS pointer", () => {
    expect(categoryOf("backup.sql", () => "INSERT INTO a VALUES (1);")).toBe(
      "sql-rows"
    );
    expect(
      categoryOf("schema.sql", () => "CREATE TABLE a (id int);")
    ).toBeUndefined();
    expect(
      categoryOf(
        "sql/big.sql",
        () =>
          "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 9\n"
      )
    ).toBe("sql-rows");
  });
});

describe("exceptions", () => {
  const entry = (x: object): string => JSON.stringify({ exceptions: [x] });
  test("rejects entries that a reviewer could not check", () => {
    for (const bad of [
      { path: "a.csv" },
      { path: "a.csv", reason: "  " },
      { path: "/a.csv", reason: "public list" },
      { path: "../a.csv", reason: "public list" },
      { path: "data/", reason: "public list" },
      { path: "a.csv", files: 2, reason: "public list" },
      { path: "*.csv", reason: "public list" },
      { path: "a.csv", reason: "public list", owner: "x" }
    ])
      expect(() => parseExceptions(entry(bad))).toThrow();
    expect(() => parseExceptions("[]")).toThrow();
  });
  test("a file entry covers one file, a folder entry covers an exact number", () => {
    const found = [
      { path: "a.csv", category: "table" as const },
      { path: "data/b.csv", category: "table" as const },
      { path: "data/c.csv", category: "table" as const }
    ];
    expect(
      judge(
        found,
        parseExceptions(entry({ path: "a.csv", reason: "public list" }))
      ).open.map((f) => f.path)
    ).toEqual(["data/b.csv", "data/c.csv"]);
    expect(
      judge(
        found.slice(1),
        parseExceptions(
          entry({ path: "data/", files: 2, reason: "public list" })
        )
      )
    ).toEqual({ open: [], stale: [] });
    expect(
      judge(
        found.slice(1),
        parseExceptions(
          entry({ path: "data/", files: 1, reason: "public list" })
        )
      ).stale
    ).toHaveLength(1);
    expect(
      judge(
        [],
        parseExceptions(entry({ path: "gone.csv", reason: "public list" }))
      ).stale
    ).toHaveLength(1);
  });
});

describe("command line in a real repository", () => {
  const root = mkdtempSync(join(tmpdir(), "data-file-check-"));
  const script = join(import.meta.dir, "data-file-check.ts");
  const secret = "Nama Rahasia 081200000000";
  const git = (...a: string[]): void => {
    if (Bun.spawnSync(["git", "-C", root, ...a]).exitCode !== 0)
      throw new Error(`git ${a[0]} failed`);
  };
  const add = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    git("add", "-f", path);
  };
  const run = (): { code: number; out: string } => {
    const p = Bun.spawnSync(["bun", script], { cwd: root });
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
  };
  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    git("init", "-q");
    add("README.md", "x");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("fails on a backup and names only the path and the category", () => {
    add("backup.sql", `INSERT INTO members VALUES (1, '${secret}');`);
    add("old/restore.sql", `COPY members FROM stdin;\n1\t${secret}\n\\.\n`);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("backup.sql [sql-rows]");
    expect(r.out).toContain("old/restore.sql [sql-rows]");
    expect(r.out).not.toContain("Rahasia");
    expect(r.out).not.toContain("0812");
  });
  test("passes a migration that only changes the schema", () => {
    add(
      "migrations/001_members.sql",
      "CREATE TABLE members (id int);\nALTER TABLE members ADD COLUMN name text;"
    );
    expect(run().code).toBe(0);
  });
  test("passes with a reasoned exception and fails when the exception covers nothing", () => {
    add("fixtures/orders.csv", "id\n1\n");
    add(
      "tools/ci/data-files/exceptions.json",
      JSON.stringify({
        exceptions: [
          { path: "fixtures/orders.csv", reason: "Synthetic fixture." }
        ]
      })
    );
    expect(run().code).toBe(0);
    git("rm", "-q", "-f", "fixtures/orders.csv");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("fixtures/orders.csv");
  });
  test("reads UTF-16 scripts and paths with spaces or non-ASCII letters", () => {
    add(
      "ekspor data/anggota é.sql",
      Buffer.from("\ufeffINSERT [dbo].[Member] VALUES (1, N'x')", "utf16le")
    );
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("ekspor data/anggota é.sql [sql-rows]");
  });
  test("fails closed on a broken exceptions file and outside a repository", () => {
    add("tools/ci/data-files/exceptions.json", "{");
    expect(run().code).toBe(2);
    rmSync(join(root, ".git"), { recursive: true, force: true });
    expect(run().code).toBe(2);
  });
});

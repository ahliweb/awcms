import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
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
  test("counts rows that pg_dump writes for identity columns and custom types", () => {
    expect(
      countInsertedRows(
        "INSERT INTO a (id, name) OVERRIDING SYSTEM VALUE VALUES (1, 'x'), (2, 'y');"
      )
    ).toBe(2);
    expect(
      countInsertedRows(
        "INSERT INTO a VALUES (1, 'ADMIN'::\"Role\"), (2, 'x'::public.role), (3, '2020-01-01'::timestamp with time zone);"
      )
    ).toBe(3);
  });
  test("counts value lists that reach the table through a query", () => {
    for (const sql of [
      "INSERT INTO people (name) SELECT * FROM (VALUES ('a'), ('b')) AS v(name);",
      "INSERT INTO people SELECT * FROM (VALUES ROW(1, 'a'), ROW(2, 'b')) AS v;",
      "WITH v (id, name) AS (VALUES (1, 'a'), (2, 'b')) INSERT INTO people SELECT * FROM v;",
      "WITH v (id, name) AS (\n  VALUES (1, 'a'), (2, 'b')\n)\nINSERT INTO people SELECT * FROM v;",
      "MERGE INTO people t USING (VALUES (1, 'a'), (2, 'b')) AS s (id, name) ON t.id = s.id WHEN NOT MATCHED THEN\nINSERT (id, name) VALUES (s.id, s.name);",
      "WITH a AS (INSERT INTO people VALUES (1, 'a') RETURNING id), b AS (INSERT INTO people VALUES (2, 'b')) SELECT id FROM a;"
    ])
      expect([sql, countInsertedRows(sql)]).toEqual([sql, 2]);
  });
  test("counts select lists that only have constants", () => {
    for (const sql of [
      "INSERT INTO people (id, name) SELECT 1, 'a' UNION ALL SELECT 2, 'b';",
      "INSERT INTO people SELECT 1 AS id, N'a' AS [Name] UNION ALL SELECT 2 id, N'b' name",
      "INSERT INTO people SELECT 1, 'a' FROM dual UNION ALL SELECT 2, UPPER('b') FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM people);",
      "INSERT INTO people SELECT CAST('2020' AS date), 'a'::text UNION SELECT NULL, $$b's$$;",
      "INSERT INTO people (name) SELECT * FROM (SELECT 'a' AS value, 1) t WHERE NOT EXISTS (SELECT name FROM people) LIMIT 1;\nINSERT INTO people SELECT -1, ARRAY['b', 'c'];"
    ])
      expect([sql, countInsertedRows(sql)]).toEqual([sql, 2]);
  });
  test("does not count rows that a query reads from a table or gets as parameters", () => {
    for (const sql of [
      "INSERT INTO grants SELECT 'admin', id FROM permissions;",
      "INSERT INTO grants SELECT 'admin', 1 FROM roles WHERE name = 'x';",
      "INSERT INTO grants SELECT 'admin'::text FROM roles UNION SELECT [Name] FROM [Old];",
      "INSERT INTO stats SELECT count(*), max(id), 'x' AS value, (SELECT id FROM b) FROM a;",
      "INSERT INTO stats SELECT $1, lower($2) UNION ALL SELECT :id, 'x' UNION ALL SELECT @id, 'x' UNION ALL SELECT 'x' || NEW.name, 1;",
      "SELECT 1, 'a' UNION ALL SELECT 2, 'b'; CREATE VIEW v AS SELECT * FROM (VALUES (1), (2)) t;",
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; CREATE TRIGGER u BEFORE INSERT OR UPDATE ON a BEGIN SELECT 1; END;",
      "GRANT INSERT, SELECT ON a TO b; CREATE POLICY p ON a FOR INSERT WITH CHECK (true);"
    ])
      expect([sql, countInsertedRows(sql)]).toEqual([sql, 0]);
  });
  test("the quotes of a function body do not hide the rows after it", () => {
    const body =
      "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;";
    expect(
      countInsertedRows(`${body} INSERT INTO a VALUES (1, 'x'); ${body}`)
    ).toBe(1);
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
  test("a folder that only sounds like migrations, or that holds copies, may not have rows", () => {
    for (const path of [
      "exports/sql/people.sql",
      "docs/old-migration-notes/people.sql",
      "backup-2020/migrations/001.sql",
      "cadangan/sql/people.sql"
    ]) {
      expect(sqlHasData(path, "INSERT INTO people VALUES (1, 'x');")).toBe(
        true
      );
      expect(sqlHasData(path, "CREATE TABLE people (id int);")).toBe(false);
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
  const none = (): Buffer => {
    throw new Error("content must not be read");
  };
  const file = (content: string | Buffer) => (): Buffer =>
    Buffer.from(content as string);
  const rows = "INSERT INTO a VALUES (1, 'x');";
  test("names the category from the extension without reading the file", () => {
    for (const path of [
      "data/app.SQLite3",
      "old/site.bak",
      "full.dmp",
      "Shop.mdf",
      "app.duckdb",
      "app.db-wal",
      "app.sqlite-shm",
      "app.duckdb.wal"
    ])
      expect([path, categoryOf(path, none)]).toEqual([path, "database"]);
    for (const path of ["members.csv", "report.XLSX"])
      expect([path, categoryOf(path, none)]).toEqual([path, "table"]);
    for (const path of ["dump.sql.gz", "site.tbz", "site.tar.lz4"])
      expect([path, categoryOf(path, none)]).toEqual([path, "archive"]);
  });
  test("leaves files alone that only have a similar name or content", () => {
    for (const path of [
      "src/index.ts",
      "csv",
      "docs/seed.sql.md",
      "internal/query.sql.go"
    ])
      expect([path, categoryOf(path, file(`// example\n${rows}`))]).toEqual([
        path,
        undefined
      ]);
    expect(categoryOf("docs/letter.docx", file("PK\x03\x04"))).toBeUndefined();
  });
  test("reads SQL files, and flags SQL that only exists as a Git LFS pointer", () => {
    for (const path of [
      "backup.sql",
      "backup.sql.txt",
      "backup.sql.old",
      "backup.pgsql",
      "backup.psql"
    ]) {
      expect([path, categoryOf(path, file(rows))]).toEqual([path, "sql-rows"]);
      expect([
        path,
        categoryOf(path, file("CREATE TABLE a (id int);"))
      ]).toEqual([path, undefined]);
    }
    expect(
      categoryOf(
        "sql/big.sql",
        file(
          "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 9\n"
        )
      )
    ).toBe("sql-rows");
  });
  test("reads UTF-16 with and without a byte order mark", () => {
    for (const text of [rows, `\ufeff${rows}`]) {
      expect(categoryOf("a.sql", file(Buffer.from(text, "utf16le")))).toBe(
        "sql-rows"
      );
      expect(
        categoryOf("a.sql", file(Buffer.from(text, "utf16le").swap16()))
      ).toBe("sql-rows");
    }
  });
  test("recognizes a database, an archive and a dump that has another name", () => {
    for (const path of ["backup", "backup.sql", "files/a.dat"]) {
      expect(categoryOf(path, file("SQLite format 3\0"))).toBe("database");
      expect(categoryOf(path, file("PGDMP\x01\x0e"))).toBe("database");
    }
    for (const path of ["backup", "backup.sql", "backup.sql.enc"])
      expect(categoryOf(path, file(Buffer.from([0x1f, 0x8b, 8, 0])))).toBe(
        "archive"
      );
    for (const head of [
      "--\n-- PostgreSQL database dump\n--\n",
      "-- MySQL dump 10.13\n",
      "PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n"
    ]) {
      expect(categoryOf("backup", file(head + rows))).toBe("sql-rows");
      expect(categoryOf("notes/dump.txt", file(head))).toBeUndefined();
    }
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
  // A CI runner has no git identity, and a merge asks for one even with --no-commit.
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const git = (...a: string[]): void => {
    if (Bun.spawnSync(["git", "-C", root, ...identity, ...a]).exitCode !== 0)
      throw new Error(`git ${a[0]} failed`);
  };
  const add = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    git("add", "-f", path);
  };
  const run = (...args: string[]): { code: number; out: string } => {
    const p = Bun.spawnSync(["bun", script, ...args], { cwd: root });
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
  };
  const commit = (): void => git("commit", "-q", "-m", "x");
  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    git("init", "-q", "-b", "main");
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
  test("skips links and submodules, which have no content of their own", () => {
    symlinkSync("/nonexistent/people", join(root, "link"));
    git("add", "link");
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${"1".repeat(40)},vendor/library`
    );
    expect(run()).toEqual({
      code: 0,
      out: expect.stringContaining("0 data file(s)")
    });
  });
  test("with --range it finds data that a later commit took out again", () => {
    commit();
    git("switch", "-q", "-c", "work");
    add("people.csv", secret);
    add("restore.sql", `INSERT INTO members VALUES (1, '${secret}');`);
    add("notes.sql", "CREATE TABLE a (id int);");
    commit();
    git("rm", "-q", "people.csv", "notes.sql");
    add("restore.sql", "CREATE TABLE members (id int);");
    commit();
    expect(run().code).toBe(0);
    const r = run("--range", "main..HEAD");
    expect(r.code).toBe(1);
    expect(r.out).toContain("people.csv [table]");
    expect(r.out).toContain("restore.sql [sql-rows]");
    expect(r.out).not.toContain("notes.sql");
    expect(r.out).not.toContain("Rahasia");
    expect(run("--range", "HEAD..HEAD").code).toBe(0);
  });
  test("with --range a file that is still there is reported once, and an exception covers its older versions", () => {
    commit();
    git("switch", "-q", "-c", "work");
    add("people.csv", "1");
    commit();
    add("people.csv", "2");
    commit();
    expect(
      run("--range", "main..HEAD").out.match(/people\.csv \[table\]/g)
    ).toHaveLength(1);
    add(
      "tools/ci/data-files/exceptions.json",
      JSON.stringify({
        exceptions: [{ path: "people.csv", reason: "Synthetic fixture." }]
      })
    );
    expect(run("--range", "main..HEAD").code).toBe(0);
  });
  test("with --range it finds data that only a merge commit added, and not what main brought and took out", () => {
    commit();
    git("switch", "-q", "-c", "work");
    add("a.txt", "1");
    commit();
    git("switch", "-q", "main");
    add("public.csv", "1");
    commit();
    git("switch", "-q", "work");
    git("merge", "-q", "--no-commit", "main");
    add("people.csv", secret);
    commit();
    git("rm", "-q", "people.csv");
    commit();
    git("switch", "-q", "main");
    git("rm", "-q", "public.csv");
    commit();
    git("switch", "-q", "work");
    git("merge", "-q", "--no-commit", "main");
    commit();
    const r = run("--range", "main..HEAD");
    expect(r.code).toBe(1);
    expect(r.out).toContain("people.csv [table]");
    expect(r.out).not.toContain("public.csv");
  });
  test("with --range it skips links and submodules that were taken out again", () => {
    commit();
    git("switch", "-q", "-c", "work");
    symlinkSync("/nonexistent/people", join(root, "people.csv"));
    git("add", "people.csv");
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${"1".repeat(40)},vendor/library`
    );
    commit();
    git("rm", "-q", "--cached", "people.csv", "vendor/library");
    commit();
    expect(run("--range", "main..HEAD").code).toBe(0);
  });
  test("with --range it finds data that took the place of a link", () => {
    symlinkSync("/nonexistent/people", join(root, "people.csv"));
    git("add", "people.csv");
    commit();
    git("switch", "-q", "-c", "work");
    rmSync(join(root, "people.csv"));
    add("people.csv", secret);
    commit();
    git("rm", "-q", "people.csv");
    commit();
    expect(run("--range", "main..HEAD").out).toContain("people.csv [table]");
  });
  test("with --range a folder exception covers a renamed file, but not one that was taken out again", () => {
    const except = (files: number): void =>
      add(
        "tools/ci/data-files/exceptions.json",
        JSON.stringify({
          exceptions: [{ path: "data/", files, reason: "Synthetic fixtures." }]
        })
      );
    add("data/a.csv", "1");
    add("data/b.csv", "2");
    except(2);
    commit();
    git("switch", "-q", "-c", "work");
    add("data/c.csv", "3");
    except(3);
    commit();
    git("mv", "data/c.csv", "data/d.csv");
    commit();
    expect(run("--range", "main..HEAD").code).toBe(0);
    add("data/people.csv", secret);
    commit();
    git("rm", "-q", "data/people.csv");
    commit();
    expect(run().code).toBe(0);
    const r = run("--range", "main..HEAD");
    expect(r.code).toBe(1);
    expect(r.out).toContain("data/people.csv [table]");
    expect(r.out).not.toContain("data/c.csv");
  });
  test("with --range it reads more files than fit in one group", () => {
    commit();
    git("switch", "-q", "-c", "work");
    mkdirSync(join(root, "sql"));
    // Git lists them by name: the files with rows are the first of each group.
    for (let i = 1000; i <= 2000; i++)
      writeFileSync(
        join(root, "sql", `${i}.sql`),
        `CREATE TABLE a${i} (id int);${i % 500 ? "" : "\nCOPY a FROM stdin;\n1\n\\.\n"}`
      );
    git("add", "sql");
    commit();
    git("rm", "-q", "-r", "sql");
    commit();
    expect(
      run("--range", "main..HEAD").out.match(/sql\/\d+\.sql \[sql-rows\]/g)
    ).toEqual([
      "sql/1000.sql [sql-rows]",
      "sql/1500.sql [sql-rows]",
      "sql/2000.sql [sql-rows]"
    ]);
  });
  test("reads the version in git as well when the copy on disk differs", () => {
    commit();
    git("switch", "-q", "-c", "work");
    add("restore.sql", `INSERT INTO members VALUES (1, '${secret}');`);
    commit();
    writeFileSync(join(root, "restore.sql"), "CREATE TABLE members (id int);");
    for (const args of [[], ["--range", "main..HEAD"]])
      expect(run(...args)).toEqual({
        code: 1,
        out: expect.stringContaining("restore.sql [sql-rows]")
      });
    git("add", "restore.sql");
    expect(run().code).toBe(0);
    expect(run("--range", "main..HEAD").out).toContain(
      "restore.sql [sql-rows], only in the history"
    );
    writeFileSync(
      join(root, "restore.sql"),
      "INSERT INTO members VALUES (1, 'x');"
    );
    expect(run().out).toContain("restore.sql [sql-rows]");
  });
  test("reads the version in git when the file is not on disk", () => {
    add("schema.sql", "CREATE TABLE members (id int);");
    add("folder.sql", "CREATE TABLE members (id int);");
    for (const path of ["schema.sql", "folder.sql"]) rmSync(join(root, path));
    mkdirSync(join(root, "folder.sql"));
    expect(run()).toEqual({
      code: 0,
      out: expect.stringContaining("0 data file(s)")
    });
    add("restore.sql", `INSERT INTO members VALUES (1, '${secret}');`);
    git("update-index", "--skip-worktree", "restore.sql"); // what a sparse checkout does
    rmSync(join(root, "restore.sql"));
    expect(run()).toEqual({
      code: 1,
      out: expect.stringContaining("restore.sql [sql-rows]")
    });
  });
  test("fails closed on a range or an option that it cannot read", () => {
    commit();
    expect(run("--range", "missing..HEAD").code).toBe(2);
    expect(run("--range").code).toBe(2);
    expect(run("--rnage", "main..HEAD").code).toBe(2);
  });
  test("fails closed on a broken exceptions file and outside a repository", () => {
    add("tools/ci/data-files/exceptions.json", "{");
    expect(run().code).toBe(2);
    rmSync(join(root, ".git"), { recursive: true, force: true });
    expect(run().code).toBe(2);
  });
});

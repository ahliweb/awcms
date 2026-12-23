#!/usr/bin/env bun
/**
 * Fails when git tracks a data file: SQL with inserted rows, a database or its backup, a table, or an archive
 * (internal cross-portfolio standard DL-140). Secret scanners do not look for these.
 *
 *   bun tools/ci/data-files/data-file-check.ts        run in the repository root
 *
 * Reads tracked files only and prints paths and categories, never content.
 * Files that belong in git are listed with a reason in tools/ci/data-files/exceptions.json.
 * Exit codes: 0 pass, 1 a data file without an exception or a stale exception, 2 tool error (fails closed).
 */
import { existsSync, readFileSync } from "node:fs";

export type Category = "sql-rows" | "database" | "table" | "archive";
export interface Finding {
  path: string;
  category: Category;
}
export interface Exception {
  path: string;
  files?: number;
  reason: string;
}

export const EXCEPTIONS_PATH = "tools/ci/data-files/exceptions.json";
/** Migrations seed settings and permissions. Of 6,790 migrations measured on 2026-12-23 only one has more rows than this. */
export const MIGRATION_ROW_LIMIT = 100;

const EXTENSIONS: ReadonlyArray<[Category, RegExp]> = [
  [
    "database",
    /\.(dump|pgdump|bak|backup|sqlite3?|db3?|mdb|accdb|rdb|frm|ibd|myd|myi)$/i
  ],
  ["table", /\.(csv|tsv|xls|xlsx|xlsm|xlsb|ods|dbf|parquet)$/i],
  ["archive", /\.(zip|tar|tgz|gz|tbz2|bz2|txz|xz|zst|7z|rar)$/i]
];
const MIGRATION_FOLDER = /(^|\/)([^/]*migrations?[^/]*|sqlscripts|sql)\//i;
const DUMP_HEADER =
  /^(--|#).*(SQL dump|MariaDB dump|database dump|database cluster dump|dumped from|dumping data for)\b/im;
const COPY_ROWS = /^[ \t]*COPY[ \t]+[^;\n]+[ \t]FROM[ \t]+stdin\b/im;
const LFS_POINTER = "version https://git-lfs.github.com/spec/";

/** Unquoted words that a row of data may contain. Any other word is a column, a variable or a parameter. */
const CONSTANT =
  /^(NULL|TRUE|FALSE|DEFAULT|CURRENT_\w+|LOCALTIME|LOCALTIMESTAMP|SYSDATE)$/i;

/**
 * Rows that INSERT and REPLACE statements write as literal values. A row with a placeholder (`$1`, `?`, `:name`) or a
 * variable (`NEW.id`) belongs to a query template or a function body and does not count.
 */
export function countInsertedRows(sql: string): number {
  let rows = 0;
  // Statements are read one by one, so that a quote that was read wrong cannot hide the rows after it. A backslash
  // before a quote escapes it in MySQL and is plain text elsewhere, so both readings are tried and the fuller one counts.
  for (const statement of sql.split(/^(?=[ \t]*(?:INSERT|REPLACE\s+INTO)\b)/im))
    rows += Math.max(countRows(statement, true), countRows(statement, false));
  return rows;
}

function countRows(sql: string, backslashEscapes: boolean): number {
  let rows = 0,
    depth = 0,
    inserting = false,
    inValues = false,
    literal = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") i = endOf(sql, "\n", i);
    else if (c === "/" && sql[i + 1] === "*") i = endOf(sql, "*/", i + 2);
    else if (c === "'" || c === '"' || c === "`") {
      // A doubled quote closes and reopens the literal, so it needs no special case.
      for (i++; i < sql.length && sql[i] !== c; i++)
        if (backslashEscapes && sql[i] === "\\") i++;
    } else if (c === "(") {
      if (depth++ === 0) literal = inValues;
    } else if (c === ")") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && literal) {
        rows++;
        literal = false;
      }
    } else if (c === ";") {
      inserting = inValues = literal = false;
      depth = 0;
    } else if (/\d/.test(c)) i += matchAt(/[\w.]+/y, sql, i).length - 1;
    else if (/[A-Za-z_]/.test(c)) {
      const word = matchAt(/\w+/y, sql, i);
      i += word.length - 1;
      const next = matchAt(/\s*\S\w*/y, sql, i + 1).trim();
      if (depth > 0) {
        if (depth === 1 && !CONSTANT.test(word) && !/^['"([]/.test(next))
          literal = false;
      } else if (
        /^INSERT$/i.test(word) ||
        (/^REPLACE$/i.test(word) && /^INTO$/i.test(next))
      ) {
        inserting = true;
        inValues = false;
      } else {
        inValues = inserting && !inValues && /^VALUES?$/i.test(word);
        if (/^(ON|SELECT)$/i.test(word)) inserting = false;
      }
    } else if (literal && "$:?@%{".includes(c)) {
      const typeCast = matchAt(/::[\w ]+/y, sql, i),
        dollarQuote = matchAt(/\$([A-Za-z_]\w*)?\$/y, sql, i);
      if (typeCast) i += typeCast.length - 1;
      else if (dollarQuote) i = endOf(sql, dollarQuote, i + dollarQuote.length);
      else literal = false;
    }
  }
  return rows;
}

const matchAt = (sticky: RegExp, text: string, at: number): string => {
  sticky.lastIndex = at;
  return sticky.exec(text)?.[0] ?? "";
};

/** Index of the last character of `mark`, searched from `from`; the end of the text if it is missing. */
const endOf = (text: string, mark: string, from: number): number => {
  const at = text.indexOf(mark, from);
  return at < 0 ? text.length : at + mark.length - 1;
};

export function sqlHasData(path: string, sql: string): boolean {
  if (sql.startsWith(LFS_POINTER) || COPY_ROWS.test(sql)) return true;
  const limit =
    MIGRATION_FOLDER.test(path) && !DUMP_HEADER.test(sql)
      ? MIGRATION_ROW_LIMIT
      : 0;
  return countInsertedRows(sql) > limit;
}

export function categoryOf(
  path: string,
  read: () => string
): Category | undefined {
  if (/\.sql$/i.test(path))
    return sqlHasData(path, read()) ? "sql-rows" : undefined;
  return EXTENSIONS.find(([, extension]) => extension.test(path))?.[0];
}

export function parseExceptions(text: string): Exception[] {
  const list: unknown = (JSON.parse(text) as { exceptions?: unknown } | null)
    ?.exceptions;
  if (!Array.isArray(list)) throw new Error('expected {"exceptions": [...]}');
  return list.map((entry: Partial<Exception>, i) => {
    const fail = (why: string): never => {
      throw new Error(`exceptions[${i}]: ${why}`);
    };
    const { path, files, reason, ...rest } = entry ?? {};
    if (
      typeof path !== "string" ||
      !path ||
      /^\/|(^|\/)\.\.(\/|$)|[*?]/.test(path)
    )
      return fail("path must be a relative path without wildcards");
    if (typeof reason !== "string" || !reason.trim())
      return fail(`${path}: reason is missing`);
    if (
      path.endsWith("/")
        ? !Number.isInteger(files) || files! < 1
        : files !== undefined
    )
      return fail(
        `${path}: a folder needs "files" (how many data files it covers), a file must not have it`
      );
    if (Object.keys(rest).length)
      return fail(`${path}: unknown key ${Object.keys(rest)[0]}`);
    return entry as Exception;
  });
}

/** `open`: findings without an exception. `stale`: exceptions that cover nothing, or a folder whose file count changed. */
export function judge(
  found: readonly Finding[],
  exceptions: readonly Exception[]
): { open: Finding[]; stale: string[] } {
  const covers = (e: Exception, f: Finding): boolean =>
    e.path.endsWith("/") ? f.path.startsWith(e.path) : f.path === e.path;
  const stale: string[] = [];
  for (const e of exceptions) {
    const n = found.filter((f) => covers(e, f)).length;
    if (n !== (e.files ?? 1))
      stale.push(
        `${e.path}: covers ${n} data file(s), the exception says ${e.files ?? 1}`
      );
  }
  return {
    open: found.filter((f) => !exceptions.some((e) => covers(e, f))),
    stale
  };
}

function readSql(path: string): string {
  const bytes = readFileSync(path);
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe; // SQL Server Management Studio writes scripts as UTF-16
  return new TextDecoder(utf16 ? "utf-16le" : "utf-8").decode(bytes);
}

function main(): number {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"]);
  if (listed.exitCode !== 0)
    throw new Error("git ls-files failed; run this in a git repository");
  const found: Finding[] = [];
  for (const path of listed.stdout.toString().split("\0")) {
    if (!path) continue;
    const category = categoryOf(path, () => readSql(path));
    if (category) found.push({ path, category });
  }
  const exceptions = existsSync(EXCEPTIONS_PATH)
    ? parseExceptions(readFileSync(EXCEPTIONS_PATH, "utf8"))
    : [];
  const { open, stale } = judge(found, exceptions);
  for (const f of open.slice(0, 200))
    console.log(`  ${f.path} [${f.category}]`);
  if (open.length > 200) console.log(`  ... and ${open.length - 200} more`);
  for (const s of stale) console.log(`  stale exception: ${s}`);
  console.log(
    `data-file-check: ${found.length} data file(s), ${found.length - open.length} covered by an exception, ${open.length} open, ${stale.length} stale exception(s)`
  );
  if (!open.length && !stale.length) return 0;
  console.log(
    `FAILED: remove the file from git, or list it with a reason in ${EXCEPTIONS_PATH}. Data that is already in the history needs the incident procedure.`
  );
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(
      `data-file-check: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 2;
  }
}

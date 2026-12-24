#!/usr/bin/env bun
/**
 * Fails when git tracks a data file: SQL with inserted rows, a database or its backup, a table, or an archive
 * (internal cross-portfolio standard DL-140). Secret scanners do not look for these.
 *
 *   bun tools/ci/data-files/data-file-check.ts                       run in the repository root
 *   bun tools/ci/data-files/data-file-check.ts --range main..HEAD    also find data that these commits add and take out again
 *
 * Reads tracked files only, on disk and in git where the two differ. Prints paths and categories, never content.
 * Files that belong in git are listed with a reason in tools/ci/data-files/exceptions.json.
 * Exit codes: 0 pass, 1 a data file without an exception or a stale exception, 2 tool error (fails closed).
 */
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync
} from "node:fs";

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
    /\.(dump|dmp|pgdump|bak|backup|sqlite3?|db3?|duckdb|mdb|accdb|mdf|ndf|ldf|rdb|frm|ibd|myd|myi)$/i
  ],
  ["database", /\.(sqlite3?|db3?|duckdb)[-.](wal|shm|journal)$/i],
  ["table", /\.(csv|tsv|xls|xlsx|xlsm|xlsb|ods|dbf|parquet)$/i],
  ["archive", /\.(zip|tar|tgz|gz|tbz2?|tz2|bz2|txz|xz|lz4?|lzma|zst|7z|rar)$/i]
];
/** Also `people.sql.txt` and `people.sql.old`. In git, `.sql.md` is documentation and `.sql.go` is generated code. */
const SQL_NAME = /\.(sql|psql|pgsql|mysql)(\.(?!(md|go)$)\w+)?$/i;
/** First bytes in hex: "SQLite format 3" and "PGDMP"; gzip, zip, bzip2, xz, zstd, 7z and rar. */
const DATABASE_HEAD = /^(53514c69746520666f726d61742033|5047444d50)/;
const ARCHIVE_HEAD =
  /^(1f8b|504b0304|425a68|fd377a585a|28b52ffd|377abcaf|52617221)/;
const MIGRATION_FOLDER = /(^|\/)([^/]*migrations?|sqlscripts|sql)\//i;
const COPY_FOLDER = /(^|\/)[^/]*(backup|cadangan|dump|ekspor|export)[^/]*\//i;
const DUMP_TITLE =
  "(SQL dump|MariaDB dump|database dump|database cluster dump|dumped from|dumping data for)\\b";
const DUMP_HEADER = new RegExp(`^(--|#).*${DUMP_TITLE}`, "im");
/** In a file with another name `#` starts a heading or a comment. The second form is a dump of SQLite. */
const DUMP_IN_OTHER_FILE = new RegExp(
  `^--.*${DUMP_TITLE}|^PRAGMA foreign_keys=OFF;`,
  "im"
);
const COPY_ROWS = /^[ \t]*COPY[ \t]+[^;\n]+[ \t]FROM[ \t]+stdin\b/im;
const LFS_POINTER = "version https://git-lfs.github.com/spec/";

/** Unquoted words that a row of data may contain. Any other word is a column, a variable or a parameter. */
const CONSTANT =
  /^(NULL|TRUE|FALSE|DEFAULT|CURRENT_\w+|LOCALTIME|LOCALTIMESTAMP|SYSDATE)$/i;

/** Start of a statement that writes rows. After INSERT these words belong to a trigger, a policy or a grant. */
const WRITE =
  /(INSERT|UPSERT)\b(?!\s*([,;)]|(ON|OF|TO|WITH|AS|OR\s+(UPDATE|DELETE|TRUNCATE))\b))|MERGE\b|REPLACE\s+INTO\b/iy;
const END_OF_SELECT_LIST =
  /^(FROM|WHERE|UNION|EXCEPT|INTERSECT|MINUS|GROUP|HAVING|ORDER|LIMIT|OFFSET|FETCH|INTO|ON|RETURNING)$/i;
const TYPE_CAST =
  /::\s*("[^"]*"|\w+)(\.("[^"]*"|\w+))*(\s+(varying|precision|with(out)?\s+time\s+zone))?/iy;

/**
 * Rows that INSERT, REPLACE and MERGE statements write as literal values: a list after VALUES, also in a subquery, or a
 * select list without a column. A row with a placeholder (`$1`, `?`, `:name`) or a variable (`NEW.id`) belongs to a query
 * template or a function body and does not count.
 */
export function countInsertedRows(sql: string): number {
  // Statements are read one by one, so that a quote that was read wrong cannot hide the rows after it. A backslash
  // before a quote escapes it in MySQL and is plain text elsewhere, so both readings are tried and the fuller one counts.
  const parts = sql.split(
    /^(?=[ \t]*(?:INSERT|UPSERT|MERGE|REPLACE\s+INTO)\b)/im
  );
  let rows = 0;
  parts.forEach((part, i) => {
    rows += Math.max(
      ...[true, false].map((escapes) =>
        countRows(part, escapes, i < parts.length - 1)
      )
    );
  });
  return rows;
}

/** The statement itself, or one pair of brackets in it. */
interface Level {
  kind: "" | "values" | "row" | "select";
  /** The row or the select list has no column, variable or parameter so far. */
  constant: boolean;
  /** A value was just read. A word that follows is its alias. */
  operand: boolean;
}

function countRows(
  sql: string,
  backslashEscapes: boolean,
  insertFollows: boolean
): number {
  const level = (kind: Level["kind"]): Level => ({
    kind,
    constant: true,
    operand: false
  });
  let stack = [level("")],
    firstWord = "",
    writes = false,
    found = 0,
    rows = 0;
  const list = (): Level | undefined =>
    stack.findLast((l) => l.kind === "row" || l.kind === "select");
  const notConstant = (): void => {
    const l = list();
    if (l) l.constant = false;
  };
  const endSelect = (l: Level): void => {
    if (l.kind !== "select") return;
    if (l.constant && l.operand) found++;
    l.kind = "";
  };
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!,
      at = stack.at(-1)!;
    if (c === "-" && sql[i + 1] === "-") i = endOf(sql, "\n", i);
    else if (c === "/" && sql[i + 1] === "*") i = endOf(sql, "*/", i + 2);
    else if (c === "'" || c === '"' || c === "`") {
      // A doubled quote closes and reopens the literal, so it needs no special case.
      for (i++; i < sql.length && sql[i] !== c; i++)
        if (backslashEscapes && sql[i] === "\\") i++;
      at.operand = true;
    } else if (/\d/.test(c)) {
      i += matchAt(/[\w.]+/y, sql, i).length - 1;
      at.operand = true;
    } else if (/[A-Za-z_]/.test(c)) {
      const word = matchAt(/\w+/y, sql, i),
        write = matchAt(WRITE, sql, i),
        inside = list();
      i += word.length - 1;
      const next = matchAt(/\s*\S\w*/y, sql, i + 1).trim();
      firstWord ||= word.toUpperCase();
      const constant = CONSTANT.test(word),
        beforeValue = /^['"([]/.test(next); // a function or a type
      if (inside?.kind === "row") {
        if (inside === at && !constant && !beforeValue) notConstant();
      } else if (
        write ||
        /^SELECT$/i.test(word) ||
        (/^VALUES?$/i.test(word) && !inside)
      ) {
        endSelect(at);
        writes ||= write !== "";
        Object.assign(
          at,
          level(write ? "" : /^SELECT$/i.test(word) ? "select" : "values")
        );
      } else if (at.kind === "values") {
        if (!/^ROW$/i.test(word)) at.kind = "";
      } else if (at.kind === "select" && END_OF_SELECT_LIST.test(word)) {
        const fromTable = /^FROM$/i.test(word) && !/^DUAL$/i.test(next);
        if (fromTable) at.constant = false;
        endSelect(at);
        if (fromTable) notConstant(); // the list around this subquery
      } else if (inside && !at.operand && !(beforeValue && !constant)) {
        if (!constant) notConstant();
        at.operand = true;
      }
    } else if (c === "(") stack.push(level(at.kind === "values" ? "row" : ""));
    else if (c === ")") {
      endSelect(at);
      if (at.kind === "row" && at.constant) found++;
      if (stack.length > 1) stack.pop();
      stack.at(-1)!.operand = true;
    } else if (c === ";") {
      stack.forEach(endSelect);
      if (writes) rows += found;
      stack = [level("")];
      firstWord = "";
      writes = false;
      found = 0;
    } else if (c === ",") at.operand = false;
    else if (c === "]") at.operand = true;
    else if (!/[\s[]/.test(c)) {
      const typeCast = matchAt(TYPE_CAST, sql, i),
        dollarQuote = at.operand ? "" : matchAt(/\$([A-Za-z_]\w*)?\$/y, sql, i);
      if (list() && typeCast) i += typeCast.length - 1;
      else if (list() && dollarQuote) {
        i = endOf(sql, dollarQuote, i + dollarQuote.length);
        at.operand = true;
      } else {
        if ("$:?@%{".includes(c) || (c === "*" && !at.operand)) notConstant();
        if (at.kind === "values") at.kind = "";
        at.operand = false;
      }
    }
  }
  stack.forEach(endSelect);
  return rows + (writes || (insertFollows && firstWord === "WITH") ? found : 0);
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
    MIGRATION_FOLDER.test(path) &&
    !COPY_FOLDER.test(path) &&
    !DUMP_HEADER.test(sql)
      ? MIGRATION_ROW_LIMIT
      : 0;
  return countInsertedRows(sql) > limit;
}

/** SQL Server tools write UTF-16, often without a byte order mark. In UTF-16 plain SQL has a zero in every second byte. */
function decodeSql(bytes: Uint8Array): string {
  const sample = bytes.subarray(0, 4096),
    zeros: [number, number] = [0, 0],
    mark = Buffer.from(sample.subarray(0, 2)).toString("hex");
  sample.forEach((byte, i) => {
    if (byte === 0) zeros[(i % 2) as 0 | 1]++;
  });
  const littleEndian = mark === "fffe" || zeros[1] > sample.length / 4,
    bigEndian = mark === "feff" || zeros[0] > sample.length / 4;
  return new TextDecoder(
    littleEndian ? "utf-16le" : bigEndian ? "utf-16be" : "utf-8"
  ).decode(bytes);
}

/** `read` returns the first bytes of the file, or all of it without a number. */
export function categoryOf(
  path: string,
  read: (bytes?: number) => Uint8Array
): Category | undefined {
  const named = EXTENSIONS.find(([, extension]) => extension.test(path))?.[0];
  if (named) return named;
  const head = Buffer.from(read(1024)),
    hex = head.toString("hex", 0, 16),
    isSql = SQL_NAME.test(path);
  if (DATABASE_HEAD.test(hex)) return "database";
  // Documents and packages are archives too, so other extensions are left alone.
  if (ARCHIVE_HEAD.test(hex) && (isSql || !/\.[^./]+$/.test(path)))
    return "archive";
  if (!isSql && !DUMP_IN_OTHER_FILE.test(head.toString("latin1")))
    return undefined;
  return sqlHasData(path, decodeSql(read())) ? "sql-rows" : undefined;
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

const covers = (e: Exception, f: Finding): boolean =>
  e.path.endsWith("/") ? f.path.startsWith(e.path) : f.path === e.path;

/** `open`: findings without an exception. `stale`: exceptions that cover nothing, or a folder whose file count changed. */
export function judge(
  found: readonly Finding[],
  exceptions: readonly Exception[]
): { open: Finding[]; stale: string[] } {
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

function git(args: string[], stdin = ""): Buffer {
  const { exitCode, stdout } = Bun.spawnSync(["git", ...args], {
    stdin: Buffer.from(stdin)
  });
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return stdout;
}

/** Tracked files with their blob. Links and submodules have no content of their own. */
function trackedFiles(): Map<string, string> {
  const entries = git(["ls-files", "-s", "-z"])
    .toString()
    .split("\0")
    .flatMap((line) => /^100\d+ (\w+) \d\t(.*)$/s.exec(line) ?? []);
  const files = new Map<string, string>();
  for (let i = 0; i < entries.length; i += 3)
    files.set(entries[i + 2]!, entries[i + 1]!);
  return files;
}

function readFile(path: string, bytes?: number): Uint8Array {
  if (bytes === undefined) return readFileSync(path);
  const file = openSync(path, "r"),
    buffer = new Uint8Array(bytes);
  try {
    return buffer.subarray(0, readSync(file, buffer, 0, bytes, 0));
  } finally {
    closeSync(file);
  }
}

interface Version {
  path: string;
  blob: string;
}

/** Tracked data files. A file that is changed or missing on disk is also read as git has it, because a commit has that version. */
function trackedData(tracked: Map<string, string>): Finding[] {
  // Unlike `diff-files`, `diff` compares content, so a copied checkout with new file times is not read twice.
  const changed = new Set(
    git(["--no-optional-locks", "diff", "--name-only", "-z"])
      .toString()
      .split("\0")
  );
  const found: Finding[] = [],
    unlikeDisk: Version[] = [];
  for (const [path, blob] of tracked) {
    const onDisk =
      lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
    const category = onDisk
      ? categoryOf(path, (bytes) => readFile(path, bytes))
      : undefined;
    if (category) found.push({ path, category });
    else if (!onDisk || changed.has(path)) unlikeDisk.push({ path, blob });
  }
  return [...found, ...dataInGit(unlikeDisk)];
}

/**
 * Data files that the commits of `range` wrote and that are gone or changed now. After a merge the history still has them.
 * A file in `current` was already judged, with its exception. That holds for its older versions and for its older name.
 */
function replacedFiles(
  range: string,
  tracked: Map<string, string>,
  current: readonly Finding[]
): Finding[] {
  // `-c` shows of a merge commit only what differs from every parent. The rest came with a commit that is read itself.
  const log = git([
    "log",
    "-c",
    "--format=",
    "--raw",
    "-z",
    "--no-abbrev",
    "--no-renames",
    "--diff-filter=d",
    range,
    "--"
  ])
    .toString()
    .split("\0");
  const names = new Set(current.map((f) => f.path)),
    blobs = new Set(current.map((f) => tracked.get(f.path)));
  const written = new Map<string, Version>();
  for (let i = 0; i + 1 < log.length; i += 2) {
    // One colon, one mode and one blob for each parent, then the mode and the blob of the commit.
    const fields = log[i]!.trim().split(" "),
      path = log[i + 1]!,
      parents = fields[0]!.lastIndexOf(":") + 1,
      blob = fields[2 * parents + 1]!;
    if (parents < 1 || fields.length !== 2 * parents + 3)
      throw new Error("git log answered in an unknown form");
    if (
      fields[parents]!.startsWith("100") &&
      tracked.get(path) !== blob &&
      !names.has(path) &&
      !blobs.has(blob)
    )
      written.set(`${blob} ${path}`, { path, blob });
  }
  return [
    ...new Map(
      dataInGit([...written.values()]).map((f) => [f.path, f])
    ).values()
  ];
}

/** Reads in groups: the history of a large merge can hold gigabytes, and Bun misreads an answer above 2 GB. */
function dataInGit(files: readonly Version[]): Finding[] {
  const found: Finding[] = [];
  for (let i = 0; i < files.length; i += 500) {
    const group = files.slice(i, i + 500),
      contents = readBlobs([...new Set(group.map((f) => f.blob))]);
    for (const { path, blob } of group) {
      const content = contents.get(blob)!,
        category = categoryOf(path, (bytes) => content.subarray(0, bytes));
      if (category) found.push({ path, category });
    }
  }
  return found;
}

function readBlobs(ids: string[]): Map<string, Uint8Array> {
  const out = git(["cat-file", "--batch"], ids.map((id) => `${id}\n`).join(""));
  const blobs = new Map<string, Uint8Array>();
  for (let start = 0; start < out.length;) {
    const headerEnd = out.indexOf("\n", start),
      [id, , size] = out.toString("latin1", start, headerEnd).split(" ");
    if (!size) throw new Error(`git has no object ${id}`);
    start = headerEnd + 1 + Number(size) + 1;
    blobs.set(id!, out.subarray(headerEnd + 1, start - 1));
  }
  return blobs;
}

function main(args: string[]): number {
  const [option, range] = args;
  if (args.length && (args.length !== 2 || option !== "--range" || !range))
    throw new Error("usage: data-file-check.ts [--range <from>..<to>]");
  const tracked = trackedFiles(),
    found = trackedData(tracked);
  const exceptions = existsSync(EXCEPTIONS_PATH)
    ? parseExceptions(readFileSync(EXCEPTIONS_PATH, "utf8"))
    : [];
  const { open, stale } = judge(found, exceptions);
  const replaced = range ? replacedFiles(range, tracked, found) : [];
  const lines = [
    ...open.map((f) => `${f.path} [${f.category}]`),
    ...replaced.map(
      (f) => `${f.path} [${f.category}], only in the history of ${range}`
    )
  ];
  for (const line of lines.slice(0, 200)) console.log(`  ${line}`);
  if (lines.length > 200) console.log(`  ... and ${lines.length - 200} more`);
  for (const s of stale) console.log(`  stale exception: ${s}`);
  console.log(
    `data-file-check: ${found.length} data file(s), ${found.length - open.length} covered by an exception, ${open.length} open, ${replaced.length} only in the history, ${stale.length} stale exception(s)`
  );
  if (!lines.length && !stale.length) return 0;
  console.log(
    `FAILED: remove the file from git, or list it with a reason in ${EXCEPTIONS_PATH}. Data that is already in the history needs the incident procedure.`
  );
  if (replaced.length)
    console.log(
      "A file that a later commit took out stays readable in the history after a merge. Continue on a new branch without that commit."
    );
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `data-file-check: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 2;
  }
}

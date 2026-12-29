/**
 * The executor ADR-0094 deferred — Issue #557.
 *
 * `subject-data-plan.ts` decides WHICH tables a request touches and how each
 * binds to the person. This file is the part that actually talks to the
 * database, and it is deliberately the boring half: every interesting decision
 * was already made by a descriptor its owning module declared.
 *
 * ## Identifiers are interpolated, and that is not a SQL-injection hole
 *
 * Table and column names cannot be bound as parameters, so they are
 * interpolated into the statement. What makes that safe here is not escaping
 * but PROVENANCE: every identifier comes from a `SubjectDataDescriptor`
 * declared in a `module.ts` — TypeScript source, not user input — and
 * `subject-data:registry:check` has already resolved each one against `sql/`.
 * `assertSafeIdentifier` is the belt to that braces: it refuses anything that
 * is not `[a-z_][a-z0-9_]*`, so a descriptor that ever did carry punctuation
 * fails loudly here instead of quietly composing a statement.
 *
 * The values — the subject's ids, the tenant id — are bound, always.
 *
 * ## The tenant predicate is written explicitly, under RLS
 *
 * Every statement carries `WHERE <tenantColumn> = ${tenantId}` even though
 * FORCE RLS would enforce it anyway. That is the rule this repo already learned
 * the hard way (ADR-0087 follow-up): a script that leans on RLS alone is one
 * `SET ROLE` away from touching every tenant, and the predicate costs nothing.
 */
import type {
  SubjectPlan,
  SubjectPlanEntry,
  SubjectPlanMatch
} from "../domain/subject-data-plan";
import { erasureTargets } from "../domain/subject-data-plan";
import { listModules } from "../../index";
import { collectAllLifecycleDescriptorTables } from "../domain/infrastructure-lifecycle-registry";
import { isLegalHoldActive } from "../domain/legal-hold";
import { legalHoldGuardPortAdapter } from "./legal-hold-guard-port-adapter";
import { fetchActiveLegalHoldsForSweep } from "./legal-hold-service";

/** `[a-z_][a-z0-9_]*` and nothing else. See this file's header. */
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export function assertSafeIdentifier(identifier: string): string {
  if (!SAFE_IDENTIFIER.test(identifier)) {
    throw new Error(
      `Unsafe SQL identifier from a subject-data descriptor: ${JSON.stringify(identifier)}. ` +
        "Descriptors are code-declared and `subject-data:registry:check` resolves them against sql/, so this means the registry itself is wrong."
    );
  }

  return identifier;
}

/**
 * Validate, then DOUBLE-QUOTE.
 *
 * No exportable table has a reserved-word column today — checked, not assumed.
 * But `order`, `user`, `end` and `default` are all plausible column names, and
 * an unquoted one would make this engine throw for that table only, at runtime,
 * in a privacy request. Quoting costs nothing here because every identifier is
 * already lowercase `[a-z_][a-z0-9_]*`, which is exactly what an unquoted
 * identifier folds to — so the quoted form names the same column, always.
 */
function quoted(identifier: string): string {
  return `"${assertSafeIdentifier(identifier)}"`;
}

export type ColumnType = {
  column: string;
  dataType: string;
  /** Whether the column accepts NULL — the erasure's answer for a type no sentinel fits (ADR-0108). */
  nullable?: boolean;
};

/**
 * Column names and types for the planned tables, read from `information_schema`
 * inside the same transaction.
 *
 * Not from `sql/` — a server must not parse migrations at runtime, and the
 * catalogue is the only source that cannot disagree with the database it is
 * about to write to. One query for every table in the plan, not one per table.
 *
 * `= ANY(sql.array(...))` rather than `IN ${sql(...)}`: this repo binds list
 * parameters exactly one way, and a bare interpolated array arrives as a
 * comma-joined STRING (a 22P02 at runtime, invisible in review).
 */
export async function loadColumnTypes(
  tx: Bun.SQL,
  tableNames: readonly string[]
): Promise<Map<string, ColumnType[]>> {
  const byTable = new Map<string, ColumnType[]>();

  if (tableNames.length === 0) {
    return byTable;
  }

  const rows = (await tx`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = ANY(${tx.array(tableNames.map(assertSafeIdentifier), "text")})
    ORDER BY table_name, ordinal_position
  `) as {
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }[];

  for (const row of rows) {
    const list = byTable.get(row.table_name) ?? [];
    list.push({
      column: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable === "YES"
    });
    byTable.set(row.table_name, list);
  }

  return byTable;
}

/**
 * Which of the planned tables' columns sit under a UNIQUE index — read from
 * `pg_index` in the same transaction, for the same reason `loadColumnTypes`
 * reads `information_schema` (ADR-0108).
 *
 * DERIVED rather than declared. A `unique: true` flag on the descriptor would
 * be a second copy of the schema, maintained by hand, in a file whose author
 * has no reason to look at index definitions — and the failure mode of a stale
 * copy is a `23505` in the middle of an erasure whose request has already been
 * claimed.
 *
 * Partial indexes count. `awcms_invitations`'s uniqueness is
 * `(tenant_id, login_identifier) WHERE status = 'pending'`, and two pending
 * invitations from the same person are exactly the case that collides.
 * Expression indexes are ignored (`attnum = 0`), which is safe in the
 * conservative direction only if no future unique index is built on an
 * expression over an anonymised column — worth knowing, and not the case today.
 */
export async function loadUniqueColumns(
  tx: Bun.SQL,
  tableNames: readonly string[]
): Promise<Map<string, Set<string>>> {
  const byTable = new Map<string, Set<string>>();

  if (tableNames.length === 0) {
    return byTable;
  }

  const rows = (await tx`
    SELECT cls.relname AS table_name, att.attname AS column_name
    FROM pg_index idx
    JOIN pg_class cls ON cls.oid = idx.indrelid
    JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
    JOIN pg_attribute att
      ON att.attrelid = cls.oid
     AND att.attnum = ANY(idx.indkey::smallint[])
    WHERE idx.indisunique
      AND nsp.nspname = current_schema()
      AND cls.relname = ANY(${tx.array(tableNames.map(assertSafeIdentifier), "text")})
  `) as { table_name: string; column_name: string }[];

  for (const row of rows) {
    const set = byTable.get(row.table_name) ?? new Set<string>();
    set.add(row.column_name);
    byTable.set(row.table_name, set);
  }

  return byTable;
}

/**
 * Types an anonymising UPDATE may overwrite with a sentinel string.
 *
 * Deliberately a short allow-list. Writing `'[erased]'` into a `uuid`,
 * `integer` or `inet` column aborts the transaction, so an erasure would fail
 * whole rather than partially — and a descriptor that names a non-text column
 * as redactable is a mistake this skips over and REPORTS rather than one that
 * takes the request down.
 */
const ANONYMISABLE_TYPES = new Set([
  "text",
  "character varying",
  "character",
  "citext"
]);

/** JSON document types, emptied rather than sentinel-written — see the anonymise branch. */
const JSON_TYPES = new Set(["json", "jsonb"]);

/** What an anonymised text column holds. Not empty string: an operator reading the row must be able to tell "erased" from "never set". */
export const ANONYMIZED_TEXT = "[erased]";

export type WithheldValues = { column: string; rows: number };

export type SubjectTableExport = {
  key: string;
  tableName: string;
  ownerModuleKey: string;
  /** Columns held back — carried so the report can SAY what it withheld. */
  redactedColumns: readonly string[];
  /**
   * Only for a table with `releasableColumns` (Issue #2407): in how many of
   * `rows` each such column is still held back. Counts, never values.
   */
  withheldValues?: readonly WithheldValues[];
  /** Rows that ARE the person's (matched through a `subject` column), every non-redacted column. */
  rows: readonly Record<string, unknown>[];
  /**
   * Rows that only NAME the person as an actor (`created_by`, `invited_by`,
   * `reviewed_by`...) and are somebody else's (Issue #1845, contract 4.23.0):
   * METADATA only. The id, the matched stamp, the timestamps and the
   * descriptor's `actorRowColumns`; never a name, an address or free text of the
   * other party. A row that also matches through a `subject` column is in
   * `rows`, once, and not here.
   */
  actorStampedRows: readonly Record<string, unknown>[];
  /**
   * Finding C5 — this table filled the row cap, so the export is INCOMPLETE for
   * it.
   *
   * Reported, never swallowed, and that is the whole reason a cap is acceptable
   * here at all. A subject-access export that quietly returned the first N rows
   * would answer a legal obligation with a number dressed as an answer —
   * strictly worse than the unbounded read it replaced, which was at least
   * honest. `redactedColumns` already establishes the shape: the report says
   * what it held back.
   */
  truncated: boolean;
};

/**
 * Finding C5 — the export ran 49 reads with no LIMIT, buffering every row of
 * every registered table into one interactive HTTP response, inside one
 * transaction.
 *
 * The cap is a SAFETY VALVE, not a page size. It sits far above any real
 * subject's footprint; the point is that a pathological case — an automation
 * account named as actor on a million audit rows — degrades into a flagged,
 * incomplete report rather than a transaction that buffers a million rows and
 * then times out with nothing to show for it.
 *
 * There is deliberately no cursor. Paging a subject-access export would mean
 * the "complete answer" is assembled by a client across requests, and every
 * page boundary is a place where a partial answer can be mistaken for the whole
 * one. A flagged truncation says the true thing in one response.
 */
export const SUBJECT_EXPORT_ROW_LIMIT = 10_000;

export type SubjectExportOptions = {
  rowLimit?: number;
};

/**
 * The OR-ed `WHERE` clauses for a list of subject matches, as SQL text plus its
 * bound values.
 *
 * Several subject columns are OR-ed, not AND-ed. A row naming the person as
 * both actor and target is one row that appears once; requiring every column to
 * match would return nothing at all for the ordinary case where only one does.
 */
function matchClauses(
  matches: readonly SubjectPlanMatch[],
  firstParameterIndex: number
): { sql: string; values: string[] } {
  const values: string[] = [];
  const clauses = matches.map((match) => {
    const placeholder = `$${firstParameterIndex + values.length}`;
    values.push(match.value);

    return matchClause(match, placeholder, false);
  });

  return { sql: `(${clauses.join(" OR ")})`, values };
}

/**
 * One column's match, or its NEGATION. The negation is NULL-safe on purpose:
 * `col <> $1` is NULL (not true) for a row whose column is NULL, so the
 * actor-only read of an invitation nobody has accepted yet
 * (`accepted_tenant_user_id IS NULL`) would silently drop exactly the row it
 * exists to report.
 */
function matchClause(
  match: SubjectPlanMatch,
  placeholder: string,
  negate: boolean
): string {
  const column = quoted(match.column);

  if (match.match === "jsonb_array_contains") {
    // The one table that keeps a LIST of ids
    // (`awcms_tenant_auth_policies.break_glass_identity_ids`). `to_jsonb`
    // on a bound text value, so the id is still a parameter.
    const contains = `${column} @> to_jsonb(${placeholder}::text)`;

    return negate ? `NOT COALESCE(${contains}, false)` : contains;
  }

  return negate
    ? `${column} IS DISTINCT FROM ${placeholder}::uuid`
    : `${column} = ${placeholder}::uuid`;
}

/**
 * Instants only. NOT `date`: a calendar date on a table is usually a fact about
 * the row's own subject (`awcms_hr_employments.hired_on` / `terminated_on`), and
 * an actor-only row belongs to somebody else.
 */
const TIMESTAMP_TYPES = new Set([
  "timestamp with time zone",
  "timestamp without time zone"
]);

/**
 * The columns an actor-only row may carry (Issue #1845): an ALLOW-list built
 * from `id`, the descriptor's `actorRowColumns`, the table's timestamp columns
 * and the matched actor stamps (selected separately, see `readActorStampedRows`,
 * so a stamp holding SOMEBODY ELSE's id never rides along). Minus anything the
 * descriptor redacts.
 */
function actorRowColumnNames(
  entry: SubjectPlanEntry,
  columns: readonly ColumnType[]
): string[] {
  const redacted = new Set(entry.redactedColumns);
  const stamped = new Set(entry.actorMatches.map((match) => match.column));
  const extra = new Set(entry.actorRowColumns);

  return columns
    .filter(
      (column) =>
        !redacted.has(column.column) &&
        !stamped.has(column.column) &&
        (column.column === "id" ||
          extra.has(column.column) ||
          TIMESTAMP_TYPES.has(column.dataType))
    )
    .map((column) => column.column);
}

/**
 * Rows of ONE non-`via` entry that name the person ONLY through an actor
 * column: `<tenant> AND (any actor match) AND NOT (any subject match)`. Rows
 * with a subject match are the subject's and are read by the full-row query.
 *
 * Each matched stamp is selected as `CASE WHEN col = $subject THEN col END`, so
 * a row stamped by two people (`invited_by` = the subject, `revoked_by` = a
 * colleague) discloses the subject's own id and nothing about the colleague.
 */
async function readActorStampedRows(
  tx: Bun.SQL,
  tenantId: string,
  entry: SubjectPlanEntry,
  columns: readonly ColumnType[],
  limit: number,
  ids?: readonly string[]
): Promise<Record<string, unknown>[]> {
  if (entry.via || entry.actorMatches.length === 0) return [];

  const values: unknown[] = [tenantId];
  const next = (value: unknown): string => {
    values.push(value);

    return `$${values.length}`;
  };

  const actorClause = entry.actorMatches
    .map((match) => matchClause(match, next(match.value), false))
    .join(" OR ");
  const notSubject = entry.erasureMatches.map((match) =>
    matchClause(match, next(match.value), true)
  );
  const redacted = new Set(entry.redactedColumns);
  const selected = [
    ...actorRowColumnNames(entry, columns).map(quoted),
    // Only the equality stamps: a jsonb LIST of ids would carry other people.
    ...entry.actorMatches
      .filter(
        (match) =>
          match.match !== "jsonb_array_contains" && !redacted.has(match.column)
      )
      .map(
        (match) =>
          `CASE WHEN ${quoted(match.column)} = ${next(match.value)}::uuid ` +
          `THEN ${quoted(match.column)} END AS ${quoted(match.column)}`
      )
  ];
  const idClause = ids
    ? ` AND "id" = ANY(${next(`{${ids.join(",")}}`)}::uuid[])`
    : "";

  return (await tx.unsafe(
    `SELECT ${selected.join(", ")} FROM ${quoted(entry.tableName)} ` +
      `WHERE ${quoted(entry.tenantColumn)} = $1::uuid AND (${actorClause})` +
      `${notSubject.map((clause) => ` AND ${clause}`).join("")}${idClause} ` +
      `LIMIT ${next(limit)}`,
    values
  )) as Record<string, unknown>[];
}

/**
 * The `WHERE` fragment matching a row to the subject.
 *
 * A `via` entry (ADR-0142) matches through its parent:
 * `<column> IN (SELECT id FROM <parent> WHERE <tenant> = $1 AND <parent match>)`.
 * The tenant predicate is repeated INSIDE the subquery, for the same reason it
 * is written at all under RLS: a statement that leans on policy alone is one
 * `SET ROLE` from another tenant. Soft-deleted parents are deliberately not
 * filtered out - a person's terminated employment is still their history.
 */
function subjectPredicate(
  entry: SubjectPlanEntry,
  firstParameterIndex: number
): { sql: string; values: string[] } {
  if (entry.via) {
    if (entry.via.parentMatches.length === 0) {
      throw new Error(
        `Subject-data entry ${entry.key} reaches the subject through a join but binds no parent column.`
      );
    }

    const inner = matchClauses(entry.via.parentMatches, firstParameterIndex);

    return {
      sql:
        `${quoted(entry.via.column)} IN (SELECT "id" FROM ${quoted(entry.via.parentTableName)} ` +
        `WHERE ${quoted(entry.via.parentTenantColumn)} = $1::uuid AND ${inner.sql})`,
      values: inner.values
    };
  }

  // An erasure writes, and an export returns WHOLE, only the rows that ARE the
  // person's (Issues #1834, #1845): a row that merely carries the person's id as
  // an actor stamp belongs to somebody else (a supplier they once edited, an
  // invitation they sent). There is deliberately no mode that matches through
  // the actor stamps: the export reads those rows separately, as metadata
  // (`readActorStampedRows`). An entry with no subject column cannot be erased
  // at all; that is a registry error (`subject-data:registry:check`), and here
  // it fails closed instead of writing nothing and reporting success.
  if (entry.erasureMatches.length === 0) {
    throw new Error(
      `Subject-data entry ${entry.key} reads or writes whole rows but names no subject-kind column; refusing to match through actor stamps.`
    );
  }

  return matchClauses(entry.erasureMatches, firstParameterIndex);
}

/**
 * The SELECT list of a whole-row read: every column that is not redacted, and
 * each releasable column as a `CASE` on the column that records its release, so
 * a value nobody released does not leave the database.
 */
function wholeRowColumns(
  entry: SubjectPlanEntry,
  columns: readonly ColumnType[]
): string[] {
  const redacted = new Set(entry.redactedColumns);
  const names = new Set(columns.map((column) => column.column));
  const released = entry.releasableColumns
    .filter(
      (release) =>
        names.has(release.column) && names.has(release.releasedWhenSet)
    )
    .map(
      (release) =>
        `CASE WHEN ${quoted(release.releasedWhenSet)} IS NOT NULL ` +
        `THEN ${quoted(release.column)} END AS ${quoted(release.column)}`
    );

  return [
    ...columns
      .map((column) => column.column)
      .filter((column) => !redacted.has(column))
      .map(quoted),
    ...released
  ];
}

/**
 * Drops the empty member of every value that was not released and says what
 * the table still holds back: the number of rows per releasable column, and
 * `redactedColumns` without a column that no row withholds.
 */
export function applyColumnReleases(
  entry: SubjectPlanEntry,
  rows: readonly Record<string, unknown>[]
): {
  rows: Record<string, unknown>[];
  redactedColumns: readonly string[];
  withheldValues?: WithheldValues[];
} {
  if (entry.releasableColumns.length === 0) {
    return { rows: [...rows], redactedColumns: entry.redactedColumns };
  }

  const isHeld = (row: Record<string, unknown>, releasedWhenSet: string) =>
    row[releasedWhenSet] === null || row[releasedWhenSet] === undefined;
  const cleaned = rows.map((row) => {
    const copy = { ...row };

    for (const release of entry.releasableColumns) {
      if (isHeld(row, release.releasedWhenSet)) delete copy[release.column];
    }

    return copy;
  });
  const withheldValues = entry.releasableColumns.map((release) => ({
    column: release.column,
    rows: rows.filter((row) => isHeld(row, release.releasedWhenSet)).length
  }));
  const releasedEverywhere = new Set(
    withheldValues
      .filter((held) => rows.length > 0 && held.rows === 0)
      .map((held) => held.column)
  );

  return {
    rows: cleaned,
    redactedColumns: entry.redactedColumns.filter(
      (column) => !releasedEverywhere.has(column)
    ),
    withheldValues
  };
}

/**
 * Read every exportable table for this subject.
 *
 * Redacted columns are excluded by SELECTing the complement rather than by
 * deleting keys afterwards. Filtering after the read means the values were in
 * the process, in whatever the driver logged, and one forgotten `delete` away
 * from the response — and a token hash that reaches the report is not a bug you
 * find by reading the diff.
 */
export async function readSubjectExport(
  tx: Bun.SQL,
  tenantId: string,
  plan: SubjectPlan,
  columnTypes: ReadonlyMap<string, ColumnType[]>,
  options: SubjectExportOptions = {}
): Promise<SubjectTableExport[]> {
  const rowLimit = options.rowLimit ?? SUBJECT_EXPORT_ROW_LIMIT;
  const results: SubjectTableExport[] = [];

  for (const entry of plan.exportEntries) {
    const table = quoted(entry.tableName);
    const tenantColumn = quoted(entry.tenantColumn);
    const tableColumns = columnTypes.get(entry.tableName) ?? [];
    const selected = wholeRowColumns(entry, tableColumns);

    // Every column redacted means the row has nothing left to disclose. Reading
    // it would return a count dressed as content.
    if (selected.length === 0) {
      results.push({
        key: entry.key,
        tableName: entry.tableName,
        ownerModuleKey: entry.ownerModuleKey,
        redactedColumns: entry.redactedColumns,
        rows: [],
        actorStampedRows: [],
        // Nothing was read, so nothing was cut short. `false` here is a fact,
        // not a default.
        truncated: false
      });
      continue;
    }

    // WHOLE rows: only those that ARE the person's. A `via` entry reaches the
    // person through its parent's subject columns, so it always has a predicate.
    let rows: Record<string, unknown>[] = [];

    if (entry.via || entry.erasureMatches.length > 0) {
      const predicate = subjectPredicate(entry, 2);
      // `rowLimit + 1` is what makes `truncated` truthful rather than a guess:
      // reading exactly the limit cannot distinguish "there were exactly N" from
      // "there were more". One extra row answers it, and is discarded.
      const limitPlaceholder = `$${2 + predicate.values.length}`;
      rows = (await tx.unsafe(
        `SELECT ${selected.join(", ")} FROM ${table} ` +
          `WHERE ${tenantColumn} = $1::uuid AND ${predicate.sql} ` +
          `LIMIT ${limitPlaceholder}`,
        [tenantId, ...predicate.values, rowLimit + 1]
      )) as Record<string, unknown>[];
    }

    let truncated = rows.length > rowLimit;
    if (truncated) rows = rows.slice(0, rowLimit);

    // The rows that only STAMP the person, as metadata (Issue #1845). They share
    // the one row budget: whatever the whole rows left over, plus one to tell
    // "exactly full" from "cut short".
    const budget = rowLimit - rows.length;
    let actorStampedRows = await readActorStampedRows(
      tx,
      tenantId,
      entry,
      tableColumns,
      budget + 1
    );

    if (actorStampedRows.length > budget) {
      truncated = true;
      actorStampedRows = actorStampedRows.slice(0, budget);
    }

    results.push({
      key: entry.key,
      tableName: entry.tableName,
      ownerModuleKey: entry.ownerModuleKey,
      ...applyColumnReleases(entry, rows),
      actorStampedRows,
      truncated
    });
  }

  return results;
}

/**
 * Re-read specific rows of ONE planned table by id, with the same redaction as
 * {@link readSubjectExport} (Issue #1018, audit M2): the replay of a stored
 * export stores no payroll rows, only their ids, and gets the rows back here.
 *
 * The tenant predicate is explicit, and the SUBJECT predicate is kept as well,
 * so an id in a tampered stored body cannot read a row that is not the
 * subject's.
 */
export async function readSubjectRowsByIds(
  tx: Bun.SQL,
  tenantId: string,
  entry: SubjectPlanEntry,
  columnTypes: ReadonlyMap<string, ColumnType[]>,
  ids: readonly string[]
): Promise<{
  rows: Record<string, unknown>[];
  actorStampedRows: Record<string, unknown>[];
}> {
  // Bound as one Postgres array literal. Ids come from a stored body, so each
  // is checked to be a UUID before it is placed in the literal.
  const safeIds = ids.filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  );

  if (safeIds.length === 0) return { rows: [], actorStampedRows: [] };

  const tableColumns = columnTypes.get(entry.tableName) ?? [];
  const selected = wholeRowColumns(entry, tableColumns);

  if (selected.length === 0) return { rows: [], actorStampedRows: [] };

  // An id in a stored body is a request to read ONE row, and the row's class is
  // decided here, again, from the database: a row the person only stamped comes
  // back as metadata whatever the stored body says it was (Issue #1845).
  let rows: Record<string, unknown>[] = [];

  if (entry.via || entry.erasureMatches.length > 0) {
    const predicate = subjectPredicate(entry, 2);
    const idsPlaceholder = `$${2 + predicate.values.length}`;

    rows = (await tx.unsafe(
      `SELECT ${selected.join(", ")} FROM ${quoted(entry.tableName)} ` +
        `WHERE ${quoted(entry.tenantColumn)} = $1::uuid ` +
        `AND "id" = ANY(${idsPlaceholder}::uuid[]) ` +
        `AND ${predicate.sql}`,
      [tenantId, ...predicate.values, `{${safeIds.join(",")}}`]
    )) as Record<string, unknown>[];
  }

  return {
    rows,
    actorStampedRows: await readActorStampedRows(
      tx,
      tenantId,
      entry,
      tableColumns,
      safeIds.length,
      safeIds
    )
  };
}

export type SubjectErasureOutcome = {
  key: string;
  tableName: string;
  erasure: SubjectPlanEntry["erasure"];
  rowsAffected: number;
};

export type SubjectErasureOptions = {
  /**
   * The tenant user who APPROVED the erasure: stamped as the revoker of a row
   * the `status_transition_then_purge` mode revokes. REQUIRED, with no fallback
   * (audit LOW-5 of #1914): a revocation that names nobody, or the account it
   * is revoking, is a record that cannot say who decided it. The approval route
   * passes the checker; a caller with no actor has no business erasing.
   */
  revokedByTenantUserId: string;
};

export type SubjectErasureResult = {
  outcomes: readonly SubjectErasureOutcome[];
  /**
   * Columns a descriptor named as redactable that this engine did NOT write,
   * because their type cannot hold the sentinel.
   *
   * Returned rather than swallowed. An erasure that silently skipped a column
   * would report success while leaving the very value the descriptor's author
   * singled out as the personal one.
   *
   * Also what a module's own eraser could not reach, as a fixed code (#2341).
   */
  skippedColumns: readonly string[];
};

/**
 * A module's eraser failed. It carries no message and no `cause` of the original
 * error: PostgreSQL quotes the failing row, which holds what is being erased.
 */
export class SubjectEraserError extends Error {
  constructor(key: string, error: unknown) {
    const name =
      error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name)
        ? error.name
        : "unknown";
    const state =
      error instanceof Bun.SQL.PostgresError &&
      /^[0-9A-Z]{5}$/.test(error.errno ?? "")
        ? ` (${error.errno})`
        : "";

    super(`The eraser of ${key} failed: ${name}${state}.`);
    this.name = "SubjectEraserError";
  }
}

async function runEraser<T>(key: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new SubjectEraserError(key, error);
  }
}

/**
 * Why this erasure must not run now, as a fixed code, or `null` (Issue #2341).
 *
 * The approval route asks BEFORE it claims the request, so a refusal leaves the
 * request pending and it can be approved again. The holds are read under the
 * tenant's retention lock, which stays until the transaction ends.
 */
export async function findSubjectErasureBlock(
  tx: Bun.TransactionSQL,
  plan: SubjectPlan
): Promise<string | null> {
  for (const entry of erasureTargets(plan)) {
    const eraser = entry.eraser;

    if (!eraser) continue;

    const block = await runEraser(entry.key, () =>
      eraser.run.blockedBy(tx, eraser.subject, legalHoldGuardPortAdapter)
    );

    if (block !== null) return block;
  }

  return null;
}

export type SubjectErasureHold = {
  /** Keys of the lifecycle descriptors under hold that reach the erasure, sorted. */
  descriptorKeys: readonly string[];
  /** A hold that names no descriptor is active. */
  tenantWide: boolean;
};

/** A hold keeps data this erasure wrote or would write. Roll the erasure back. */
export class SubjectErasureHeldError extends Error {
  constructor(readonly hold: SubjectErasureHold) {
    super("The erasure must not run now: LEGAL_HOLD.");
    this.name = "SubjectErasureHeldError";
  }
}

const moduleOf = (key: string) => key.split(".")[0];

/**
 * For each table the erasure writes, the active holds that keep it.
 *
 * A table with lifecycle descriptors is kept by a hold that names one of them,
 * whatever it declares in `legalHold.applicable`. A table without one is kept
 * by a hold on any descriptor of its module, as the scheduled paths treat a
 * module (sql/881, sql/940). A tenant-wide hold keeps every table.
 *
 * The holds are read under the tenant's shared retention lock, which stays
 * until `tx` ends, so a hold cannot be committed between this answer and the
 * erasure of the same transaction (`createLegalHold` takes the exclusive
 * form).
 */
async function heldTables(
  tx: Bun.TransactionSQL,
  tenantId: string,
  plan: SubjectPlan
): Promise<ReadonlyMap<string, SubjectErasureHold>> {
  const holds = (await fetchActiveLegalHoldsForSweep(tx, tenantId)).filter(
    isLegalHoldActive
  );
  const held = new Map<string, SubjectErasureHold>();

  if (holds.length === 0) return held;

  const descriptors = collectAllLifecycleDescriptorTables(listModules());
  const tenantWide = holds.some((hold) => hold.descriptorKey === null);
  const named = holds.flatMap((hold) => hold.descriptorKey ?? []);

  for (const entry of erasureTargets(plan)) {
    for (const table of [entry, ...(entry.eraser?.alsoWrites ?? [])]) {
      const own = descriptors
        .filter(({ tableName }) => tableName === table.tableName)
        .map(({ key }) => key);
      const descriptorKeys = named.filter((key) =>
        own.length > 0
          ? own.includes(key)
          : moduleOf(key) === moduleOf(table.key)
      );

      if (tenantWide || descriptorKeys.length > 0) {
        held.set(table.tableName, { descriptorKeys, tenantWide });
      }
    }
  }

  return held;
}

function combineHolds(
  holds: readonly SubjectErasureHold[]
): SubjectErasureHold | null {
  if (holds.length === 0) return null;

  return {
    descriptorKeys: [
      ...new Set(holds.flatMap((hold) => hold.descriptorKeys))
    ].sort(),
    tenantWide: holds.some((hold) => hold.tenantWide)
  };
}

/**
 * The legal holds that reach this erasure, or `null`: those that keep a table
 * in which it would write a row of this person (see `heldTables`).
 */
export async function findSubjectErasureHold(
  tx: Bun.TransactionSQL,
  tenantId: string,
  plan: SubjectPlan
): Promise<SubjectErasureHold | null> {
  const held = await heldTables(tx, tenantId, plan);

  if (held.size === 0) return null;

  const reached: SubjectErasureHold[] = [];

  for (const entry of erasureTargets(plan)) {
    const eraser = entry.eraser;
    const tables = [entry, ...(eraser?.alsoWrites ?? [])]
      .map(({ tableName }) => held.get(tableName))
      .filter((hold) => hold !== undefined);

    if (tables.length === 0) continue;

    let found = false;

    if (eraser) {
      // The eraser finds its rows in its own way, in all of its tables.
      found =
        (await runEraser(entry.key, () =>
          eraser.run.blockedBy(tx, eraser.subject, legalHoldGuardPortAdapter)
        )) !== null;
    } else if (!entry.via && entry.erasureMatches.length > 0) {
      const predicate = subjectPredicate(entry, 2);
      const [row] = (await tx.unsafe(
        `SELECT EXISTS (SELECT 1 FROM ${quoted(entry.tableName)} ` +
          `WHERE ${quoted(entry.tenantColumn)} = $1::uuid AND ${predicate.sql}) AS found`,
        [tenantId, ...predicate.values]
      )) as { found: boolean }[];

      found = row?.found === true;
    }

    if (found) reached.push(...tables);
  }

  return combineHolds(reached);
}

/**
 * Run the erasure.
 *
 * `erasureTargets` has already dropped the ~90 tables answering
 * `severed_with_subject_row` and everything held under obligation, so what
 * arrives here is only what must really be written. That filter is the whole
 * safety property: an executor looping over `plan.entries` would rewrite ninety
 * stamp columns and destroy the tenant's own record of who did what.
 */
export async function runSubjectErasure(
  tx: Bun.TransactionSQL,
  tenantId: string,
  plan: SubjectPlan,
  columnTypes: ReadonlyMap<string, ColumnType[]>,
  uniqueColumns: ReadonlyMap<string, ReadonlySet<string>>,
  options: SubjectErasureOptions
): Promise<SubjectErasureResult> {
  // Required at runtime as well as in the type: an untyped caller, or a cast, must
  // not reach a revoking UPDATE with no revoker (it would abort on the table's
  // own CHECK, mid-erasure, with the request already claimed).
  if (
    typeof options?.revokedByTenantUserId !== "string" ||
    options.revokedByTenantUserId === ""
  ) {
    throw new Error(
      "runSubjectErasure requires options.revokedByTenantUserId: the person who approved the erasure."
    );
  }

  const outcomes: SubjectErasureOutcome[] = [];
  const skipped: string[] = [];
  const block = await findSubjectErasureBlock(tx, plan);

  if (block !== null) {
    throw new Error(`The erasure must not run now: ${block}.`);
  }

  const before = await findSubjectErasureHold(tx, tenantId, plan);

  if (before !== null) throw new SubjectErasureHeldError(before);

  // Before every generic write: an eraser may need what those overwrite (the
  // phone number of the profile).
  const erasedByModule = new Map<string, number>();

  for (const entry of erasureTargets(plan)) {
    const eraser = entry.eraser;

    if (!eraser) continue;

    const result = await runEraser(entry.key, () =>
      eraser.run.erase(tx, eraser.subject)
    );

    const erased = result.rowsAffected[entry.key];

    // This eraser is the whole deletion (#2402). Without a count there is no
    // proof that it ran, so the approval fails.
    if (entry.via && erased === undefined) {
      throw new Error(
        `The eraser of ${entry.key} did not report how many rows it deleted.`
      );
    }

    skipped.push(...result.notReached);
    erasedByModule.set(entry.key, erased ?? 0);
    for (const other of eraser.alsoWrites) {
      outcomes.push({
        ...other,
        erasure: "anonymize",
        rowsAffected: result.rowsAffected[other.key] ?? 0
      });
    }
  }

  for (const entry of erasureTargets(plan)) {
    if (entry.via) {
      const erased = erasedByModule.get(entry.key);

      if (erased === undefined) {
        throw new Error(
          `Subject-data entry ${entry.key} reaches the subject through a join; erasure does not follow a join (ADR-0142).`
        );
      }

      // The module's own eraser was the whole deletion (#2402).
      outcomes.push({
        key: entry.key,
        tableName: entry.tableName,
        erasure: entry.erasure,
        rowsAffected: erased
      });
      continue;
    }

    const table = quoted(entry.tableName);
    const tenantColumn = quoted(entry.tenantColumn);
    const predicate = subjectPredicate(entry, 2);
    let rowsAffected = 0;

    if (entry.erasure === "hard_delete") {
      const rows = (await tx.unsafe(
        `DELETE FROM ${table} ` +
          `WHERE ${tenantColumn} = $1::uuid AND ${predicate.sql} RETURNING 1`,
        [tenantId, ...predicate.values]
      )) as unknown[];
      rowsAffected = rows.length;
    } else if (entry.erasure === "anonymize") {
      // Only the columns the descriptor itself named. Anonymising a column its
      // owner did not name would be this engine deciding what counts as
      // personal inside another module's table — the coupling ADR-0013 §6
      // exists to prevent.
      //
      // `anonymizedColumns`, NOT `redactedColumns` (ADR-0108). Those were one
      // list until this repo checked what an executed erasure actually leaves
      // behind: `awcms_profiles` kept `display_name` and `legal_name`,
      // `awcms_identities` kept the login address, `awcms_registration_requests`
      // kept both — because naming them in the export-exclusion list would have
      // withheld the subject's own data FROM the subject, so their owners
      // correctly named nothing, and the erasure correctly wrote nothing.
      const types = new Map(
        (columnTypes.get(entry.tableName) ?? []).map((column) => [
          column.column,
          column
        ])
      );
      const unique = uniqueColumns.get(entry.tableName) ?? new Set<string>();
      const assignments: string[] = [];
      const values: string[] = [];
      const bind = (value: string): string => {
        values.push(value);
        return `$${1 + predicate.values.length + values.length}`;
      };

      for (const column of entry.anonymizedColumns) {
        const meta = types.get(column);
        const dataType = meta?.dataType;

        if (dataType && ANONYMISABLE_TYPES.has(dataType)) {
          // A column under a UNIQUE index cannot hold the shared sentinel: a
          // subject with two rows in the same table — two pending invitations,
          // two identifiers, two suppressed addresses — would collide with
          // itself and abort the whole erasure with a 23505, after the request
          // had already been claimed. The suffix keeps the value recognisable
          // as erased while making it per-row unique.
          assignments.push(
            unique.has(column)
              ? `${quoted(column)} = ${bind(ANONYMIZED_TEXT)} || ':' || gen_random_uuid()::text`
              : `${quoted(column)} = ${bind(ANONYMIZED_TEXT)}`
          );
        } else if (dataType && JSON_TYPES.has(dataType)) {
          // A JSON document is not a string, so the sentinel does not fit — and
          // these documents are not incidental: `awcms_email_messages.variables`
          // holds the template values a message was rendered with, which is
          // where the recipient's own name lives. Emptied rather than left,
          // because "skipped" was reported and read by nobody.
          assignments.push(`${quoted(column)} = '{}'::${dataType}`);
        } else if (dataType && meta?.nullable) {
          // No sentinel fits an `inet`, a `text[]` or a timestamp — but NULL
          // does, and "erased" is exactly what NULL says for a column that was
          // allowed to be absent all along. Before this, such a column was
          // silently added to `skippedColumns` and left holding the value:
          // `awcms_visitor_sessions.ip_address` is the live example, an IP
          // address surviving the erasure of the person it belongs to.
          assignments.push(`${quoted(column)} = NULL`);
        } else {
          skipped.push(
            `${entry.tableName}.${column} (${dataType ?? "absent"})`
          );
        }
      }

      // A jsonb LIST holding the subject's id is not scrubbed by overwriting a
      // neighbouring column — the entry itself has to go, or an erased person
      // keeps whatever the list confers. Today that is
      // `awcms_tenant_auth_policies.break_glass_identity_ids`, where the list
      // confers a standing bypass of the tenant's SSO requirement.
      for (const match of entry.erasureMatches) {
        if (match.match === "jsonb_array_contains") {
          const column = quoted(match.column);
          assignments.push(
            `${column} = COALESCE((SELECT jsonb_agg(element) FROM jsonb_array_elements(${column}) AS element WHERE element <> to_jsonb(${bind(match.value)}::text)), '[]'::jsonb)`
          );
        }
      }

      if (assignments.length > 0) {
        const rows = (await tx.unsafe(
          `UPDATE ${table} SET ${assignments.join(", ")} ` +
            `WHERE ${tenantColumn} = $1::uuid AND ${predicate.sql} RETURNING 1`,
          [tenantId, ...predicate.values, ...values]
        )) as unknown[];
        rowsAffected = rows.length;
      }
    } else if (entry.erasure === "status_transition_then_purge") {
      // The row's own lifecycle already models its ending — `revoked_at` on a
      // machine credential. Flipping it is the erasure; ordinary retention
      // carries it the rest of the way.
      //
      // The column is HARD-CODED, which is a coupling neither side shows:
      // the descriptor says "flip a status" without saying which.
      // `subject-data:registry:check` refuses this erasure mode for a table
      // without `revoked_at`, so a mismatch is a CI failure rather than a throw
      // in the middle of an erasure whose request has already been claimed.
      //
      // `revoked_by_tenant_user_id` is written WITH it (Issue #1845, found by the
      // first test that erased a person holding a live machine credential): the
      // table's `revoked_consistency_check` refuses `revoked_at` without a
      // revoker, so the UPDATE used to abort with SQLSTATE 23514 and the whole
      // approval rolled back. The revoker is the person who APPROVED the
      // erasure, and is REQUIRED (checked at the top of this function).
      const revokerParameter =
        "$" + String(predicate.values.length + 2) + "::uuid";
      const rows = (await tx.unsafe(
        `UPDATE ${table} SET "revoked_at" = now(), ` +
          `"revoked_by_tenant_user_id" = ${revokerParameter} ` +
          `WHERE ${tenantColumn} = $1::uuid AND ${predicate.sql} AND revoked_at IS NULL RETURNING 1`,
        [tenantId, ...predicate.values, options.revokedByTenantUserId]
      )) as unknown[];
      rowsAffected = rows.length;
    }

    outcomes.push({
      key: entry.key,
      tableName: entry.tableName,
      erasure: entry.erasure,
      // The generic write only repeats rows the eraser already counted.
      rowsAffected: Math.max(rowsAffected, erasedByModule.get(entry.key) ?? 0)
    });
  }

  // A row can have appeared in a held table since the check above. Nothing
  // stops that insert, so what was really written is checked too.
  const held = await heldTables(tx, tenantId, plan);
  const written = combineHolds(
    outcomes.flatMap((outcome) =>
      outcome.rowsAffected > 0 ? (held.get(outcome.tableName) ?? []) : []
    )
  );

  if (written !== null) throw new SubjectErasureHeldError(written);

  return { outcomes, skippedColumns: skipped };
}

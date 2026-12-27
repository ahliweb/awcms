/**
 * Pure helpers for what the subject-access export may STORE for an
 * Idempotency-Key replay (Issues #1018, #2417), and for which of its tables are
 * inside the payroll boundary (`_shared/payroll-data-boundary.ts`).
 *
 * ## Why this is its own file
 *
 * The shape of the stored record is a pure function of the report's shape, so
 * it can be proved without a database.
 *
 * ## What is stored for a replay (audit M2, Issue #2417)
 *
 * `awcms_idempotency_keys.response_body` lives for days outside every boundary
 * of the tables it was read from, and an erasure does not reach it. So the
 * stored body of an export is a receipt: no row of any table, only the record
 * ids (`rowIds`) with a marker, and only the id of the disclosure record. A
 * replay re-checks the caller's permissions and READS the rows again by those
 * ids, so it shows their current values: an erased value does not come back.
 */
import {
  isPayrollOwnerModule,
  isPayrollTable
} from "../../_shared/payroll-data-boundary";

/** Only a UUID is stored as a row id: any other `id` value may be content. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRowId = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

/**
 * A table is payroll-boundary by its NAME or by its OWNER MODULE (L1). The name
 * rule misses a renamed table and every table of a payroll module that is not
 * pay itself (`hr_commission.rules`); the owner rule is the net under it.
 */
export function isPayrollBoundaryTable(table: {
  tableName?: string | null;
  ownerModuleKey?: string | null;
}): boolean {
  return (
    isPayrollTable(table.tableName ?? "") ||
    isPayrollOwnerModule(table.ownerModuleKey)
  );
}

/** The slice of a report table the helpers read and write. Extra members ride through. */
export type ExportedTable = {
  key?: string;
  tableName?: string;
  ownerModuleKey?: string;
  rows?: Record<string, unknown>[];
  /** Rows that only stamp the person (Issue #1845): metadata, but still a payroll table's rows. */
  actorStampedRows?: Record<string, unknown>[];
  rowIds?: string[];
  /** A table with a row that has no UUID `id`: a replay withholds it. */
  rowIdsMissing?: true;
  rowsStripped?: true;
  /** A record stored before Issue #2417 named the payroll ids this way. */
  payrollRowIds?: string[];
  payrollRowsStripped?: true;
  [member: string]: unknown;
};

/**
 * The tables as they may be STORED: each keeps its metadata and the ids of its
 * rows, never the rows. A table with a row that has no UUID `id` is marked
 * (`rowIdsMissing`); a replay withholds it.
 */
export function stripExportRows<T extends ExportedTable>(
  tables: readonly T[]
): T[] {
  return tables.map((table) => {
    // One list for both classes: a row's class is decided again from the
    // database on replay, so the stored body need not remember it.
    const all = [...(table.rows ?? []), ...(table.actorStampedRows ?? [])];
    const identified = all.every((row) => isRowId(row.id));

    return {
      ...table,
      rows: [],
      actorStampedRows: [],
      rowsStripped: true,
      ...(identified
        ? { rowIds: all.map((row) => String(row.id)) }
        : { rowIdsMissing: true })
    };
  });
}

/**
 * The record ids a stored table stands for, or `null` when it has none. Also
 * accepts a record stored before Issue #2417, whose
 * rows are only looked at for their ids.
 */
export function storedRowIds(table: ExportedTable): string[] | null {
  if (table.rowIdsMissing) return null;
  if (Array.isArray(table.rowIds)) return table.rowIds;
  if (Array.isArray(table.payrollRowIds)) return table.payrollRowIds;

  const all = [...(table.rows ?? []), ...(table.actorStampedRows ?? [])];

  return all.every((row) => isRowId(row.id))
    ? all.map((row) => String(row.id))
    : null;
}

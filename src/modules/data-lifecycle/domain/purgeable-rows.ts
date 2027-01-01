/**
 * Which rows of a table the generic engine may purge (Issue #2434): the ONE
 * place that turns a descriptor into a WHERE clause. The purge, the archive and
 * the dry-run count all call `purgeCandidates`, so they cannot disagree.
 *
 * The engine used to look at the age alone. A table that keeps rows still in
 * force beside finished ones (a confirmed newsletter subscriber, an active
 * server) lost both. A `generic` descriptor therefore has to state which rows
 * may go (`purgeableRows`). Without that statement the engine refuses the table.
 *
 * The statement is typed, never SQL. Table and column names are checked against
 * a pattern here and against the migrations by
 * `data-lifecycle:registry:check`; every value is a bound parameter.
 *
 * `restrictionHolds` (Issue #1397) is a second statement beside it: the people
 * whose processing restriction holds a row. Its rows are reported apart, as
 * held, so the dry run can say why they stay.
 */
import type {
  HighVolumeTableDescriptor,
  LifecycleColumnCondition,
  LifecycleRestrictionHold,
  LifecycleRowCondition
} from "../../_shared/module-contract";
import { cursorBoundSql } from "./cursor-boundary";
import { isDayCount } from "./lifecycle-registry";

const TABLE_NAME_PATTERN = /^awcms_[a-z][a-z0-9_]*$/;
const COLUMN_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export function assertSafeIdentifier(
  name: string,
  kind: "table" | "column"
): string {
  const pattern = kind === "table" ? TABLE_NAME_PATTERN : COLUMN_NAME_PATTERN;

  if (!pattern.test(name)) {
    throw new Error(
      `data-lifecycle: refusing to build SQL from an unsafe ${kind} identifier: ${JSON.stringify(name)}.`
    );
  }

  return name;
}

/**
 * For the alias that names the person. A request that still waits for a
 * decision counts too: a deletion could not be undone when it is granted.
 */
const personNotRestricted = (alias: "o" | "i"): string =>
  `NOT EXISTS (SELECT 1 FROM awcms_processing_restrictions AS p WHERE p.tenant_id = o.tenant_id AND p.profile_id = ${alias}.profile_id AND p.status IN ('requested', 'applied'))`;

/**
 * For a row that names no account, only an address (Issue #2463, ADR-0203): the
 * address is no login identifier and no email identifier of a person with an
 * open request. Matched as `email:queue:purge` matches it: trimmed and in lower
 * case. An erased row (`[erased]`) never matches.
 */
const addressNotRestricted = (tenant: string, address: string): string => {
  const open = `p.tenant_id = ${tenant} AND p.status IN ('requested', 'applied') AND ${address} <> '[erased]'`;

  return [
    `NOT EXISTS (SELECT 1 FROM awcms_processing_restrictions AS p JOIN awcms_identities AS i ON i.tenant_id = p.tenant_id AND i.profile_id = p.profile_id WHERE ${open} AND lower(btrim(i.login_identifier)) = lower(btrim(${address})))`,
    `NOT EXISTS (SELECT 1 FROM awcms_processing_restrictions AS p JOIN awcms_profile_identifiers AS pi ON pi.tenant_id = p.tenant_id AND pi.profile_id = p.profile_id WHERE ${open} AND pi.identifier_type = 'email' AND pi.normalized_value = lower(btrim(${address})))`
  ].join(" AND ");
};

/**
 * An account whose erasure has run (Issue #2463, ADR-0203 section 6): the
 * person asked for it, or the retention sweep erased the account, so a row
 * about that account is not held any more. Read from the request ledger, which
 * no visitor can write, and not from the erased columns.
 */
const erasureCompleted = (account: string): string =>
  `EXISTS (SELECT 1 FROM awcms_subject_requests AS p ${account} AND p.request_type = 'erasure' AND p.status = 'completed')`;

/**
 * `account` (an `awcms_tenant_users` id of `tenant`) is known, and its person
 * has no open request or its erasure has completed. An account that is not
 * found is not free, so its row stays.
 */
export const accountFreeOfRestriction = (
  tenant: string,
  account: string
): string =>
  `EXISTS (SELECT 1 FROM awcms_tenant_users AS o WHERE o.tenant_id = ${tenant} AND o.id = ${account} AND ${identityOfAccountFree})`;

/** Over `awcms_tenant_users AS o`: its identity does not hold the row. */
const identityOfAccountFree = `EXISTS (SELECT 1 FROM awcms_identities AS i WHERE i.tenant_id = o.tenant_id AND i.id = o.identity_id AND (${personNotRestricted("i")} OR ${erasureCompleted("WHERE p.tenant_id = o.tenant_id AND p.subject_tenant_user_id = o.id")}))`;

/**
 * A generic descriptor without the statement. A named class so that
 * `lifecycleFailureCode` records a stable, data-free code.
 */
export class MissingPurgeableRowsError extends Error {
  constructor(descriptorKey: string) {
    super(
      `data-lifecycle: descriptor "${descriptorKey}" is "generic" but does not say which rows may go (purgeableRows). Refusing to execute.`
    );
    this.name = "MissingPurgeableRowsError";
  }
}

export type PurgeCandidates = {
  table: string;
  cursorColumn: string;
  /** For `FROM <table> AS r`; uses `$1` (tenant), `$2` (cutoff) and more. */
  where: string;
  /**
   * An extra `AND ...` for the archive pass, or an empty string. The archive
   * remembers one point in time, not single rows. A row that may not go yet is
   * skipped, so everything younger has to wait behind it: otherwise that row
   * would be purged later without ever having been archived. The two
   * milliseconds are above the 1 ms margin of `applyCursorBoundarySafetyMargin`.
   */
  archiveBarrier: string;
  /**
   * The column that marks an archived row (`archive.archivedColumn`), or `null`.
   * With it there is no barrier: each row is archived and purged by its mark.
   */
  archivedColumn: string | null;
  /** Bound values, starting with the tenant and the cutoff. */
  params: unknown[];
};

export type PurgeCandidatesWithHolds = PurgeCandidates & {
  /**
   * The rows that would go but for a processing restriction
   * (`restrictionHolds`), with the same `params`; `null` without that
   * statement. `where` already leaves them out.
   */
  held: string | null;
};

/**
 * `releasedAccounts` are the `tenant:account` pairs of another tenant that hold
 * nothing (`releasedForeignAccounts`). The default holds every such row.
 */
export function purgeCandidates(
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date,
  releasedAccounts: readonly string[] = []
): PurgeCandidatesWithHolds {
  const candidates = candidatesByState(descriptor, tenantId, cutoff);
  const holds = descriptor.restrictionHolds;

  if (!holds?.length) return { ...candidates, held: null };

  const free = holds
    .map((hold) =>
      restrictionHoldSql(descriptor, hold, candidates.params, releasedAccounts)
    )
    .join(" AND ");

  return {
    ...candidates,
    where: `${candidates.where} AND ${free}`,
    // `IS NOT TRUE`: an unknown answer holds the row too.
    held: `${candidates.where} AND (${free}) IS NOT TRUE`
  };
}

/** True for a row that this one person does not hold. */
function restrictionHoldSql(
  descriptor: HighVolumeTableDescriptor,
  hold: LifecycleRestrictionHold,
  params: unknown[],
  releasedAccounts: readonly string[]
): string {
  const tenantColumn = `r.${assertSafeIdentifier(
    descriptor.tenantColumn ?? "tenant_id",
    "column"
  )}`;
  const column = assertSafeIdentifier(hold.column, "column");

  if (hold.through) {
    const pairs = Object.entries(hold.through.match);

    if (pairs.length === 0 || hold.tenantColumn) {
      throw new MissingPurgeableRowsError(descriptor.key);
    }

    return `EXISTS (SELECT 1 FROM ${assertSafeIdentifier(hold.through.table, "table")} AS a WHERE ${[
      `a.tenant_id = ${tenantColumn}`,
      ...pairs.map(
        ([theirs, ours]) =>
          `a.${assertSafeIdentifier(theirs, "column")} = r.${assertSafeIdentifier(ours, "column")}`
      ),
      `(a.${column} IS NULL OR ${accountFreeOfRestriction("a.tenant_id", `a.${column}`)})`
    ].join(" AND ")})`;
  }

  if (hold.tenantColumn) {
    const actorTenant = assertSafeIdentifier(hold.tenantColumn, "column");

    return `(r.${column} IS NULL OR (r.${actorTenant}::text || ':' || r.${column}::text) = ANY (string_to_array($${params.push(releasedAccounts.join(","))}, ',')))`;
  }

  return `(r.${column} IS NULL OR ${accountFreeOfRestriction(tenantColumn, `r.${column}`)})`;
}

function candidatesByState(
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date
): PurgeCandidates {
  const table = assertSafeIdentifier(descriptor.tableName, "table");
  const tenantColumn = assertSafeIdentifier(
    descriptor.tenantColumn ?? "tenant_id",
    "column"
  );
  const cursorColumn = assertSafeIdentifier(descriptor.cursorColumn, "column");
  const params: unknown[] = [tenantId, cutoff];
  const aged = `r.${tenantColumn} = $1 AND r.${cursorColumn} < ${cursorBoundSql(descriptor.cursorColumnType, 2)}`;
  const archivedColumn = descriptor.archive.archivedColumn
    ? assertSafeIdentifier(descriptor.archive.archivedColumn, "column")
    : null;
  const everyRow = {
    table,
    cursorColumn,
    where: aged,
    archiveBarrier: "",
    archivedColumn,
    params
  };
  const statement = descriptor.purgeableRows;

  if (!statement) {
    // A delegated table is purged by its owner's own job, and counted by age.
    if (descriptor.executionMode === "delegated") return everyRow;

    throw new MissingPurgeableRowsError(descriptor.key);
  }

  if (statement.rows === "all") return everyRow;
  // The age stays in the clause: PostgreSQL refuses a bound value nobody uses.
  if (statement.rows === "none") {
    return { ...everyRow, where: `${aged} AND false` };
  }

  if (
    statement.anyOf.length === 0 ||
    statement.anyOf.some((group) => group.length === 0)
  ) {
    throw new MissingPurgeableRowsError(descriptor.key);
  }

  const onColumn = (
    alias: string,
    condition: LifecycleColumnCondition
  ): string => {
    const column = `${alias}.${assertSafeIdentifier(condition.column, "column")}`;

    if ("isNull" in condition && condition.isNull === true) {
      return `${column} IS NULL`;
    }
    if ("before" in condition && condition.before === "cutoff") {
      return `${column} < $2::timestamptz`;
    }
    if ("olderThanDays" in condition && isDayCount(condition.olderThanDays)) {
      return `${column} < now() - make_interval(days => $${params.push(condition.olderThanDays)}::int)`;
    }
    // Also a condition of an unknown shape: refuse it, never guess.
    if (!("in" in condition) || condition.in.length === 0) {
      throw new MissingPurgeableRowsError(descriptor.key);
    }

    return `${column} IN (${condition.in.map((value) => `$${params.push(value)}`).join(", ")})`;
  };
  const inOtherTable = (
    other: string,
    match: Readonly<Record<string, string>>,
    where: readonly LifecycleColumnCondition[],
    extra?: string
  ): string => {
    const pairs = Object.entries(match);

    if (pairs.length === 0) {
      throw new MissingPurgeableRowsError(descriptor.key);
    }

    return `EXISTS (SELECT 1 FROM ${assertSafeIdentifier(other, "table")} AS o WHERE ${[
      `o.tenant_id = r.${tenantColumn}`,
      ...pairs.map(
        ([theirs, ours]) =>
          `o.${assertSafeIdentifier(theirs, "column")} = r.${assertSafeIdentifier(ours, "column")}`
      ),
      ...where.map((condition) => onColumn("o", condition)),
      ...(extra ? [extra] : [])
    ].join(" AND ")})`;
  };
  const toSql = (condition: LifecycleRowCondition): string => {
    if ("personByAddress" in condition) {
      return addressNotRestricted(
        `r.${tenantColumn}`,
        `r.${assertSafeIdentifier(condition.personByAddress, "column")}`
      );
    }
    if ("newerRowsAtLeast" in condition) {
      const { newerRowsAtLeast, groupBy, orderBy } = condition;

      if (!isDayCount(newerRowsAtLeast) || groupBy.length === 0) {
        throw new MissingPurgeableRowsError(descriptor.key);
      }

      const order = assertSafeIdentifier(orderBy, "column");
      const sameGroup = [tenantColumn, ...groupBy]
        .map((name) => assertSafeIdentifier(name, "column"))
        .map((column) => `o.${column} = r.${column}`)
        .join(" AND ");

      // A row exists past the offset only when that many newer rows exist.
      return `EXISTS (SELECT 1 FROM ${table} AS o WHERE ${sameGroup} AND o.${order} > r.${order} OFFSET $${params.push(newerRowsAtLeast - 1)}::int)`;
    }
    if ("noRowIn" in condition) {
      return `NOT ${inOtherTable(condition.noRowIn, condition.match, [])}`;
    }
    if ("rowIn" in condition) {
      return inOtherTable(condition.rowIn, condition.match, condition.where);
    }
    if ("personVia" in condition) {
      // The two account tables do not all hold `profile_id` themselves, and
      // their rows outlive an erasure, so both have a clause of their own.
      if (condition.personVia === "awcms_tenant_users") {
        return inOtherTable(
          condition.personVia,
          condition.match,
          [],
          identityOfAccountFree
        );
      }
      if (condition.personVia === "awcms_identities") {
        const erased = erasureCompleted(
          "JOIN awcms_tenant_users AS u ON u.tenant_id = p.tenant_id AND u.id = p.subject_tenant_user_id WHERE p.tenant_id = o.tenant_id AND u.identity_id = o.id"
        );

        return inOtherTable(
          condition.personVia,
          condition.match,
          [],
          `(${personNotRestricted("o")} OR ${erased})`
        );
      }

      return inOtherTable(
        condition.personVia,
        condition.match,
        [],
        personNotRestricted("o")
      );
    }

    return onColumn("r", condition);
  };
  const allowed = `(${statement.anyOf
    .map((group) => `(${group.map(toSql).join(" AND ")})`)
    .join(" OR ")})`;

  return {
    ...everyRow,
    where: `${aged} AND ${allowed}`,
    archiveBarrier: archivedColumn
      ? ""
      : ` AND r.${cursorColumn} < COALESCE((SELECT min(r.${cursorColumn}) - interval '2 milliseconds' FROM ${table} AS r WHERE ${aged} AND ${allowed} IS NOT TRUE), 'infinity'::timestamptz)`
  };
}

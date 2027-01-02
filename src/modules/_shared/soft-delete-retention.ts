/**
 * The shapes Issue #1397 repeats across modules: a table whose soft-deleted
 * rows are purged, an append-only history that is archived and then purged, and
 * a table that the owner keeps forever.
 */
import type {
  HighVolumeTableDescriptor,
  LifecyclePurgeableRows,
  LifecycleRestrictionHold,
  LifecycleRowCondition
} from "./module-contract";

/** Owner decision of 31 December 2026: soft-deleted content and configuration. */
export const SOFT_DELETED_RETENTION_DAYS = 180;

/**
 * A `generic` descriptor over `deleted_at`. A live row has no `deleted_at` and
 * so is never older than the cutoff. `keptWhile` lists the references that keep
 * a removed row: the purge never removes or changes another table's row.
 */
export function softDeletedRowLifecycle(input: {
  key: string;
  tableName: string;
  ownerModuleKey: string;
  indexName: string;
  keptWhile?: readonly Extract<LifecycleRowCondition, { noRowIn: string }>[];
  /** An owner decision about the rows `keptWhile` holds back. */
  keptNote?: string;
  /** State-like columns, for a table with no `keptWhile`. */
  stateColumns?: readonly string[];
}): HighVolumeTableDescriptor {
  const reason =
    "Only a soft-deleted row has a deleted_at, so a live row never goes.";
  const purgeableRows: LifecyclePurgeableRows = input.keptWhile
    ? {
        rows: "only",
        anyOf: [input.keptWhile],
        reason: [
          `${reason} A removed row stays while another row still refers to it.`,
          input.keptNote
        ]
          .filter(Boolean)
          .join(" ")
      }
    : {
        rows: "all",
        stateColumns: ["deleted_at", ...(input.stateColumns ?? [])],
        reason
      };

  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: input.ownerModuleKey,
    scope: "tenant",
    cursorColumn: "deleted_at",
    retentionClass: "operational_queue",
    retentionMinDays: SOFT_DELETED_RETENTION_DAYS,
    retentionMaxDays: 3650,
    defaultRetentionDays: SOFT_DELETED_RETENTION_DAYS,
    partition: {
      eligible: false,
      rationale:
        "Rows an administrator authors; the bounded purge on the (tenant_id, deleted_at) index is enough."
    },
    archive: {
      archivable: false,
      rationale:
        "A removed row is kept for the restore window only; nothing obliges a copy of it afterwards."
    },
    deletion: {
      mode: "hard_delete",
      rationale:
        "Owner decision of 31 December 2026 (Issue #1397): soft-deleted content and configuration is purged after 180 days, after which it cannot be restored."
    },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [
      { columns: ["tenant_id", "deleted_at"], purpose: input.indexName }
    ],
    batchLimit: 1000,
    backupRestoreNotes:
      "A purged row comes back only from a database backup taken before the purge.",
    executionMode: "generic",
    purgeableRows
  };
}

/**
 * `softDeletedRowLifecycle` for a table `awcms_worker` gets no right on: the
 * same period and legal hold, purged through the two functions of sql/1610,
 * which also hold the 180-day floor.
 */
export function softDeletedDefinerLifecycle(input: {
  key: string;
  tableName: string;
  ownerModuleKey: string;
  indexName: string;
  /** What the functions keep. */
  kept: string;
  /** The held and linked counts, for functions that have them. */
  extraCounts?: boolean;
}): HighVolumeTableDescriptor {
  const { purgeableRows: _statement, ...base } = softDeletedRowLifecycle(input);

  return {
    ...base,
    executionMode: "definer",
    definerPurge: {
      countFunction: `${input.tableName}_retention_count`,
      purgeFunction: `${input.tableName}_retention_purge`,
      ...(input.extraCounts
        ? {
            heldCountFunction: `${input.tableName}_retention_held_count`,
            linkedCountFunction: `${input.tableName}_retention_linked_count`
          }
        : {}),
      reason: `Only a soft-deleted row has a deleted_at, so a live row never goes. ${input.kept}`
    }
  };
}

/**
 * A table that age never purges (owner decision of 1 January 2027, an
 * exception to the periods approved on 31 December 2026). The day counts only
 * satisfy the descriptor shape: `rows: "none"` selects no row, whatever they say.
 */
export function keptForeverLifecycle(input: {
  key: string;
  tableName: string;
  ownerModuleKey: string;
  cursorColumn: string;
  approvedPeriodDays: number;
  indexColumns: readonly string[];
  indexName: string;
  what: string;
}): HighVolumeTableDescriptor {
  const reason = `Owner decision of 1 January 2027 (Issue #1397): ${input.what} is kept forever, as an exception to the period of ${input.approvedPeriodDays} days.`;

  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: input.ownerModuleKey,
    scope: "tenant",
    cursorColumn: input.cursorColumn,
    retentionClass: "audit_security",
    retentionMinDays: input.approvedPeriodDays,
    retentionMaxDays: input.approvedPeriodDays,
    defaultRetentionDays: input.approvedPeriodDays,
    partition: {
      eligible: false,
      rationale:
        "Rows come from administrative acts, not from requests; no range needs to be dropped."
    },
    archive: {
      archivable: false,
      rationale: "The rows stay in the table, so there is nothing to archive."
    },
    deletion: { mode: "hard_delete", rationale: reason },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [
      { columns: input.indexColumns, purpose: input.indexName }
    ],
    batchLimit: 1000,
    backupRestoreNotes: "Included in ordinary database backups.",
    executionMode: "generic",
    purgeableRows: { rows: "none", reason }
  };
}

/**
 * An append-only history that is archived and then deleted (owner decision of
 * 2 January 2027). Each row is marked once its copy is written and verified,
 * and only marked rows go. Without a configured archive store nothing happens.
 * A row of a person whose processing is restricted is neither copied nor
 * deleted (owner decision of 2 January 2027); that condition is in the job's
 * statements. The database floor under the worker's DELETE is `sql/1590`.
 */
export function archivedHistoryLifecycle(input: {
  key: string;
  tableName: string;
  ownerModuleKey: string;
  cursorColumn: string;
  retentionDays: number;
  indexColumns: readonly string[];
  indexName: string;
  what: string;
  /** State-like columns besides the archive mark. */
  stateColumns?: readonly string[];
  /** Every person a row names: their restriction holds it (ADR-0203). */
  restrictionHolds: readonly LifecycleRestrictionHold[];
}): HighVolumeTableDescriptor {
  const decision = `Owner decision of 2 January 2027 (Issue #1397): ${input.what} is archived and then deleted after ${input.retentionDays} days.`;

  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: input.ownerModuleKey,
    scope: "tenant",
    cursorColumn: input.cursorColumn,
    retentionClass: "audit_security",
    retentionMinDays: input.retentionDays,
    retentionMaxDays: 3650,
    defaultRetentionDays: input.retentionDays,
    partition: {
      eligible: false,
      rationale:
        "Rows come from administrative acts, not from requests; no range needs to be dropped."
    },
    archive: {
      archivable: true,
      format: "jsonl",
      port: "local_offline",
      rationale:
        "The history is evidence of who did what, so a copy outlives the row.",
      archivedColumn: "archived_at",
      requiresConfiguredStore: true
    },
    deletion: { mode: "hard_delete", rationale: decision },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [
      { columns: input.indexColumns, purpose: input.indexName }
    ],
    batchLimit: 1000,
    backupRestoreNotes:
      "A deleted row survives in the JSONL archive artifact and in database backups taken before the purge. Back up the archive directory with the database.",
    executionMode: "generic",
    purgeableRows: {
      rows: "all",
      stateColumns: ["archived_at", ...(input.stateColumns ?? [])],
      reason: `${decision} A history row is never in force: current state lives in another table. A row that names a person whose processing is restricted stays (ADR-0203).`
    },
    restrictionHolds: input.restrictionHolds
  };
}

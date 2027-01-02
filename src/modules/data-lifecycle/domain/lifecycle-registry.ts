/**
 * High-volume table registry validation gate (ported from awcms-micro Issue
 * #745, ADR-0037). Pure code-registry validation — no I/O, no database, no
 * network — same shape as
 * `module-management/domain/module-dependency-graph.ts`'s
 * `validateModuleDependencyGraph`, which `scripts/validate-module-graph.ts`
 * (`bun run modules:dag:check`) already wires into `bun run check`. This file's
 * `validateLifecycleRegistry` is wired the same way by
 * `scripts/data-lifecycle-registry-check.ts` (`bun run
 * data-lifecycle:registry:check`).
 *
 * Every `HighVolumeTableDescriptor` is declared by its OWNING module's own
 * `module.ts` (`ModuleDescriptor.dataLifecycle`, see
 * `_shared/module-contract.ts`) — this file only AGGREGATES
 * (`collectHighVolumeTableDescriptors`) and VALIDATES what modules already
 * declared. It never invents a descriptor and never reaches into another
 * module's schema.
 */
import type {
  HighVolumeTableDescriptor,
  ModuleDescriptor
} from "../../_shared/module-contract";
import { FINANCIAL_RECORD_RETENTION_DAYS } from "../../_shared/financial-record-retention";

const TABLE_NAME_PATTERN = /^awcms_[a-z][a-z0-9_]*$/;
const COLUMN_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
export const DESCRIPTOR_KEY_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** Sane upper bound on a single batch/pass size — defense in depth against a descriptor accidentally declaring an effectively-unbounded batch ("purge must not issue unbounded deletes"). Ten times `AUDIT_EVENT_PURGE_BATCH_LIMIT` (5000, the largest existing precedent) leaves generous headroom without allowing an arbitrary value. */
export const MAX_LIFECYCLE_BATCH_LIMIT = 50_000;

export const VALID_RETENTION_CLASSES: readonly string[] = [
  "audit_security",
  "analytics_telemetry",
  "operational_queue",
  "financial_tax",
  "communication_log",
  "system_event"
];

export type LifecycleRegistryIssue = {
  descriptorKey: string;
  message: string;
};

export function formatLifecycleRegistryIssue(
  issue: LifecycleRegistryIssue
): string {
  return `[${issue.descriptorKey}] ${issue.message}`;
}

/** Flattens every registered module's own `dataLifecycle` array into one list — the aggregation half of "module-contributed registry". Order follows `modules` (i.e. `listModules()`), stable and deterministic. */
export function collectHighVolumeTableDescriptors(
  modules: readonly ModuleDescriptor[]
): HighVolumeTableDescriptor[] {
  return modules.flatMap((module) => module.dataLifecycle ?? []);
}

/** A period in whole days. A fraction or a text would fail in SQL, or mean something else there. */
export function isDayCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

/** The only names the engine puts into SQL for a `definer` descriptor. */
export const DEFINER_COUNT_FUNCTION_PATTERN =
  /^awcms_[a-z][a-z0-9_]*_retention_count$/;
export const DEFINER_PURGE_FUNCTION_PATTERN =
  /^awcms_[a-z][a-z0-9_]*_retention_purge$/;
export const DEFINER_HELD_COUNT_FUNCTION_PATTERN =
  /^awcms_[a-z][a-z0-9_]*_retention_held_count$/;
export const DEFINER_LINKED_COUNT_FUNCTION_PATTERN =
  /^awcms_[a-z][a-z0-9_]*_retention_linked_count$/;

/**
 * What a `definer` descriptor must say, and what it must not: everything its
 * functions would silently not honor is refused.
 */
function definerPurgeProblems(descriptor: LifecycleDescriptorShape): string[] {
  const problems: string[] = [];
  const declared = descriptor.definerPurge;

  if (!declared) {
    return ['executionMode "definer" requires definerPurge.'];
  }

  if (!DEFINER_COUNT_FUNCTION_PATTERN.test(declared.countFunction)) {
    problems.push(
      `definerPurge.countFunction must match awcms_..._retention_count (got ${JSON.stringify(declared.countFunction)}).`
    );
  }
  if (!DEFINER_PURGE_FUNCTION_PATTERN.test(declared.purgeFunction)) {
    problems.push(
      `definerPurge.purgeFunction must match awcms_..._retention_purge (got ${JSON.stringify(declared.purgeFunction)}).`
    );
  }
  if (
    declared.heldCountFunction !== undefined &&
    !DEFINER_HELD_COUNT_FUNCTION_PATTERN.test(declared.heldCountFunction)
  ) {
    problems.push(
      `definerPurge.heldCountFunction must match awcms_..._retention_held_count (got ${JSON.stringify(declared.heldCountFunction)}).`
    );
  }
  if (
    declared.linkedCountFunction !== undefined &&
    !DEFINER_LINKED_COUNT_FUNCTION_PATTERN.test(declared.linkedCountFunction)
  ) {
    problems.push(
      `definerPurge.linkedCountFunction must match awcms_..._retention_linked_count (got ${JSON.stringify(declared.linkedCountFunction)}).`
    );
  }
  if (!declared.reason?.trim()) {
    problems.push("definerPurge.reason is required.");
  }
  if (descriptor.purgeableRows) {
    problems.push(
      'executionMode "definer" must not declare purgeableRows: the functions decide which rows go.'
    );
  }
  if (descriptor.existingAdopter) {
    problems.push(
      'executionMode "definer" must not also declare existingAdopter.'
    );
  }
  if (descriptor.restrictionHolds) {
    problems.push(
      'executionMode "definer" takes no restrictionHolds: the purge function would not honor them.'
    );
  }
  if (descriptor.archive?.archivable) {
    problems.push('executionMode "definer" is not archivable.');
  }
  if (descriptor.deletion && descriptor.deletion.mode !== "hard_delete") {
    problems.push('executionMode "definer" only deletes (hard_delete).');
  }
  if (descriptor.scope === "global" && descriptor.legalHold?.applicable) {
    problems.push(
      "a global definer descriptor takes no legalHold: holds are per tenant and the engine could not apply one."
    );
  }

  return problems;
}

/**
 * Whether a `generic` descriptor says, in a form the engine can apply, which
 * rows may go (Issue #2434). Whether the named columns exist, and whether a
 * state-like column was left out, is checked against the migrations by
 * `scripts/data-lifecycle-registry-check.ts`.
 */
function describePurgeableRowsProblems(
  descriptor: Pick<HighVolumeTableDescriptor, "purgeableRows">
): string[] {
  const statement = descriptor.purgeableRows;

  if (!statement) {
    return [
      'executionMode "generic" requires purgeableRows: say whether all old rows may go, only some of them, or none. The engine deletes by age, so a row still in force has to be named here to stay.'
    ];
  }

  const problems: string[] = [];

  if (!statement.reason?.trim()) {
    problems.push("purgeableRows.reason is required.");
  }

  if (statement.rows === "only") {
    const lists: (readonly unknown[])[] = [
      statement.anyOf,
      ...statement.anyOf,
      ...statement.anyOf.flat().flatMap((condition) => {
        if ("in" in condition) return [condition.in];
        if ("match" in condition) return [Object.keys(condition.match)];
        if ("groupBy" in condition) return [condition.groupBy];

        return [];
      })
    ];

    const columnConditions = statement.anyOf
      .flat()
      .flatMap((condition) =>
        "where" in condition
          ? [...condition.where]
          : "match" in condition ||
              "personByAddress" in condition ||
              "newerRowsAtLeast" in condition
            ? []
            : [condition]
      ) as readonly Record<string, unknown>[];

    if (
      columnConditions.some(
        (condition) =>
          !Array.isArray(condition.in) &&
          condition.before !== "cutoff" &&
          !isDayCount(condition.olderThanDays) &&
          condition.isNull !== true
      )
    ) {
      problems.push(
        'purgeableRows: a condition must be one of `in: [...]`, `before: "cutoff"`, `olderThanDays: <whole days>` or `isNull: true`.'
      );
    }

    if (
      statement.anyOf
        .flat()
        .some(
          (condition) =>
            "newerRowsAtLeast" in condition &&
            !isDayCount(condition.newerRowsAtLeast)
        )
    ) {
      problems.push(
        "purgeableRows: newerRowsAtLeast must be a whole number above zero."
      );
    }

    if (lists.some((list) => list.length === 0)) {
      problems.push(
        "purgeableRows.anyOf, each of its groups, each list of values and each match must have at least one entry."
      );
    }
  } else if (statement.rows !== "all" && statement.rows !== "none") {
    problems.push('purgeableRows.rows must be "all", "only" or "none".');
  }

  return problems;
}

/**
 * `archive.archivedColumn` (Issue #2463). Without the mark, the archive of a
 * table stops at the oldest row that may not go, so an archived table that asks
 * about a person has to have it: one restricted person must not stop the archive
 * of everybody else.
 */
function archivedColumnProblems(
  descriptor: Partial<
    Pick<
      HighVolumeTableDescriptor,
      "archive" | "executionMode" | "purgeableRows" | "restrictionHolds"
    >
  >
): string[] {
  const { archive, executionMode, purgeableRows } = descriptor;

  if (archive?.archivedColumn !== undefined) {
    return archive.archivable &&
      /^[a-z][a-z0-9_]*$/.test(archive.archivedColumn)
      ? []
      : [
          "archive.archivedColumn must be a column name, and needs archive.archivable true."
        ];
  }

  const asksAPerson =
    purgeableRows?.rows === "only" &&
    purgeableRows.anyOf
      .flat()
      .some(
        (condition) =>
          "personVia" in condition || "personByAddress" in condition
      );

  return executionMode === "generic" &&
    archive?.archivable &&
    (asksAPerson || descriptor.restrictionHolds !== undefined)
    ? [
        "an archivable table that asks about a person needs archive.archivedColumn, or one held row stops the archive of every younger one."
      ]
    : [];
}

/**
 * `restrictionHolds` (Issue #1397): the engine reads it, so only a `generic`
 * descriptor may state it, in a form the engine can apply.
 */
function restrictionHoldProblems(
  descriptor: Partial<
    Pick<HighVolumeTableDescriptor, "executionMode" | "restrictionHolds">
  >
): string[] {
  const { executionMode, restrictionHolds } = descriptor;

  if (restrictionHolds === undefined) return [];
  if (executionMode !== "generic") {
    return [
      'restrictionHolds needs executionMode "generic": no other job reads it.'
    ];
  }

  return restrictionHolds.length === 0 ||
    restrictionHolds.some(
      ({ column, through, tenantColumn }) =>
        !column ||
        (through !== undefined &&
          (tenantColumn !== undefined ||
            Object.keys(through.match).length === 0))
    )
    ? [
        "restrictionHolds needs at least one entry, each with a column, and a `through` with a match and no tenantColumn."
      ]
    : [];
}

/**
 * The descriptor shape the two registries share.
 *
 * `ownerModuleKey` is optional HERE and nowhere else. A module-declared
 * descriptor is a `HighVolumeTableDescriptor`, where the field is required by
 * the type and its VALUE is checked below; the infrastructure registry
 * (ADR-0076) has no module to name, so it passes `null` as the expected owner
 * and the check is skipped rather than satisfied with a placeholder. Loosening
 * the field on `HighVolumeTableDescriptor` itself was the alternative, and it
 * would have turned a forgotten `ownerModuleKey` from an error into a silent
 * claim of infrastructure ownership.
 */
export type LifecycleDescriptorShape = Omit<
  HighVolumeTableDescriptor,
  "ownerModuleKey"
> & { ownerModuleKey?: string };

/**
 * Every structural rule that does not depend on WHO owns the table.
 *
 * `expectedOwnerKey` is the declaring module's key, or `null` for a descriptor
 * with no module owner at all.
 */
export function validateLifecycleDescriptorShape(
  expectedOwnerKey: string | null,
  descriptor: LifecycleDescriptorShape
): LifecycleRegistryIssue[] {
  const issues: LifecycleRegistryIssue[] = [];
  const push = (message: string) =>
    issues.push({ descriptorKey: descriptor.key || "(missing key)", message });

  if (!descriptor.key || !DESCRIPTOR_KEY_PATTERN.test(descriptor.key)) {
    push(
      `key must be non-empty and match "<module_key>.<table_shortname>" (got ${JSON.stringify(descriptor.key)}).`
    );
  }

  if (!descriptor.tableName || !TABLE_NAME_PATTERN.test(descriptor.tableName)) {
    push(
      `tableName must start with "awcms_" and be snake_case (got ${JSON.stringify(descriptor.tableName)}).`
    );
  }

  if (
    expectedOwnerKey !== null &&
    descriptor.ownerModuleKey !== expectedOwnerKey
  ) {
    push(
      `ownerModuleKey (${JSON.stringify(descriptor.ownerModuleKey)}) must equal the declaring module's own key (${JSON.stringify(expectedOwnerKey)}) — a module must not declare a descriptor it claims another module owns.`
    );
  }

  if (descriptor.scope !== "tenant" && descriptor.scope !== "global") {
    push(
      `scope must be "tenant" or "global" (got ${JSON.stringify(descriptor.scope)}).`
    );
  }

  if (descriptor.scope === "global" && descriptor.tenantColumn) {
    push(
      `tenantColumn must not be set when scope is "global" (got ${JSON.stringify(descriptor.tenantColumn)}) — a global table has no tenant column by definition.`
    );
  }

  if (descriptor.scope === "tenant") {
    const tenantColumn = descriptor.tenantColumn ?? "tenant_id";
    if (!COLUMN_NAME_PATTERN.test(tenantColumn)) {
      push(
        `tenantColumn is not a valid column name: ${JSON.stringify(tenantColumn)}.`
      );
    }
  }

  if (
    !descriptor.cursorColumn ||
    !COLUMN_NAME_PATTERN.test(descriptor.cursorColumn)
  ) {
    push(
      `cursorColumn must be a valid column name (got ${JSON.stringify(descriptor.cursorColumn)}).`
    );
  }

  if (
    descriptor.cursorColumnType !== undefined &&
    descriptor.cursorColumnType !== "timestamptz" &&
    descriptor.cursorColumnType !== "date"
  ) {
    push(
      `cursorColumnType must be "timestamptz" or "date" (got ${JSON.stringify(descriptor.cursorColumnType)}).`
    );
  }

  if (
    descriptor.cursorColumnType === "date" &&
    descriptor.archive?.archivable === true
  ) {
    push(
      'a "date" cursorColumnType cannot be archivable: the archive resume cursor cannot step through rows sharing one day, so rows past one batch would be purged without an archive. Keep archive.archivable false (purge-only) until a composite (cursor, id) cursor exists.'
    );
  }

  if (!VALID_RETENTION_CLASSES.includes(descriptor.retentionClass)) {
    push(
      `retentionClass ${JSON.stringify(descriptor.retentionClass)} is not one of ${VALID_RETENTION_CLASSES.join(", ")}.`
    );
  }

  const { retentionMinDays, retentionMaxDays, defaultRetentionDays } =
    descriptor;
  if (
    !Number.isFinite(retentionMinDays) ||
    !Number.isFinite(retentionMaxDays) ||
    !Number.isFinite(defaultRetentionDays) ||
    retentionMinDays <= 0 ||
    retentionMaxDays <= 0 ||
    defaultRetentionDays <= 0
  ) {
    push(
      "retentionMinDays/retentionMaxDays/defaultRetentionDays must all be positive numbers."
    );
  } else if (!(
    retentionMinDays <= defaultRetentionDays &&
    defaultRetentionDays <= retentionMaxDays
  )) {
    push(
      `retention bounds must satisfy retentionMinDays (${retentionMinDays}) <= defaultRetentionDays (${defaultRetentionDays}) <= retentionMaxDays (${retentionMaxDays}).`
    );
  }

  // Issue #1447: no financial record may be given a shorter period than the
  // floor, whichever module declares it. The maximum is at least the default.
  if (
    descriptor.retentionClass === "financial_tax" &&
    !(
      retentionMinDays >= FINANCIAL_RECORD_RETENTION_DAYS &&
      defaultRetentionDays >= FINANCIAL_RECORD_RETENTION_DAYS
    )
  ) {
    push(
      `a financial_tax descriptor needs retentionMinDays and defaultRetentionDays of at least ${FINANCIAL_RECORD_RETENTION_DAYS}.`
    );
  }

  if (!descriptor.partition) {
    push(
      "partition policy is required (state eligible=false with a rationale if not eligible)."
    );
  } else {
    if (!descriptor.partition.rationale) {
      push(
        "partition.rationale is required whether or not the table is partition-eligible."
      );
    }
    if (descriptor.partition.eligible && !descriptor.partition.granularity) {
      push(
        "partition.granularity is required when partition.eligible is true."
      );
    }
  }

  if (!descriptor.archive) {
    push(
      "archive policy is required (state archivable=false with a rationale if not archivable)."
    );
  } else {
    if (!descriptor.archive.rationale) {
      push(
        "archive.rationale is required whether or not the table is archivable."
      );
    }
    if (descriptor.archive.archivable) {
      if (!descriptor.archive.format) {
        push("archive.format is required when archive.archivable is true.");
      }
      if (!descriptor.archive.port || descriptor.archive.port === "none") {
        push(
          'archive.port must be "local_offline" or "external_object_storage" when archive.archivable is true.'
        );
      }
    }
  }

  for (const problem of archivedColumnProblems(descriptor)) {
    push(problem);
  }

  for (const problem of restrictionHoldProblems(descriptor)) {
    push(problem);
  }

  // Issue #1397: without the mark per row, rows that share one cursor value can
  // be purged without an archive copy.
  if (
    descriptor.archive?.requiresConfiguredStore &&
    !(descriptor.archive.archivable && descriptor.archive.archivedColumn)
  ) {
    push(
      "archive.requiresConfiguredStore needs archive.archivable true and an archive.archivedColumn."
    );
  }

  if (!descriptor.deletion) {
    push("deletion policy is required.");
  } else if (!descriptor.deletion.rationale) {
    push("deletion.rationale is required.");
  }

  if (!descriptor.legalHold) {
    push("legalHold policy is required.");
  } else {
    const { applicable, precedence } = descriptor.legalHold;
    if (applicable && precedence !== "overrides_retention") {
      push(
        'legalHold.precedence must be "overrides_retention" when legalHold.applicable is true — legal hold must always override ordinary retention/purge (critical requirement).'
      );
    }
    if (!applicable && precedence !== "not_applicable") {
      push(
        'legalHold.precedence must be "not_applicable" when legalHold.applicable is false.'
      );
    }
  }

  if (!descriptor.requiredIndexes || descriptor.requiredIndexes.length === 0) {
    push("requiredIndexes must declare at least one index.");
  } else if (
    descriptor.scope === "tenant" &&
    (descriptor.executionMode === "generic" ||
      descriptor.executionMode === "definer")
  ) {
    // Enforced where `data_lifecycle` deletes: "generic" (its own statements)
    // and "definer" (the functions it calls). There it issues the bounded
    // `WHERE tenant = ? AND cursor < ?/> ? ORDER BY cursor LIMIT ?` scan/delete
    // queries (`application/archive-purge-job.ts`) that genuinely need this
    // composite index for query-plan safety. A "delegated" descriptor's real
    // purge query is owned by the existing adopter's own code and indexes
    // (already covered by that module's own migrations) — this registry does
    // not dictate their index shape, only that at least one index is documented
    // (the check above).
    const tenantColumn = descriptor.tenantColumn ?? "tenant_id";
    const hasTenantCursorIndex = descriptor.requiredIndexes.some(
      (index) =>
        index.columns.includes(tenantColumn) &&
        index.columns.includes(descriptor.cursorColumn)
    );
    if (!hasTenantCursorIndex) {
      push(
        `requiredIndexes must include at least one index covering both the tenant column ("${tenantColumn}") and the cursor column ("${descriptor.cursorColumn}") — this engine's generic batching/purge queries filter and order by both.`
      );
    }
  }

  if (
    !Number.isFinite(descriptor.batchLimit) ||
    descriptor.batchLimit <= 0 ||
    descriptor.batchLimit > MAX_LIFECYCLE_BATCH_LIMIT
  ) {
    push(
      `batchLimit must be a positive number no greater than ${MAX_LIFECYCLE_BATCH_LIMIT} (got ${descriptor.batchLimit}) — purge/archive must never be an unbounded operation.`
    );
  }

  if (!descriptor.backupRestoreNotes) {
    push(
      "backupRestoreNotes is required — even a table with no special backup/restore implications must say so explicitly."
    );
  }

  if (descriptor.executionMode === "delegated") {
    if (
      !descriptor.existingAdopter ||
      !descriptor.existingAdopter.purgeFunctionRef
    ) {
      push(
        'executionMode "delegated" requires existingAdopter.purgeFunctionRef documenting the mechanism this descriptor adopts rather than duplicates.'
      );
    }
    if (descriptor.purgeableRows) {
      push(
        'executionMode "delegated" must not declare purgeableRows: the owning module\'s own job decides which rows go, and this statement would not bind it.'
      );
    }
  } else if (descriptor.executionMode === "definer") {
    for (const problem of definerPurgeProblems(descriptor)) {
      push(problem);
    }
  } else if (descriptor.executionMode === "generic") {
    for (const problem of describePurgeableRowsProblems(descriptor)) {
      push(problem);
    }
    if (descriptor.existingAdopter) {
      push(
        'executionMode "generic" must not also declare existingAdopter — a table cannot both delegate to an existing mechanism and opt into generic execution at the same time.'
      );
    }
  } else {
    push(
      `executionMode must be "delegated", "generic" or "definer" (got ${JSON.stringify(descriptor.executionMode)}).`
    );
  }

  if (descriptor.executionMode !== "definer" && descriptor.definerPurge) {
    push('definerPurge belongs to executionMode "definer" only.');
  }

  return issues;
}

export type LifecycleRegistryValidationResult = {
  valid: boolean;
  issues: LifecycleRegistryIssue[];
  descriptors: readonly HighVolumeTableDescriptor[];
};

/**
 * Validates the WHOLE registry (every module's contributed descriptors):
 * per-descriptor structural validity (`validateSingleDescriptor`), plus
 * cross-descriptor invariants (unique `key`, unique `tableName` — a table must
 * never be registered twice, whether by the same or different modules) and
 * unique `ownerModuleKey` correctness (checked per-descriptor above via
 * `ownerModule`, resolved here by walking each module's own array so every
 * descriptor is checked against the module that actually declared it, never a
 * mismatched one).
 */
export function validateLifecycleRegistry(
  modules: readonly ModuleDescriptor[]
): LifecycleRegistryValidationResult {
  const issues: LifecycleRegistryIssue[] = [];
  const allDescriptors: HighVolumeTableDescriptor[] = [];
  const seenKeys = new Map<string, number>();
  const seenTableNames = new Map<string, number>();

  for (const module of modules) {
    for (const descriptor of module.dataLifecycle ?? []) {
      allDescriptors.push(descriptor);
      issues.push(...validateLifecycleDescriptorShape(module.key, descriptor));

      seenKeys.set(descriptor.key, (seenKeys.get(descriptor.key) ?? 0) + 1);
      seenTableNames.set(
        descriptor.tableName,
        (seenTableNames.get(descriptor.tableName) ?? 0) + 1
      );
    }
  }

  for (const [key, count] of seenKeys) {
    if (count > 1) {
      issues.push({
        descriptorKey: key,
        message: `key is registered ${count} times — descriptor keys must be unique across the whole registry.`
      });
    }
  }

  for (const [tableName, count] of seenTableNames) {
    if (count > 1) {
      issues.push({
        descriptorKey: tableName,
        message: `tableName "${tableName}" is registered ${count} times — a table must be declared by exactly one descriptor.`
      });
    }
  }

  return { valid: issues.length === 0, issues, descriptors: allDescriptors };
}

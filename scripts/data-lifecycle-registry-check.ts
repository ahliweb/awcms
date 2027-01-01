/**
 * data-lifecycle-registry-check.ts — `bun run data-lifecycle:registry:check`.
 *
 * ADR-0037 (ported from awcms-micro Issue #745). High-volume table registry
 * validation gate — same shape as `scripts/validate-module-graph.ts` (`bun run
 * modules:dag:check`) and `scripts/identity-access-sod-registry-check.ts`.
 *
 * ## Why this gate is no longer pure (ADR-0076)
 *
 * It validates a SECOND registry now: the descriptors for tables owned by
 * `src/lib/` infrastructure rather than by a module. That registry's real
 * danger is not a malformed descriptor — the shape validator catches those —
 * but a table being parked there because writing its descriptor in the owning
 * module was inconvenient. No rule written in prose prevents that.
 *
 * So the gate asks the filesystem instead, with the SAME function
 * `modules:table-writes:check` uses to answer "who writes this table"
 * (`ownerOfFile`). A table whose writers are a module cannot be declared
 * infrastructure, and a table nothing writes cannot either. Wrong ownership
 * becomes unstateable in both directions, which is what Issue #479 asked for.
 *
 * The cost is one `src/` scan per run, in a gate that used to touch nothing.
 * It is paid deliberately: `data-lifecycle:table-coverage:check`, its immediate
 * neighbour in the chain, already reads `sql/` for the same kind of reason.
 * Since Issue #2434 this gate reads `sql/` too: see `findPurgeableRowsProblems`.
 */
import { listModules } from "../src/modules";
import type { HighVolumeTableDescriptor } from "../src/modules/_shared/module-contract";
import {
  formatLifecycleRegistryIssue,
  type LifecycleRegistryIssue,
  validateLifecycleRegistry
} from "../src/modules/data-lifecycle/domain/lifecycle-registry";
import {
  findInfrastructureOwnershipProblems,
  INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS,
  validateInfrastructureLifecycleRegistry
} from "../src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry";
import {
  collectTableWrites,
  INFRASTRUCTURE_OWNER
} from "./table-write-ownership-check";
import {
  parseTableColumns,
  readMigrations
} from "./subject-data-registry-check";

/**
 * Column names that say a row is in force or over. Judged by name, because a
 * name is all a migration gives a reader too: a table with such a column keeps
 * two kinds of rows, and its owner has to say what happens to each.
 */
const STATE_COLUMN_PATTERNS: readonly RegExp[] = [
  /^(?:.+_)?(?:status|state|decision|outcome)$/,
  /^(?:is_.+|active|enabled|confirmed|reconciled|revoked|resolved)$/,
  /_until$/,
  /^(?:.+_)?(?:accepted|archived|breached|cancelled|closed|completed|confirmed|consumed|deactivated|decided|decommissioned|deleted|disabled|ended|ends|expires|expired|finalized|finished|locked|posted|processed|redeemed|rejected|released|resolved|reviewed|revoked|sent|superseded|suppressed|suspended|terminated|unsubscribed|used|withdrawn)_at$/
];

export function isStateColumn(column: string): boolean {
  return STATE_COLUMN_PATTERNS.some((pattern) => pattern.test(column));
}

/**
 * `purgeableRows` against the real columns (Issue #2434): every column it names
 * exists, and a statement that all rows may go names every state-like column of
 * the table. A state column added later therefore fails this gate instead of
 * being purged unseen.
 */
export function findPurgeableRowsProblems(
  descriptors: readonly HighVolumeTableDescriptor[],
  columnsByTable: ReadonlyMap<string, ReadonlySet<string>>
): LifecycleRegistryIssue[] {
  const issues: LifecycleRegistryIssue[] = [];

  for (const { key, tableName, purgeableRows, ...descriptor } of descriptors) {
    if (descriptor.executionMode !== "generic" || !purgeableRows) continue;

    const push = (message: string) =>
      issues.push({ descriptorKey: key, message });
    const need = (table: string, columns: readonly string[]) => {
      for (const column of columns) {
        if (!columnsByTable.get(table)?.has(column)) {
          push(`purgeableRows names ${table}.${column}, which does not exist.`);
        }
      }
    };

    if (descriptor.archive?.archivedColumn) {
      need(tableName, [descriptor.archive.archivedColumn]);
    }

    for (const hold of descriptor.restrictionHolds ?? []) {
      if (hold.through) {
        need(tableName, Object.values(hold.through.match));
        need(hold.through.table, [
          "tenant_id",
          hold.column,
          ...Object.keys(hold.through.match)
        ]);
        continue;
      }

      need(tableName, [
        hold.column,
        ...(hold.tenantColumn ? [hold.tenantColumn] : [])
      ]);
    }

    if (purgeableRows.rows === "only") {
      for (const condition of purgeableRows.anyOf.flat()) {
        if ("column" in condition) {
          need(tableName, [condition.column]);
          continue;
        }

        if ("personByAddress" in condition) {
          need(tableName, [condition.personByAddress]);
          continue;
        }

        if ("newerRowsAtLeast" in condition) {
          need(tableName, [...condition.groupBy, condition.orderBy]);
          continue;
        }

        need(tableName, Object.values(condition.match));
        if ("personVia" in condition) {
          need(condition.personVia, [
            "tenant_id",
            // An account of a tenant names its person through the identity.
            condition.personVia === "awcms_tenant_users"
              ? "identity_id"
              : "profile_id",
            ...Object.keys(condition.match)
          ]);
          continue;
        }
        need("noRowIn" in condition ? condition.noRowIn : condition.rowIn, [
          "tenant_id",
          ...Object.keys(condition.match),
          ...("where" in condition
            ? condition.where.map((other) => other.column)
            : [])
        ]);
      }
    }

    if (purgeableRows.rows !== "all") continue;

    const stated = new Set(purgeableRows.stateColumns ?? []);
    const real = [...(columnsByTable.get(tableName) ?? [])];

    if (real.length === 0) {
      push(`the columns of ${tableName} were not found in sql/.`);
    }
    need(tableName, [...stated]);

    for (const column of real) {
      if (isStateColumn(column) && !stated.has(column)) {
        push(
          `${tableName}.${column} looks like a state or an end, and purgeableRows says that all old rows may go. Name it in stateColumns if that is right, or state with rows: "only" which rows may go.`
        );
      }
    }
  }

  return issues;
}

async function main(): Promise<void> {
  const modules = listModules();
  const moduleResult = validateLifecycleRegistry(modules);

  const infrastructureResult = validateInfrastructureLifecycleRegistry(
    INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS,
    moduleResult.descriptors.map((descriptor) => descriptor.tableName),
    modules.map((module) => module.key)
  );

  // Only worth scanning `src/` when there is something to attribute. With an
  // empty infrastructure registry this gate stays as pure as it always was.
  const ownershipIssues =
    INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS.length === 0
      ? []
      : findInfrastructureOwnershipProblems(
          INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS,
          await collectTableWrites(),
          INFRASTRUCTURE_OWNER
        );

  const issues = [
    ...moduleResult.issues,
    ...findPurgeableRowsProblems(
      moduleResult.descriptors,
      parseTableColumns(readMigrations())
    ),
    ...infrastructureResult.issues,
    ...ownershipIssues
  ];

  if (issues.length === 0) {
    console.log(
      `data-lifecycle:registry:check OK — ${moduleResult.descriptors.length} deskriptor milik modul ` +
        `+ ${INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS.length} deskriptor milik infrastruktur, semuanya valid ` +
        "(kepemilikan infrastruktur diverifikasi terhadap penulis nyata di `src/`)."
    );
    return;
  }

  console.error("data-lifecycle:registry:check FAILED —");
  for (const issue of issues) {
    console.error(`  ${formatLifecycleRegistryIssue(issue)}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) {
  await main();
}

/**
 * Module health/readiness service. Every signal is cheap and bounded (a
 * handful of lightweight queries + a couple of small file reads) — meant to
 * be safe to call from an admin request, never a long-running or
 * business-transaction-blocking operation. This base has no external-provider
 * live check (a network-calling provider health check would only ever be
 * invoked from the explicit `POST .../health/check` action, never the passive
 * `GET .../health` read — see `providerHealthCheckSignal`).
 *
 * Every catch below logs the real error server-side (via `log()`, doc 10
 * §Logger redaction) but only ever puts a fixed, generic string in the signal
 * `detail` returned to the caller — never a raw error message, stack trace,
 * or `DATABASE_URL`.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";

import { log } from "../../../lib/logging/logger";
import { listModules } from "../..";
import type { ModuleDescriptor } from "../../_shared/module-contract";
import { fetchModulePermissionSyncReport } from "./permission-sync";
import { fetchModuleSettingsView } from "./module-settings";
import { fetchModuleJobs } from "./job-registry";
import { syncModuleDescriptors } from "./descriptor-sync";
import { validateJobDescriptor } from "../domain/job-registry";
import {
  classifyHealthStatus,
  type HealthStatus,
  type ReadinessSignal
} from "../domain/health-registry";

export type ModuleHealthReport = {
  moduleKey: string;
  status: HealthStatus;
  signals: ReadinessSignal[];
  generatedAt: string;
};

function findDescriptor(moduleKey: string): ModuleDescriptor | null {
  return listModules().find((d) => d.key === moduleKey) ?? null;
}

/**
 * Deliberately a minimal, local re-listing of `sql/*.sql` filenames — not an
 * import of `scripts/db-migrate.ts`'s own `discoverMigrationFiles` (that
 * would be a backwards dependency, `src/` on `scripts/`, and drags in
 * checksum/transaction-control validation this read-only check doesn't need).
 * Just enough to compare "files on disk" vs. "rows already applied".
 */
async function listMigrationFileNames(): Promise<string[]> {
  const migrationsDir = path.resolve(process.cwd(), "sql");
  const entries = await readdir(migrationsDir, { withFileTypes: true });

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name);
}

/**
 * Issue #1733: production queried tables whose migrations had never been
 * applied (~177 `relation does not exist` per hour) and the signal only said
 * "N file(s)", leaving the operator to diff `sql/` against the ledger by hand.
 * File names carry no tenant data, so the first few are listed.
 */
export function pendingMigrationsDetail(pending: readonly string[]): string {
  const shown = pending.slice(0, 5).join(", ");
  const more = pending.length > 5 ? `, +${pending.length - 5} more` : "";

  return `${pending.length} migration file(s) not yet applied (${shown}${more}). Run \`bun run db:migrate\` with the migration role (deploy-coolify.md, "Schema drift").`;
}

async function migrationsAppliedSignal(
  tx: Bun.TransactionSQL,
  correlationId?: string
): Promise<ReadinessSignal> {
  try {
    const fileNames = await listMigrationFileNames();
    // A savepoint: this SELECT is EXPECTED to be able to fail (the signal is how
    // the failure is reported), and a failed statement must not leave the
    // request's transaction aborted for the signals that follow it.
    const appliedRows = (await tx.savepoint(
      (sp) => sp`
        SELECT migration_name FROM awcms_schema_migrations
      `
    )) as { migration_name: string }[];
    const appliedNames = new Set(appliedRows.map((row) => row.migration_name));
    const pending = fileNames.filter((name) => !appliedNames.has(name)).sort();

    return {
      name: "migrations_applied",
      status: pending.length === 0 ? "pass" : "fail",
      detail: pending.length > 0 ? pendingMigrationsDetail(pending) : undefined
    };
  } catch (error) {
    log("error", "health-registry: migrations_applied check failed", {
      moduleKey: "module_management",
      correlationId,
      error: error instanceof Error ? error.message : String(error)
    });

    return {
      name: "migrations_applied",
      status: "fail",
      detail: "Could not check migration state."
    };
  }
}

async function dbRegistrySyncedSignal(
  tx: Bun.TransactionSQL,
  descriptor: ModuleDescriptor,
  correlationId?: string
): Promise<ReadinessSignal> {
  try {
    const rows = (await tx.savepoint(
      (sp) => sp`
        SELECT lifecycle_status FROM awcms_modules WHERE module_key = ${descriptor.key}
      `
    )) as { lifecycle_status: string }[];
    const row = rows[0];

    if (!row) {
      return {
        name: "db_registry_synced",
        status: "fail",
        detail: "No database registry row yet — run the descriptor sync."
      };
    }

    return {
      name: "db_registry_synced",
      status: row.lifecycle_status === descriptor.status ? "pass" : "fail",
      detail:
        row.lifecycle_status === descriptor.status
          ? undefined
          : "Database registry status is stale — run the descriptor sync."
    };
  } catch (error) {
    log("error", "health-registry: db_registry_synced check failed", {
      moduleKey: descriptor.key,
      correlationId,
      error: error instanceof Error ? error.message : String(error)
    });

    return {
      name: "db_registry_synced",
      status: "fail",
      detail: "Could not query the module registry."
    };
  }
}

async function permissionCatalogSyncedSignal(
  tx: Bun.TransactionSQL,
  moduleKey: string,
  correlationId?: string
): Promise<ReadinessSignal> {
  try {
    const report = await tx.savepoint((sp) =>
      fetchModulePermissionSyncReport(sp, moduleKey)
    );
    const entries = report?.entries ?? [];

    /**
     * `missing` and `mismatched_description` FAIL: the first means a declared
     * permission has no catalog row, so no role can hold it and its guard
     * refuses everyone; the second means the catalog is telling operators
     * something the module no longer says.
     *
     * `orphaned` — a catalog row no descriptor declares — is REPORTED but does
     * not fail, and the distinction is deliberate rather than an oversight.
     * Nothing is broken at runtime: the catalog row is what
     * `authorizeInTransaction` reads, so the permission works. What is broken
     * is that it is invisible to every gate whose authority is the descriptor,
     * which is a repository-governance problem and belongs in CI, where
     * `tests/integration/permission-catalogue-parity.integration.test.ts` now
     * fails on it. Failing a DEPLOYMENT's readiness for it would block a
     * release over a declaration gap that harms nobody's request.
     *
     * It was previously filtered out of this signal entirely, and three
     * orphans (`identity_access.abac_policies.*`, seeded by `sql/032`) sat
     * unreported for long enough that the screen driving those endpoints came
     * to gate on a different permission family altogether. Computing a status
     * and then dropping it is how that stayed quiet, so it is named here now.
     */
    const failing = entries.filter(
      (entry) =>
        entry.status === "missing" || entry.status === "mismatched_description"
    );
    const orphaned = entries.filter((entry) => entry.status === "orphaned");

    const details = [
      failing.length > 0
        ? `${failing.length} declared permission(s) missing or mismatched in the catalog.`
        : null,
      orphaned.length > 0
        ? `${orphaned.length} catalog permission(s) no descriptor declares (not a runtime fault; see the catalogue parity test).`
        : null
    ].filter((line): line is string => line !== null);

    return {
      name: "permission_catalog_synced",
      status: failing.length === 0 ? "pass" : "fail",
      detail: details.length > 0 ? details.join(" ") : undefined
    };
  } catch (error) {
    log("error", "health-registry: permission_catalog_synced check failed", {
      moduleKey,
      correlationId,
      error: error instanceof Error ? error.message : String(error)
    });

    return {
      name: "permission_catalog_synced",
      status: "fail",
      detail: "Could not check the permission catalog."
    };
  }
}

async function settingsValidSignal(
  tx: Bun.TransactionSQL,
  tenantId: string,
  moduleKey: string,
  correlationId?: string
): Promise<ReadinessSignal> {
  try {
    await tx.savepoint((sp) =>
      fetchModuleSettingsView(sp, tenantId, moduleKey)
    );
    return { name: "settings_valid", status: "pass" };
  } catch (error) {
    log("error", "health-registry: settings_valid check failed", {
      moduleKey,
      correlationId,
      error: error instanceof Error ? error.message : String(error)
    });

    return {
      name: "settings_valid",
      status: "fail",
      detail: "Could not resolve effective module settings."
    };
  }
}

function jobsDocumentedSignal(moduleKey: string): ReadinessSignal {
  const jobs = fetchModuleJobs(moduleKey) ?? [];

  if (jobs.length === 0) {
    return { name: "jobs_documented", status: "not_applicable" };
  }

  const invalid = jobs.filter((job) => !validateJobDescriptor(job).valid);

  return {
    name: "jobs_documented",
    status: invalid.length === 0 ? "pass" : "fail",
    detail:
      invalid.length > 0
        ? `${invalid.length} job descriptor(s) have an invalid shape.`
        : undefined
  };
}

const yamlDocumentCache = new Map<string, unknown>();

async function readYamlCached(relativePath: string): Promise<unknown | null> {
  if (yamlDocumentCache.has(relativePath)) {
    return yamlDocumentCache.get(relativePath) ?? null;
  }

  try {
    const source = await readFile(
      path.resolve(process.cwd(), relativePath),
      "utf8"
    );
    const document = parseDocument(source).toJSON();
    yamlDocumentCache.set(relativePath, document);
    return document;
  } catch {
    yamlDocumentCache.set(relativePath, null);
    return null;
  }
}

async function openApiDocumentedSignal(
  descriptor: ModuleDescriptor
): Promise<ReadinessSignal> {
  if (!descriptor.api) {
    return { name: "openapi_documented", status: "not_applicable" };
  }

  const document = (await readYamlCached(descriptor.api.openApiPath)) as {
    paths?: Record<string, unknown>;
  } | null;
  const paths = document?.paths ? Object.keys(document.paths) : [];
  // Issue #256: check every prefix the module OWNS, not just its display
  // `basePath`. That distinction was invisible while `tenant_admin` declared
  // `basePath: "/api/v1"` — a prefix every path in any fragment matches, so
  // this signal passed for it no matter what the fragment contained.
  const owned = descriptor.api.routes ?? [descriptor.api.basePath];
  const hasOwnedEntry = paths.some((p) =>
    owned.some((prefix) => p.startsWith(prefix))
  );

  return {
    name: "openapi_documented",
    status: document && hasOwnedEntry ? "pass" : "fail",
    detail:
      document && hasOwnedEntry
        ? undefined
        : "No OpenAPI path found under any route prefix the module declares."
  };
}

async function asyncApiDocumentedSignal(
  descriptor: ModuleDescriptor
): Promise<ReadinessSignal> {
  const publishes = descriptor.events?.publishes ?? [];

  if (publishes.length === 0) {
    return { name: "asyncapi_documented", status: "not_applicable" };
  }

  const document = (await readYamlCached(
    descriptor.events!.asyncApiPath ?? ""
  )) as { channels?: Record<string, unknown> } | null;
  const channels = document?.channels ?? {};
  const missing = publishes.filter((eventName) => !channels[eventName]);

  return {
    name: "asyncapi_documented",
    status: missing.length === 0 ? "pass" : "fail",
    detail:
      missing.length > 0
        ? `${missing.length} published event(s) missing an AsyncAPI channel.`
        : undefined
  };
}

async function computeGenericSignals(
  tx: Bun.TransactionSQL,
  tenantId: string,
  descriptor: ModuleDescriptor,
  correlationId?: string
): Promise<ReadinessSignal[]> {
  return [
    { name: "descriptor_registered", status: "pass" },
    await dbRegistrySyncedSignal(tx, descriptor, correlationId),
    await migrationsAppliedSignal(tx, correlationId),
    await permissionCatalogSyncedSignal(tx, descriptor.key, correlationId),
    await settingsValidSignal(tx, tenantId, descriptor.key, correlationId),
    jobsDocumentedSignal(descriptor.key),
    await openApiDocumentedSignal(descriptor),
    await asyncApiDocumentedSignal(descriptor)
  ];
}

/** `null` means `moduleKey` isn't a registered descriptor — `404`. */
export async function fetchModuleHealthReport(
  tx: Bun.TransactionSQL,
  tenantId: string,
  moduleKey: string,
  correlationId?: string
): Promise<ModuleHealthReport | null> {
  const descriptor = findDescriptor(moduleKey);

  if (!descriptor) {
    return null;
  }

  const signals = await computeGenericSignals(
    tx,
    tenantId,
    descriptor,
    correlationId
  );

  return {
    moduleKey,
    status: classifyHealthStatus(signals),
    signals,
    generatedAt: new Date().toISOString()
  };
}

/**
 * Placeholder for a live, bounded, network-calling provider health check. No
 * module in this base declares an external provider yet, so this signal is
 * always `not_applicable` — but the seam is kept so a domain module in
 * `src/modules/` (or a future provider-backed base module) can add a real,
 * timeout-bounded,
 * error-truncating check here. When one is added it must stay
 * `POST .../health/check`-only (never the passive `GET`), and its `detail`
 * must always be a fixed, generic string — never a raw provider error.
 */
async function providerHealthCheckSignal(): Promise<ReadinessSignal> {
  return { name: "provider_health_check", status: "not_applicable" };
}

/**
 * `awcms_module_health_checks` (migration 008) — instance-level history,
 * RLS-free (a health result is a fact about the deployed instance, not about
 * any one tenant), written only by the explicit `POST .../health/check`
 * action (never the passive `GET`, which would otherwise turn every admin
 * page view into a write). `message` is a fixed, safe summary of which signal
 * names failed — never a signal's own `detail` text.
 */
async function recordHealthCheckHistory(
  tx: Bun.SQL,
  moduleKey: string,
  report: ModuleHealthReport
): Promise<void> {
  const failedNames = report.signals
    .filter((signal) => signal.status === "fail")
    .map((signal) => signal.name);
  const message =
    failedNames.length > 0
      ? `Failed signals: ${failedNames.join(", ")}.`
      : null;

  await tx`
    INSERT INTO awcms_module_health_checks (module_key, status, message)
    VALUES (${moduleKey}, ${report.status}, ${message})
  `;
}

/**
 * The explicit, on-demand variant (`POST .../health/check`) — same generic
 * signals as `fetchModuleHealthReport`, plus the provider check where
 * applicable. Never called from `GET .../health`, which stays fast/cheap on
 * every call. Records its result into `awcms_module_health_checks` as a
 * history entry — that table has an FK to `awcms_modules`, so this syncs the
 * registry first (same "sync first" reasoning as
 * `tenant-module-lifecycle.ts`/`module-settings.ts`). This is the one place
 * `db_registry_synced` can genuinely read differently between `GET` and
 * `POST` for the same module — `POST` self-heals the registry as a side
 * effect of writing history, `GET` never does (stays a pure read).
 */
export async function runModuleHealthCheck(
  tx: Bun.TransactionSQL,
  tenantId: string,
  moduleKey: string,
  correlationId?: string
): Promise<ModuleHealthReport | null> {
  const descriptor = findDescriptor(moduleKey);

  if (!descriptor) {
    return null;
  }

  await syncModuleDescriptors(tx);

  const signals = await computeGenericSignals(
    tx,
    tenantId,
    descriptor,
    correlationId
  );
  signals.push(await providerHealthCheckSignal());

  const report: ModuleHealthReport = {
    moduleKey,
    status: classifyHealthStatus(signals),
    signals,
    generatedAt: new Date().toISOString()
  };

  await recordHealthCheckHistory(tx, moduleKey, report);

  return report;
}

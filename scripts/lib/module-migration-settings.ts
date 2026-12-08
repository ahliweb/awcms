/**
 * `ModuleDescriptor.migrationSettings` (module contract 4.18.0, Issue #1470, epic
 * #1356): a module states the non-tenant session settings (GUCs) its own
 * migrations read with `current_setting(...)`, instead of editing the central
 * allow-list in `tests/migration-tenant-guc-consistency.test.ts`.
 *
 * Pure: the central lists and the set of names the migrations really read are
 * injected, so a test can plant a bad declaration.
 *
 * ## Why a GUC allow-list exists
 *
 * `withTenant()` sets exactly one GUC, `app.current_tenant_id`. A policy that
 * reads any other name gets NULL and the table silently stops working
 * (`sql/068`). The gate therefore refuses every `current_setting('<x>'` in
 * `sql/` that is not the tenant GUC or a reasoned exception.
 *
 * ## The central ceiling (owner decision K10)
 *
 * A descriptor can only ADD an exception it owns; it can never touch the tenant
 * GUC, the central exceptions or the way the gate matches:
 *
 * - the name is `awcms.<this module key>.<setting>` (lowercase, one segment
 *   after the module prefix), so a module can only add settings bound to itself
 *   and never a name another module, the platform or PostgreSQL owns;
 * - it is never the tenant GUC, never starts with `app.`, and never looks like a
 *   tenant scope (`tenant` in the setting segment);
 * - a migration in `sql/` really reads it (a declaration for a setting nothing
 *   reads is stale and fails);
 * - the reason is a real sentence, the name is unique across modules and does
 *   not repeat a central entry.
 */
import type { ModuleDescriptor } from "../../src/modules/_shared/module-contract";

type SettingModule = Pick<ModuleDescriptor, "key" | "migrationSettings">;

/** The one GUC `withTenant()` sets. */
export const TENANT_GUC = "app.current_tenant_id";

/**
 * Names that are legitimately not the tenant GUC and are NOT bound to a module.
 * Stays central: a descriptor can neither add to it nor change it.
 */
export const CENTRAL_ALLOWED_OTHER_GUCS: ReadonlySet<string> = new Set([
  // A built-in PostgreSQL parameter, not an application GUC: the shift overlap
  // guard (sql/184, Issue #946) refuses to run outside READ COMMITTED because
  // its advisory-lock argument depends on re-reading committed rows.
  "transaction_isolation",
  // The writer-side switch of the realtime wake-up hint (sql/418, Issue #1171):
  // a database/role-level setting an operator flips with `ALTER DATABASE ... SET`,
  // read by the NOTIFY triggers. It is a feature switch, not a tenant scope, and
  // it carries no authorization decision.
  "awcms.realtime_wake"
]);

export const MIN_SETTING_REASON = 30;

const SETTING_SEGMENT = /^[a-z][a-z0-9_]*$/;

export type MigrationSettingProblem = { module: string; message: string };

export function validateModuleMigrationSettings(
  modules: readonly SettingModule[],
  migrationReads: ReadonlySet<string>,
  central: ReadonlySet<string> = CENTRAL_ALLOWED_OTHER_GUCS
): { names: string[]; problems: MigrationSettingProblem[] } {
  const names: string[] = [];
  const problems: MigrationSettingProblem[] = [];
  const seen = new Set<string>();

  for (const module of modules) {
    const prefix = `awcms.${module.key}.`;

    for (const setting of module.migrationSettings ?? []) {
      const where = `${module.key}.migrationSettings "${setting.name}"`;
      const fail = (message: string): void => {
        problems.push({ module: module.key, message: `${where} ${message}` });
      };
      const name = setting.name;

      if (typeof name !== "string") {
        fail("has no name.");
        continue;
      }

      if (name === TENANT_GUC || name.startsWith("app.")) {
        fail("is (or looks like) the tenant GUC; that stays central.");
        continue;
      }

      if (!name.startsWith(prefix)) {
        fail(
          `must start with "${prefix}" so a module can only add settings bound to itself.`
        );
        continue;
      }

      const segment = name.slice(prefix.length);

      if (!SETTING_SEGMENT.test(segment) || segment.includes("tenant")) {
        fail(
          "must be one lowercase segment after the module prefix and must not look like a tenant scope."
        );
        continue;
      }

      if (central.has(name)) {
        fail("repeats a central allow-list entry.");
        continue;
      }

      if (seen.has(name)) {
        fail("is declared more than once.");
        continue;
      }

      if (!migrationReads.has(name)) {
        fail(
          "is read by no migration in sql/ (a stale declaration; remove it or add the read)."
        );
        continue;
      }

      if (
        typeof setting.reason !== "string" ||
        setting.reason.trim().length < MIN_SETTING_REASON
      ) {
        fail(`needs a reason of at least ${MIN_SETTING_REASON} characters.`);
        continue;
      }

      seen.add(name);
      names.push(name);
    }
  }

  return { names, problems };
}

/**
 * The names the gate lets a migration read besides the tenant GUC: the central
 * allow-list plus every declaration that passed the ceiling.
 */
export function effectiveAllowedGucs(
  modules: readonly SettingModule[],
  migrationReads: ReadonlySet<string>,
  central: ReadonlySet<string> = CENTRAL_ALLOWED_OTHER_GUCS
): { allowed: Set<string>; problems: MigrationSettingProblem[] } {
  const { names, problems } = validateModuleMigrationSettings(
    modules,
    migrationReads,
    central
  );

  return { allowed: new Set([...central, ...names]), problems };
}

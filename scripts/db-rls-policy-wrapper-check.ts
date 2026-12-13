/**
 * db-rls-policy-wrapper-check.ts — `bun run db:rls-policy-wrapper:check`
 * (Issue #2003).
 *
 * A row-level-security policy that calls `current_setting(...)` directly is
 * evaluated per row when the planner cannot fold it into an index condition
 * (a large sequential scan). Wrapping the call as a scalar subquery,
 * `(SELECT current_setting('app.current_tenant_id')::uuid)`, makes PostgreSQL
 * evaluate it once as an InitPlan. Measured on 2,000,000 rows without a tenant
 * index: about 115 ms wrapped against about 450 ms unwrapped; with an index on
 * `(tenant_id, ...)` the two are within noise. It is a performance matter, not
 * a security one.
 *
 * Scope: NEW migrations only. The 273 existing policies are deliberately left
 * alone (no mass `ALTER POLICY`, owner decision on #2003), so this check looks
 * only at migrations numbered `NEW_POLICY_FLOOR` or higher.
 *
 * Severity: a WARNING. It prints each finding and exits 0, so it never blocks a
 * merge; `--strict` exits 1 on any finding for local use or a later promotion.
 * Pure: parses migration text, never touches a database.
 *
 * What the parser does not understand: a policy created inside a `DO` block or
 * an `EXECUTE` string is read as text like any other statement (the statement
 * ends at the first `;`), so a policy built by string concatenation is not seen.
 */
import { loadMigrations, migrationPrefix } from "./lib/migrations";

/** First migration number covered. Existing policies below it are not touched. */
export const NEW_POLICY_FLOOR = 983;

export type WrapperFinding = {
  file: string;
  /** First 80 characters of the offending policy statement. */
  statement: string;
};

/**
 * Remove `-- ...` and block comments; string literals are kept (they hold the
 * setting name).
 *
 * Named for SQL on purpose. The repository keeps exactly ONE `stripComments`,
 * in `scripts/lib/source-text.ts`, and `tests/source-text-stripping.test.ts`
 * fails on any second definition of that name. That one is for TypeScript: it
 * handles `//` and knows nothing of `--`, so importing it here would leave
 * `-- current_setting(...)` inside a comment looking like real policy code and
 * the gate would accuse a migration that is correct.
 */
export function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

/**
 * True when every `current_setting(` in the policy body sits directly inside a
 * `(SELECT ...)` scalar subquery, optionally behind wrapper calls such as
 * `nullif(` or `coalesce(`.
 */
export function policyUsesWrappedSetting(statement: string): boolean {
  const re = /current_setting\s*\(/gi;
  let match: RegExpExecArray | null;

  while ((match = re.exec(statement)) !== null) {
    const before = statement.slice(0, match.index);

    if (!/\(\s*select\s+(?:[a-z_]\w*\s*\(\s*)*$/i.test(before)) {
      return false;
    }
  }

  return true;
}

export function findUnwrappedPolicies(
  files: readonly { name: string; sql: string }[],
  floor: number = NEW_POLICY_FLOOR
): WrapperFinding[] {
  const findings: WrapperFinding[] = [];

  for (const file of files) {
    if (Number(migrationPrefix(file.name)) < floor) {
      continue;
    }

    const statements =
      stripSqlComments(file.sql).match(
        /\b(?:create|alter)\s+policy\b[^;]*;/gi
      ) ?? [];

    for (const statement of statements) {
      if (
        /current_setting\s*\(/i.test(statement) &&
        !policyUsesWrappedSetting(statement)
      ) {
        findings.push({
          file: file.name,
          statement: statement.replace(/\s+/g, " ").trim().slice(0, 80)
        });
      }
    }
  }

  return findings;
}

function main(): void {
  const strict = process.argv.includes("--strict");
  const findings = findUnwrappedPolicies(loadMigrations());

  if (findings.length === 0) {
    console.log(
      `db:rls-policy-wrapper:check OK — no policy in migrations >= ${NEW_POLICY_FLOOR} calls current_setting() outside a (SELECT ...) wrapper.`
    );

    return;
  }

  console.warn(
    `db:rls-policy-wrapper:check WARNING — ${findings.length} policy statement(s) call current_setting() without a (SELECT ...) wrapper (Issue #2003):`
  );

  for (const finding of findings) {
    console.warn(`  - ${finding.file}: ${finding.statement}`);
  }

  console.warn(
    "Write `(SELECT current_setting('app.current_tenant_id')::uuid)` in new policies so the setting is evaluated once per statement, not per row. Existing policies are intentionally unchanged."
  );

  if (strict) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main();
}

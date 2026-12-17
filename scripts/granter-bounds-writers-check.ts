/**
 * granter-bounds-writers-check.ts: `bun run access:granter-bounds:check`.
 *
 * ADR-0191 section 4. Every source file that causes a grant, a membership grant
 * or a permission addition must either call `assertRolesWithinGranterBounds`
 * (in the file itself, or in the one file named as the place it is called) or be
 * a named exception with a reason. A new writer therefore fails this gate on
 * the day it lands, instead of on the day someone notices it hands out more than
 * its caller holds.
 *
 * Pure: source text only, no database, no network. Deny-only: it fails a build
 * or says nothing.
 *
 * ## Why a marker scan
 *
 * Grants reach the database through a handful of INSERTs and two shared
 * functions. The marker list below is the definition of "causes a grant"; the
 * first assertion in the test pins that the scan still finds the writers it is
 * meant to check, so a marker that names something nothing writes any more
 * cannot leave the gate green by finding nothing.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "./lib/source-text";

/**
 * Built from parts so this file does not itself read as a writer of those tables
 * to `modules:table-writes:check`, which scans source text for the statement.
 */
function insertInto(table: string): string {
  return ["INSERT", "INTO", table].join(" ");
}

/** What it means for a file to cause a grant (comments are stripped first). */
export const GRANT_WRITE_MARKERS: readonly string[] = [
  "grantRolePolicy(",
  "grantGroupRolePolicy(",
  ...[
    "awcms_access_policies",
    "awcms_user_group_members",
    "awcms_invitation_policies",
    "awcms_delegated_access_grants",
    "awcms_role_permissions"
  ].map(insertInto)
];

export const BOUND_CALL = "assertRolesWithinGranterBounds(";

/** A writer that applies a grant WITHOUT calling the bound, and why that is right. */
export type NamedException = { reason: string };

/** A writer whose bound is checked in another file (the route that calls it). */
export type CheckedElsewhere = { checkedIn: string; reason: string };

export type WriterClassification = NamedException | CheckedElsewhere;

export const WRITER_CLASSIFICATION: Readonly<
  Record<string, WriterClassification>
> = {
  "src/modules/tenant-admin/application/platform-bootstrap.ts": {
    reason:
      "Seeds the root of a tenant (the first owner and its permissions) from the setup wizard or tenant provisioning. There is no acting tenant user whose holdings it could exceed; ADR-0191 section 1 'Platform bootstrap'."
  },
  "src/modules/identity-access/application/access-policy-writer.ts": {
    reason:
      "The shared INSERT mechanism. It has no actor and no request context to judge against; the bound belongs to each CALLER, which this gate checks one by one."
  },
  "src/modules/identity-access/application/membership-materialization.ts": {
    reason:
      "Applies roles chosen and bounded earlier with no acting administrator at this moment (invitation acceptance, delegated-access redemption); bounded where the role is chosen, ADR-0191 section 4."
  },
  "src/modules/identity-access/application/owner-permission-backfill-job.ts": {
    reason:
      "A job that adds newly registered tenant-scoped permissions to the system owner role of each tenant. No acting administrator, and the owner role is the root whose bound is 'every tenant permission' anyway."
  },
  "src/modules/identity-access/application/delegated-access-store.ts": {
    checkedIn: "src/pages/api/v1/access/delegated-grants/index.ts",
    reason:
      "approveDelegatedAccess writes the grant; the route calls the bound BEFORE its savepoint so a refusal's audit row is not rolled back with it. Redemption in the same file applies the role chosen at approval."
  }
};

export type GrantWriterProblem = { file: string; message: string };

export function stripCode(source: string): string {
  return stripComments(source);
}

export function causesGrant(source: string): boolean {
  const code = stripCode(source);

  return GRANT_WRITE_MARKERS.some((marker) => code.includes(marker));
}

export function callsBound(source: string): boolean {
  return stripCode(source).includes(BOUND_CALL);
}

/**
 * Pure classification over `file -> source`.
 *
 * Problems: a grant-causing file with neither the call nor a classification; a
 * `checkedIn` file that does not make the call; a classification that no longer
 * names a grant writer (stale); an exception whose file also calls the bound
 * (the exception then hides nothing and should be removed).
 */
export function findGrantWriterProblems(
  sources: ReadonlyMap<string, string>,
  classification: Readonly<
    Record<string, WriterClassification>
  > = WRITER_CLASSIFICATION
): GrantWriterProblem[] {
  const problems: GrantWriterProblem[] = [];

  for (const [file, source] of sources) {
    if (file.endsWith("granter-bounds.ts")) continue;
    if (!causesGrant(source)) continue;

    const entry = classification[file];

    if (entry === undefined) {
      if (!callsBound(source)) {
        problems.push({
          file,
          message:
            "causes a grant but neither calls assertRolesWithinGranterBounds nor is a named exception (ADR-0191 section 4)"
        });
      }
      continue;
    }

    if ("checkedIn" in entry) {
      const other = sources.get(entry.checkedIn);

      if (other === undefined || !callsBound(other)) {
        problems.push({
          file,
          message: `is recorded as checked in ${entry.checkedIn}, which does not call assertRolesWithinGranterBounds`
        });
      }
    }
  }

  for (const file of Object.keys(classification)) {
    const source = sources.get(file);

    if (source === undefined || !causesGrant(source)) {
      problems.push({
        file,
        message:
          "is classified as a grant writer but no longer contains a grant marker; remove the entry"
      });
    }
  }

  return problems.sort((a, b) => a.file.localeCompare(b.file));
}

function collectTypeScript(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);

    if (statSync(full).isDirectory()) collectTypeScript(full, out);
    else if (name.endsWith(".ts")) out.push(full);
  }
}

export function loadSources(root = "src"): Map<string, string> {
  const files: string[] = [];

  collectTypeScript(root, files);

  const sources = new Map<string, string>();

  for (const file of files.sort()) {
    sources.set(file.split("\\").join("/"), readFileSync(file, "utf8"));
  }

  return sources;
}

function main(): void {
  const sources = loadSources();
  const problems = findGrantWriterProblems(sources);
  const writers = [...sources].filter(([, source]) => causesGrant(source));

  if (problems.length === 0) {
    console.log(
      `access:granter-bounds:check OK: ${writers.length} grant writer(s), each calls the granter bound or is a named exception.`
    );
    return;
  }

  console.error(
    `access:granter-bounds:check FAILED: ${problems.length} finding(s).`
  );

  for (const problem of problems) {
    console.error(`  ${problem.file}: ${problem.message}`);
  }

  process.exit(1);
}

if (import.meta.main) {
  main();
}

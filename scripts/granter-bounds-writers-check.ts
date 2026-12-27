/**
 * granter-bounds-writers-check.ts: `bun run access:granter-bounds:check`.
 *
 * ADR-0191 section 4. Every source file under `src/**\/*.ts` that causes a
 * grant, a membership grant or a permission addition must either call
 * `assertRolesWithinGranterBounds` (in the file itself, or in the one file named
 * as the place it is called) or be a named exception with a reason. A new writer
 * therefore fails this gate on the day it lands, instead of on the day someone
 * notices it hands out more than its caller holds.
 *
 * Pure: source text only, no database, no network. Deny-only: it fails a build
 * or says nothing.
 *
 * ## The limit of this gate (file level)
 *
 * The gate is FILE-granular: a file that contains one call satisfies it for
 * every writer inside that file. A second writer function added to an already
 * wired file is therefore NOT caught here. `tests/granter-bounds-writers-gate.test.ts`
 * closes that for the writers that exist today by pinning each bounded function
 * BY NAME (assignRole, assignRoleToGroup, grantPermissionToRole,
 * addUserGroupMember, createInvitation, approveRegistrationRequest, restoreRole,
 * createBusinessScopeAssignment and the delegated-grants POST). A new function in a wired file is a review
 * item, and its name belongs in that list.
 *
 * ## What counts as a writer
 *
 * A file is a writer when its comment-stripped source contains a call to a
 * grant function, or an `INSERT INTO` / `MERGE INTO` / `UPDATE` of a grant table
 * (matched case-insensitively, whitespace-tolerant, optional `ONLY`, `public.`
 * schema and quotes, close to `scripts/table-write-ownership-check.ts`). `UPDATE` is
 * included because re-activating a grant widens access; `DELETE FROM` is not,
 * because this gate is about what a granter hands out.
 *
 * A file that writes a business-scope assignment hands out a scope as well, so
 * it must call `assertScopeWithinGranterBounds` too.
 *
 * A scope assignment also confines, so ending one can lift a limit (ADR-0191
 * amendment 5). A file that `UPDATE`s the table must call
 * `assertLastConfinementKept`. And NO file, a named exception included, may
 * change the dates, the scope or the person of an existing assignment, or delete
 * one: no such path exists, and a new one would need the rule first. A `MERGE`
 * into the table is refused whatever it does.
 *
 * This is a tripwire, not a proof. It reads the text of the `.ts` files under
 * `src` only: not `.astro` files, not `scripts`, not `sql`, and not a statement
 * that is put together from parts.
 *
 * ## Why a marker scan
 *
 * The first assertion in the test pins that the scan still finds the writers it
 * is meant to check, so a marker that names something nothing writes any more
 * cannot leave the gate green by finding nothing.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "./lib/source-text";

/** Tables whose rows are grants, memberships, offered grants or role contents. */
const GRANT_TABLES: readonly string[] = [
  "awcms_access_policies",
  "awcms_user_group_members",
  "awcms_invitation_policies",
  "awcms_delegated_access_grants",
  "awcms_role_permissions",
  "awcms_business_scope_assignments"
];

/** `INSERT INTO`, `MERGE INTO` or `UPDATE`, up to the table name. */
const WRITE_VERB = `\\b(?:${["INSERT", "INTO"].join("\\s+")}|${["MERGE", "INTO"].join("\\s+")}|UPDATE)\\s+(?:ONLY\\s+)?`;

/**
 * Case-insensitive, whitespace-tolerant `INSERT INTO` / `MERGE INTO` / `UPDATE`
 * of a grant table, with an optional `public.` schema and optional double
 * quotes. The words are built from parts so this file does not itself read as a
 * writer to `modules:table-writes:check`, which scans source text for the
 * statement.
 */
export const GRANT_TABLE_WRITE = new RegExp(
  `${WRITE_VERB}(?:"?public"?\\.)?"?(?:${GRANT_TABLES.join("|")})"?\\b`,
  "i"
);

const SCOPE_TABLE = `(?:"?public"?\\.)?"?awcms_business_scope_assignments"?\\b`;

/** The same statement for the one table whose rows also give a scope. */
const SCOPE_ASSIGNMENT_WRITE = new RegExp(`${WRITE_VERB}${SCOPE_TABLE}`, "i");

/** An existing scope assignment is changed: today, only its status. */
const SCOPE_ASSIGNMENT_UPDATE = new RegExp(
  `\\bUPDATE\\s+(?:ONLY\\s+)?${SCOPE_TABLE}`,
  "i"
);

/** Up to the `WHERE` of the same statement. */
const BEFORE_WHERE = `(?:(?!\\bWHERE\\b)[^\`])*?`;

/** `column =`, or the column in a list: `(column, other) =`. */
const FIXED_COLUMN_SET =
  `(?:\\b(?:effective_from|effective_to|tenant_user_id|scope_type|scope_id)"?\\s*=` +
  `|\\([^()\`]*\\b(?:effective_from|effective_to|tenant_user_id|scope_type|scope_id)\\b[^()\`]*\\)\\s*=)`;

/**
 * It is shortened, moved to another scope or person, or deleted, or it is the
 * target of a `MERGE`, which can do any of these.
 */
const SCOPE_ASSIGNMENT_REWRITE = new RegExp(
  [
    `\\bUPDATE\\s+(?:ONLY\\s+)?${SCOPE_TABLE}${BEFORE_WHERE}${FIXED_COLUMN_SET}`,
    `\\b${["INSERT", "INTO"].join("\\s+")}\\s+${SCOPE_TABLE}[^\`]*?\\bDO\\s+UPDATE\\b${BEFORE_WHERE}${FIXED_COLUMN_SET}`,
    `\\b${["MERGE", "INTO"].join("\\s+")}\\s+(?:ONLY\\s+)?${SCOPE_TABLE}`,
    `\\b${["DELETE", "FROM"].join("\\s+")}\\s+(?:ONLY\\s+)?${SCOPE_TABLE}`
  ].join("|"),
  "i"
);

const LAST_CONFINEMENT_CALL = "assertLastConfinementKept(";

const SCOPE_BOUND_CALL = "assertScopeWithinGranterBounds(";

/** Calls that cause a grant (or apply one chosen earlier). */
export const GRANT_CALL_MARKERS: readonly string[] = [
  "grantRolePolicy(",
  "grantGroupRolePolicy(",
  "materializeMembership(",
  "approveDelegatedAccess(",
  "redeemDelegatedAccess("
];

/** The helper itself: it is the check, not a writer. */
export const GRANTER_BOUNDS_FILE =
  "src/modules/identity-access/application/granter-bounds.ts";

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
      "Applies roles chosen and bounded earlier with no acting administrator at this moment (invitation acceptance, delegated-access redemption); bounded where the role is chosen, ADR-0191 section 4." +
      " Owner decision B (2026-12-17): an invitation or delegated grant created before `enforce` is NOT re-checked when it is redeemed; the step-4 impact report must list still-pending invitations and unredeemed delegated grants that exceed their creator's holdings, and the enforce runbook says to revoke and reissue them."
  },
  "src/modules/identity-access/application/invitation-acceptance.ts": {
    reason:
      "Applies the roles an invitation already carried; the bound was checked against the INVITER at creation (`createInvitation`)." +
      " Owner decision B (2026-12-17): an invitation or delegated grant created before `enforce` is NOT re-checked when it is redeemed; the step-4 impact report must list still-pending invitations and unredeemed delegated grants that exceed their creator's holdings, and the enforce runbook says to revoke and reissue them."
  },
  "src/modules/identity-access/application/delegated-access-redemption.ts": {
    reason:
      "Redeems a delegated grant whose role was bounded against the approver at approval (the delegated-grants route); redemption has no acting administrator." +
      " Owner decision B (2026-12-17): an invitation or delegated grant created before `enforce` is NOT re-checked when it is redeemed; the step-4 impact report must list still-pending invitations and unredeemed delegated grants that exceed their creator's holdings, and the enforce runbook says to revoke and reissue them."
  },
  "src/modules/identity-access/application/business-scope-expiry-job.ts": {
    reason:
      "A job that ends business-scope assignments whose end date has passed. It has no acting administrator whose holdings could bound it. The end date was set when the assignment was made, under the rules for making one, so reaching it is not a revocation (ADR-0191 amendment 5)."
  },
  "src/modules/identity-access/application/owner-permission-backfill-job.ts": {
    reason:
      "A job that adds newly registered tenant-scoped permissions to the system owner role of each tenant. No acting administrator, and the owner role is the root whose bound is 'every tenant permission' anyway."
  },
  "src/modules/identity-access/application/delegated-access-store.ts": {
    checkedIn: "src/pages/api/v1/access/delegated-grants/index.ts",
    reason:
      "approveDelegatedAccess writes the grant; the route calls the bound BEFORE its savepoint so a refusal's audit row is not rolled back with it. Redemption in the same file applies the role chosen at approval." +
      " Owner decision B (2026-12-17): an invitation or delegated grant created before `enforce` is NOT re-checked when it is redeemed; the step-4 impact report must list still-pending invitations and unredeemed delegated grants that exceed their creator's holdings, and the enforce runbook says to revoke and reissue them."
  }
};

export type GrantWriterProblem = { file: string; message: string };

export function stripCode(source: string): string {
  return stripComments(source);
}

export function causesGrant(source: string): boolean {
  const code = stripCode(source);

  return (
    GRANT_CALL_MARKERS.some((marker) => code.includes(marker)) ||
    GRANT_TABLE_WRITE.test(code)
  );
}

export function callsBound(source: string): boolean {
  return stripCode(source).includes(BOUND_CALL);
}

function lacksScopeBound(source: string): boolean {
  const code = stripCode(source);

  return SCOPE_ASSIGNMENT_WRITE.test(code) && !code.includes(SCOPE_BOUND_CALL);
}

function lacksLastConfinementRule(source: string): boolean {
  const code = stripCode(source);

  return (
    SCOPE_ASSIGNMENT_UPDATE.test(code) && !code.includes(LAST_CONFINEMENT_CALL)
  );
}

/**
 * Pure classification over `file -> source`.
 *
 * Problems: a grant-causing file with neither the call nor a classification; an
 * unclassified writer of scope assignments without the scope rule or, for an
 * update, the last-confinement rule; any file that rewrites or deletes one; a
 * `checkedIn` file that does not make the call; a classification that no longer
 * names a grant writer (stale).
 */
export function findGrantWriterProblems(
  sources: ReadonlyMap<string, string>,
  classification: Readonly<
    Record<string, WriterClassification>
  > = WRITER_CLASSIFICATION
): GrantWriterProblem[] {
  const problems: GrantWriterProblem[] = [];

  for (const [file, source] of sources) {
    if (SCOPE_ASSIGNMENT_REWRITE.test(stripCode(source))) {
      problems.push({
        file,
        message:
          "no path may shorten, move or delete a business-scope assignment: revoke it and make a new one (ADR-0191 amendment 5)"
      });
    }
    if (file === GRANTER_BOUNDS_FILE) continue;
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
      if (lacksScopeBound(source)) {
        problems.push({
          file,
          message:
            "writes a business-scope assignment but does not call assertScopeWithinGranterBounds (ADR-0191 amendment 4)"
        });
      }
      if (lacksLastConfinementRule(source)) {
        problems.push({
          file,
          message:
            "updates a business-scope assignment but does not call assertLastConfinementKept (ADR-0191 amendment 5)"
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

/**
 * Issue #1962 acceptance: argon2id does not run inside a database transaction
 * on the login and password-reset paths, and no NEW call site starts doing so.
 *
 * An argon2id operation inside a transaction holds a pool connection and a
 * work-class slot (and, on the reset path, the token's row lock) for the whole
 * hash. The scan below finds every hashing call under `src/pages` and
 * `src/modules` that sits lexically inside a transaction:
 *
 * - inside the argument list of a transaction opener (`withTenant`,
 *   `withTenantOrThrow`, `withTenantByCodeOrThrow`, `withPublicAuthTenant`,
 *   `.begin`), or
 * - inside the body of a function that takes a `tx` parameter (by this
 *   repository's convention, a function that is handed an open transaction).
 *
 * The result must equal `KNOWN_IN_TRANSACTION` exactly, in both directions: a
 * new in-transaction hash fails, and so does an entry whose call site has
 * moved out (delete it). The ledger is the honest list of what #1962 did NOT
 * move; every entry is still bounded by the `auth_hash` gate.
 *
 * Pure source scan: no database. The probes at the bottom prove the detector
 * fires on the defect and stays quiet on the fixed shape.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

import { stripComments } from "../scripts/lib/source-text";

const HASH_CALL =
  /\b(hashPassword|hashNewPassword|verifyPassword|verifyPasswordOrDummy|verifyCurrentPassword|hashPasswordInTransactionUngated|verifyPasswordInTransactionUngated)\s*\(/g;
/** The gated entry points: they queue, so they must never be called inside a transaction. */
const GATED_HASH_CALL =
  /\b(hashPassword|hashNewPassword|verifyPassword|verifyPasswordOrDummy)\s*\(/g;
const UNGATED_CALL =
  /\b(?:hashPasswordInTransactionUngated|verifyPasswordInTransactionUngated)\s*\(/g;
const TRANSACTION_OPENER =
  /(?:\b(?:withTenant|withTenantOrThrow|withTenantByCodeOrThrow|withPublicAuthTenant)|\.begin)\s*(?:<[^>()]*>)?\s*\(/g;
const FUNCTION_WITH_PARAMS =
  /\bfunction\b[^(]*\(|(?:^|[=(,:\s])(?:async\s*)?\(/g;

/**
 * Call sites that still hash inside a transaction, by file, with the reason.
 * Out of #1962's first slice; each is bounded by the `auth_hash` gate.
 */
const KNOWN_IN_TRANSACTION: Record<string, string> = {
  "src/modules/identity-access/application/current-password.ts":
    "Re-authentication from a live session (password change, MFA enrolment, end-everywhere); session-gated and rate limited.",
  "src/modules/identity-access/application/password-change.ts":
    "Own-password change from a live session; session-gated and rate limited per source.",
  "src/modules/identity-access/application/mfa-enrollment-reauth.ts":
    "MFA enrolment re-authentication; calls verifyCurrentPassword with its transaction.",
  "src/pages/api/v1/auth/sessions/end-everywhere.ts":
    "End every session; calls verifyCurrentPassword with its transaction.",
  "src/modules/identity-access/application/self-registration.ts":
    "Approval of a registration request: hashes a random, unusable credential (admin action).",
  "src/modules/identity-access/application/membership-materialization.ts":
    "Creates an identity on invitation acceptance or by an administrator.",
  "src/modules/identity-access/application/tenant-sso.ts":
    "SSO just-in-time provisioning: hashes a random, unusable credential once per new identity.",
  "src/modules/tenant-admin/application/platform-bootstrap.ts":
    "One-time installation setup and tenant provisioning."
};

/**
 * The ONLY files that may call the ungated entry points (`password.ts`
 * defines them). Each of them hashes inside a transaction today; the follow-up
 * that moves them out deletes the entry point and the line here.
 */
const UNGATED_CALLERS = [
  "src/modules/identity-access/application/current-password.ts",
  "src/modules/identity-access/application/membership-materialization.ts",
  "src/modules/identity-access/application/password-change.ts",
  "src/modules/identity-access/application/self-registration.ts",
  "src/modules/identity-access/application/tenant-sso.ts",
  "src/modules/tenant-admin/application/platform-bootstrap.ts"
];

/** Blanks comments and the inside of string literals, keeping offsets. */
function codeOnly(source: string): string {
  const text = stripComments(source).split("");

  for (let i = 0; i < text.length; i += 1) {
    const quote = text[i];

    if (quote !== '"' && quote !== "'" && quote !== "`") continue;

    let j = i + 1;

    while (j < text.length && text[j] !== quote) {
      if (text[j] === "\\") {
        text[j] = " ";
        j += 1;
      }
      if (j < text.length && text[j] !== "\n") text[j] = " ";
      j += 1;
    }

    i = j;
  }

  return text.join("");
}

/** Index of the bracket that closes the one at `open`, or -1. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];

  for (let i = open; i < text.length; i += 1) {
    const char = text[i]!;

    if (pairs[char]) stack.push(pairs[char]);
    else if (char === ")" || char === "}" || char === "]") {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return i;
    }
  }

  return -1;
}

type Range = [number, number];

function transactionRanges(code: string): Range[] {
  const ranges: Range[] = [];

  for (const match of code.matchAll(TRANSACTION_OPENER)) {
    const open = match.index! + match[0].length - 1;
    const close = closing(code, open);

    if (close > open) ranges.push([open, close]);
  }

  // Functions handed an open transaction: a parameter list naming `tx`,
  // followed (after an optional return type) by a body.
  for (const match of code.matchAll(FUNCTION_WITH_PARAMS)) {
    const open = match.index! + match[0].length - 1;
    const close = closing(code, open);

    if (close < 0 || !/\btx\b/.test(code.slice(open, close))) continue;

    const rest = code.slice(close + 1);
    const body = /^\s*(?::[^{=]*)?(?:=>)?\s*\{/.exec(rest);

    if (!body) continue;

    const bodyOpen = close + 1 + body[0].length - 1;
    const bodyClose = closing(code, bodyOpen);

    if (bodyClose > bodyOpen) ranges.push([bodyOpen, bodyClose]);
  }

  return ranges;
}

/** Offsets of hashing CALLS (not declarations) inside a transaction. */
function hashCallsInTransaction(
  source: string,
  pattern: RegExp = HASH_CALL
): number[] {
  const code = codeOnly(source);
  const ranges = transactionRanges(code);
  const found: number[] = [];

  for (const match of code.matchAll(pattern)) {
    const at = match.index!;

    if (/function\s*$/.test(code.slice(Math.max(0, at - 20), at))) continue;

    if (ranges.some(([from, to]) => at > from && at < to)) found.push(at);
  }

  return found;
}

async function scan(
  matches: (source: string) => boolean,
  roots = ["src/pages", "src/modules"]
): Promise<string[]> {
  const files: string[] = [];

  for (const root of roots) {
    for await (const file of new Glob(`${root}/**/*.ts`).scan(".")) {
      if (file.includes(".test.")) continue;

      if (matches(await Bun.file(file).text())) files.push(file);
    }
  }

  return files.sort();
}

describe("argon2id outside database transactions (Issue #1962)", () => {
  test("the in-transaction call sites are exactly the documented ledger", async () => {
    expect(
      await scan((source) => hashCallsInTransaction(source).length > 0)
    ).toEqual(Object.keys(KNOWN_IN_TRANSACTION).sort());
  });

  // A gated call inside a transaction queues for up to the queue timeout while
  // holding a pool connection and a slot, then fails with a 500 under a login
  // flood. The listed sites therefore use the ungated entry points.
  test("no gated hash or verify is called inside a transaction", async () => {
    expect(
      await scan(
        (source) => hashCallsInTransaction(source, GATED_HASH_CALL).length > 0
      )
    ).toEqual([]);
  });

  test("only the listed sites call the ungated entry points", async () => {
    expect(
      await scan(
        (source) => {
          const code = codeOnly(source);

          // A declaration (`function name(`) is not a call.
          return [...code.matchAll(UNGATED_CALL)].some(
            (match) =>
              !/function\s*$/.test(
                code.slice(Math.max(0, match.index! - 20), match.index!)
              )
          );
        },
        ["src"]
      )
    ).toEqual([...UNGATED_CALLERS].sort());
  });

  test("login and password reset are not on the ledger", () => {
    for (const file of [
      "src/pages/api/v1/auth/login.ts",
      "src/pages/api/v1/auth/password/reset.ts",
      "src/modules/identity-access/application/password-reset.ts",
      "src/modules/identity-access/application/login-policy.ts"
    ]) {
      expect(KNOWN_IN_TRANSACTION[file]).toBeUndefined();
    }
  });
});

describe("the detector itself", () => {
  test("separates a gated call from an ungated one in a transaction", () => {
    const source = `
      await sql.begin(async (tx) => {
        await hashPassword(a);
        await hashPasswordInTransactionUngated(b);
      });
    `;

    expect(hashCallsInTransaction(source)).toHaveLength(2);
    expect(hashCallsInTransaction(source, GATED_HASH_CALL)).toHaveLength(1);
  });

  test("flags a verify inside withTenant (the shape #1962 removed)", () => {
    const defect = `
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx\`SELECT password_hash FROM t WHERE id = \${id}\`;
        const ok = await verifyPasswordOrDummy(password, rows[0]?.password_hash);
        return ok;
      });
    `;

    expect(hashCallsInTransaction(defect)).toHaveLength(1);
  });

  test("flags a hash inside sql.begin and inside a function handed tx", () => {
    expect(
      hashCallsInTransaction(
        `await sql.begin(async (tx) => { await hashPassword(p); });`
      )
    ).toHaveLength(1);
    expect(
      hashCallsInTransaction(`
        export async function complete(tx: Bun.SQL, p: string): Promise<void> {
          const h = await hashPassword(p);
          await tx\`UPDATE t SET h = \${h}\`;
        }
      `)
    ).toHaveLength(1);
  });

  test("stays quiet on the three-phase shape and on comments and strings", () => {
    const fixed = `
      const snapshot = await withTenant(sql, tenantId, async (tx) => read(tx));
      // verifyPassword(password, hash) inside a comment
      const label = "hashPassword(x)";
      const ok = await verifyPasswordOrDummy(password, snapshot.hash);
      return withTenant(sql, tenantId, async (tx) => write(tx, ok));
    `;

    expect(hashCallsInTransaction(fixed)).toEqual([]);
  });

  test("ignores the declaration of a hashing function", () => {
    expect(
      hashCallsInTransaction(
        `export async function verifyCurrentPassword(tx: Bun.SQL) { return 1; }`
      )
    ).toEqual([]);
  });
});

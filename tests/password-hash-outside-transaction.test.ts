/**
 * Issue #1962 acceptance: argon2id does not run inside a database transaction
 * anywhere in `src`, and no NEW call site starts doing so.
 *
 * An argon2id operation inside a transaction holds a pool connection and a
 * work-class slot (and any row lock the transaction took) for the whole hash.
 * The scan below finds every hashing call under `src` that sits lexically
 * inside a transaction:
 *
 * - inside the argument list of a transaction opener (`withTenant`,
 *   `withTenantOrThrow`, `withTenantByCodeOrThrow`, `withPublicAuthTenant`,
 *   `.begin`), or
 * - inside the body of a function that takes a `tx` parameter (by this
 *   repository's convention, a function that is handed an open transaction),
 *
 * EXCEPT inside the closure handed to `new OutsideTransactionWork(...)`: that
 * closure is run by `runWithOutsideWork` between the two transactions, with
 * none open (`lib/auth/outside-transaction-work.ts`). It is the only sanctioned
 * way for a handler that holds `tx` to hash or verify.
 *
 * The result must be EMPTY. There is no ledger of known offenders any more: the
 * eight sites #2125 left behind (own-password change, the re-authentication of
 * a session, MFA enrolment, end-everywhere, registration approval, membership
 * materialization, SSO provisioning, setup/provisioning) were all moved. A
 * credential nobody will ever know is made by `generateUnusablePasswordHash`,
 * which runs no argon2id at all.
 *
 * Pure source scan: no database. The probes at the bottom prove the detector
 * fires on the defect and stays quiet on the fixed shape.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

import { stripComments } from "../scripts/lib/source-text";

const HASH_CALL =
  /\b(hashPassword|hashNewPassword|verifyPassword|verifyPasswordOrDummy)\s*\(/g;
const TRANSACTION_OPENER =
  /(?:\b(?:withTenant|withTenantOrThrow|withTenantByCodeOrThrow|withPublicAuthTenant)|\.begin)\s*(?:<[^>()]*>)?\s*\(/g;
const OUTSIDE_WORK_OPENER =
  /\bnew\s+OutsideTransactionWork\s*(?:<[^>()]*>)?\s*\(/g;
const FUNCTION_WITH_PARAMS =
  /\bfunction\b[^(]*\(|(?:^|[=(,:\s])(?:async\s*)?\(/g;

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

/** The argument lists of `new OutsideTransactionWork(...)`: run with no transaction open. */
function outsideWorkRanges(code: string): Range[] {
  const ranges: Range[] = [];

  for (const match of code.matchAll(OUTSIDE_WORK_OPENER)) {
    const open = match.index! + match[0].length - 1;
    const close = closing(code, open);

    if (close > open) ranges.push([open, close]);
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
  const outside = outsideWorkRanges(code);
  const found: number[] = [];

  for (const match of code.matchAll(pattern)) {
    const at = match.index!;

    if (/function\s*$/.test(code.slice(Math.max(0, at - 20), at))) continue;

    // Inside the closure the factory runs between the two transactions.
    if (outside.some(([from, to]) => at > from && at < to)) continue;

    if (ranges.some(([from, to]) => at > from && at < to)) found.push(at);
  }

  return found;
}

async function scan(
  matches: (source: string) => boolean,
  roots = ["src"]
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
  test("no hash or verify call sits inside a transaction anywhere in src", async () => {
    expect(
      await scan((source) => hashCallsInTransaction(source).length > 0)
    ).toEqual([]);
  });

  // The two entry points that existed only so the eight remaining sites could
  // keep hashing inside their transactions without queueing in the gate.
  test("the in-transaction entry points no longer exist", async () => {
    expect(
      await scan((source) =>
        /\b(?:hash|verify)PasswordInTransactionUngated\b/.test(source)
      )
    ).toEqual([]);
  });

  test("only the runner may call `.run(` on outside work", async () => {
    // `OutsideTransactionWork.run` is what executes argon2id. Called anywhere
    // else it could run with a transaction open, which is the defect.
    expect(
      await scan(
        (source) => /\.run\((?:signal|undefined)\)/.test(codeOnly(source)),
        ["src"]
      )
    ).toEqual(["src/lib/auth/outside-transaction-work.ts"]);
  });
});

describe("the detector itself", () => {
  test("flags every hashing entry point inside a transaction", () => {
    const source = `
      await sql.begin(async (tx) => {
        await hashPassword(a);
        await hashNewPassword(b);
        await verifyPassword(c, d);
        await verifyPasswordOrDummy(e, f);
      });
    `;

    expect(hashCallsInTransaction(source)).toHaveLength(4);
  });

  test("stays quiet inside the closure of new OutsideTransactionWork, even in a function handed tx", () => {
    const sanctioned = `
      export async function accept(tx: Bun.SQL, p: string) {
        const row = await tx\`SELECT 1\`;
        return new OutsideTransactionWork((signal) =>
          hashNewPassword(p, { signal })
        );
      }
      export const POST = define<Prepared, string>({
        handler: async ({ tx, proof }) => {
          return new OutsideTransactionWork<string>(async (signal) => {
            return verifyPassword(a, b, { signal });
          });
        }
      });
    `;

    expect(hashCallsInTransaction(sanctioned)).toEqual([]);

    // The same calls one statement outside the closure ARE the defect.
    expect(
      hashCallsInTransaction(`
        export async function accept(tx: Bun.SQL, p: string) {
          const h = await hashNewPassword(p);
          return new OutsideTransactionWork(async () => h);
        }
      `)
    ).toHaveLength(1);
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

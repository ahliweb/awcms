/**
 * Audit LOW-5 of #1914: the approver of an erasure is REQUIRED by the executor,
 * with no fallback to the account being erased (a revocation that names nobody,
 * or the person it revokes, cannot say who decided it).
 *
 * MUTATION PROOFS (run, not assumed):
 *
 * - Deleting the runtime guard at the top of `runSubjectErasure` turns "refuses
 *   to run without an approver" RED.
 * - Reinstating the `"tenant_user_id"` fallback in the revoking UPDATE turns the
 *   source assertion RED.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import { runSubjectErasure } from "../src/modules/data-lifecycle/application/subject-data-executor";

const EXECUTOR =
  "src/modules/data-lifecycle/application/subject-data-executor.ts";

describe("runSubjectErasure requires the approver", () => {
  test("refuses to run without one, before it touches the database", async () => {
    let touched = false;
    const tx = new Proxy(
      {},
      {
        get() {
          touched = true;
          throw new Error("the transaction must not be used");
        }
      }
    ) as unknown as Bun.TransactionSQL;
    const plan = {
      entries: [],
      exportEntries: [],
      retainedEntries: [],
      unansweredEntries: []
    } as unknown as Parameters<typeof runSubjectErasure>[2];

    for (const options of [
      {},
      { revokedByTenantUserId: "" },
      undefined,
      { revokedByTenantUserId: 5 }
    ]) {
      let message = "";

      try {
        await runSubjectErasure(
          tx,
          "00000000-0000-4000-8000-000000000001",
          plan,
          new Map(),
          new Map(),
          options as never
        );
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain("revokedByTenantUserId");
    }

    expect(touched).toBe(false);
  });

  test("the revoking UPDATE binds the approver and has no fallback to the revoked account", () => {
    const source = readFileSync(EXECUTOR, "utf8");
    const update = source.slice(source.indexOf('SET "revoked_at" = now()'));

    expect(update.slice(0, 700)).toContain("options.revokedByTenantUserId");
    expect(source).not.toContain(": '\"tenant_user_id\"'");
    expect(source).not.toContain("revokedByTenantUserId?: string");
  });
});

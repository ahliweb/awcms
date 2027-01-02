/**
 * The runtime grants check compares the exact UPDATE and INSERT columns of the sync node
 * key store (ADR-0200, sql/1560, sql/1800): each wider right, given to `awcms_app` or to
 * `PUBLIC`, turns it red.
 *
 * Gated on `DATABASE_URL` (a migrated database, connected as a superuser). The
 * check reads that database through `getDatabaseClient()`, so it cannot run
 * against the throwaway database of the integration harness.
 */
import { describe, expect, test } from "bun:test";

import {
  SYNC_NODE_KEY_APP_INSERT_COLUMNS,
  SYNC_NODE_KEY_APP_UPDATE_COLUMNS
} from "../scripts/lib/sync-node-key-access-readiness";
import { checkRuntimeRoleGrants } from "../scripts/security-readiness";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const TABLE = "awcms_sync_node_keys";
const RESTORE = `GRANT UPDATE (${SYNC_NODE_KEY_APP_UPDATE_COLUMNS.join(", ")}), INSERT (${SYNC_NODE_KEY_APP_INSERT_COLUMNS.join(", ")}) ON ${TABLE} TO awcms_app`;

describeOrSkip("security:readiness: sync node key grants", () => {
  async function run(statements: string[]): Promise<void> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      for (const statement of statements) await sql.unsafe(statement);
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  test("a wider right on the table fails, and restoring passes", async () => {
    const before = await checkRuntimeRoleGrants();

    expect(before.status, before.evidence).toBe("pass");

    for (const privilege of [
      "UPDATE (overlap_days)",
      "UPDATE",
      "INSERT (created_at)",
      "INSERT"
    ]) {
      for (const role of ["awcms_app", "PUBLIC"]) {
        await run([`GRANT ${privilege} ON ${TABLE} TO ${role}`]);

        try {
          const result = await checkRuntimeRoleGrants();

          expect(result.status, `${privilege} to ${role}`).toBe("fail");
          expect(result.evidence).toContain(TABLE);
        } finally {
          // A table-level REVOKE takes the column grants too.
          await run([`REVOKE ${privilege} ON ${TABLE} FROM ${role}`, RESTORE]);
        }
      }
    }

    const after = await checkRuntimeRoleGrants();

    expect(after.status, after.evidence).toBe("pass");
  }, 60_000);
});

/**
 * `security:readiness` pins the request role's reach over the test-send
 * allowlist (`sql/468`, `sql/490`, Issue #1627). Proven both ways against a
 * migrated database: the real schema PASSES, and each widening FAILS, by the
 * exact privilege pin and by the rolled-back behavioural probe as `awcms_app`
 * (an UPDATE grant, a lost DELETE, a tenant policy widened to `USING (true)`, a
 * dropped `WITH CHECK`).
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/490, connected as a
 * superuser: the probe seeds two tenants and assumes `awcms_app`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  checkEmailTestRecipientsGrants,
  checkRuntimeRoleGrants,
  RETIRED_TENANT_TABLE_PRIVILEGES
} from "../scripts/security-readiness";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const POLICY = "awcms_email_test_recipients_tenant_isolation";
const TABLE = "awcms_email_test_recipients";

test("the pinned privilege set is exactly SELECT, INSERT, DELETE (no UPDATE)", () => {
  expect(RETIRED_TENANT_TABLE_PRIVILEGES[TABLE]).toEqual([
    "SELECT",
    "INSERT",
    "DELETE"
  ]);
});

test("sql/490 grants exactly INSERT and DELETE and nothing broader", () => {
  const source = readFileSync(
    "sql/490_awcms_email_test_recipients_manage.sql",
    "utf8"
  );
  const grants = [...source.matchAll(/^GRANT ([^;]+) ON (\S+) TO (\S+);/gm)];

  expect(grants.map((g) => [g[1], g[2], g[3]])).toEqual([
    ["INSERT, DELETE", TABLE, "awcms_app"]
  ]);
});

/**
 * The probe seeds two tenants and assumes `awcms_app`, so it needs a superuser.
 * Evaluated once, synchronously-by-top-level-await, so `test.skipIf` reports the
 * tests as SKIPPED instead of passing them empty.
 */
const SUPERUSER = DATABASE_URL
  ? await (async () => {
      const sql = new Bun.SQL(DATABASE_URL, { max: 1 });

      try {
        return (
          (
            (await sql`
              SELECT rolsuper FROM pg_roles WHERE rolname = current_user
            `) as { rolsuper: boolean }[]
          )[0]?.rolsuper === true
        );
      } finally {
        await sql.close({ timeout: 1 });
      }
    })()
  : false;
const testAsSuperuser = test.skipIf(!SUPERUSER);

describeOrSkip("security:readiness — test-recipient allowlist grants", () => {
  async function withAdmin<T>(work: (sql: Bun.SQL) => Promise<T>): Promise<T> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      return await work(sql);
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  async function mutated(
    apply: string[],
    undo: string[],
    run: () => Promise<void>
  ): Promise<void> {
    await withAdmin(async (sql) => {
      for (const statement of apply) await sql.unsafe(statement);
    });

    try {
      await run();
    } finally {
      await withAdmin(async (sql) => {
        for (const statement of undo) await sql.unsafe(statement);
      });
    }
  }

  testAsSuperuser(
    "the real schema passes both the exact pin and the probe",
    async () => {
      const probe = await checkEmailTestRecipientsGrants();
      const grants = await checkRuntimeRoleGrants();

      expect(probe.status, probe.evidence).toBe("pass");
      expect(probe.evidence).toContain("rolled-back probe as awcms_app");
      expect(grants.status, grants.evidence).toBe("pass");
    }
  );

  testAsSuperuser(
    "an UPDATE grant fails the pin and the probe, and restoring passes",
    async () => {
      await mutated(
        [`GRANT UPDATE ON ${TABLE} TO awcms_app`],
        [`REVOKE UPDATE ON ${TABLE} FROM awcms_app`],
        async () => {
          const probe = await checkEmailTestRecipientsGrants();
          const grants = await checkRuntimeRoleGrants();

          expect(probe.status).toBe("fail");
          expect(probe.evidence).toContain("an UPDATE");
          expect(grants.status).toBe("fail");
          expect(grants.evidence).toContain(TABLE);
        }
      );

      expect((await checkEmailTestRecipientsGrants()).status).toBe("pass");
    }
  );

  testAsSuperuser(
    "a lost DELETE or INSERT grant fails the pin and the probe",
    async () => {
      for (const verb of ["DELETE", "INSERT"]) {
        await mutated(
          [`REVOKE ${verb} ON ${TABLE} FROM awcms_app`],
          [`GRANT ${verb} ON ${TABLE} TO awcms_app`],
          async () => {
            expect((await checkEmailTestRecipientsGrants()).status, verb).toBe(
              "fail"
            );
            expect((await checkRuntimeRoleGrants()).status, verb).toBe("fail");
          }
        );
      }

      expect((await checkEmailTestRecipientsGrants()).status).toBe("pass");
    }
  );

  testAsSuperuser(
    "a tenant policy widened to USING (true), or without WITH CHECK, fails the probe",
    async () => {
      const canonical = `CREATE POLICY ${POLICY} ON ${TABLE}
      USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid)`;

      for (const [label, widened] of [
        [
          "USING (true)",
          `CREATE POLICY ${POLICY} ON ${TABLE} USING (true) WITH CHECK (true)`
        ],
        [
          "no WITH CHECK on the tenant column",
          `CREATE POLICY ${POLICY} ON ${TABLE}
           USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
           WITH CHECK (true)`
        ]
      ] as const) {
        await mutated(
          [`DROP POLICY ${POLICY} ON ${TABLE}`, widened],
          [`DROP POLICY ${POLICY} ON ${TABLE}`, canonical],
          async () => {
            const probe = await checkEmailTestRecipientsGrants();

            expect(probe.status, label).toBe("fail");
          }
        );
      }

      expect((await checkEmailTestRecipientsGrants()).status).toBe("pass");
    }
  );
});

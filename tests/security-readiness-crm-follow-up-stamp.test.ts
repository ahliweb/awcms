/**
 * `security:readiness` pins the follow-up pipeline stamp (sql/750, Issue #1813,
 * ADR-0183): clean on the real schema, and each deliberate widening turns it red
 * (the schema is restored after every mutation): owner back to a broad role, a
 * wider column grant, a table-level grant of another relation, a public EXECUTE,
 * an unpinned search path, a disabled trigger, a role that can log in.
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/750, connected as a
 * superuser or the schema owner).
 */
import { describe, expect, test } from "bun:test";

import {
  STAMPER_ROLE,
  pinCrmFollowUpStampGuards
} from "../scripts/lib/crm-follow-up-stamp-guards";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;

describeOrSkip("security:readiness — follow-up pipeline stamp", () => {
  async function withAdmin<T>(work: (sql: Bun.SQL) => Promise<T>): Promise<T> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      return await work(sql);
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  async function mutated(
    mutate: string[],
    restore: string[]
  ): Promise<string[]> {
    return withAdmin(async (sql) => {
      try {
        for (const statement of mutate) await sql.unsafe(statement);

        return await pinCrmFollowUpStampGuards(sql);
      } finally {
        for (const statement of restore) await sql.unsafe(statement);
      }
    });
  }

  test("is clean on the real schema", async () => {
    expect(await withAdmin(pinCrmFollowUpStampGuards)).toEqual([]);
  });

  const FN = "awcms_crm_follow_up_pipeline_stamp()";

  test.each([
    [
      "the owner is no longer the dedicated role",
      [`ALTER FUNCTION ${FN} OWNER TO CURRENT_USER`],
      [`ALTER FUNCTION ${FN} OWNER TO ${STAMPER_ROLE}`],
      /owned by/
    ],
    [
      "the column grant widens to a fourth column",
      [`GRANT SELECT (display_name) ON awcms_crm_leads TO ${STAMPER_ROLE}`],
      [`REVOKE SELECT (display_name) ON awcms_crm_leads FROM ${STAMPER_ROLE}`],
      /not exactly \(id, pipeline_id, tenant_id\)/
    ],
    [
      "the role gets a table-level grant elsewhere",
      [`GRANT SELECT ON awcms_tenants TO ${STAMPER_ROLE}`],
      [`REVOKE SELECT ON awcms_tenants FROM ${STAMPER_ROLE}`],
      /beyond the column SELECT/
    ],
    [
      "the role can write a column of the leads",
      [`GRANT UPDATE (pipeline_id) ON awcms_crm_leads TO ${STAMPER_ROLE}`],
      [`REVOKE UPDATE (pipeline_id) ON awcms_crm_leads FROM ${STAMPER_ROLE}`],
      /beyond the column SELECT/
    ],
    [
      "EXECUTE is granted to PUBLIC",
      [`GRANT EXECUTE ON FUNCTION ${FN} TO PUBLIC`],
      [`REVOKE EXECUTE ON FUNCTION ${FN} FROM PUBLIC`],
      /EXECUTE of/
    ],
    [
      "the search path is unpinned",
      [`ALTER FUNCTION ${FN} RESET search_path`],
      [`ALTER FUNCTION ${FN} SET search_path = public, pg_temp`],
      /search_path/
    ],
    [
      "the role can log in",
      [`ALTER ROLE ${STAMPER_ROLE} LOGIN`],
      [`ALTER ROLE ${STAMPER_ROLE} NOLOGIN`],
      /can LOG IN/
    ],
    [
      "the stamp trigger is disabled",
      [
        "ALTER TABLE awcms_crm_follow_up_tasks DISABLE TRIGGER awcms_crm_follow_up_tasks_pipeline_stamp"
      ],
      [
        "ALTER TABLE awcms_crm_follow_up_tasks ENABLE TRIGGER awcms_crm_follow_up_tasks_pipeline_stamp"
      ],
      /not enabled/
    ]
  ] as const)(
    "%s turns the pin red",
    async (_name, mutate, restore, finding) => {
      const findings = await mutated([...mutate], [...restore]);

      expect(findings.join(" | ")).toMatch(finding);
      // Restored: clean again.
      expect(await withAdmin(pinCrmFollowUpStampGuards)).toEqual([]);
    }
  );
});

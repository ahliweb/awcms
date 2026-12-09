/**
 * `security:readiness` pins the follow-up scope reader (sql/768, Issue #1877,
 * ADR-0183 section 2): clean on the real schema, and each deliberate widening or
 * loosening turns it red (the schema is restored after every mutation): owner
 * back to a broad role, a wider column grant, a table-level or write grant, a
 * public EXECUTE, an unpinned search path, a role that can log in, and a body
 * that stops honouring the hierarchy, the confinement or the tenant context
 * (caught by the behavioural probe, not by a text match).
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/768, connected as a
 * superuser: the behavioural probe needs it).
 */
import { describe, expect, test } from "bun:test";

import {
  SCOPE_READER_FUNCTION,
  SCOPE_READER_ROLE,
  pinCrmFollowUpScopeReader
} from "../scripts/lib/crm-follow-up-scope-reader-guards";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const FN = SCOPE_READER_FUNCTION;

describeOrSkip("security:readiness — follow-up scope reader", () => {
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

        return await pinCrmFollowUpScopeReader(sql);
      } finally {
        for (const statement of restore) await sql.unsafe(statement);
      }
    });
  }

  test("is clean on the real schema", async () => {
    expect(await withAdmin(pinCrmFollowUpScopeReader)).toEqual([]);
  });

  test.each([
    [
      "the owner is no longer the dedicated role",
      [`ALTER FUNCTION ${FN} OWNER TO CURRENT_USER`],
      [`ALTER FUNCTION ${FN} OWNER TO ${SCOPE_READER_ROLE}`],
      /owned by/
    ],
    [
      "the pipeline grant widens to the name",
      [`GRANT SELECT (name) ON awcms_crm_pipelines TO ${SCOPE_READER_ROLE}`],
      [`REVOKE SELECT (name) ON awcms_crm_pipelines FROM ${SCOPE_READER_ROLE}`],
      /awcms_crm_pipelines, not exactly/
    ],
    [
      "the assignment grant widens to the reason",
      [
        `GRANT SELECT (reason) ON awcms_business_scope_assignments TO ${SCOPE_READER_ROLE}`
      ],
      [
        `REVOKE SELECT (reason) ON awcms_business_scope_assignments FROM ${SCOPE_READER_ROLE}`
      ],
      /awcms_business_scope_assignments, not exactly/
    ],
    [
      "the office grant widens to the name",
      [`GRANT SELECT (office_name) ON awcms_offices TO ${SCOPE_READER_ROLE}`],
      [
        `REVOKE SELECT (office_name) ON awcms_offices FROM ${SCOPE_READER_ROLE}`
      ],
      /awcms_offices, not exactly/
    ],
    [
      "the role gets a table-level grant elsewhere",
      [`GRANT SELECT ON awcms_tenants TO ${SCOPE_READER_ROLE}`],
      [`REVOKE SELECT ON awcms_tenants FROM ${SCOPE_READER_ROLE}`],
      /beyond the three column SELECTs/
    ],
    [
      "the role can write a column of the assignments",
      [
        `GRANT UPDATE (status) ON awcms_business_scope_assignments TO ${SCOPE_READER_ROLE}`
      ],
      [
        `REVOKE UPDATE (status) ON awcms_business_scope_assignments FROM ${SCOPE_READER_ROLE}`
      ],
      /beyond the three column SELECTs/
    ],
    [
      "EXECUTE is granted to PUBLIC",
      [`GRANT EXECUTE ON FUNCTION ${FN} TO PUBLIC`],
      [`REVOKE EXECUTE ON FUNCTION ${FN} FROM PUBLIC`],
      /EXECUTE of/
    ],
    [
      "EXECUTE is granted to the app role",
      [`GRANT EXECUTE ON FUNCTION ${FN} TO awcms_app`],
      [`REVOKE EXECUTE ON FUNCTION ${FN} FROM awcms_app`],
      /EXECUTE of/
    ],
    [
      "the search path is unpinned",
      [`ALTER FUNCTION ${FN} RESET search_path`],
      [`ALTER FUNCTION ${FN} SET search_path = public, pg_temp`],
      /search_path/
    ],
    [
      "the function becomes VOLATILE",
      [`ALTER FUNCTION ${FN} VOLATILE`],
      [`ALTER FUNCTION ${FN} STABLE`],
      /not STABLE/
    ],
    [
      "the role can log in",
      [`ALTER ROLE ${SCOPE_READER_ROLE} LOGIN`],
      [`ALTER ROLE ${SCOPE_READER_ROLE} NOLOGIN`],
      /can LOG IN/
    ]
  ] as const)(
    "%s turns the pin red",
    async (_name, mutate, restore, finding) => {
      const findings = await mutated([...mutate], [...restore]);

      expect(findings.join(" | ")).toMatch(finding);
      expect(await withAdmin(pinCrmFollowUpScopeReader)).toEqual([]);
    }
  );
});

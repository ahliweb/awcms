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
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import {
  SCOPE_READER_FUNCTION,
  SCOPE_READER_ROLE,
  pinCrmFollowUpScopeReader
} from "../scripts/lib/crm-follow-up-scope-reader-guards";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const FN = SCOPE_READER_FUNCTION;

/** The CREATE OR REPLACE statement of the function, exactly as `sql/768` ships it. */
const FUNCTION_SQL = (() => {
  const text = readFileSync(
    path.join(
      import.meta.dir,
      "..",
      "sql",
      "768_awcms_crm_follow_up_scope_reader.sql"
    ),
    "utf8"
  );
  const start = text.indexOf(
    "CREATE OR REPLACE FUNCTION awcms_crm_follow_up_recipient_coverage("
  );
  const end = text.indexOf("$function$;", text.indexOf("AS $function$", start));

  return text.slice(start, end + "$function$;".length);
})();

/** The function with ONE statement of its body loosened, and the original to restore. */
function loosened(from: string, to: string, nth = 1): [string[], string[]] {
  let index = -1;

  for (let seen = 0; seen < nth; seen += 1) {
    index = FUNCTION_SQL.indexOf(from, index + 1);

    if (index < 0) throw new Error(`occurrence ${nth} not in sql/768: ${from}`);
  }

  return [
    [
      FUNCTION_SQL.slice(0, index) +
        to +
        FUNCTION_SQL.slice(index + from.length)
    ],
    [FUNCTION_SQL]
  ];
}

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
      "the owner can read a role's name (a seventh table's grant widens)",
      [`GRANT SELECT (role_name) ON awcms_roles TO ${SCOPE_READER_ROLE}`],
      [`REVOKE SELECT (role_name) ON awcms_roles FROM ${SCOPE_READER_ROLE}`],
      /awcms_roles, not exactly/
    ],
    [
      "the owner can read why a policy was granted",
      [
        `GRANT SELECT (reason) ON awcms_access_policies TO ${SCOPE_READER_ROLE}`
      ],
      [
        `REVOKE SELECT (reason) ON awcms_access_policies FROM ${SCOPE_READER_ROLE}`
      ],
      /awcms_access_policies, not exactly/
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
      /beyond the column SELECTs/
    ],
    [
      "the role can write a column of the assignments",
      [
        `GRANT UPDATE (status) ON awcms_business_scope_assignments TO ${SCOPE_READER_ROLE}`
      ],
      [
        `REVOKE UPDATE (status) ON awcms_business_scope_assignments FROM ${SCOPE_READER_ROLE}`
      ],
      /beyond the column SELECTs/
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
      "a body that stops requiring the key of a person with no confining assignment",
      ...loosened(
        "  IF NOT v_confined THEN\n    RETURN CASE WHEN v_holds_wide THEN 'covered' ELSE 'permission_missing' END;",
        "  IF NOT v_confined THEN\n    RETURN 'covered';"
      ),
      /SCOPED grant|NO key|DELETED role/
    ],
    [
      "a body that counts a scoped grant as tenant-wide",
      ...loosened(
        "COALESCE(bool_or(g.scope_type = 'tenant'), false)",
        "COALESCE(bool_or(true), false)"
      ),
      /SCOPED grant/
    ],
    [
      "a body that counts a REVOKED assignment",
      ...loosened(
        "         AND a.status = 'active'\n         AND a.scope_type = 'office'",
        "         AND a.scope_type = 'office'"
      ),
      /REVOKED/
    ],
    [
      "a body that stops refusing a cycle in the ancestors",
      ...loosened(
        "COALESCE(bool_or(chain.cycle OR chain.depth > 64), false)",
        "COALESCE(bool_or(chain.depth > 64), false)"
      ),
      /ANCESTORS are in a cycle|CYCLE/
    ],
    [
      "a body that covers a tenant-wide pipeline for a confined person",
      ...loosened(
        "     OR v_scope_id IS NULL THEN\n    RETURN 'scope_lost';",
        "     OR v_scope_id IS NULL THEN\n    RETURN 'covered';"
      ),
      /TENANT-WIDE pipeline/
    ],
    [
      "a body that lets a descendant holder cover the parent (the other direction)",
      ...loosened(
        "         AND a.scope_id = chain.id",
        "         AND a.scope_id <> chain.id"
      ),
      /ANCESTOR|CHILD|own office/
    ],
    [
      "a body that stops refusing a foreign tenant argument",
      ...loosened(
        "     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN",
        "     OR false THEN"
      ),
      /SQLSTATE/
    ],
    [
      "a body that drops the status filter of a DIRECT grant",
      ...loosened("AND ap.status = 'active'", "", 1),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the effective_from filter of a DIRECT grant",
      ...loosened("AND ap.effective_from <= now()", "", 1),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the effective_to filter of a DIRECT grant",
      ...loosened(
        "AND (ap.effective_to IS NULL OR ap.effective_to > now())",
        "",
        1
      ),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the status filter of a GROUP grant",
      ...loosened("AND ap.status = 'active'", "", 2),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the effective_from filter of a GROUP grant",
      ...loosened("AND ap.effective_from <= now()", "", 2),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the effective_to filter of a GROUP grant",
      ...loosened(
        "AND (ap.effective_to IS NULL OR ap.effective_to > now())",
        "",
        2
      ),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the deleted-group filter",
      ...loosened("AND gr.deleted_at IS NULL", "", 1),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the deleted-role filter",
      ...loosened("AND r.deleted_at IS NULL", "", 1),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the action of the key (read)",
      ...loosened(
        "AND p.action = 'read'",
        "AND p.action IN ('read', 'update')",
        1
      ),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
    ],
    [
      "a body that drops the activity of the key (tasks)",
      ...loosened("AND p.activity_code = 'tasks'", "", 1),
      /grant|group|DELETED|tasks\.update|rules\.read|key/i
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

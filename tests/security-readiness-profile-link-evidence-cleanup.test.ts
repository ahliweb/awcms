/**
 * `security:readiness` pins the profile-link evidence cleanup (sql/941, Issue
 * #1678): clean on the real schema, and each deliberate widening turns it red
 * (the schema is restored after every mutation): owner back to a broad role, a
 * wider column grant, a table-level grant of another relation, a public EXECUTE,
 * an unpinned search path, a role that can log in, a disabled trigger, a policy
 * widened beyond lead links. The role is also a documented definer owner.
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/941, connected as a
 * superuser or the schema owner).
 */
import { describe, expect, test } from "bun:test";

import {
  CLEANUP_FUNCTION,
  CLEANUP_ROLE,
  CLEANUP_TRIGGER,
  pinProfileLinkEvidenceCleanupGuards
} from "../scripts/lib/profile-link-evidence-cleanup-guards";
import {
  DEFINER_OWNER_ROLES,
  checkDefinerOwnerRolesNoLogin,
  checkProfileLinkEvidenceCleanupGuards
} from "../scripts/security-readiness";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;

test("the cleanup owner is a documented definer owner", () => {
  expect(DEFINER_OWNER_ROLES).toContain(CLEANUP_ROLE);
});

describeOrSkip("security:readiness — profile-link evidence cleanup", () => {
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

        return await pinProfileLinkEvidenceCleanupGuards(sql);
      } finally {
        for (const statement of restore) await sql.unsafe(statement);
      }
    });
  }

  test("is clean on the real schema, and the two readiness checks pass", async () => {
    expect(await withAdmin(pinProfileLinkEvidenceCleanupGuards)).toEqual([]);
    expect((await checkProfileLinkEvidenceCleanupGuards()).status).toBe("pass");
    expect((await checkDefinerOwnerRolesNoLogin()).status).toBe("pass");
  });

  const FN = CLEANUP_FUNCTION;
  const LINKS = "awcms_profile_entity_links";

  test.each([
    [
      "the owner is no longer the dedicated role",
      [`ALTER FUNCTION ${FN} OWNER TO CURRENT_USER`],
      [`ALTER FUNCTION ${FN} OWNER TO ${CLEANUP_ROLE}`],
      /owned by/
    ],
    [
      "the column grant widens to a fifth column",
      [`GRANT SELECT (profile_id) ON ${LINKS} TO ${CLEANUP_ROLE}`],
      [`REVOKE SELECT (profile_id) ON ${LINKS} FROM ${CLEANUP_ROLE}`],
      /not exactly \(entity_type, module_key, provenance_ref, tenant_id\)/
    ],
    [
      "the role gets a table-level grant elsewhere",
      [`GRANT SELECT ON awcms_tenants TO ${CLEANUP_ROLE}`],
      [`REVOKE SELECT ON awcms_tenants FROM ${CLEANUP_ROLE}`],
      /beyond the column SELECT/
    ],
    [
      "the role can write a column of the links",
      [`GRANT UPDATE (profile_id) ON ${LINKS} TO ${CLEANUP_ROLE}`],
      [`REVOKE UPDATE (profile_id) ON ${LINKS} FROM ${CLEANUP_ROLE}`],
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
      [`ALTER ROLE ${CLEANUP_ROLE} LOGIN`],
      [`ALTER ROLE ${CLEANUP_ROLE} NOLOGIN`],
      /can LOG IN/
    ],
    [
      "the trigger is disabled",
      [
        `ALTER TABLE awcms_contact_link_evidence DISABLE TRIGGER ${CLEANUP_TRIGGER}`
      ],
      [
        `ALTER TABLE awcms_contact_link_evidence ENABLE TRIGGER ${CLEANUP_TRIGGER}`
      ],
      /not enabled/
    ],
    [
      "the delete policy widens to every module",
      [
        `ALTER POLICY awcms_profile_entity_links_evidence_cleanup_delete ON ${LINKS} USING (true)`
      ],
      [
        `ALTER POLICY awcms_profile_entity_links_evidence_cleanup_delete ON ${LINKS} USING (module_key = 'crm_leads' AND entity_type = 'lead')`
      ],
      /no longer matches its reviewed definition/
    ]
  ] as const)(
    "%s turns the pin red",
    async (_name, mutate, restore, finding) => {
      const findings = await mutated([...mutate], [...restore]);

      expect(findings.join(" | ")).toMatch(finding);
      // Restored: clean again.
      expect(await withAdmin(pinProfileLinkEvidenceCleanupGuards)).toEqual([]);
    }
  );
});

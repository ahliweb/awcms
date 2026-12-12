/**
 * `security:readiness` pins the consent-state reader (sql/972, Issue #1485,
 * ADR-0187 slice S3, audit of #1904 MEDIUM-A): clean on the real schema, and each
 * deliberate widening or loosening turns it red (the schema is restored after
 * every mutation): owner back to a broad role, a wider column grant, a table-level
 * or write grant, a public or extra EXECUTE, an unpinned search path, a role that
 * can log in, and a body that reads something other than the latest row of each
 * purpose (caught by the behavioural probe, not by a text match).
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/972, connected as a
 * superuser: the behavioural probe needs it).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import {
  CONSENT_STATE_FUNCTION,
  CONSENT_STATE_ROLE,
  pinTelegramConsentStateReader
} from "../scripts/lib/telegram-consent-state-reader-guards";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const FN = CONSENT_STATE_FUNCTION;

/** The CREATE OR REPLACE statement of the function, exactly as `sql/972` ships it. */
const FUNCTION_SQL = (() => {
  const text = readFileSync(
    path.join(
      import.meta.dir,
      "..",
      "sql",
      "972_awcms_crm_follow_up_consent_hold.sql"
    ),
    "utf8"
  );
  const start = text.indexOf(
    "CREATE OR REPLACE FUNCTION awcms_telegram_engagement_contact_opted_out("
  );
  const end = text.indexOf("$function$;", text.indexOf("AS $function$", start));

  return text.slice(start, end + "$function$;".length);
})();

function loosened(from: string, to: string): [string[], string[]] {
  if (!FUNCTION_SQL.includes(from)) throw new Error(`not in sql/972: ${from}`);

  return [[FUNCTION_SQL.replace(from, to)], [FUNCTION_SQL]];
}

describeOrSkip("security:readiness — consent-state reader", () => {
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

        return await pinTelegramConsentStateReader(sql);
      } finally {
        for (const statement of restore) await sql.unsafe(statement);
      }
    });
  }

  test("is clean on the real schema", async () => {
    expect(await withAdmin(pinTelegramConsentStateReader)).toEqual([]);
  });

  test.each([
    [
      "the owner is no longer the dedicated role",
      [`ALTER FUNCTION ${FN} OWNER TO CURRENT_USER`],
      [`ALTER FUNCTION ${FN} OWNER TO ${CONSENT_STATE_ROLE}`],
      /owned by/
    ],
    [
      "the owner can read the consent notice version",
      [
        `GRANT SELECT (notice_version) ON awcms_telegram_engagement_consents TO ${CONSENT_STATE_ROLE}`
      ],
      [
        `REVOKE SELECT (notice_version) ON awcms_telegram_engagement_consents FROM ${CONSENT_STATE_ROLE}`
      ],
      /consents, not exactly/
    ],
    [
      "the owner can read a contact's chat ciphertext",
      [
        `GRANT SELECT (chat_ciphertext) ON awcms_telegram_engagement_contacts TO ${CONSENT_STATE_ROLE}`
      ],
      [
        `REVOKE SELECT (chat_ciphertext) ON awcms_telegram_engagement_contacts FROM ${CONSENT_STATE_ROLE}`
      ],
      /contacts, not exactly/
    ],
    [
      "the role gets a table-level grant elsewhere",
      [`GRANT SELECT ON awcms_tenants TO ${CONSENT_STATE_ROLE}`],
      [`REVOKE SELECT ON awcms_tenants FROM ${CONSENT_STATE_ROLE}`],
      /beyond the column SELECTs/
    ],
    [
      "the role can write a consent column",
      [
        `GRANT UPDATE (action) ON awcms_telegram_engagement_consents TO ${CONSENT_STATE_ROLE}`
      ],
      [
        `REVOKE UPDATE (action) ON awcms_telegram_engagement_consents FROM ${CONSENT_STATE_ROLE}`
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
      [`ALTER ROLE ${CONSENT_STATE_ROLE} LOGIN`],
      [`ALTER ROLE ${CONSENT_STATE_ROLE} NOLOGIN`],
      /can LOG IN/
    ],
    [
      "a body that reads the OLDEST row of each purpose instead of the latest",
      ...loosened(
        "ORDER BY c.purpose, c.evidence_seq DESC",
        "ORDER BY c.purpose, c.evidence_seq ASC"
      ),
      /LATEST|latest/
    ],
    [
      "a body that only looks at the support purpose",
      ...loosened(
        "AND k.account_id = p_account_id",
        "AND k.account_id = p_account_id AND c.purpose = 'support'"
      ),
      /ANY purpose/
    ],
    [
      "a body that ignores the account",
      ...loosened("AND k.account_id = p_account_id", ""),
      /ANOTHER account/
    ],
    [
      "a body that no longer compares its tenant argument with the session context",
      ...loosened("     OR p_tenant_id IS DISTINCT FROM v_context::uuid\n", ""),
      /ANOTHER tenant asked under this session/
    ],
    [
      "a body that treats a purpose with a single opt-in as opted out",
      ...loosened(
        "COALESCE(bool_or(latest.action = 'opt_out'), false)",
        "COALESCE(bool_or(true), false)"
      ),
      /opted in|no ledger row/
    ]
  ] as const)(
    "%s turns the pin red",
    async (_name, mutate, restore, finding) => {
      const findings = await mutated([...mutate], [...restore]);

      expect(findings.join(" | ")).toMatch(finding);
      expect(await withAdmin(pinTelegramConsentStateReader)).toEqual([]);
    }
  );
});

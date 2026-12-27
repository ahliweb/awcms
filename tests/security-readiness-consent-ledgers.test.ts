/**
 * `security:readiness` pins the consent ledgers (Issue #2325, `sql/1020`): clean
 * on the real schema, red for each change that would stop a ledger from being
 * asked, make its answer untrustworthy or let another role change the list. The
 * schema is restored after every change.
 *
 * Gated on `DATABASE_URL` (a migrated database, connected as a superuser).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import {
  CONSENT_LEDGER_DOMAIN as DOMAIN,
  pinConsentLedgers
} from "../scripts/lib/crm-follow-up-consent-ledger-guards";
import {
  listSkippedProbes,
  resetSkippedProbes
} from "../scripts/lib/readiness-probe-skips";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const CONTACT = "awcms_crm_follow_up_linked_contact";
const FIELDS = "(VALUE).tenant_id, (VALUE).account_id, (VALUE).contact_ref";
const TELEGRAM_NAME = "awcms_telegram_engagement_contact_opted_out";
const TELEGRAM = `${TELEGRAM_NAME}(uuid, uuid, text)`;
const ASK = "awcms_crm_follow_up_any_ledger_opted_out(uuid, uuid, text)";

/** The text from `start` to the next `end`, as the migration ships it. */
function shipped(file: string, start: string, end: string): string {
  const text = readFileSync(
    path.join(import.meta.dir, "..", "sql", file),
    "utf8"
  );
  const from = text.indexOf(start);

  if (from < 0) throw new Error(`${file} has no ${start}`);

  return text.slice(from, text.indexOf(end, from) + end.length);
}

const MIGRATION = "1020_awcms_crm_follow_up_consent_ledgers.sql";
const HOLD =
  "CREATE OR REPLACE FUNCTION awcms_crm_follow_up_contact_opted_out(";
const ASK_SQL =
  "CREATE OR REPLACE FUNCTION awcms_crm_follow_up_any_ledger_opted_out(";
const BODY_END = "$function$;";
const DROP_TELEGRAM = `ALTER DOMAIN ${DOMAIN} DROP CONSTRAINT telegram_engagement`;
const ADD_TELEGRAM = shipped(
  MIGRATION,
  `ALTER DOMAIN ${DOMAIN}\n  ADD CONSTRAINT telegram_engagement`,
  ";"
);
const add = (check: string, tail = "") =>
  `ALTER DOMAIN ${DOMAIN} ADD CONSTRAINT test_ledger CHECK (${check}) ${tail}`;
const DROP = `ALTER DOMAIN ${DOMAIN} DROP CONSTRAINT test_ledger`;

/** A second function that meets the contract, so that only the change is wrong. */
const OTHER = "test_ledger_opted_out";
const createOther = (answer: string) => `
  CREATE FUNCTION ${OTHER}(uuid, uuid, text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $f$ SELECT ${answer} $f$;
  REVOKE ALL ON FUNCTION ${OTHER}(uuid, uuid, text) FROM PUBLIC;
  ALTER FUNCTION ${OTHER}(uuid, uuid, text) OWNER TO awcms_telegram_consent_state_reader;
  GRANT EXECUTE ON FUNCTION ${OTHER}(uuid, uuid, text) TO awcms_app, awcms_worker;`;
const CREATE_OTHER = createOther("false");
const DROP_OTHER = `DROP FUNCTION ${OTHER}(uuid, uuid, text)`;

describeOrSkip("security:readiness — consent ledgers", () => {
  async function pinAfter(
    change: string | null,
    restore: string | null
  ): Promise<string> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      if (change) await sql.unsafe(change);

      return (await pinConsentLedgers(sql)).join(" | ");
    } finally {
      if (restore) await sql.unsafe(restore);
      await sql.close({ timeout: 1 });
    }
  }

  test("is clean on the real schema, and with a second ledger that meets the contract", async () => {
    expect(await pinAfter(null, null)).toBe("");
    expect(
      await pinAfter(
        `${CREATE_OTHER} ${add(`${OTHER}(${FIELDS}) IS FALSE`)}`,
        `${DROP}; ${DROP_OTHER}`
      )
    ).toBe("");
  });

  const shape = /test_ledger \([a-z_ ]+\): the constraint is not one public/;

  test.each([
    [
      "the domain is missing",
      `ALTER DOMAIN ${DOMAIN} RENAME TO test_renamed`,
      `ALTER DOMAIN test_renamed RENAME TO ${DOMAIN}`,
      /^the domain awcms_crm_follow_up_contactable is missing$/
    ],
    [
      "the contact type has another column",
      `ALTER TYPE ${CONTACT} ADD ATTRIBUTE extra text`,
      `ALTER TYPE ${CONTACT} DROP ATTRIBUTE extra`,
      /is not a domain over/
    ],
    [
      "the domain belongs to a runtime role",
      `ALTER DOMAIN ${DOMAIN} OWNER TO awcms_app`,
      `ALTER DOMAIN ${DOMAIN} OWNER TO CURRENT_USER`,
      /not to the migration owner/
    ],
    [
      "the contact type belongs to a runtime role",
      `ALTER TYPE ${CONTACT} OWNER TO awcms_worker`,
      `ALTER TYPE ${CONTACT} OWNER TO CURRENT_USER`,
      /not to the migration owner/
    ],
    [
      "no ledger is registered",
      DROP_TELEGRAM,
      ADD_TELEGRAM,
      /has no constraint: no consent ledger is registered/
    ],
    [
      "Telegram's name is taken by another function",
      `${CREATE_OTHER} ${DROP_TELEGRAM};
       ALTER DOMAIN ${DOMAIN} ADD CONSTRAINT telegram_engagement CHECK (${OTHER}(${FIELDS}) IS FALSE)`,
      `${DROP_TELEGRAM}; ${ADD_TELEGRAM} ${DROP_OTHER}`,
      /telegram_engagement is not registered with awcms_telegram/
    ],
    [
      "a constraint is not validated",
      `${DROP_TELEGRAM}; ${ADD_TELEGRAM.replace(";", " NOT VALID;")}`,
      `ALTER DOMAIN ${DOMAIN} VALIDATE CONSTRAINT telegram_engagement`,
      /telegram_engagement \(\w+\): the constraint is NOT VALID/
    ],
    ["a constraint calls no function", add("true"), DROP, shape],
    [
      "a constraint lets NULL through",
      add(`NOT ${TELEGRAM_NAME}(${FIELDS})`),
      DROP,
      shape
    ],
    [
      "a constraint has a way around the ledger",
      add(`${TELEGRAM_NAME}(${FIELDS}) IS FALSE OR (VALUE).contact_ref = 'x'`),
      DROP,
      shape
    ],
    [
      "a constraint asks about the wrong field",
      add(
        `${TELEGRAM_NAME}((VALUE).account_id, (VALUE).account_id, (VALUE).contact_ref) IS FALSE`
      ),
      DROP,
      shape
    ],
    [
      "a constraint calls a second function",
      `${CREATE_OTHER} ${add(
        `(${TELEGRAM_NAME}(${FIELDS}) AND ${OTHER}(${FIELDS})) IS FALSE`
      )}`,
      `${DROP}; ${DROP_OTHER}`,
      shape
    ],
    [
      "a ledger function lives outside public",
      `CREATE SCHEMA test_ledger_schema;
       ${CREATE_OTHER.replaceAll(OTHER, `test_ledger_schema.${OTHER}`)}
       ${add(`test_ledger_schema.${OTHER}(${FIELDS}) IS FALSE`)}`,
      `${DROP}; DROP SCHEMA test_ledger_schema CASCADE`,
      shape
    ],
    [
      "a ledger function lost its definer rights",
      `ALTER FUNCTION ${TELEGRAM} SECURITY INVOKER`,
      `ALTER FUNCTION ${TELEGRAM} SECURITY DEFINER`,
      /telegram_engagement \(\w+\): not SECURITY DEFINER \| /
    ],
    [
      "a ledger function is VOLATILE",
      `ALTER FUNCTION ${TELEGRAM} VOLATILE`,
      `ALTER FUNCTION ${TELEGRAM} STABLE`,
      /: not STABLE$/
    ],
    [
      "a ledger function is IMMUTABLE",
      `ALTER FUNCTION ${TELEGRAM} IMMUTABLE`,
      `ALTER FUNCTION ${TELEGRAM} STABLE`,
      /: not STABLE$/
    ],
    [
      "a ledger function has no search_path",
      `ALTER FUNCTION ${TELEGRAM} RESET search_path`,
      `ALTER FUNCTION ${TELEGRAM} SET search_path = public, pg_temp`,
      /: no search_path that ends in pg_temp$/
    ],
    [
      "a ledger function's search_path does not end in pg_temp",
      `ALTER FUNCTION ${TELEGRAM} SET search_path = pg_temp, public`,
      `ALTER FUNCTION ${TELEGRAM} SET search_path = public, pg_temp`,
      /: no search_path that ends in pg_temp$/
    ],
    [
      "a ledger function belongs to a superuser",
      `CREATE ROLE test_ledger_super NOLOGIN SUPERUSER;
       ALTER FUNCTION ${TELEGRAM} OWNER TO test_ledger_super`,
      `ALTER FUNCTION ${TELEGRAM} OWNER TO awcms_telegram_consent_state_reader;
       DROP ROLE test_ledger_super`,
      /: owned by a superuser or a BYPASSRLS role$/
    ],
    [
      "a ledger function belongs to a BYPASSRLS role",
      "ALTER ROLE awcms_telegram_consent_state_reader BYPASSRLS",
      "ALTER ROLE awcms_telegram_consent_state_reader NOBYPASSRLS",
      /: owned by a superuser or a BYPASSRLS role$/
    ],
    [
      "PUBLIC may execute a ledger function",
      `GRANT EXECUTE ON FUNCTION ${TELEGRAM} TO PUBLIC`,
      `REVOKE EXECUTE ON FUNCTION ${TELEGRAM} FROM PUBLIC`,
      /: PUBLIC may execute it$/
    ],
    [
      "awcms_app may not execute a ledger function",
      `REVOKE EXECUTE ON FUNCTION ${TELEGRAM} FROM awcms_app`,
      `GRANT EXECUTE ON FUNCTION ${TELEGRAM} TO awcms_app`,
      /: awcms_app or awcms_worker may not execute it$/
    ],
    [
      "awcms_worker may not execute a ledger function",
      `REVOKE EXECUTE ON FUNCTION ${TELEGRAM} FROM awcms_worker`,
      `GRANT EXECUTE ON FUNCTION ${TELEGRAM} TO awcms_worker`,
      /: awcms_app or awcms_worker may not execute it \| /
    ],
    [
      "the function that casts runs as its owner",
      `ALTER FUNCTION ${ASK} SECURITY DEFINER`,
      `ALTER FUNCTION ${ASK} SECURITY INVOKER`,
      /any_ledger_opted_out is missing, is SECURITY DEFINER or does not cast/
    ],
    [
      "the function that casts stops casting to the domain",
      shipped(MIGRATION, ASK_SQL, BODY_END).replace(`::public.${DOMAIN};`, ";"),
      shipped(MIGRATION, ASK_SQL, BODY_END),
      /any_ledger_opted_out is missing, is SECURITY DEFINER or does not cast/
    ],
    [
      "a later migration puts the Telegram-only body of sql/972 back",
      shipped("972_awcms_crm_follow_up_consent_hold.sql", HOLD, BODY_END),
      shipped(MIGRATION, HOLD, BODY_END),
      /does not ask the registered ledgers/
    ]
  ] as const)(
    "%s turns the pin red",
    async (_name, change, restore, finding) => {
      expect(await pinAfter(change, restore)).toMatch(finding);
      expect(await pinAfter(null, null)).toBe("");
    }
  );

  const unknown = (ledger: string, answer: string, by: string) =>
    `the consent ledger ${ledger} answered ${answer}, not false, about an unknown contact named by ${by}`;
  const other = `test_ledger (public.${OTHER})`;
  const telegram = `telegram_engagement (public.${TELEGRAM_NAME})`;
  const registerOther = (answer: string) =>
    `${createOther(answer)} ${add(`${OTHER}(${FIELDS}) IS FALSE`)}`;
  const UNREGISTER_OTHER = `${DROP}; ${DROP_OTHER}`;

  // The catalogue is exactly right in every one of these: only an answer shows
  // that the ledger does not work.
  test.each([
    [
      "the reader role lost its grant on the ledger",
      "REVOKE SELECT (purpose) ON awcms_telegram_engagement_consents FROM awcms_telegram_consent_state_reader",
      "GRANT SELECT (purpose) ON awcms_telegram_engagement_consents TO awcms_telegram_consent_state_reader",
      // It answers false about anything that is no uuid without reading a row.
      [unknown(telegram, "SQLSTATE 42501", "a uuid")]
    ],
    [
      "a ledger reads only a uuid as a contact",
      registerOther("$3::uuid IS NULL"),
      UNREGISTER_OTHER,
      [unknown(other, "SQLSTATE 22P02", "a phone number")]
    ],
    [
      "a ledger reads only a number as a contact",
      registerOther("$3::bigint IS NULL"),
      UNREGISTER_OTHER,
      [unknown(other, "SQLSTATE 22P02", "a uuid")]
    ],
    [
      "a ledger answers NULL about a contact it does not know",
      registerOther("(SELECT true WHERE false)"),
      UNREGISTER_OTHER,
      [
        unknown(other, "null", "a uuid"),
        unknown(other, "null", "a phone number")
      ]
    ],
    [
      "a ledger answers true about a contact it does not know",
      registerOther("true"),
      UNREGISTER_OTHER,
      [
        unknown(other, "true", "a uuid"),
        unknown(other, "true", "a phone number")
      ]
    ],
    [
      "a ledger that compares the tenant context is given one (clean)",
      registerOther(
        "current_setting('app.current_tenant_id')::uuid IS DISTINCT FROM $1"
      ),
      UNREGISTER_OTHER,
      []
    ]
  ] as const)(
    "asks every ledger: %s",
    async (_name, change, restore, findings) => {
      // The whole text: no reference and no error text reaches the report.
      expect(await pinAfter(change, restore)).toBe(findings.join(" | "));
      expect(await pinAfter(null, null)).toBe("");
    }
  );

  test("asks as awcms_worker, and leaves neither the role nor the tenant behind", async () => {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });
    const who = async () =>
      (
        (await sql`
          SELECT current_user::text AS role,
                 coalesce(current_setting('app.current_tenant_id', true), '') AS tenant
        `) as { role: string; tenant: string }[]
      )[0]!;

    try {
      const before = await who();

      // The superuser and awcms_app may still execute it; awcms_worker may not.
      await sql.unsafe(registerOther("false"));
      await sql.unsafe(
        `REVOKE EXECUTE ON FUNCTION ${OTHER}(uuid, uuid, text) FROM awcms_worker`
      );
      expect((await pinConsentLedgers(sql)).join(" | ")).toContain(
        unknown(other, "SQLSTATE 42501", "a uuid")
      );
      expect(await who()).toEqual(before);
    } finally {
      await sql.unsafe(UNREGISTER_OTHER);
      await sql.close({ timeout: 1 });
    }
  });

  test("a connection that cannot take the role skips the question by name, and keeps the pins", async () => {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    resetSkippedProbes();

    try {
      await sql.unsafe(registerOther("true"));
      await sql.unsafe("SET SESSION AUTHORIZATION awcms_app");

      expect(await pinConsentLedgers(sql)).toEqual([]);
      expect(listSkippedProbes()).toEqual(["probeConsentLedgerAnswers"]);

      await sql.unsafe("RESET SESSION AUTHORIZATION");
      resetSkippedProbes();

      expect(await pinConsentLedgers(sql)).toHaveLength(2);
      expect(listSkippedProbes()).toEqual([]);
    } finally {
      await sql.unsafe("RESET SESSION AUTHORIZATION");
      await sql.unsafe(UNREGISTER_OTHER);
      await sql.close({ timeout: 1 });
      resetSkippedProbes();
    }
  });
});

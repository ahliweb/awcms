/**
 * `security:readiness` pin of the consent ledgers a follow-up cadence asks
 * before it starts (Issue #2325, ADR-0187, `sql/1020`). The list is the domain
 * `awcms_crm_follow_up_contactable`: one CHECK constraint per ledger. Read from
 * the catalogue of the database that will serve, because a constraint or a
 * function can change after its migration ran.
 *
 *   - the domain and its composite type exist, have the agreed columns and
 *     belong to the role that owns the migrations (an owner can drop a ledger);
 *   - at least one ledger is registered, and Telegram's, which this repository
 *     ships, is there under its own function;
 *   - every constraint is validated and is EXACTLY "one public function of the
 *     three fields IS FALSE" (anything looser could never be violated);
 *   - every ledger function meets the contract of `sql/1020`;
 *   - every ledger ANSWERS (`probeConsentLedgerAnswers`): a catalogue cannot see
 *     that a reader role lost its grant or that a body cannot read a reference;
 *   - the function that casts runs with its CALLER's rights, and the hold still
 *     goes through it.
 *
 * Returns the findings (empty when clean).
 */
import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

export const CONSENT_LEDGER_DOMAIN = "awcms_crm_follow_up_contactable";
const CONTACT_TYPE = "awcms_crm_follow_up_linked_contact";
const CONTACT_COLUMNS = "tenant_id uuid, account_id uuid, contact_ref text";
const ASK_FUNCTION = "awcms_crm_follow_up_any_ledger_opted_out";
const HOLD_FUNCTION = "awcms_crm_follow_up_contact_opted_out(uuid, uuid)";
const TELEGRAM_MODULE = "telegram_engagement";
const TELEGRAM_FUNCTION = "awcms_telegram_engagement_contact_opted_out";

type LedgerRow = {
  name: string;
  /** The function as SQL text, quoted by the database. */
  call_name: string | null;
  exact: boolean;
  validated: boolean;
  function_name: string | null;
  definer: boolean | null;
  stable: boolean | null;
  pinned_path: boolean | null;
  privileged_owner: boolean | null;
  public_execute: boolean | null;
  runtime_execute: boolean | null;
};

function ledgerFaults(row: LedgerRow): string[] {
  if (!row.exact) {
    return [
      "the constraint is not one public function of (tenant_id, account_id, contact_ref) IS FALSE"
    ];
  }

  const faults: string[] = [];

  if (!row.validated) faults.push("the constraint is NOT VALID");
  if (!row.definer) faults.push("not SECURITY DEFINER");
  if (!row.stable) faults.push("not STABLE");
  if (!row.pinned_path) {
    faults.push("no search_path that ends in pg_temp");
  }
  if (row.privileged_owner) {
    faults.push("owned by a superuser or a BYPASSRLS role");
  }
  if (row.public_execute) faults.push("PUBLIC may execute it");
  if (!row.runtime_execute) {
    faults.push("awcms_app or awcms_worker may not execute it");
  }

  return faults;
}

class Rollback extends Error {}

/** The refusal's SQLSTATE lives on `errno` in Bun.SQL. Nothing else is reported. */
function sqlState(error: unknown): string {
  const { errno } = error as { errno?: unknown };

  return typeof errno === "string" ? errno : "no SQLSTATE";
}

/** A tenant, an account and a contact nobody has: the only right answer is `false`. */
const UNKNOWN_CONTACTS: readonly { label: string; ref: () => string }[] = [
  { label: "a uuid", ref: () => crypto.randomUUID() },
  { label: "a phone number", ref: () => "6280000000000" }
];

/**
 * Asks every ledger once per shape of reference, as `awcms_worker` and under a
 * tenant context, in a transaction that is ALWAYS rolled back. Every ledger is
 * asked about every linked contact, so each must answer exactly `false` about a
 * contact it cannot know: NULL or `true` would hold every cadence, and an error
 * would stop them. Reports the function and the answer or SQLSTATE, never an
 * error text (it could quote ledger data). Skipped, by name, on a connection
 * that cannot take the role.
 */
export async function probeConsentLedgerAnswers(
  sql: Bun.SQL,
  ledgers: readonly { name: string; call: string }[]
): Promise<string[]> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT EXISTS (SELECT 1 FROM pg_roles r
                    WHERE r.rolname = 'awcms_worker'
                      AND pg_has_role(current_user, r.oid, 'SET')) AS worker
  `) as { worker: boolean }[];

  if (!can[0]!.worker) return skipProbe("probeConsentLedgerAnswers", []);

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const tenant = crypto.randomUUID();

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx`SET LOCAL ROLE awcms_worker`;

      for (const { name, call } of ledgers) {
        for (const { label, ref } of UNKNOWN_CONTACTS) {
          let answer: string;

          try {
            answer = await tx.savepoint(async (sp) => {
              const rows = (await sp.unsafe(
                `SELECT ${call}($1::uuid, $2::uuid, $3::text) AS opted_out`,
                [tenant, crypto.randomUUID(), ref()]
              )) as { opted_out: boolean | null }[];

              return String(rows[0]!.opted_out);
            });
          } catch (error) {
            answer = `SQLSTATE ${sqlState(error)}`;
          }

          if (answer !== "false") {
            findings.push(
              `the consent ledger ${name} (${call}) answered ${answer}, not false, about an unknown contact named by ${label}`
            );
          }
        }
      }

      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      findings.push(
        `the consent ledgers could not be asked as awcms_worker (SQLSTATE ${sqlState(error)})`
      );
    }
  }

  return findings;
}

export async function pinConsentLedgers(sql: Bun.SQL): Promise<string[]> {
  const types = (await sql`
    SELECT
      to_regtype(${`public.${CONSENT_LEDGER_DOMAIN}`}) IS NOT NULL AS present,
      (SELECT d.typtype = 'd' AND d.typbasetype = c.oid
         FROM pg_type d, pg_type c
        WHERE d.oid = to_regtype(${`public.${CONSENT_LEDGER_DOMAIN}`})
          AND c.oid = to_regtype(${`public.${CONTACT_TYPE}`})) AS over_contact,
      (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod),
                         ', ' ORDER BY a.attnum)
         FROM pg_type c JOIN pg_attribute a ON a.attrelid = c.typrelid
        WHERE c.oid = to_regtype(${`public.${CONTACT_TYPE}`})
          AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT string_agg(DISTINCT pg_get_userbyid(t.typowner)::text, ', ')
         FROM pg_type t
        WHERE t.oid IN (to_regtype(${`public.${CONSENT_LEDGER_DOMAIN}`}),
                        to_regtype(${`public.${CONTACT_TYPE}`}))) AS owners,
      (SELECT pg_get_userbyid(m.relowner)::text FROM pg_class m
        WHERE m.oid = to_regclass('public.awcms_schema_migrations')) AS migration_owner
  `) as {
    present: boolean;
    over_contact: boolean | null;
    columns: string | null;
    owners: string | null;
    migration_owner: string | null;
  }[];
  const type = types[0]!;

  if (!type.present) return [`the domain ${CONSENT_LEDGER_DOMAIN} is missing`];

  const findings: string[] = [];

  if (type.over_contact !== true || type.columns !== CONTACT_COLUMNS) {
    findings.push(
      `${CONSENT_LEDGER_DOMAIN} is not a domain over ${CONTACT_TYPE} (${CONTACT_COLUMNS})`
    );
  }
  if (type.migration_owner === null || type.owners !== type.migration_owner) {
    findings.push(
      `${CONSENT_LEDGER_DOMAIN} and ${CONTACT_TYPE} belong to [${type.owners}], not to the migration owner ${type.migration_owner}, so another role can drop a ledger`
    );
  }

  // The deparsed text qualifies a function only when the search path of this
  // session needs it, so the expected text is built the same way.
  const rows = (await sql`
    SELECT con.conname AS name,
           con.convalidated AS validated,
           COALESCE(con.contype = 'c'
             AND n.nspname = 'public'
             AND regexp_replace(pg_get_constraintdef(con.oid), ' NOT VALID$', '')
               = 'CHECK (('
               || CASE WHEN pg_function_is_visible(p.oid) THEN ''
                       ELSE quote_ident(n.nspname) || '.' END
               || quote_ident(p.proname)
               || '((VALUE).tenant_id, (VALUE).account_id, (VALUE).contact_ref)'
               || ' IS FALSE))', false) AS exact,
           p.proname AS function_name,
           quote_ident(n.nspname) || '.' || quote_ident(p.proname) AS call_name,
           p.prosecdef AS definer,
           p.provolatile = 's' AS stable,
           EXISTS (SELECT 1 FROM unnest(p.proconfig) AS setting
                    WHERE setting ~ '^search_path=(.*, )?pg_temp$') AS pinned_path,
           r.rolsuper OR r.rolbypassrls AS privileged_owner,
           has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
           has_function_privilege('awcms_app', p.oid, 'EXECUTE')
             AND has_function_privilege('awcms_worker', p.oid, 'EXECUTE')
             AS runtime_execute
      FROM pg_constraint con
      CROSS JOIN LATERAL (
        SELECT min(d.refobjid) AS oid
          FROM pg_depend d
         WHERE d.classid = 'pg_constraint'::regclass AND d.objid = con.oid
           AND d.refclassid = 'pg_proc'::regclass
      ) dep
      LEFT JOIN pg_proc p ON p.oid = dep.oid
      LEFT JOIN pg_namespace n ON n.oid = p.pronamespace
      LEFT JOIN pg_roles r ON r.oid = p.proowner
     WHERE con.contypid = to_regtype(${`public.${CONSENT_LEDGER_DOMAIN}`})
     ORDER BY con.conname
  `) as LedgerRow[];

  if (rows.length === 0) {
    findings.push(
      `${CONSENT_LEDGER_DOMAIN} has no constraint: no consent ledger is registered`
    );
  }
  if (
    !rows.some(
      (row) =>
        row.name === TELEGRAM_MODULE && row.function_name === TELEGRAM_FUNCTION
    )
  ) {
    findings.push(
      `the consent ledger of ${TELEGRAM_MODULE} is not registered with ${TELEGRAM_FUNCTION}`
    );
  }

  for (const row of rows) {
    for (const fault of ledgerFaults(row)) {
      findings.push(
        `the consent ledger ${row.name} (${row.function_name ?? "no function"}): ${fault}`
      );
    }
  }

  // A constraint of another shape is a finding already, and names no one
  // function to ask.
  findings.push(
    ...(await probeConsentLedgerAnswers(
      sql,
      rows
        .filter((row) => row.exact)
        .map((row) => ({ name: row.name, call: row.call_name! }))
    ))
  );

  const functions = (await sql`
    SELECT
      (SELECT NOT p.prosecdef AND position(${`::public.${CONSENT_LEDGER_DOMAIN}`} IN p.prosrc) > 0
         FROM pg_proc p
        WHERE p.oid = to_regprocedure(${`${ASK_FUNCTION}(uuid, uuid, text)`})) AS asks_as_caller,
      (SELECT position(${`${ASK_FUNCTION}(`} IN p.prosrc) > 0 FROM pg_proc p
        WHERE p.oid = to_regprocedure(${HOLD_FUNCTION})) AS hold_asks
  `) as { asks_as_caller: boolean | null; hold_asks: boolean | null }[];

  if (functions[0]!.asks_as_caller !== true) {
    findings.push(
      `${ASK_FUNCTION} is missing, is SECURITY DEFINER or does not cast to ${CONSENT_LEDGER_DOMAIN}; it must ask every ledger with the caller's own rights`
    );
  }
  if (functions[0]!.hold_asks !== true) {
    findings.push(
      `${HOLD_FUNCTION} does not ask the registered ledgers through ${ASK_FUNCTION}`
    );
  }

  return findings;
}

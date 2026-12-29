/**
 * `security:readiness` pin of the consent-state reader (Issue #1485, ADR-0187
 * slice S3, `sql/972`, audit of #1904 MEDIUM-A): the one SECURITY DEFINER
 * function through which `crm_follow_up` (a database predicate, a trigger and the
 * sweep) reads the CURRENT opt-out state of a Telegram contact from the consent
 * LEDGER.
 *
 * Pinned EXACTLY (a `LIKE` would pass a widened grant) and probed (a pin of text
 * passes a body that was loosened):
 *
 *   - the function exists, is SECURITY DEFINER and STABLE, has `search_path`
 *     exactly `public, pg_temp`, is owned by `awcms_telegram_consent_state_reader`,
 *     and only that owner, `awcms_app` and `awcms_worker` hold EXECUTE;
 *   - the owner is NOLOGIN, memberless, not a superuser, does not bypass RLS;
 *   - the owner holds a column SELECT of exactly (tenant_id, contact_id, purpose,
 *     action, evidence_seq) of the consent ledger and (tenant_id, id, account_id)
 *     of the contacts, and no other privilege on any relation;
 *   - behaviour (superuser connection only, otherwise SKIPPED, like the other role
 *     probes): no row is not opted out; opted in is not; opted out is; ANY purpose
 *     opted out is; the LATEST row of a purpose decides (an opt-in after an
 *     opt-out lifts it, an opt-out after an opt-in holds it); another account, a
 *     malformed reference and a mismatching session tenant answer false (the
 *     last one against a second tenant that really holds an opted-out contact,
 *     and again with RLS disabled inside the rolled-back transaction, so the
 *     body's own GUC guard is proven independently of row level security).
 *
 * Returns the findings (empty when clean).
 */
import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

export const CONSENT_STATE_ROLE = "awcms_telegram_consent_state_reader";
export const CONSENT_STATE_FUNCTION =
  "awcms_telegram_engagement_contact_opted_out(uuid, uuid, text)";

export const CONSENT_STATE_COLUMNS: Readonly<Record<string, string>> = {
  awcms_telegram_engagement_consents:
    "action,contact_id,evidence_seq,purpose,tenant_id",
  awcms_telegram_engagement_contacts: "account_id,id,tenant_id"
};

class Rollback extends Error {}

export async function pinTelegramConsentStateReader(
  sql: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await sql`
    SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
    FROM pg_roles r WHERE r.rolname = ${CONSENT_STATE_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
  }[];

  if (!role[0]) {
    findings.push(`${CONSENT_STATE_ROLE} does not exist`);
  } else {
    if (role[0].rolcanlogin) findings.push(`${CONSENT_STATE_ROLE} can LOG IN`);
    if (role[0].rolsuper) findings.push(`${CONSENT_STATE_ROLE} is a superuser`);
    if (role[0].rolbypassrls) {
      findings.push(`${CONSENT_STATE_ROLE} bypasses RLS`);
    }
    if (role[0].members > 0) {
      findings.push(`${CONSENT_STATE_ROLE} has members`);
    }

    for (const [table, expected] of Object.entries(CONSENT_STATE_COLUMNS)) {
      const columns = (await sql`
        SELECT a.attname
        FROM pg_attribute a
        WHERE a.attrelid = ${table}::regclass AND a.attnum > 0
          AND NOT a.attisdropped
          AND has_column_privilege(${CONSENT_STATE_ROLE}, a.attrelid, a.attnum, 'SELECT')
        ORDER BY a.attname
      `) as { attname: string }[];

      if (columns.map((c) => c.attname).join() !== expected) {
        findings.push(
          `${CONSENT_STATE_ROLE} can SELECT [${columns.map((c) => c.attname).join(", ")}] of ${table}, not exactly (${expected.split(",").join(", ")})`
        );
      }
    }

    const others = (await sql`
      SELECT c.relname,
             has_table_privilege(${CONSENT_STATE_ROLE}, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS table_level,
             has_any_column_privilege(${CONSENT_STATE_ROLE}, c.oid, 'INSERT,UPDATE,REFERENCES') AS write_column,
             has_any_column_privilege(${CONSENT_STATE_ROLE}, c.oid, 'SELECT') AS any_select
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    `) as {
      relname: string;
      table_level: boolean;
      write_column: boolean;
      any_select: boolean;
    }[];
    const stray = others
      .filter(
        (row) =>
          row.table_level ||
          row.write_column ||
          (row.any_select && !(row.relname in CONSENT_STATE_COLUMNS))
      )
      .map((row) => row.relname);

    if (stray.length > 0) {
      findings.push(
        `${CONSENT_STATE_ROLE} holds a privilege on [${stray.join(", ")}] beyond the column SELECTs`
      );
    }
  }

  const fn = (await sql`
    SELECT p.prosecdef AS definer, p.provolatile::text AS volatility,
           p.proowner::regrole::text AS owner, p.proconfig AS config,
           ARRAY(
             SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC'
                         ELSE x.grantee::regrole::text END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
             WHERE x.privilege_type = 'EXECUTE' ORDER BY 1) AS executors
    FROM pg_proc p
    WHERE p.oid = to_regprocedure(${CONSENT_STATE_FUNCTION})
  `) as {
    definer: boolean;
    volatility: string;
    owner: string;
    config: string[] | null;
    executors: string[];
  }[];

  if (!fn[0]) {
    findings.push(`${CONSENT_STATE_FUNCTION} is missing`);

    return findings;
  }

  if (!fn[0].definer) {
    findings.push(`${CONSENT_STATE_FUNCTION} is not SECURITY DEFINER`);
  }
  if (fn[0].volatility !== "s") {
    findings.push(`${CONSENT_STATE_FUNCTION} is not STABLE`);
  }
  if (fn[0].owner !== CONSENT_STATE_ROLE) {
    findings.push(
      `${CONSENT_STATE_FUNCTION} is owned by ${fn[0].owner}, not ${CONSENT_STATE_ROLE}`
    );
  }
  if (
    !fn[0].config ||
    fn[0].config.length !== 1 ||
    fn[0].config[0] !== "search_path=public, pg_temp"
  ) {
    findings.push(
      `${CONSENT_STATE_FUNCTION} search_path is not exactly "public, pg_temp"`
    );
  }
  if (
    fn[0].executors.join() !== `awcms_app,${CONSENT_STATE_ROLE},awcms_worker`
  ) {
    findings.push(
      `EXECUTE of ${CONSENT_STATE_FUNCTION} is held by [${fn[0].executors.join(", ")}], not exactly its owner, awcms_app and awcms_worker`
    );
  }

  findings.push(...(await probeConsentStateBehaviour(sql)));

  return findings;
}

/** The behavioural probe, in a transaction that is ALWAYS rolled back; skipped on a non-superuser connection. */
export async function probeConsentStateBehaviour(
  sql: Bun.SQL
): Promise<string[]> {
  sql = probeConnection(sql);

  const who = (await sql`
    SELECT rolsuper FROM pg_roles WHERE rolname = current_user
  `) as { rolsuper: boolean }[];

  if (!who[0]?.rolsuper) return skipProbe("probeConsentStateBehaviour", []);

  const findings: string[] = [];
  const expect = (label: string, actual: unknown, wanted: unknown): void => {
    if (actual !== wanted) {
      findings.push(
        `${CONSENT_STATE_FUNCTION}: ${label} answered ${String(actual)}, not ${String(wanted)}`
      );
    }
  };

  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;

      const id = () => crypto.randomUUID();
      const tenant = id();
      const account = id();
      const otherAccount = id();
      let serial = 0;

      await tx`INSERT INTO awcms_tenants (id, tenant_code, tenant_name) VALUES (${tenant}, ${`probe-${tenant.slice(0, 8)}`}, 'consent state probe')`;

      const contact = async (): Promise<string> => {
        serial += 1;
        const contactId = id();

        await tx`
          INSERT INTO awcms_telegram_engagement_contacts
            (id, tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
          VALUES (${contactId}, ${tenant}, ${account},
                  ${`k1:${serial.toString(16).padStart(64, "0")}`},
                  'v2:k1:AAAA:BBBB:CCCC', 'tg-1234')
        `;

        return contactId;
      };
      const row = async (
        contactId: string,
        purpose: string,
        action: string
      ): Promise<void> => {
        const explicit = action === "opt_in" && purpose !== "support";

        await tx`
          INSERT INTO awcms_telegram_engagement_consents
            (tenant_id, contact_id, purpose, action, method, notice_version, occurred_at)
          VALUES (${tenant}, ${contactId}, ${purpose}, ${action},
                  ${action === "opt_out" ? "stop_command" : explicit ? "consent_button" : "start_command"},
                  ${explicit ? "v1" : null}, now())
        `;
      };

      const none = await contact();
      const optedIn = await contact();
      const optedOut = await contact();
      const anyPurpose = await contact();
      const lifted = await contact();
      const reHeld = await contact();

      await row(optedIn, "support", "opt_in");
      await row(optedOut, "support", "opt_in");
      await row(optedOut, "support", "opt_out");
      await row(anyPurpose, "support", "opt_in");
      await row(anyPurpose, "marketing", "opt_in");
      await row(anyPurpose, "marketing", "opt_out");
      await row(lifted, "marketing", "opt_in");
      await row(lifted, "marketing", "opt_out");
      await row(lifted, "marketing", "opt_in");
      await row(reHeld, "support", "opt_in");
      await row(reHeld, "support", "opt_out");
      await row(reHeld, "support", "opt_in");
      await row(reHeld, "support", "opt_out");

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const state = async (
        contactRef: string,
        accountId: string = account,
        tenantId: string = tenant
      ): Promise<boolean> =>
        (
          (await tx`
          SELECT awcms_telegram_engagement_contact_opted_out(
            ${tenantId}::uuid, ${accountId}::uuid, ${contactRef}::text) AS opted_out
        `) as { opted_out: boolean }[]
        )[0]!.opted_out;

      expect("a contact with no ledger row", await state(none), false);
      expect("a contact opted in", await state(optedIn), false);
      expect("a contact opted out", await state(optedOut), true);
      expect(
        "a contact opted out of ANY purpose while another is opted in",
        await state(anyPurpose),
        true
      );
      expect(
        "a purpose whose LATEST row is an opt-in after an opt-out",
        await state(lifted),
        false
      );
      expect(
        "a purpose whose latest row is an opt-out after an opt-in",
        await state(reHeld),
        true
      );
      expect(
        "the same contact asked with ANOTHER account",
        await state(optedOut, otherAccount),
        false
      );
      expect("a malformed contact reference", await state("not-a-uuid"), false);

      // A SECOND tenant that really HAS an opted-out contact (audit of #1904,
      // LOW-1): asking for it while the session is tenant one must answer false.
      // Row level security would hide those rows on its own, which would let the
      // guard in the function body be deleted with this probe still green, so the
      // second question is asked again with RLS switched off on the two tables
      // (DDL, rolled back with the transaction): then ONLY the guard of the body
      // stands between the argument and tenant two's ledger.
      const tenantTwo = id();
      const accountTwo = id();
      const contactTwo = id();

      await tx`INSERT INTO awcms_tenants (id, tenant_code, tenant_name) VALUES (${tenantTwo}, ${`probe-${tenantTwo.slice(0, 8)}`}, 'consent state probe two')`;
      await tx`
        INSERT INTO awcms_telegram_engagement_contacts
          (id, tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
        VALUES (${contactTwo}, ${tenantTwo}, ${accountTwo},
                ${`k1:${"f".repeat(64)}`}, 'v2:k1:AAAA:BBBB:CCCC', 'tg-5678')
      `;
      await tx`
        INSERT INTO awcms_telegram_engagement_consents
          (tenant_id, contact_id, purpose, action, method, notice_version, occurred_at)
        VALUES (${tenantTwo}, ${contactTwo}, 'support', 'opt_out', 'stop_command', null, now())
      `;

      expect(
        "a tenant argument that differs from the session context (RLS on)",
        await state(contactTwo, accountTwo, tenantTwo),
        false
      );

      await tx`ALTER TABLE awcms_telegram_engagement_consents DISABLE ROW LEVEL SECURITY`;
      await tx`ALTER TABLE awcms_telegram_engagement_contacts DISABLE ROW LEVEL SECURITY`;

      expect(
        "an opted-out contact of ANOTHER tenant asked under this session's context, with RLS off (the body's own guard)",
        await state(contactTwo, accountTwo, tenantTwo),
        false
      );

      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      findings.push(
        `${CONSENT_STATE_FUNCTION}: the behavioural probe could not run (${error instanceof Error ? error.message.slice(0, 120) : typeof error})`
      );
    }
  }

  return findings;
}

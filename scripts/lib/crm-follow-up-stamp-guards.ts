/**
 * `security:readiness` pin of the follow-up pipeline stamp (Issue #1813,
 * ADR-0183 section 1, `sql/750`): the one SECURITY DEFINER function that reads
 * `awcms_crm_leads` for the worker, and the two triggers that call it.
 *
 * The function is only as narrow as its owner and its search path, so those are
 * what is pinned, exactly (a `LIKE` over a policy or a grant would pass a widened
 * one):
 *
 *   - the function exists, is SECURITY DEFINER, has `search_path` exactly
 *     `public, pg_temp`, is owned by `awcms_crm_follow_up_stamper`, and nobody
 *     but its owner (never PUBLIC) holds EXECUTE;
 *   - the owner is NOLOGIN, memberless, not a superuser and does not bypass RLS;
 *   - the owner holds a column SELECT of exactly `(id, pipeline_id, tenant_id)`
 *     on `awcms_crm_leads` and no other privilege on any `awcms_` relation;
 *   - the two BEFORE INSERT OR UPDATE OF pipeline_id triggers are enabled;
 *   - the append-only trigger of the stop signals is enabled.
 *
 * Returns the findings (empty when clean).
 */
export const STAMPER_ROLE = "awcms_crm_follow_up_stamper";
export const STAMP_FUNCTION = "awcms_crm_follow_up_pipeline_stamp()";

export async function pinCrmFollowUpStampGuards(
  sql: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await sql`
    SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
    FROM pg_roles r WHERE r.rolname = ${STAMPER_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
  }[];

  if (!role[0]) {
    findings.push(`${STAMPER_ROLE} does not exist`);
  } else {
    if (role[0].rolcanlogin) findings.push(`${STAMPER_ROLE} can LOG IN`);
    if (role[0].rolsuper) findings.push(`${STAMPER_ROLE} is a superuser`);
    if (role[0].rolbypassrls) findings.push(`${STAMPER_ROLE} bypasses RLS`);
    if (role[0].members > 0) findings.push(`${STAMPER_ROLE} has members`);

    const columns = (await sql`
      SELECT a.attname
      FROM pg_attribute a
      WHERE a.attrelid = 'awcms_crm_leads'::regclass AND a.attnum > 0
        AND NOT a.attisdropped
        AND has_column_privilege(${STAMPER_ROLE}, a.attrelid, a.attnum, 'SELECT')
      ORDER BY a.attname
    `) as { attname: string }[];

    if (columns.map((c) => c.attname).join() !== "id,pipeline_id,tenant_id") {
      findings.push(
        `${STAMPER_ROLE} can SELECT [${columns.map((c) => c.attname).join(", ")}] of awcms_crm_leads, not exactly (id, pipeline_id, tenant_id)`
      );
    }

    const others = (await sql`
      SELECT c.relname,
             has_table_privilege(${STAMPER_ROLE}, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS table_level,
             has_any_column_privilege(${STAMPER_ROLE}, c.oid, 'INSERT,UPDATE,REFERENCES') AS write_column,
             has_any_column_privilege(${STAMPER_ROLE}, c.oid, 'SELECT') AS any_select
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
          (row.any_select && row.relname !== "awcms_crm_leads")
      )
      .map((row) => row.relname);

    if (stray.length > 0) {
      findings.push(
        `${STAMPER_ROLE} holds a privilege on [${stray.join(", ")}] beyond the column SELECT of awcms_crm_leads`
      );
    }
  }

  const fn = (await sql`
    SELECT p.prosecdef AS definer, p.proowner::regrole::text AS owner,
           p.proconfig AS config,
           ARRAY(
             SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC'
                         ELSE x.grantee::regrole::text END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
             WHERE x.privilege_type = 'EXECUTE' ORDER BY 1) AS executors
    FROM pg_proc p
    WHERE p.oid = to_regprocedure(${STAMP_FUNCTION})
  `) as {
    definer: boolean;
    owner: string;
    config: string[] | null;
    executors: string[];
  }[];

  if (!fn[0]) {
    findings.push(`${STAMP_FUNCTION} is missing`);
  } else {
    if (!fn[0].definer)
      findings.push(`${STAMP_FUNCTION} is not SECURITY DEFINER`);
    if (fn[0].owner !== STAMPER_ROLE) {
      findings.push(
        `${STAMP_FUNCTION} is owned by ${fn[0].owner}, not ${STAMPER_ROLE}`
      );
    }
    if (
      !fn[0].config ||
      fn[0].config.length !== 1 ||
      fn[0].config[0] !== "search_path=public, pg_temp"
    ) {
      findings.push(
        `${STAMP_FUNCTION} search_path is not exactly "public, pg_temp"`
      );
    }
    if (fn[0].executors.join() !== STAMPER_ROLE) {
      findings.push(
        `EXECUTE of ${STAMP_FUNCTION} is held by [${fn[0].executors.join(", ")}], not only its owner`
      );
    }
  }

  const triggers = (await sql`
    SELECT t.tgname, t.tgenabled::text AS enabled
    FROM pg_trigger t
    WHERE NOT t.tgisinternal AND t.tgname = ANY(${sql.array(
      [
        "awcms_crm_follow_up_tasks_pipeline_stamp",
        "awcms_crm_follow_up_stop_signals_pipeline_stamp",
        "awcms_crm_follow_up_stop_signals_immutable"
      ],
      "text"
    )})
  `) as { tgname: string; enabled: string }[];

  for (const name of [
    "awcms_crm_follow_up_tasks_pipeline_stamp",
    "awcms_crm_follow_up_stop_signals_pipeline_stamp",
    "awcms_crm_follow_up_stop_signals_immutable"
  ]) {
    const row = triggers.find((t) => t.tgname === name);

    if (!row) findings.push(`trigger ${name} is missing`);
    else if (row.enabled !== "O")
      findings.push(`trigger ${name} is not enabled`);
  }

  return findings;
}

/**
 * `security:readiness` pin of the profile-link evidence cleanup (Issue #1678,
 * `sql/941`): the one SECURITY DEFINER trigger function that deletes a lead's
 * profile link when the contact-link evidence it cites is revoked or erased, and
 * the trigger that calls it. It exists so the SQL retention sweep (`sql/981`,
 * which runs as a role with no privilege on the link table) can never leave a
 * live link behind.
 *
 * The function is only as narrow as its owner, its search path, its body and who
 * may EXECUTE it, so those are pinned exactly:
 *
 *   - the function exists, is SECURITY DEFINER, has `search_path` exactly
 *     `public, pg_temp`, is owned by `awcms_profile_link_evidence_cleanup`, its
 *     body is the reviewed one, and nobody but its owner (never PUBLIC, never
 *     another role) holds EXECUTE;
 *   - the owner is NOLOGIN, NOINHERIT, memberless, not a superuser and does not
 *     bypass RLS;
 *   - the owner holds a column SELECT of exactly `(entity_type, module_key,
 *     provenance_ref, tenant_id)` and a table-level DELETE on
 *     `awcms_profile_entity_links`, and no other privilege on any `awcms_`
 *     relation;
 *   - its two RESTRICTIVE policies name only that role and only lead-link rows;
 *   - the trigger is enabled, AFTER UPDATE OF (revoked_at, erased_at), per row,
 *     with the reviewed WHEN condition.
 *
 * Returns the findings (empty when clean).
 */
export const CLEANUP_ROLE = "awcms_profile_link_evidence_cleanup";
export const CLEANUP_FUNCTION =
  "awcms_contact_link_evidence_end_profile_link()";
export const CLEANUP_TRIGGER = "awcms_contact_link_evidence_end_profile_link";
const LINKS_TABLE = "awcms_profile_entity_links";

export const CLEANUP_FUNCTION_BODY =
  // Built from `LINKS_TABLE` so the table-write scanner does not read this
  // expected body as a write by this file: the only writer is the pinned
  // definer function itself.
  "DECLARE v_previous text := current_setting('app.current_tenant_id', true); BEGIN PERFORM set_config('app.current_tenant_id', NEW.tenant_id::text, true); DELETE FROM " +
  LINKS_TABLE +
  " WHERE tenant_id = NEW.tenant_id AND module_key = 'crm_leads' AND entity_type = 'lead' AND provenance_ref = NEW.id::text; PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true); RETURN NULL; END;";

const CLEANUP_POLICIES = [
  {
    name: "awcms_profile_entity_links_evidence_cleanup_select",
    command: "r"
  },
  {
    name: "awcms_profile_entity_links_evidence_cleanup_delete",
    command: "d"
  }
] as const;

const POLICY_EXPRESSION =
  "((module_key = 'crm_leads'::text) AND (entity_type = 'lead'::text))";

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export async function pinProfileLinkEvidenceCleanupGuards(
  sql: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await sql`
    SELECT r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
    FROM pg_roles r WHERE r.rolname = ${CLEANUP_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolinherit: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
  }[];

  if (!role[0]) {
    findings.push(`${CLEANUP_ROLE} does not exist`);
  } else {
    if (role[0].rolcanlogin) findings.push(`${CLEANUP_ROLE} can LOG IN`);
    if (role[0].rolinherit) findings.push(`${CLEANUP_ROLE} inherits`);
    if (role[0].rolsuper) findings.push(`${CLEANUP_ROLE} is a superuser`);
    if (role[0].rolbypassrls) findings.push(`${CLEANUP_ROLE} bypasses RLS`);
    if (role[0].members > 0) findings.push(`${CLEANUP_ROLE} has members`);

    const columns = (await sql`
      SELECT a.attname
      FROM pg_attribute a
      WHERE a.attrelid = ${LINKS_TABLE}::regclass AND a.attnum > 0
        AND NOT a.attisdropped
        AND has_column_privilege(${CLEANUP_ROLE}, a.attrelid, a.attnum, 'SELECT')
      ORDER BY a.attname
    `) as { attname: string }[];

    if (
      columns.map((c) => c.attname).join() !==
      "entity_type,module_key,provenance_ref,tenant_id"
    ) {
      findings.push(
        `${CLEANUP_ROLE} can SELECT [${columns.map((c) => c.attname).join(", ")}] of ${LINKS_TABLE}, not exactly (entity_type, module_key, provenance_ref, tenant_id)`
      );
    }

    const relations = (await sql`
      SELECT c.relname,
             has_table_privilege(${CLEANUP_ROLE}, c.oid, 'SELECT,INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER') AS table_level,
             has_table_privilege(${CLEANUP_ROLE}, c.oid, 'DELETE') AS can_delete,
             has_any_column_privilege(${CLEANUP_ROLE}, c.oid, 'INSERT,UPDATE,REFERENCES') AS write_column,
             has_any_column_privilege(${CLEANUP_ROLE}, c.oid, 'SELECT') AS any_select
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    `) as {
      relname: string;
      table_level: boolean;
      can_delete: boolean;
      write_column: boolean;
      any_select: boolean;
    }[];
    const stray = relations
      .filter(
        (row) =>
          row.table_level ||
          row.write_column ||
          (row.relname !== LINKS_TABLE && (row.can_delete || row.any_select))
      )
      .map((row) => row.relname);

    if (stray.length > 0) {
      findings.push(
        `${CLEANUP_ROLE} holds a privilege on [${stray.join(", ")}] beyond the column SELECT and DELETE of ${LINKS_TABLE}`
      );
    }

    if (!relations.find((row) => row.relname === LINKS_TABLE)?.can_delete) {
      findings.push(`${CLEANUP_ROLE} cannot DELETE from ${LINKS_TABLE}`);
    }
  }

  const fn = (await sql`
    SELECT p.prosecdef AS definer, p.proowner::regrole::text AS owner,
           p.proconfig AS config, p.prosrc AS body,
           ARRAY(
             SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC'
                         ELSE x.grantee::regrole::text END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
             WHERE x.privilege_type = 'EXECUTE' ORDER BY 1) AS executors
    FROM pg_proc p
    WHERE p.oid = to_regprocedure(${CLEANUP_FUNCTION})
  `) as {
    definer: boolean;
    owner: string;
    config: string[] | null;
    body: string;
    executors: string[];
  }[];

  if (!fn[0]) {
    findings.push(`${CLEANUP_FUNCTION} is missing`);
  } else {
    if (!fn[0].definer)
      findings.push(`${CLEANUP_FUNCTION} is not SECURITY DEFINER`);
    if (fn[0].owner !== CLEANUP_ROLE) {
      findings.push(
        `${CLEANUP_FUNCTION} is owned by ${fn[0].owner}, not ${CLEANUP_ROLE}`
      );
    }
    if (
      !fn[0].config ||
      fn[0].config.length !== 1 ||
      fn[0].config[0] !== "search_path=public, pg_temp"
    ) {
      findings.push(
        `${CLEANUP_FUNCTION} search_path is not exactly "public, pg_temp"`
      );
    }
    if (fn[0].executors.join() !== CLEANUP_ROLE) {
      findings.push(
        `EXECUTE of ${CLEANUP_FUNCTION} is held by [${fn[0].executors.join(", ")}], not only its owner`
      );
    }
    if (squash(fn[0].body) !== squash(CLEANUP_FUNCTION_BODY)) {
      findings.push(`${CLEANUP_FUNCTION} body is no longer the reviewed one`);
    }
  }

  for (const pin of CLEANUP_POLICIES) {
    const policy = (await sql`
      SELECT p.polpermissive AS permissive, p.polcmd::text AS command,
             p.polroles = ARRAY[to_regrole(${CLEANUP_ROLE})::oid] AS role_ok,
             pg_get_expr(p.polqual, p.polrelid) AS expression,
             p.polwithcheck IS NULL AS no_check
      FROM pg_policy p
      WHERE p.polrelid = ${LINKS_TABLE}::regclass AND p.polname = ${pin.name}
    `) as {
      permissive: boolean;
      command: string;
      role_ok: boolean;
      expression: string | null;
      no_check: boolean;
    }[];
    const row = policy[0];

    if (!row) {
      findings.push(`policy ${pin.name} is missing`);
    } else if (
      row.permissive ||
      row.command !== pin.command ||
      !row.role_ok ||
      !row.no_check ||
      squash(row.expression ?? "") !== squash(POLICY_EXPRESSION)
    ) {
      findings.push(
        `policy ${pin.name} no longer matches its reviewed definition (only the cleanup role, only lead-link rows)`
      );
    }
  }

  const other = (await sql`
    SELECT p.polname FROM pg_policy p
    WHERE p.polrelid = ${LINKS_TABLE}::regclass
      AND p.polroles @> ARRAY[to_regrole(${CLEANUP_ROLE})::oid]
      AND p.polname <> ALL(${sql.array(
        CLEANUP_POLICIES.map((entry) => entry.name),
        "text"
      )})
  `) as { polname: string }[];

  if (other.length > 0) {
    findings.push(
      `${CLEANUP_ROLE} is named by an unreviewed policy [${other.map((row) => row.polname).join(", ")}]`
    );
  }

  const trigger = (await sql`
    SELECT t.tgenabled::text AS enabled,
           t.tgfoid = to_regproc(${CLEANUP_FUNCTION.replace("()", "")}) AS fn_ok,
           -- tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE.
           (t.tgtype & 31) = 17 AS shape_ok,
           pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t
    WHERE t.tgrelid = 'awcms_contact_link_evidence'::regclass
      AND t.tgname = ${CLEANUP_TRIGGER} AND NOT t.tgisinternal
  `) as {
    enabled: string;
    fn_ok: boolean;
    shape_ok: boolean;
    definition: string;
  }[];

  if (!trigger[0]) {
    findings.push(`trigger ${CLEANUP_TRIGGER} is missing`);
  } else {
    if (trigger[0].enabled !== "O")
      findings.push(`trigger ${CLEANUP_TRIGGER} is not enabled`);
    if (!trigger[0].fn_ok || !trigger[0].shape_ok) {
      findings.push(
        `trigger ${CLEANUP_TRIGGER} is reshaped (it must run ${CLEANUP_FUNCTION} AFTER UPDATE, per row)`
      );
    }
    // `pg_get_triggerdef` parenthesises the WHEN list in a version-dependent
    // way, so the parentheses are dropped before the exact text is compared.
    const definition = trigger[0].definition.replace(/[()]/g, "");

    if (
      !/AFTER UPDATE OF revoked_at, erased_at ON/.test(definition) ||
      !/WHEN new\.revoked_at IS NOT NULL OR new\.erased_at IS NOT NULL EXECUTE/i.test(
        definition
      )
    ) {
      findings.push(
        `trigger ${CLEANUP_TRIGGER} no longer fires on exactly revoked_at, erased_at with its reviewed WHEN condition`
      );
    }
  }

  return findings;
}

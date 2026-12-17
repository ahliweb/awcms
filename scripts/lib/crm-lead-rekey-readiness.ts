/**
 * `security:readiness` pins of the crm_leads contact-point rekey role (Issue
 * #1683, sql/954, ADR-0182 section 9): the role `awcms_crm_lead_rekey`, its
 * column privileges, the RESTRICTIVE floors that bound it, and the body of the
 * contact-point guard trigger that carries its one value-bounded exception.
 * Its audit INSERT (one bounded row per tenant run) is pinned here too.
 *
 * Read-only: nothing here writes a table. The behaviour is proved by a
 * login-as-the-role integration test
 * (`tests/integration/crm-leads-contact-rekey.integration.test.ts`), which is
 * what a `SET ROLE` probe from a superuser cannot show (the guard reads
 * `current_user`, the policies are per role).
 */
import type { PinnedPolicy } from "../security-readiness";
import { findDedicatedRoleTimeoutFindings } from "./dedicated-role-timeouts";

/** The shape of `normalizePolicyExpression`, local so this file does not import the readiness script back. */
function normalizePolicyExpression(expression: string): string {
  return expression.replace(/\s+/g, " ").trim();
}

export const CRM_LEAD_REKEY_ROLE = "awcms_crm_lead_rekey";
export const CRM_LEAD_CONTACT_POINTS_TABLE = "awcms_crm_lead_contact_points";

/**
 * sql/954: EVERY privilege the role holds, as columns: the tenant ids it walks
 * and the contact-point columns it reads and rewrites. No table-level privilege,
 * no INSERT, no DELETE, nothing on any other table.
 */
export const CRM_LEAD_REKEY_COLUMN_GRANTS: Readonly<
  Record<
    string,
    Readonly<Record<"SELECT" | "INSERT" | "UPDATE", readonly string[]>>
  >
> = {
  awcms_crm_lead_contact_points: {
    SELECT: [
      "erased_at",
      "id",
      "kind",
      "lead_id",
      "platform",
      "revoked_at",
      "tenant_id",
      "value_encrypted",
      "value_hash"
    ],
    INSERT: [],
    UPDATE: ["value_encrypted", "value_hash"]
  },
  awcms_audit_events: {
    SELECT: [],
    INSERT: [
      "action",
      "actor_tenant_id",
      "actor_tenant_user_id",
      "attributes",
      "correlation_id",
      "delegated_grant_id",
      "message",
      "module_key",
      "resource_id",
      "resource_type",
      "severity",
      "tenant_id"
    ],
    UPDATE: []
  },
  awcms_tenants: {
    SELECT: ["id"],
    INSERT: [],
    UPDATE: []
  }
};

/** The seven counters of the audit row, in the order of the policy. */
export const CRM_LEAD_REKEY_AUDIT_COUNTERS = [
  "rekeyed",
  "undecryptable",
  "hashMismatch",
  "blockedDuplicates",
  "raced",
  "offActiveEncryption",
  "offActiveHash"
] as const;

const AUDIT_ARRAY = `ARRAY[${CRM_LEAD_REKEY_AUDIT_COUNTERS.map((key) => `'${key}'::text`).join(", ")}]`;

/** The canonical deparse of the audit policy's WITH CHECK (whitespace-normalised). */
const AUDIT_WITH_CHECK = `((module_key = 'crm_leads'::text) AND (action = 'contact_points_rekey'::text) AND (resource_type = 'crm_lead_contact_points'::text) AND (resource_id IS NULL) AND (severity = 'info'::text) AND (message = 'Contact-point rekey of a tenant run.'::text) AND (actor_tenant_user_id IS NULL) AND (actor_tenant_id IS NULL) AND (delegated_grant_id IS NULL) AND ((correlation_id IS NULL) OR (correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)) AND (jsonb_typeof(attributes) = 'object'::text) AND ((attributes - ${AUDIT_ARRAY}) = '{}'::jsonb) AND (attributes ?& ${AUDIT_ARRAY})${CRM_LEAD_REKEY_AUDIT_COUNTERS.map((key) => ` AND (jsonb_typeof((attributes -> '${key}'::text)) = 'number'::text)`).join("")}${CRM_LEAD_REKEY_AUDIT_COUNTERS.map((key) => ` AND ((attributes ->> '${key}'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text)`).join("")})`;

/**
 * sql/954: the two RESTRICTIVE floors that bound the role to a live row, and the
 * RESTRICTIVE policy that bounds its audit INSERT to its own module, action,
 * constant message and exactly seven integer counters (shape, not truthfulness).
 */
export const CRM_LEAD_REKEY_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: CRM_LEAD_CONTACT_POINTS_TABLE,
    policy: "awcms_crm_lead_contact_points_rekey_floor_select",
    role: CRM_LEAD_REKEY_ROLE,
    command: "r",
    expression: "(erased_at IS NULL)"
  },
  {
    table: CRM_LEAD_CONTACT_POINTS_TABLE,
    policy: "awcms_crm_lead_contact_points_rekey_floor_update",
    role: CRM_LEAD_REKEY_ROLE,
    command: "w",
    expression: "(erased_at IS NULL)",
    withCheck:
      "((erased_at IS NULL) AND (value_encrypted IS NOT NULL) AND (value_hash IS NOT NULL) AND (value_masked IS NOT NULL))"
  },
  {
    table: "awcms_audit_events",
    policy: "awcms_audit_events_crm_lead_rekey_insert",
    role: CRM_LEAD_REKEY_ROLE,
    command: "a",
    expression: "",
    withCheck: AUDIT_WITH_CHECK
  }
];

/**
 * sql/954: the guard trigger function, whitespace-normalised `prosrc`. It keeps
 * sql/344's rule for every role and adds ONE exception keyed on
 * `current_user` (a SECURITY INVOKER function, so `current_user` is the writer).
 */
export const CRM_LEAD_CONTACT_POINTS_GUARD = {
  table: CRM_LEAD_CONTACT_POINTS_TABLE,
  trigger: "awcms_crm_lead_contact_points_guard",
  fn: "awcms_crm_lead_contact_points_guard",
  searchPath: "public, pg_temp",
  body: `BEGIN IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'a contact point is revoked or erased, never removed' USING ERRCODE = '23514'; END IF; IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.platform IS DISTINCT FROM OLD.platform OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN RAISE EXCEPTION 'a contact point''s lead, kind and platform are immutable' USING ERRCODE = '23514'; END IF; IF OLD.erased_at IS NOT NULL AND ( NEW.erased_at IS DISTINCT FROM OLD.erased_at OR NEW.value_encrypted IS NOT NULL) THEN RAISE EXCEPTION 'an erased contact point stays erased' USING ERRCODE = '23514'; END IF; IF OLD.erased_at IS NULL AND NEW.erased_at IS NULL AND ( NEW.value_encrypted IS DISTINCT FROM OLD.value_encrypted OR NEW.value_hash IS DISTINCT FROM OLD.value_hash OR NEW.value_masked IS DISTINCT FROM OLD.value_masked) THEN -- The rekey job (Issue #1683): both values move to the active keys, in -- place. Nothing else about the row, and no other role, may do this. IF current_user = 'awcms_crm_lead_rekey' AND NEW.value_masked IS NOT DISTINCT FROM OLD.value_masked AND NEW.value_encrypted IS NOT NULL AND NEW.value_hash IS NOT NULL AND NEW.value_encrypted ~ '^v2:[a-z0-9]{1,8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$' THEN RETURN NEW; END IF; RAISE EXCEPTION 'a contact point value is never edited; revoke it and add another' USING ERRCODE = '23514'; END IF; RETURN NEW; END;`
} as const;

/**
 * The role, its privileges and its policies. Returns the findings:
 *
 *   - the role is not a superuser, does not bypass RLS, create roles or
 *     databases or replicate, has no member and belongs to no role;
 *   - it holds EXACTLY `CRM_LEAD_REKEY_COLUMN_GRANTS` and no table-level
 *     privilege on any table;
 *   - it owns no function or relation (a function it owned would run with its
 *     reads and writes and, being the owner, as itself);
 *   - the only policies that name it are the two reviewed RESTRICTIVE floors,
 *     and every PERMISSIVE policy that reaches it (named, or `TO PUBLIC`) on the
 *     contact-point table is that table's tenant isolation, exactly;
 *   - the guard trigger is enabled, `BEFORE UPDATE OR DELETE FOR EACH ROW`,
 *     unconditional, SECURITY INVOKER, with the reviewed `search_path` and body;
 *   - the dedicated-role session bounds (sql/428 convention) hold.
 */
export async function checkCrmLeadRekeyRole(db: Bun.SQL): Promise<string[]> {
  const findings: string[] = [];
  const role = CRM_LEAD_REKEY_ROLE;
  const roleRows = (await db`
    SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
           r.rolreplication,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
    FROM pg_roles r WHERE r.rolname = ${role}
  `) as Record<string, boolean | number>[];
  const row = roleRows[0];

  if (!row) {
    return [`role ${role} is missing`];
  }

  for (const flag of [
    "rolsuper",
    "rolbypassrls",
    "rolcreaterole",
    "rolcreatedb",
    "rolreplication"
  ]) {
    if (row[flag]) findings.push(`role ${role} has ${flag}`);
  }

  if (Number(row.members) > 0 || Number(row.memberships) > 0) {
    findings.push(
      `role ${role} has role memberships (${row.members} member(s), ${row.memberships} membership(s)); it must be a leaf with no inherited reach`
    );
  }

  // Exact privileges.
  const tableLevel = (await db`
    SELECT table_name, privilege_type
    FROM information_schema.role_table_grants
    WHERE grantee = ${role} AND table_schema = current_schema()
  `) as { table_name: string; privilege_type: string }[];

  // A column-only grant never shows in `role_table_grants` (it lists a table
  // privilege only when it covers the whole table), so ANY row is table-level.
  for (const grant of tableLevel) {
    findings.push(
      `${role} holds ${grant.privilege_type} on ${grant.table_name} at table level; it may hold only the reviewed column privileges`
    );
  }

  const columns = (await db`
    SELECT table_name, column_name, privilege_type
    FROM information_schema.column_privileges
    WHERE grantee = ${role} AND table_schema = current_schema()
  `) as { table_name: string; column_name: string; privilege_type: string }[];
  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(CRM_LEAD_REKEY_COLUMN_GRANTS)) {
    for (const [privilege, list] of Object.entries(grants)) {
      for (const column of list)
        expected.add(`${privilege} ${table}.${column}`);
    }
  }

  const actual = new Set(
    columns.map(
      (held) => `${held.privilege_type} ${held.table_name}.${held.column_name}`
    )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${role} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(`${role} lost the reviewed privilege ${grant}`);
    }
  }

  // It owns nothing: not a function, not a relation.
  const owned = (await db`
    SELECT 'function ' || p.oid::regprocedure::text AS what
    FROM pg_proc p WHERE p.proowner = to_regrole(${role})::oid
    UNION ALL
    SELECT 'relation ' || c.oid::regclass::text
    FROM pg_class c WHERE c.relowner = to_regrole(${role})::oid
  `) as { what: string }[];

  for (const item of owned) {
    findings.push(`${role} owns ${item.what}; it may own nothing`);
  }

  // The policies that name it are exactly the two floors, RESTRICTIVE.
  const named = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polpermissive AS permissive
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${role})::oid = ANY (p.polroles)
  `) as { table_name: string; policy: string; permissive: boolean }[];
  const floors = new Set(
    CRM_LEAD_REKEY_FLOOR_POLICIES.map((pin) => pin.policy)
  );

  for (const policy of named) {
    if (policy.permissive || !floors.has(policy.policy)) {
      findings.push(
        `${policy.table_name} policy ${policy.policy} names ${role} and is ${policy.permissive ? "PERMISSIVE" : "not a reviewed floor"} (the reviewed policies are the two floors and the audit insert bound of sql/954, all RESTRICTIVE)`
      );
    }
  }

  // A PERMISSIVE policy that reaches the role and is wider than tenant
  // isolation would widen it; the floors only narrow.
  const tenantIsolation =
    "(tenant_id = (current_setting('app.current_tenant_id'::text))::uuid)";
  const permissive = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polcmd::text AS command,
           pg_get_expr(p.polqual, p.polrelid) AS expression
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE p.polpermissive
      AND c.relname = ${CRM_LEAD_CONTACT_POINTS_TABLE}
      AND (0::oid = ANY (p.polroles) OR to_regrole(${role})::oid = ANY (p.polroles))
  `) as {
    table_name: string;
    policy: string;
    command: string;
    expression: string | null;
  }[];

  for (const policy of permissive) {
    if (
      policy.policy !== `${policy.table_name}_tenant_isolation` ||
      policy.command !== "*" ||
      normalizePolicyExpression(policy.expression ?? "") !== tenantIsolation
    ) {
      findings.push(
        `${policy.table_name} has a PERMISSIVE policy ${policy.policy} that reaches ${role} and is not the table's tenant isolation exactly; the rekey floors only narrow, so this widens it`
      );
    }
  }

  // The guard trigger.
  const guard = CRM_LEAD_CONTACT_POINTS_GUARD;
  const triggers = (await db`
    SELECT t.tgenabled = 'O' AS enabled,
           (t.tgtype & 31) = 27 AS shape_ok,
           t.tgfoid = to_regproc(${guard.fn}) AS fn_ok,
           t.tgqual IS NULL AS unconditional,
           p.prosecdef AS definer,
           COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
           p.prosrc AS body
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = to_regclass(${guard.table}) AND t.tgname = ${guard.trigger}
      AND NOT t.tgisinternal
  `) as {
    enabled: boolean;
    shape_ok: boolean;
    fn_ok: boolean;
    unconditional: boolean;
    definer: boolean;
    config: string[];
    body: string;
  }[];
  const trigger = triggers[0];

  if (!trigger) {
    findings.push(`trigger ${guard.trigger} on ${guard.table} is missing`);
  } else {
    if (!trigger.enabled) findings.push(`trigger ${guard.trigger} is disabled`);
    if (!trigger.shape_ok) {
      findings.push(
        `trigger ${guard.trigger} is not BEFORE UPDATE OR DELETE FOR EACH ROW`
      );
    }
    if (!trigger.fn_ok || !trigger.unconditional) {
      findings.push(
        `trigger ${guard.trigger} does not call ${guard.fn} unconditionally`
      );
    }
    if (trigger.definer) {
      findings.push(
        `${guard.fn} is SECURITY DEFINER; it keys on current_user and must be SECURITY INVOKER`
      );
    }
    if (
      trigger.config.length !== 1 ||
      trigger.config[0] !== `search_path=${guard.searchPath}`
    ) {
      findings.push(
        `${guard.fn} carries proconfig ${JSON.stringify(trigger.config)}, expected exactly search_path=${guard.searchPath}`
      );
    }
    if (normalizePolicyExpression(trigger.body) !== guard.body) {
      findings.push(
        `${guard.fn} body does not match the reviewed pin of sql/954 (it carries the one value-bounded exception for ${role})`
      );
    }
  }

  // Session bounds (sql/954, the sql/428 convention).
  findings.push(...(await findDedicatedRoleTimeoutFindings(db, role)));

  return findings;
}

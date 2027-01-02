/**
 * `security:readiness` pin of `awcms_payroll_retention` (Issue #959, `sql/1600`,
 * ADR-0175 amendment of 2027-01-02): the NOLOGIN owner of the purge of retired
 * payout accounts. A SECURITY DEFINER function is only as narrow as its owner,
 * so the role is held to exactly what `sql/1600` grants:
 *
 *   - NOLOGIN, NOINHERIT, not a superuser, no BYPASSRLS, REPLICATION, CREATEDB
 *     or CREATEROLE, no members and a member of nothing;
 *   - USAGE on schema `public`, never CREATE;
 *   - the relation and column privileges below, on any schema, and no other;
 *   - it owns one function, the purge, and no relation;
 *   - it is granted EXECUTE on one function, the predicate.
 *
 * The expected grants are written out here on purpose, including the payroll
 * ones the boundary lists too (`PAYROLL_DEFINER_OWNER_GRANTS`): widening the
 * role takes a change in both places.
 */
export const PAYROLL_RETENTION_ROLE = "awcms_payroll_retention";
export const PAYROLL_RETENTION_PURGE =
  "awcms_hr_payroll_purge_retired_payout_accounts(uuid,integer,boolean)";
const PREDICATE = "awcms_hr_payroll_payout_account_purgeable(uuid,uuid)";

const select = (relation: string, columns: string[]): string[] =>
  columns.map((column) => `public.${relation}.${column}:SELECT`);

export const PAYROLL_RETENTION_GRANTS: readonly string[] = [
  "public.awcms_hr_payout_accounts:DELETE",
  ...select("awcms_hr_payout_accounts", [
    "id",
    "tenant_id",
    "employment_id",
    "status",
    "approved_at",
    "retired_at"
  ]),
  ...select("awcms_hr_payroll_run_lines", [
    "tenant_id",
    "run_id",
    "employment_id",
    "removed_at"
  ]),
  ...select("awcms_hr_payroll_runs", [
    "tenant_id",
    "id",
    "approved_at",
    "paid_at",
    "cancelled_at"
  ]),
  ...select("awcms_hr_employments", ["tenant_id", "id", "profile_id"]),
  ...select("awcms_data_lifecycle_legal_holds", [
    "tenant_id",
    "status",
    "descriptor_key"
  ]),
  ...select("awcms_processing_restrictions", [
    "tenant_id",
    "profile_id",
    "status"
  ])
].sort();

export async function pinPayrollRetentionRole(sql: Bun.SQL): Promise<string[]> {
  const role = (await sql`
    SELECT r.oid::int AS oid, r.rolcanlogin, r.rolinherit, r.rolsuper,
           r.rolbypassrls, r.rolreplication, r.rolcreatedb, r.rolcreaterole,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of,
           has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create
    FROM pg_roles r WHERE r.rolname = ${PAYROLL_RETENTION_ROLE}
  `) as {
    oid: number;
    rolcanlogin: boolean;
    rolinherit: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolreplication: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    members: number;
    member_of: number;
    can_create: boolean;
  }[];
  const row = role[0];

  if (!row) return [`${PAYROLL_RETENTION_ROLE} does not exist`];

  const findings: string[] = [];
  const attributes: [boolean, string][] = [
    [row.rolcanlogin, "can LOG IN"],
    [row.rolinherit, "inherits"],
    [row.rolsuper, "is a superuser"],
    [row.rolbypassrls, "bypasses RLS"],
    [row.rolreplication, "has REPLICATION"],
    [row.rolcreatedb, "has CREATEDB"],
    [row.rolcreaterole, "has CREATEROLE"],
    [row.members > 0, "has members"],
    [row.member_of > 0, "is a member of another role"],
    [row.can_create, "can CREATE in schema public"]
  ];

  for (const [held, text] of attributes) {
    if (held) findings.push(`${PAYROLL_RETENTION_ROLE} ${text}`);
  }

  // The ACLs themselves, so that a privilege of any kind, in any schema, shows.
  // The role is a member of nothing, so what PUBLIC holds is the only other way
  // it reaches a table, and other gates own that.
  const grants = (await sql`
    SELECT n.nspname || '.' || c.relname || ':' || x.privilege_type AS held
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) x
    WHERE x.grantee = ${row.oid}
    UNION ALL
    SELECT n.nspname || '.' || c.relname || '.' || a.attname || ':' || x.privilege_type
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(a.attacl) x
    WHERE x.grantee = ${row.oid}
  `) as { held: string }[];
  const held = new Set(grants.map((grant) => grant.held));
  const extra = [...held].filter(
    (grant) => !PAYROLL_RETENTION_GRANTS.includes(grant)
  );
  const missing = PAYROLL_RETENTION_GRANTS.filter((grant) => !held.has(grant));

  if (extra.length > 0) {
    findings.push(
      `${PAYROLL_RETENTION_ROLE} holds more than sql/1600 grants: ${extra.sort().join(", ")}`
    );
  }
  if (missing.length > 0) {
    findings.push(`${PAYROLL_RETENTION_ROLE} is missing ${missing.join(", ")}`);
  }

  const functions = (await sql`
    SELECT p.oid::regprocedure::text AS name,
           p.proowner = ${row.oid} AS owned,
           EXISTS (SELECT 1 FROM aclexplode(p.proacl) x
                    WHERE x.grantee = ${row.oid}) AS granted,
           p.oid = to_regprocedure(${PAYROLL_RETENTION_PURGE}) AS is_purge,
           p.oid = to_regprocedure(${PREDICATE}) AS is_predicate
    FROM pg_proc p
    WHERE p.proowner = ${row.oid}
       OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = ${row.oid})
  `) as {
    name: string;
    owned: boolean;
    granted: boolean;
    is_purge: boolean;
    is_predicate: boolean;
  }[];

  for (const fn of functions) {
    if (fn.owned && !fn.is_purge) {
      findings.push(`${PAYROLL_RETENTION_ROLE} owns ${fn.name}`);
    }
    // The owner's own ACL entry on the purge is not a grant to report.
    if (fn.granted && !fn.is_purge && !fn.is_predicate) {
      findings.push(`${PAYROLL_RETENTION_ROLE} may EXECUTE ${fn.name}`);
    }
  }

  const relations = (await sql`
    SELECT n.nspname || '.' || c.relname AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relowner = ${row.oid}
  `) as { name: string }[];

  for (const relation of relations) {
    findings.push(`${PAYROLL_RETENTION_ROLE} owns ${relation.name}`);
  }

  return findings;
}

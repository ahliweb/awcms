/**
 * `security:readiness` pins for the "end all my sessions in every tenant"
 * function and its owner role (`sql/485`, Issue #1644; the function was
 * re-created by `sql/580`, Issue #1650, which added the inactivity check to
 * its caller lookup and so changed its signature).
 *
 * The function writes into EVERY tenant the caller belongs to, so what it may
 * do is decided by three things this file compares EXACTLY, never by
 * substring: its body (by hash), who may execute it, and what its owner role
 * may touch (column grants in both directions, no table-level privilege). The
 * role's one permissive policy is pinned with the other reviewed policies in
 * `schema-create-and-tenant-policy-readiness.ts`, and its NOLOGIN/memberless
 * state by `checkDefinerOwnerRolesNoLogin`.
 */
import { createHash } from "node:crypto";

export const SESSION_CONTAINMENT_ROLE = "awcms_session_containment";
export const SESSION_CONTAINMENT_FUNCTION =
  "awcms_end_own_sessions_everywhere(text,text,integer,integer)";
/** The bare name: EVERY overload of it is judged, not only the reviewed one. */
export const SESSION_CONTAINMENT_FUNCTION_NAME =
  "awcms_end_own_sessions_everywhere";

/**
 * sha256 of `pg_proc.prosrc` as created by sql/580. A changed body is a new
 * review. The body carries the idle predicate of the caller lookup, so a body
 * with it removed (or loosened) is a different hash and fails this pin.
 */
export const SESSION_CONTAINMENT_BODY_SHA256 =
  "6cdff3dd4ff8921e875cf995afbc3ed2ed48b5efa62866da20cdf9e597ab7bed";

type Privilege = "SELECT" | "INSERT" | "UPDATE";

/** Every column privilege the owner role holds, exactly. Kept in step with sql/485 + sql/580. */
export const SESSION_CONTAINMENT_COLUMN_GRANTS: Record<
  string,
  Partial<Record<Privilege, string[]>>
> = {
  awcms_identities: { SELECT: ["id", "principal_id", "tenant_id"] },
  awcms_sessions: {
    SELECT: [
      "assurance_level",
      "credential_epoch",
      "expires_at",
      "id",
      "identity_id",
      "last_seen_at",
      "revoked_at",
      "tenant_id",
      "token_hash"
    ],
    UPDATE: ["revoked_at"]
  },
  awcms_tenant_users: { SELECT: ["id", "identity_id", "tenant_id"] },
  awcms_principals: { SELECT: ["credential_epoch", "id"] },
  awcms_audit_events: {
    INSERT: [
      "action",
      "actor_tenant_user_id",
      "attributes",
      "correlation_id",
      "message",
      "module_key",
      "resource_id",
      "resource_type",
      "severity",
      "tenant_id"
    ]
  }
};

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function grantKey(table: string, privilege: string, column: string): string {
  return `${table}.${column}:${privilege}`;
}

export async function pinSessionContainment(
  sql: Bun.SQL,
  options?: {
    bodyHash?: string;
    columns?: typeof SESSION_CONTAINMENT_COLUMN_GRANTS;
  }
): Promise<string[]> {
  const findings: string[] = [];
  const role = SESSION_CONTAINMENT_ROLE;
  const expectedHash = options?.bodyHash ?? SESSION_CONTAINMENT_BODY_SHA256;
  const expectedColumns = options?.columns ?? SESSION_CONTAINMENT_COLUMN_GRANTS;

  const roles = (await sql`
    SELECT rolcanlogin, rolsuper, rolbypassrls
    FROM pg_roles WHERE rolname = ${role}
  `) as { rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean }[];

  if (roles.length === 0) return [`role ${role} does not exist`];

  if (roles[0]!.rolcanlogin || roles[0]!.rolsuper || roles[0]!.rolbypassrls) {
    findings.push(`${role} must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS`);
  }

  // sql/580 changed the signature, so sql/485's (text, text) overload had to be
  // dropped: left in place it would be a second entry point with no idle check
  // that awcms_app could still call. ANY other function of this name fails.
  const overloads = (await sql`
    SELECT pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = ${SESSION_CONTAINMENT_FUNCTION_NAME}
      AND n.nspname = current_schema()
      AND p.oid <> COALESCE(to_regprocedure(${SESSION_CONTAINMENT_FUNCTION}), 0::oid)
  `) as { args: string }[];

  for (const overload of overloads) {
    findings.push(
      `unreviewed overload ${SESSION_CONTAINMENT_FUNCTION_NAME}(${overload.args}) exists next to the reviewed ${SESSION_CONTAINMENT_FUNCTION}`
    );
  }

  const fns = (await sql`
    SELECT p.prosecdef AS definer, r.rolname AS owner, p.proconfig AS config,
           p.prosrc AS source,
           COALESCE((
             SELECT array_agg(DISTINCT g.rolname ORDER BY g.rolname)
             FROM aclexplode(p.proacl) a
             JOIN pg_roles g ON g.oid = a.grantee
             WHERE a.privilege_type = 'EXECUTE' AND g.oid <> p.proowner
           ), ARRAY[]::name[]) AS executors,
           EXISTS (
             SELECT 1 FROM aclexplode(p.proacl) a
             WHERE a.privilege_type = 'EXECUTE' AND a.grantee = 0
           ) AS public_execute,
           p.proacl IS NULL AS default_acl
    FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure(${SESSION_CONTAINMENT_FUNCTION})
  `) as {
    definer: boolean;
    owner: string;
    config: string[] | null;
    source: string;
    executors: string[];
    public_execute: boolean;
    default_acl: boolean;
  }[];
  const fn = fns[0];

  if (!fn) {
    findings.push(`function ${SESSION_CONTAINMENT_FUNCTION} does not exist`);
  } else {
    if (!fn.definer) findings.push("function is not SECURITY DEFINER");
    if (fn.owner !== role) {
      findings.push(`function is owned by ${fn.owner}, not ${role}`);
    }
    if (
      JSON.stringify(fn.config ?? []) !==
      JSON.stringify(["search_path=public, pg_temp"])
    ) {
      findings.push(
        `function settings are ${JSON.stringify(fn.config)}, expected exactly search_path=public, pg_temp`
      );
    }
    if (sha256(fn.source) !== expectedHash) {
      findings.push("function body differs from the reviewed sql/580 body");
    }
    if (fn.default_acl || fn.public_execute) {
      findings.push("function is executable by PUBLIC");
    }
    const executors = [...fn.executors].map(String).sort();
    if (JSON.stringify(executors) !== JSON.stringify(["awcms_app"])) {
      findings.push(
        `function is executable by ${JSON.stringify(executors)}, expected exactly ["awcms_app"]`
      );
    }
  }

  const memberships = (await sql`
    SELECT 1 FROM pg_auth_members m
    WHERE m.member = to_regrole(${role})::oid
  `) as unknown[];

  if (memberships.length > 0) {
    findings.push(`${role} is a member of another role`);
  }

  const tableGrants = (await sql`
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
      AND n.nspname = current_schema()
      AND (
        has_table_privilege(${role}, c.oid, 'SELECT')
        OR has_table_privilege(${role}, c.oid, 'INSERT')
        OR has_table_privilege(${role}, c.oid, 'UPDATE')
        OR has_table_privilege(${role}, c.oid, 'DELETE')
      )
  `) as { relname: string }[];

  for (const row of tableGrants) {
    findings.push(`${role} holds a TABLE-level privilege on ${row.relname}`);
  }

  for (const privilege of ["SELECT", "INSERT", "UPDATE"] as const) {
    const heldRows = (await sql`
      SELECT c.relname AS table_name, a.attname AS column_name
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
        AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege(${role}, c.oid, a.attnum, ${privilege})
    `) as { table_name: string; column_name: string }[];

    const actual = new Set(
      heldRows.map((g) => grantKey(g.table_name, privilege, g.column_name))
    );
    const expected = new Set(
      Object.entries(expectedColumns).flatMap(([table, privileges]) =>
        (privileges[privilege] ?? []).map((column) =>
          grantKey(table, privilege, column)
        )
      )
    );

    for (const key of actual) {
      if (!expected.has(key)) findings.push(`${role} over-granted: ${key}`);
    }
    for (const key of expected) {
      if (!actual.has(key)) findings.push(`${role} under-granted: ${key}`);
    }
  }

  return findings;
}

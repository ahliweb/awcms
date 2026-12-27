/**
 * `security:readiness` pins of the erasure of location verdicts (Issue #2402,
 * sql/1160 and sql/306; ADR-0138 and ADR-0142 amendments of 27 December 2026).
 *
 * What is at stake: the application role may delete attendance evidence only for
 * an erasure request approved in the same transaction, and never under a legal
 * hold. That holds only while the two functions, who may execute them and what
 * their owners may read stay exactly as reviewed.
 *
 * Read-only. The behaviour is proved by
 * `tests/integration/hr-location-evidence-erasure.integration.test.ts`.
 */
import type {
  DigestPinnedDefinerFunction,
  PinnedDefinerFunction
} from "../security-readiness";

const SUBJECT_ERASER_ROLE = "awcms_hr_location_subject_eraser";
const EVIDENCE_ERASER_ROLE = "awcms_hr_geo_evidence_eraser";

export const HR_LOCATION_ERASURE_FUNCTIONS: readonly (
  PinnedDefinerFunction | DigestPinnedDefinerFunction
)[] = [
  {
    signature: "awcms_hr_erase_subject_location_evidence(uuid,uuid)",
    owner: SUBJECT_ERASER_ROLE,
    executors: ["awcms_app"],
    returns: "integer",
    volatility: "v",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_count integer; BEGIN IF v_context IS NULL OR p_tenant_id IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'location verdicts are erased only for the transaction tenant' USING ERRCODE = '42501'; END IF; -- `now()` is the start of the transaction: only an approval made in it counts. IF NOT EXISTS ( SELECT 1 FROM awcms_subject_requests r WHERE r.tenant_id = p_tenant_id AND r.subject_tenant_user_id = p_tenant_user_id AND r.request_type = 'erasure' AND r.status = 'completed' AND r.scope = 'full' AND r.decided_by IS NOT NULL AND r.completed_at = now() ) THEN RAISE EXCEPTION 'no erasure request about this account was approved in this transaction' USING ERRCODE = '42501'; END IF; -- The shared form of the tenant's retention lock: creating a hold takes the -- exclusive form, so none can appear until this transaction ends. PERFORM pg_advisory_xact_lock_shared(890417234, hashtext(p_tenant_id::text)); IF EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key = 'hr_workforce.attendance_location_evidence') ) THEN RAISE EXCEPTION 'a legal hold covers the location verdicts' USING ERRCODE = '55000'; END IF; SELECT COALESCE(sum(awcms_hr_erase_location_evidence(p_tenant_id, e.id)), 0)::integer INTO v_count FROM awcms_tenant_users u JOIN awcms_identities i ON i.tenant_id = u.tenant_id AND i.id = u.identity_id JOIN awcms_hr_employments e ON e.tenant_id = i.tenant_id AND e.profile_id = i.profile_id WHERE u.tenant_id = p_tenant_id AND u.id = p_tenant_user_id; RETURN v_count; END;"
  },
  {
    signature: "awcms_hr_erase_location_evidence(uuid,uuid)",
    owner: EVIDENCE_ERASER_ROLE,
    executors: ["awcms_worker", SUBJECT_ERASER_ROLE],
    returns: "integer",
    volatility: "v",
    // sql/306: deletes the verdicts of one employment and returns the count.
    body: {
      sha256: "80da52f42acc8f4256e19c6a81cbce16a7fac3d1c790f5d4c9cc3882c4dbf8d4"
    }
  }
];

/** Every column the owner of the person's function may read. It writes nothing. */
export const HR_LOCATION_SUBJECT_ERASER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT", readonly string[]>>>
> = {
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"]
  },
  awcms_hr_employments: { SELECT: ["id", "profile_id", "tenant_id"] },
  awcms_identities: { SELECT: ["id", "profile_id", "tenant_id"] },
  awcms_subject_requests: {
    SELECT: [
      "completed_at",
      "decided_by",
      "request_type",
      "scope",
      "status",
      "subject_tenant_user_id",
      "tenant_id"
    ]
  },
  awcms_tenant_users: { SELECT: ["id", "identity_id", "tenant_id"] }
};

const EVIDENCE_TABLE = "awcms_hr_attendance_location_evidence";

/** `<privilege> <table>` for a whole table, `<privilege> <table>.<column>` for a column. */
const REVIEWED_PRIVILEGES: Readonly<Record<string, readonly string[]>> = {
  [SUBJECT_ERASER_ROLE]: Object.entries(
    HR_LOCATION_SUBJECT_ERASER_COLUMN_GRANTS
  ).flatMap(([table, grants]) =>
    grants.SELECT.map((column) => `SELECT ${table}.${column}`)
  ),
  [EVIDENCE_ERASER_ROLE]: [
    `DELETE ${EVIDENCE_TABLE}`,
    `SELECT ${EVIDENCE_TABLE}.employment_id`,
    `SELECT ${EVIDENCE_TABLE}.tenant_id`
  ]
};

/**
 * Both owner roles: no login, no superuser, no row security bypass, no member;
 * exactly the reviewed privileges; no policy written for them; and nothing owned
 * besides the reviewed function.
 */
export async function checkHrLocationEraserRoles(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];

  for (const [role, reviewed] of Object.entries(REVIEWED_PRIVILEGES)) {
    const attributes = (await db`
      SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
             r.rolcreatedb, r.rolreplication,
             (SELECT count(*)::int FROM pg_auth_members m
              WHERE m.roleid = r.oid OR m.member = r.oid) AS memberships
      FROM pg_roles r WHERE r.rolname = ${role}
    `) as Record<string, boolean | number>[];

    if (!attributes[0]) {
      findings.push(`role ${role} is missing`);
      continue;
    }

    for (const [name, value] of Object.entries(attributes[0])) {
      if (value) findings.push(`role ${role} has ${name} (${value})`);
    }

    const held = (await db`
      SELECT privilege_type || ' ' || table_name AS privilege
      FROM information_schema.role_table_grants
      WHERE grantee = ${role} AND table_schema = current_schema()
      UNION
      SELECT privilege_type || ' ' || table_name || '.' || column_name
      FROM information_schema.column_privileges
      WHERE grantee = ${role} AND table_schema = current_schema()
    `) as { privilege: string }[];
    const actual = new Set(held.map((row) => row.privilege));

    for (const privilege of actual) {
      if (!reviewed.includes(privilege)) {
        findings.push(
          `${role} holds ${privilege}, which is not a reviewed privilege`
        );
      }
    }

    for (const privilege of reviewed) {
      if (!actual.has(privilege)) {
        findings.push(`${role} lost the reviewed privilege ${privilege}`);
      }
    }

    const signature = HR_LOCATION_ERASURE_FUNCTIONS.find(
      (pin) => pin.owner === role
    )!.signature;
    const unreviewed = (await db`
      SELECT 'owns function ' || p.oid::regprocedure::text AS what
      FROM pg_proc p
      WHERE p.proowner = to_regrole(${role})::oid
        AND p.oid IS DISTINCT FROM to_regprocedure(${signature})::oid
      UNION ALL
      SELECT 'owns relation ' || c.oid::regclass::text
      FROM pg_class c WHERE c.relowner = to_regrole(${role})::oid
      UNION ALL
      SELECT 'is named by policy ' || p.polname || ' of ' || p.polrelid::regclass::text
      FROM pg_policy p WHERE to_regrole(${role})::oid = ANY (p.polroles)
    `) as { what: string }[];

    for (const { what } of unreviewed) {
      findings.push(`${role} ${what}, which is not reviewed`);
    }
  }

  return findings;
}

/**
 * `security:readiness` pins of the lead erasure notice (Issue #2378, sql/1080;
 * ADR-0153 and ADR-0189 addenda of 27 December 2026): the function
 * `awcms_crm_lead_erasure_notice_due`, its owner role
 * `awcms_crm_lead_notice_reader`, that role's column privileges and its two
 * RESTRICTIVE floors. At the end, the same for `awcms_crm_lead_identity_erased`
 * (sql/1081), the answer for the notice after the erasure.
 *
 * What is at stake: the function hands ciphertext of contact values to the
 * background role, and one job of a product holds the key. The floors are what
 * keeps that to people whose data is erased within 7 days.
 *
 * Read-only: nothing here writes a table. The behaviour is proved by
 * `tests/integration/crm-leads-erasure-notice.integration.test.ts`.
 *
 * ## Changed together with the sweep
 *
 * The function and the first floor repeat the condition of
 * `awcms_crm_lead_retention_due` with `now() + 7 days` in place of `now()`,
 * counted in UTC whatever zone the caller sets.
 * `tests/crm-leads-erasure-notice.test.ts` compares the pinned texts, so a new
 * condition of the sweep fails there until it is repeated here.
 */
import { readColumnGrants, readTableGrants } from "./catalog-grants";
import { CANONICAL_TENANT_ISOLATION_EXPRESSIONS } from "./schema-create-and-tenant-policy-readiness";
import type {
  PinnedDefinerFunction,
  PinnedPolicy
} from "../security-readiness";

export const CRM_LEAD_NOTICE_READER_ROLE = "awcms_crm_lead_notice_reader";

export const CRM_LEAD_ERASURE_NOTICE_FUNCTION: PinnedDefinerFunction = {
  signature: "awcms_crm_lead_erasure_notice_due(uuid,integer,timestamptz,uuid)",
  owner: CRM_LEAD_NOTICE_READER_ROLE,
  executors: ["awcms_worker"],
  returns: "set",
  body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); -- UTC wall time: see \"Why the time is UTC\" above. v_ahead constant timestamp := now() AT TIME ZONE INTERVAL '0' + interval '7 days'; v_unconverted integer; v_closed integer; v_text integer; -- Bounds of a branch's own clock, for the index. They never decide: clock + -- period <= x needs clock <= x - period + 3 days (what the end of a month can -- take away), and clock + period >= x needs clock >= x - period. v_from timestamp; v_open_from timestamptz; v_open_to timestamptz; v_closed_from timestamptz; v_closed_to timestamptz; BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not an -- empty answer that reads as \"nobody has to be told\". IF v_context IS NULL OR p_tenant_id IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'lead erasure notices are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; -- Half a cursor would silently start again or skip. IF (p_after_due IS NULL) <> (p_after_lead IS NULL) THEN RAISE EXCEPTION 'the cursor is a due time and a lead id, or neither' USING ERRCODE = '22023'; END IF; IF p_limit IS NULL OR p_limit < 1 THEN p_limit := 1; ELSIF p_limit > 100 THEN p_limit := 100; END IF; -- A legal hold pauses the sweep, so there is nothing to announce. IF EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\\_leads.%') ) THEN RETURN; END IF; SELECT s.retention_unconverted_months, s.retention_closed_months, s.retention_converted_text_days INTO v_unconverted, v_closed, v_text FROM awcms_crm_leads_settings s WHERE s.tenant_id = p_tenant_id; v_unconverted := GREATEST(LEAST(COALESCE(v_unconverted, 12), 12), 1); v_closed := GREATEST(LEAST(COALESCE(v_closed, 6), 6), 1); v_text := GREATEST(LEAST(COALESCE(v_text, 90), 90), 7); v_from := COALESCE(p_after_due AT TIME ZONE INTERVAL '0', '-infinity'); v_open_from := (v_from - make_interval(months => v_unconverted)) AT TIME ZONE INTERVAL '0'; v_open_to := (v_ahead - make_interval(months => v_unconverted) + interval '3 days') AT TIME ZONE INTERVAL '0'; v_closed_from := (v_from - make_interval(months => v_closed)) AT TIME ZONE INTERVAL '0'; v_closed_to := (v_ahead - make_interval(months => v_closed) + interval '3 days') AT TIME ZONE INTERVAL '0'; -- With the sweep in UTC, `due_at` is a \"not before\" time: the sweep takes the -- lead at its first pass after it at which its own condition is true. Each WHERE -- below is the sweep's own, with every comparison turned round, and the -- BETWEEN of the index bounds beside it. RETURN QUERY WITH due AS ( SELECT l.id, 'anonymize'::text AS what, (l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => CASE WHEN l.stage_category IN ('lost', 'disqualified') THEN v_closed ELSE v_unconverted END)) AS at FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.status = 'open' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND ( ( l.stage_category IN ('new', 'working', 'qualified') AND l.stage_entered_at BETWEEN v_open_from AND v_open_to AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_unconverted) <= v_ahead ) OR ( l.stage_category IN ('lost', 'disqualified') AND l.stage_entered_at BETWEEN v_closed_from AND v_closed_to AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_closed) <= v_ahead ) ) UNION ALL SELECT l.id, 'anonymize_merged'::text, GREATEST( l.updated_at AT TIME ZONE INTERVAL '0' + interval '30 days', l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => CASE WHEN l.stage_category IN ('lost', 'disqualified') THEN v_closed ELSE v_unconverted END)) FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.status = 'merged' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND l.updated_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead AND ( ( l.stage_category IN ('new', 'working', 'qualified') AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_unconverted) <= v_ahead ) OR ( l.stage_category IN ('lost', 'disqualified') AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_closed) <= v_ahead ) ) UNION ALL SELECT l.id, 'erase_identity'::text, GREATEST( l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text), w.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days', l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days', l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => w.retention_converted_identity_months)) FROM awcms_crm_leads l JOIN awcms_crm_leads_settings w ON w.tenant_id = l.tenant_id WHERE l.tenant_id = p_tenant_id AND l.status = 'open' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND l.stage_category = 'converted' AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text) <= v_ahead AND EXISTS ( SELECT 1 FROM awcms_crm_leads_settings s WHERE s.tenant_id = l.tenant_id AND s.retention_converted_identity_months BETWEEN 1 AND 120 AND s.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead AND l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead AND l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => s.retention_converted_identity_months) <= v_ahead ) AND l.display_name IS NOT NULL UNION ALL SELECT l.id, 'erase_identity'::text, GREATEST( l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text), w.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days', l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days', l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => w.retention_converted_identity_months)) FROM awcms_crm_leads l JOIN awcms_crm_leads_settings w ON w.tenant_id = l.tenant_id WHERE l.tenant_id = p_tenant_id AND l.status = 'open' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND l.stage_category = 'converted' AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text) <= v_ahead AND EXISTS ( SELECT 1 FROM awcms_crm_leads_settings s WHERE s.tenant_id = l.tenant_id AND s.retention_converted_identity_months BETWEEN 1 AND 120 AND s.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead AND l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead AND l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => s.retention_converted_identity_months) <= v_ahead ) AND l.display_name IS NULL AND EXISTS ( SELECT 1 FROM awcms_crm_lead_contact_points c WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id AND c.erased_at IS NULL ) ), page AS ( -- A keyset cursor, because an answered lead stays in the window for days and -- would otherwise fill every page. SELECT d.id, d.what, d.at AT TIME ZONE INTERVAL '0' AS at FROM due d WHERE p_after_due IS NULL OR (d.at AT TIME ZONE INTERVAL '0', d.id) > (p_after_due, p_after_lead) ORDER BY d.at, d.id LIMIT p_limit ) SELECT p.id, p.what, p.at, phone.id, phone.value, COALESCE(phone.live, 0) FROM page p LEFT JOIN LATERAL ( -- The newest live phone. The count is taken before the LIMIT. SELECT c.id, c.value_encrypted AS value, (count(*) OVER ())::integer AS live FROM awcms_crm_lead_contact_points c WHERE c.tenant_id = p_tenant_id AND c.lead_id = p.id AND c.kind = 'phone' AND c.revoked_at IS NULL AND c.erased_at IS NULL ORDER BY c.created_at DESC, c.id DESC LIMIT 1 ) phone ON true ORDER BY p.at, p.id; END;"
};

export const CRM_LEAD_NOTICE_READER_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_notice_reader_floor",
    role: CRM_LEAD_NOTICE_READER_ROLE,
    command: "r",
    expression:
      "((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND ((((status = 'open'::text) OR ((status = 'merged'::text) AND (((updated_at AT TIME ZONE '00:00:00'::interval) + '30 days'::interval) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval)))) AND (((stage_category = ANY (ARRAY['new'::text, 'working'::text, 'qualified'::text])) AND (((stage_entered_at AT TIME ZONE '00:00:00'::interval) + make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)), 12), 12), 1))) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval))) OR ((stage_category = ANY (ARRAY['lost'::text, 'disqualified'::text])) AND (((stage_entered_at AT TIME ZONE '00:00:00'::interval) + make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)), 6), 6), 1))) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval))))) OR ((status = 'open'::text) AND (stage_category = 'converted'::text) AND (((stage_entered_at AT TIME ZONE '00:00:00'::interval) + make_interval(days => GREATEST(LEAST(COALESCE(( SELECT s.retention_converted_text_days FROM awcms_crm_leads_settings s WHERE (s.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)), 90), 90), 7))) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval)) AND (((( SELECT s.retention_converted_identity_changed_at FROM awcms_crm_leads_settings s WHERE (s.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) AT TIME ZONE '00:00:00'::interval) + '30 days'::interval) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval)) AND (((relationship_end_recorded_at AT TIME ZONE '00:00:00'::interval) + '30 days'::interval) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval)) AND (((relationship_ended_at AT TIME ZONE '00:00:00'::interval) + make_interval(months => ( SELECT s.retention_converted_identity_months FROM awcms_crm_leads_settings s WHERE ((s.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND ((s.retention_converted_identity_months >= 1) AND (s.retention_converted_identity_months <= 120)))))) <= ((now() AT TIME ZONE '00:00:00'::interval) + '7 days'::interval)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))"
  },
  {
    table: "awcms_crm_lead_contact_points",
    policy: "awcms_crm_lead_contact_points_notice_reader_floor",
    role: CRM_LEAD_NOTICE_READER_ROLE,
    command: "r",
    expression:
      "((erased_at IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_contact_points.tenant_id) AND (l.id = awcms_crm_lead_contact_points.lead_id)))))"
  }
];

/** EVERY privilege the role holds, as columns, and all of them are reads. */
export const CRM_LEAD_NOTICE_READER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT", readonly string[]>>>
> = {
  awcms_crm_lead_contact_points: {
    SELECT: [
      "created_at",
      "erased_at",
      "id",
      "kind",
      "lead_id",
      "revoked_at",
      "tenant_id",
      "value_encrypted"
    ]
  },
  // sql/1321 (Issue #2463): which leads were merged into which.
  awcms_crm_lead_merges: {
    SELECT: ["absorbed_lead_id", "reverted_at", "survivor_lead_id", "tenant_id"]
  },
  awcms_crm_leads: {
    SELECT: [
      "display_name",
      "id",
      "merged_into_lead_id",
      "relationship_end_recorded_at",
      "relationship_ended_at",
      "stage_category",
      "stage_entered_at",
      "status",
      "tenant_id",
      "updated_at"
    ]
  },
  awcms_crm_leads_settings: {
    SELECT: [
      "retention_closed_months",
      "retention_converted_identity_changed_at",
      "retention_converted_identity_months",
      "retention_converted_text_days",
      "retention_unconverted_months",
      "tenant_id"
    ]
  },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"]
  },
  // sql/1311 (Issue #2463): who is linked and who is restricted.
  awcms_processing_restrictions: {
    SELECT: ["profile_id", "status", "tenant_id"]
  },
  awcms_profile_entity_links: {
    SELECT: [
      "entity_id",
      "entity_type",
      "module_key",
      "profile_id",
      "tenant_id"
    ]
  }
};

/**
 * An owner role and what reaches it. Returns the findings:
 *
 *   - it cannot log in, is no superuser, does not bypass RLS, creates no role or
 *     database, has no member and belongs to no role;
 *   - it holds EXACTLY its reviewed column grants and nothing on a whole table;
 *   - it owns the reviewed functions, nothing else, and no relation;
 *   - the policies that name it, and those for everybody on a table it reads, are
 *     EXACTLY its reviewed floors and the tenant isolation of each table. One
 *     more PERMISSIVE policy would widen it. One more RESTRICTIVE policy, or no
 *     isolation, would hide rows, and that is no safe side: the function of
 *     sql/1081 says "erased" when it sees no contact point;
 *   - row security is forced on those tables.
 */
export async function checkDefinerOwner(
  db: Bun.SQL,
  reader: {
    role: string;
    grants: Readonly<
      Record<string, Readonly<Record<string, readonly string[]>>>
    >;
    floors: readonly PinnedPolicy[];
    signatures: readonly string[];
    /** Tables in `grants` that hold no tenant's rows, so they have no isolation to check. */
    globalTables?: readonly string[];
  }
): Promise<string[]> {
  const { role } = reader;
  const findings: string[] = [];
  const attributes = (await db`
    SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
           r.rolcreatedb, r.rolreplication,
           (SELECT count(*)::int FROM pg_auth_members m
            WHERE m.roleid = r.oid OR m.member = r.oid) AS memberships
    FROM pg_roles r WHERE r.rolname = ${role}
  `) as Record<string, boolean | number>[];

  if (!attributes[0]) return [`role ${role} is missing`];

  for (const [name, value] of Object.entries(attributes[0])) {
    if (value) findings.push(`role ${role} has ${name} (${value})`);
  }

  const wholeTable = await readTableGrants(db, role);

  for (const grant of wholeTable) {
    findings.push(
      `${role} holds ${grant.privilege_type} on the whole table ${grant.table_name}`
    );
  }

  const columns = await readColumnGrants(db, role);
  const actual = new Set(
    columns.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );
  const expected = new Set(
    Object.entries(reader.grants).flatMap(([table, grants]) =>
      Object.entries(grants).flatMap(([privilege, columns]) =>
        columns.map((column) => `${privilege} ${table}.${column}`)
      )
    )
  );

  for (const held of actual) {
    if (!expected.has(held)) {
      findings.push(`${role} holds ${held}, which is not a reviewed privilege`);
    }
  }

  for (const held of expected) {
    if (!actual.has(held)) {
      findings.push(`${role} lost the reviewed privilege ${held}`);
    }
  }

  const owned = (await db`
    SELECT 'function ' || p.oid::regprocedure::text AS what
    FROM pg_proc p
    WHERE p.proowner = to_regrole(${role})::oid
      AND p.oid <> ALL (ARRAY(
        SELECT to_regprocedure(s)::oid
        FROM unnest(${db.array([...reader.signatures], "text")}) AS s
        WHERE to_regprocedure(s) IS NOT NULL
      ))
    UNION ALL
    SELECT 'relation ' || c.oid::regclass::text
    FROM pg_class c WHERE c.relowner = to_regrole(${role})::oid
  `) as { what: string }[];

  for (const { what } of owned) {
    findings.push(`${role} owns ${what}, which is not reviewed`);
  }

  const tables = Object.keys(reader.grants).filter(
    (table) => !reader.globalTables?.includes(table)
  );
  const policies = (await db`
    SELECT c.relname AS table_name, p.polname AS policy,
           p.polpermissive AS permissive, p.polcmd::text AS command,
           pg_get_expr(p.polqual, p.polrelid) AS expression,
           to_regrole(${role})::oid = ANY (p.polroles) AS named
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${role})::oid = ANY (p.polroles)
       OR (0::oid = ANY (p.polroles)
           AND c.relname = ANY (${db.array(tables, "text")}))
  `) as {
    table_name: string;
    policy: string;
    permissive: boolean;
    command: string;
    expression: string | null;
    named: boolean;
  }[];
  const floors = new Set(
    reader.floors.map((pin) => `${pin.table}.${pin.policy}`)
  );
  const isolated = new Set<string>();

  for (const row of policies) {
    const isolation =
      row.permissive &&
      !row.named &&
      row.policy === `${row.table_name}_tenant_isolation` &&
      row.command === "*" &&
      CANONICAL_TENANT_ISOLATION_EXPRESSIONS.includes(
        row.expression?.replace(/\s+/g, " ").trim() ?? ""
      );

    if (isolation) {
      isolated.add(row.table_name);
    } else if (
      row.permissive ||
      !floors.has(`${row.table_name}.${row.policy}`)
    ) {
      findings.push(
        `${row.table_name} policy ${row.policy} reaches ${role} and is neither a reviewed floor nor the table's tenant isolation exactly`
      );
    }
  }

  for (const table of tables) {
    if (!isolated.has(table)) {
      findings.push(
        `${table} has no tenant isolation policy that reaches ${role}, so the role sees no row of it`
      );
    }
  }

  const unforced = (await db`
    SELECT c.relname AS table_name FROM pg_class c
    WHERE c.relname = ANY (${db.array(tables, "text")})
      AND c.relnamespace = to_regnamespace(current_schema())
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
  `) as { table_name: string }[];

  for (const { table_name } of unforced) {
    findings.push(`row security is not forced on ${table_name}`);
  }

  return findings;
}

export const checkCrmLeadNoticeReader = (db: Bun.SQL): Promise<string[]> =>
  checkDefinerOwner(db, {
    role: CRM_LEAD_NOTICE_READER_ROLE,
    grants: CRM_LEAD_NOTICE_READER_COLUMN_GRANTS,
    floors: CRM_LEAD_NOTICE_READER_FLOOR_POLICIES,
    signatures: [CRM_LEAD_ERASURE_NOTICE_FUNCTION.signature]
  });

/**
 * sql/1081: whether the sweep erased the identity of ONE former customer, yes or
 * no, for the notice after the erasure, and no while a name or a contact is there
 * again. The floors show its owner role only nameless leads where the erasure
 * happened, and that an unerased contact point of theirs exists.
 */
export const CRM_LEAD_IDENTITY_ERASED_READER_ROLE =
  "awcms_crm_lead_identity_erased_reader";

export const CRM_LEAD_IDENTITY_ERASED_FUNCTION: PinnedDefinerFunction = {
  signature: "awcms_crm_lead_identity_erased(uuid,uuid)",
  owner: CRM_LEAD_IDENTITY_ERASED_READER_ROLE,
  executors: ["awcms_worker"],
  returns: "boolean",
  body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not a \"no\" -- that reads as \"nothing was erased\". IF v_context IS NULL OR p_tenant_id IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'an erased identity is read only for the transaction tenant' USING ERRCODE = '42501'; END IF; RETURN EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.id = p_lead_id AND l.identity_erased_at IS NOT NULL AND l.display_name IS NULL AND NOT EXISTS ( SELECT 1 FROM awcms_crm_lead_contact_points c WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id AND c.erased_at IS NULL ) ); END;"
};

export const CRM_LEAD_IDENTITY_ERASED_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_crm_leads",
      policy: "awcms_crm_leads_identity_erased_reader_floor",
      role: CRM_LEAD_IDENTITY_ERASED_READER_ROLE,
      command: "r",
      expression:
        "((identity_erased_at IS NOT NULL) AND (display_name IS NULL))"
    },
    {
      table: "awcms_crm_lead_contact_points",
      policy: "awcms_crm_lead_contact_points_identity_erased_reader_floor",
      role: CRM_LEAD_IDENTITY_ERASED_READER_ROLE,
      command: "r",
      expression:
        "((erased_at IS NULL) AND (EXISTS ( SELECT 1\n   FROM awcms_crm_leads l\n  WHERE ((l.tenant_id = awcms_crm_lead_contact_points.tenant_id) AND (l.id = awcms_crm_lead_contact_points.lead_id)))))"
    }
  ];

/**
 * EVERY privilege that role holds: reads only. `display_name` is only tested for
 * NULL, and the floor hides every lead that has one. No value of a contact point.
 */
export const CRM_LEAD_IDENTITY_ERASED_READER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT", readonly string[]>>>
> = {
  awcms_crm_leads: {
    SELECT: ["display_name", "id", "identity_erased_at", "tenant_id"]
  },
  awcms_crm_lead_contact_points: {
    SELECT: ["erased_at", "lead_id", "tenant_id"]
  }
};

export const checkCrmLeadIdentityErasedReader = (
  db: Bun.SQL
): Promise<string[]> =>
  checkDefinerOwner(db, {
    role: CRM_LEAD_IDENTITY_ERASED_READER_ROLE,
    grants: CRM_LEAD_IDENTITY_ERASED_READER_COLUMN_GRANTS,
    floors: CRM_LEAD_IDENTITY_ERASED_FLOOR_POLICIES,
    signatures: [CRM_LEAD_IDENTITY_ERASED_FUNCTION.signature]
  });

/** The names of UTC. "UTC+12" is not one: it is twelve hours behind. */
const UTC_NAMES = /^(Etc\/)?(UTC|UCT|GMT|Zulu|Universal|Greenwich)$/i;

/**
 * The default time zone of the database and of the background role, when it is
 * not UTC. The retention sweep adds months in the zone of its session, and the
 * notice always in UTC: elsewhere the sweep can take a lead up to three days
 * before the date the person was told.
 *
 * The most specific setting wins, as in PostgreSQL: role in this database, role,
 * database, server. A login of another name that belongs to the role keeps its
 * own setting and is not looked at.
 */
export async function findNonUtcDefaults(db: Bun.SQL): Promise<string[]> {
  const rows = (await db`
    WITH stored AS (
      SELECT s.setdatabase, s.setrole, substr(c.entry, 10) AS zone
      FROM pg_db_role_setting s, unnest(s.setconfig) AS c (entry)
      WHERE lower(c.entry) LIKE 'timezone=%'
        AND s.setdatabase IN (
          0, (SELECT d.oid FROM pg_database d WHERE d.datname = current_database()))
        AND s.setrole IN (0, to_regrole('awcms_worker')::oid)
    ), base AS (
      SELECT coalesce(
        (SELECT zone FROM stored WHERE setrole = 0
         ORDER BY setdatabase DESC LIMIT 1),
        (SELECT reset_val FROM pg_settings WHERE name = 'TimeZone')) AS zone
    )
    SELECT (SELECT zone FROM base) AS database_zone,
           coalesce(
             (SELECT zone FROM stored WHERE setrole <> 0
              ORDER BY setdatabase DESC LIMIT 1),
             (SELECT zone FROM base)) AS worker_zone
  `) as { database_zone: string; worker_zone: string }[];
  const { database_zone, worker_zone } = rows[0]!;

  return [
    ["the database", database_zone],
    ["the role awcms_worker", worker_zone]
  ]
    .filter(([, zone]) => !UTC_NAMES.test(zone!))
    .map(([what, zone]) => `the default TimeZone of ${what} is ${zone}`);
}

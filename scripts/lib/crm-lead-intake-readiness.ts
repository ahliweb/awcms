/**
 * The readiness pins of the website-form intake writer (sql/720, Issue #1674,
 * owner decision of 9 December 2026: option A). Data and probes only; the check
 * that runs them lives in `security-readiness.ts` (it owns the pin helpers).
 *
 * Why this exists: the event dispatcher runs as `awcms_worker`, which holds no
 * privilege on any lead table. The ONE way it makes a lead is the SECURITY
 * DEFINER function below, owned by the NOLOGIN, memberless role
 * `awcms_crm_lead_intaker` whose privileges are column-scoped INSERTs bounded
 * by RESTRICTIVE floors. A reviewer who widens any of it must change a pin here,
 * and the behavioural probe proves the FLOORS and the FUNCTION, not their text.
 */

import { skipProbe } from "./readiness-probe-skips";

export const CRM_LEAD_INTAKER_ROLE = "awcms_crm_lead_intaker";

/** Column privileges of the owner role, exactly (a privilege not here is a finding; one missing is a finding). */
export const CRM_LEAD_INTAKER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT" | "INSERT", readonly string[]>>>
> = {
  awcms_crm_lead_intake_rules: {
    SELECT: [
      "enabled",
      "enabled_at",
      "kinds",
      "legal_basis",
      "pipeline_id",
      "source_kind",
      "source_ref",
      "tenant_id"
    ],
    INSERT: []
  },
  awcms_crm_pipelines: {
    SELECT: ["current_revision_number", "id", "status", "tenant_id"],
    INSERT: []
  },
  awcms_crm_pipeline_revisions: {
    SELECT: [
      "id",
      "initial_stage_key",
      "pipeline_id",
      "revision_number",
      "tenant_id"
    ],
    INSERT: []
  },
  awcms_crm_pipeline_stages: {
    SELECT: ["category", "revision_id", "stage_key", "tenant_id"],
    INSERT: []
  },
  awcms_crm_leads_settings: { SELECT: ["enabled", "tenant_id"], INSERT: [] },
  awcms_engagement_submissions: {
    SELECT: [
      "id",
      "kind",
      "landing_path",
      "occurred_at",
      "received_at",
      "referrer_host",
      "source_id",
      "status",
      "tenant_id",
      "utm_campaign",
      "utm_medium",
      "utm_source"
    ],
    INSERT: []
  },
  awcms_crm_leads: {
    SELECT: [
      "created_by",
      "display_name",
      "external_customer_ref",
      "id",
      "merged_into_lead_id",
      "owner_tenant_user_id",
      "pipeline_id",
      "status",
      "tenant_id",
      "updated_by"
    ],
    INSERT: [
      "id",
      "pipeline_id",
      "revision_id",
      "stage_category",
      "stage_key",
      "tenant_id"
    ]
  },
  awcms_crm_lead_source_touches: {
    SELECT: [
      "campaign_ref",
      "channel_account_id",
      "external_event_id",
      "id",
      "lead_id",
      "legal_basis",
      "recorded_by",
      "source_kind",
      "tenant_id",
      "touch_number"
    ],
    INSERT: [
      "channel_account_id",
      "external_event_id",
      "landing_path",
      "lead_id",
      "legal_basis",
      "occurred_at",
      "referrer_host",
      "source_kind",
      "tenant_id",
      "touch_number",
      "utm_campaign",
      "utm_medium",
      "utm_source"
    ]
  },
  awcms_crm_lead_transitions: {
    SELECT: [
      "actor_tenant_user_id",
      "corrects_transition_id",
      "from_category",
      "from_stage_key",
      "idempotency_key",
      "kind",
      "lead_id",
      "reason",
      "sequence",
      "tenant_id"
    ],
    INSERT: [
      "kind",
      "lead_id",
      "occurred_at",
      "pipeline_id",
      "revision_id",
      "sequence",
      "tenant_id",
      "to_category",
      "to_stage_key"
    ]
  }
};

export const CRM_LEAD_INTAKE_FUNCTION = {
  signature: "awcms_crm_lead_website_intake(uuid,uuid,uuid,text)",
  owner: CRM_LEAD_INTAKER_ROLE,
  volatility: "v" as const,
  returns: "set" as const,
  body: "DECLARE v_pipeline_id uuid; v_basis text; v_status text; v_revision_id uuid; v_stage_key text; v_stage_category text; v_lead_id uuid; v_touch_id uuid; v_received_at timestamptz; v_occurred_at timestamptz; v_enabled_at timestamptz; v_utm_source text; v_utm_medium text; v_utm_campaign text; v_landing_path text; v_referrer_host text; BEGIN IF p_tenant_id IS NULL OR p_source_id IS NULL OR p_submission_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_crm_lead_website_intake: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_kind IS NULL OR p_kind NOT IN ('lead', 'contact') THEN RETURN QUERY SELECT 'kind_not_ruled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT s.received_at, s.occurred_at, s.utm_source, s.utm_medium, s.utm_campaign, s.landing_path, s.referrer_host INTO v_received_at, v_occurred_at, v_utm_source, v_utm_medium, v_utm_campaign, v_landing_path, v_referrer_host FROM awcms_engagement_submissions s WHERE s.tenant_id = p_tenant_id AND s.id = p_submission_id AND s.source_id = p_source_id AND s.kind = p_kind AND s.status = 'received'; IF NOT FOUND THEN RETURN QUERY SELECT 'submission_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; IF NOT COALESCE((SELECT st.enabled FROM awcms_crm_leads_settings st WHERE st.tenant_id = p_tenant_id), false) THEN RETURN QUERY SELECT 'tenant_disabled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT r.pipeline_id, r.legal_basis, r.enabled_at INTO v_pipeline_id, v_basis, v_enabled_at FROM awcms_crm_lead_intake_rules r WHERE r.tenant_id = p_tenant_id AND r.source_kind = 'website_form' AND r.source_ref = p_source_id AND r.enabled AND r.legal_basis <> 'not_stated' AND p_kind = ANY (r.kinds); IF NOT FOUND THEN RETURN QUERY SELECT 'no_rule'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; IF v_enabled_at IS NULL OR v_received_at < v_enabled_at THEN RETURN QUERY SELECT 'before_activation'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; PERFORM pg_advisory_xact_lock(hashtextextended( 'crm_leads:intake:' || p_tenant_id::text || ':website_form:' || p_source_id::text || ':' || p_submission_id::text, 0)); SELECT t.lead_id INTO v_lead_id FROM awcms_crm_lead_source_touches t WHERE t.tenant_id = p_tenant_id AND t.source_kind = 'website_form' AND t.channel_account_id = p_source_id AND t.external_event_id = p_submission_id::text; IF FOUND THEN RETURN QUERY SELECT 'duplicate'::text, v_lead_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT p.status INTO v_status FROM awcms_crm_pipelines p WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id; IF v_status IS DISTINCT FROM 'active' THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT rev.id, rev.initial_stage_key, stg.category INTO v_revision_id, v_stage_key, v_stage_category FROM awcms_crm_pipelines p JOIN awcms_crm_pipeline_revisions rev ON rev.tenant_id = p.tenant_id AND rev.pipeline_id = p.id AND rev.revision_number = p.current_revision_number JOIN awcms_crm_pipeline_stages stg ON stg.tenant_id = rev.tenant_id AND stg.revision_id = rev.id AND stg.stage_key = rev.initial_stage_key WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id; IF v_revision_id IS NULL THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; -- A lead may not be born in a converted stage (a converted lead has a live -- conversion, which this path never writes). IF v_stage_category = 'converted' THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; v_lead_id := gen_random_uuid(); INSERT INTO awcms_crm_leads (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category) VALUES (v_lead_id, p_tenant_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category); INSERT INTO awcms_crm_lead_source_touches (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, utm_source, utm_medium, utm_campaign, landing_path, referrer_host, legal_basis, occurred_at) VALUES (p_tenant_id, v_lead_id, 1, 'website_form', p_source_id, p_submission_id::text, CASE WHEN v_utm_source ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_source END, CASE WHEN v_utm_medium ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_medium END, CASE WHEN v_utm_campaign ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_campaign END, CASE WHEN v_landing_path ~ '^/[^?#%@[:space:]]*$' AND char_length(v_landing_path) <= 200 THEN v_landing_path END, CASE WHEN v_referrer_host ~ '^[a-z0-9.-]{1,253}$' THEN v_referrer_host END, v_basis, v_occurred_at); INSERT INTO awcms_crm_lead_transitions (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id, to_stage_key, to_category, occurred_at) VALUES (p_tenant_id, v_lead_id, 1, 'created', v_pipeline_id, v_revision_id, v_stage_key, v_stage_category, v_occurred_at); SELECT t.id INTO v_touch_id FROM awcms_crm_lead_source_touches t WHERE t.tenant_id = p_tenant_id AND t.lead_id = v_lead_id AND t.touch_number = 1; RETURN QUERY SELECT 'created'::text, v_lead_id, v_touch_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category, v_basis, v_occurred_at; END;"
};

/** sql/721: the deferred consistency guard of a lead, run as its own narrow role whoever commits. */
export const CRM_LEAD_CONSISTENCY_ROLE = "awcms_crm_lead_consistency";

export const CRM_LEAD_CONSISTENCY_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT", readonly string[]>>>
> = {
  awcms_crm_leads: {
    SELECT: ["external_customer_ref", "id", "stage_category", "tenant_id"]
  },
  awcms_crm_lead_conversions: {
    SELECT: ["lead_id", "reversed_at", "tenant_id"]
  }
};

export const CRM_LEAD_CONSISTENCY_FUNCTION = {
  signature: "awcms_crm_leads_conversion_consistency_guard()",
  owner: CRM_LEAD_CONSISTENCY_ROLE,
  volatility: "v" as const,
  returns: "trigger" as const,
  body: "DECLARE target_lead uuid; lead_category text; lead_customer_ref text; has_live_conversion boolean; BEGIN -- The tenant of the row must be the transaction's tenant. Under RLS this role -- sees only the transaction tenant's rows, so a COMMIT whose -- `app.current_tenant_id` names ANOTHER tenant would find nothing and pass a -- violation through (`NOT FOUND` below). An unset or empty setting is refused -- the same way, so the check cannot be skipped by the settings of the committer. IF NEW.tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_crm_leads_conversion_consistency_guard: the row is not of the transaction tenant' USING ERRCODE = '42501'; END IF; IF TG_TABLE_NAME = 'awcms_crm_leads' THEN target_lead := NEW.id; ELSE target_lead := NEW.lead_id; END IF; SELECT stage_category, external_customer_ref INTO lead_category, lead_customer_ref FROM awcms_crm_leads WHERE tenant_id = NEW.tenant_id AND id = target_lead; IF NOT FOUND THEN RETURN NULL; END IF; has_live_conversion := EXISTS ( SELECT 1 FROM awcms_crm_lead_conversions WHERE tenant_id = NEW.tenant_id AND lead_id = target_lead AND reversed_at IS NULL ); IF (lead_category = 'converted') IS DISTINCT FROM has_live_conversion THEN RAISE EXCEPTION 'a lead is in a converted stage if and only if it has a live conversion record' USING ERRCODE = '23514'; END IF; IF lead_customer_ref IS NOT NULL AND NOT has_live_conversion THEN RAISE EXCEPTION 'a lead carries an external customer reference only while it has a live conversion' USING ERRCODE = '23514'; END IF; RETURN NULL; END;"
};

/**
 * sql/720, replaced by sql/1000 (Issue #1943): the database's own stamp of when
 * a rule went on, which also restarts when the basis, kinds or pipeline of an
 * enabled rule change.
 */
export const CRM_LEAD_INTAKE_RULES_ENABLED_AT_TRIGGER = {
  table: "awcms_crm_lead_intake_rules",
  trigger: "awcms_crm_lead_intake_rules_enabled_at",
  fn: "awcms_crm_lead_intake_rules_enabled_at_guard",
  body: "BEGIN IF NEW.enabled THEN IF TG_OP = 'INSERT' OR NOT OLD.enabled THEN NEW.enabled_at := now(); ELSIF NEW.legal_basis IS DISTINCT FROM OLD.legal_basis OR NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id OR (SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[]) FROM unnest(NEW.kinds) AS k) IS DISTINCT FROM (SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[]) FROM unnest(OLD.kinds) AS k) THEN NEW.enabled_at := now(); ELSE NEW.enabled_at := OLD.enabled_at; END IF; ELSE NEW.enabled_at := NULL; END IF; RETURN NEW; END;"
};

/** The six floors, to their canonical expressions. */
export const CRM_LEAD_INTAKER_FLOOR_POLICIES: readonly {
  table: string;
  policy: string;
  role: string;
  command: "r" | "a";
  expression: string;
  withCheck?: string;
}[] = [
  {
    table: "awcms_crm_lead_source_touches",
    policy: "awcms_crm_lead_source_touches_intaker_floor_insert",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((source_kind = 'website_form'::text) AND (touch_number = 1) AND (campaign_ref IS NULL) AND (recorded_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_lead_intake_rules r WHERE ((r.tenant_id = awcms_crm_lead_source_touches.tenant_id) AND (r.source_kind = 'website_form'::text) AND (r.source_ref = awcms_crm_lead_source_touches.channel_account_id) AND r.enabled AND (r.legal_basis = awcms_crm_lead_source_touches.legal_basis) AND (r.legal_basis <> 'not_stated'::text)))))"
  },
  {
    table: "awcms_crm_lead_source_touches",
    policy: "awcms_crm_lead_source_touches_intaker_floor_select",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "r",
    expression: "(source_kind = 'website_form'::text)"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_intaker_floor_insert",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((kind = 'created'::text) AND (sequence = 1) AND (from_stage_key IS NULL) AND (from_category IS NULL) AND (reason IS NULL) AND (actor_tenant_user_id IS NULL) AND (idempotency_key IS NULL) AND (corrects_transition_id IS NULL))"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_intaker_floor_select",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "r",
    expression: "false"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_intaker_floor_insert",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((display_name IS NULL) AND (owner_tenant_user_id IS NULL) AND (status = 'open'::text) AND (merged_into_lead_id IS NULL) AND (external_customer_ref IS NULL) AND (created_by IS NULL) AND (updated_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_lead_intake_rules r WHERE ((r.tenant_id = awcms_crm_leads.tenant_id) AND (r.pipeline_id = awcms_crm_leads.pipeline_id) AND (r.source_kind = 'website_form'::text) AND r.enabled AND (r.legal_basis <> 'not_stated'::text)))))"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_intaker_floor_select",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "r",
    expression: "false"
  }
];

const WORKER_ROLE = "awcms_worker";
const LEAD_WRITE_TABLES = [
  "awcms_crm_leads",
  "awcms_crm_lead_source_touches",
  "awcms_crm_lead_transitions",
  "awcms_crm_lead_intake_rules"
] as const;

/**
 * The catalogue half: the owner role holds exactly the reviewed column
 * privileges and no table-level one, every policy that reaches it is one of the
 * pinned RESTRICTIVE floors, every PERMISSIVE policy that reaches it on those
 * tables is the table's tenant isolation exactly, it is NOLOGIN, memberless and
 * without BYPASSRLS, and `awcms_worker` holds no privilege at all on the rule
 * table and no INSERT or UPDATE on the lead tables (its only way in is EXECUTE).
 */
export async function checkCrmLeadIntakerPrivileges(
  db: Bun.SQL,
  normalize: (expression: string) => string
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await db`
    SELECT rolcanlogin, rolsuper, rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
    FROM pg_roles r WHERE rolname = ${CRM_LEAD_INTAKER_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
    memberships: number;
  }[];

  if (!role[0]) return [`${CRM_LEAD_INTAKER_ROLE} does not exist`];

  if (
    role[0].rolcanlogin ||
    role[0].rolsuper ||
    role[0].rolbypassrls ||
    role[0].members > 0 ||
    role[0].memberships > 0
  ) {
    findings.push(
      `${CRM_LEAD_INTAKER_ROLE} must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS, with no members and no memberships`
    );
  }

  const held = (await db`
    SELECT table_name, column_name, privilege_type
    FROM information_schema.column_privileges
    WHERE grantee = ${CRM_LEAD_INTAKER_ROLE} AND table_schema = current_schema()
  `) as { table_name: string; column_name: string; privilege_type: string }[];
  const tableLevel = (await db`
    SELECT table_name, privilege_type
    FROM information_schema.role_table_grants
    WHERE grantee = ${CRM_LEAD_INTAKER_ROLE} AND table_schema = current_schema()
  `) as { table_name: string; privilege_type: string }[];

  if (tableLevel.length > 0) {
    findings.push(
      `${CRM_LEAD_INTAKER_ROLE} holds table-level privileges (${tableLevel.map((r) => `${r.privilege_type} on ${r.table_name}`).join(", ")}); every privilege must be column-scoped`
    );
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    CRM_LEAD_INTAKER_COLUMN_GRANTS
  )) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns)
        expected.add(`${privilege} ${table}.${column}`);
    }
  }

  const actual = new Set(
    held.map((r) => `${r.privilege_type} ${r.table_name}.${r.column_name}`)
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${CRM_LEAD_INTAKER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${CRM_LEAD_INTAKER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  const reached = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polpermissive AS permissive
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${CRM_LEAD_INTAKER_ROLE})::oid = ANY (p.polroles)
  `) as { table_name: string; policy: string; permissive: boolean }[];
  const pinned = new Set(CRM_LEAD_INTAKER_FLOOR_POLICIES.map((p) => p.policy));

  for (const row of reached) {
    if (row.permissive || !pinned.has(row.policy)) {
      findings.push(
        `${row.table_name} policy ${row.policy} names ${CRM_LEAD_INTAKER_ROLE} and is ${row.permissive ? "PERMISSIVE" : "not a reviewed floor"}`
      );
    }
  }

  const tenantIsolation =
    "(tenant_id = (current_setting('app.current_tenant_id'::text))::uuid)";
  const permissive = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polcmd::text AS command,
           pg_get_expr(p.polqual, p.polrelid) AS expression
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE p.polpermissive
      AND c.relname = ANY (${Object.keys(CRM_LEAD_INTAKER_COLUMN_GRANTS)})
      AND (0::oid = ANY (p.polroles)
           OR to_regrole(${CRM_LEAD_INTAKER_ROLE})::oid = ANY (p.polroles))
  `) as {
    table_name: string;
    policy: string;
    command: string;
    expression: string | null;
  }[];

  for (const row of permissive) {
    if (
      row.policy !== `${row.table_name}_tenant_isolation` ||
      row.command !== "*" ||
      normalize(row.expression ?? "") !== tenantIsolation
    ) {
      findings.push(
        `${row.table_name} has a PERMISSIVE policy ${row.policy} that reaches ${CRM_LEAD_INTAKER_ROLE} and is not the table's tenant isolation exactly; the floors only narrow, so this widens the role`
      );
    }
  }

  const workerWrites = (await db`
    SELECT table_name, privilege_type
    FROM information_schema.role_table_grants
    WHERE grantee = ${WORKER_ROLE} AND table_schema = current_schema()
      AND table_name = ANY (${[...LEAD_WRITE_TABLES]})
      AND (privilege_type <> 'SELECT' OR table_name = 'awcms_crm_lead_intake_rules')
    UNION ALL
    SELECT table_name, privilege_type
    FROM information_schema.column_privileges
    WHERE grantee = ${WORKER_ROLE} AND table_schema = current_schema()
      AND table_name = ANY (${[...LEAD_WRITE_TABLES]})
      AND (privilege_type <> 'SELECT' OR table_name = 'awcms_crm_lead_intake_rules')
  `) as { table_name: string; privilege_type: string }[];

  for (const row of workerWrites) {
    findings.push(
      `${WORKER_ROLE} holds ${row.privilege_type} on ${row.table_name}; its only way to make a lead is EXECUTE on the intake function`
    );
  }

  return findings;
}

type Probe = { ran: boolean; finding?: string };

/**
 * The behavioural half, in ONE transaction that is always rolled back (needs a
 * superuser; otherwise `ran: false`). It proves the FUNCTION and the FLOORS, with
 * positive controls so a function that refuses everything does not pass:
 *
 *   as awcms_worker: no rule -> `no_rule` (no lead); a disabled rule -> `no_rule`;
 *     an enabled rule without a submission -> `submission_not_found`; a withdrawn
 *     submission and one of another source/kind -> `submission_not_found`; the
 *     module switch off -> `tenant_disabled`; an `interaction` -> `kind_not_ruled`;
 *     an enabled rule and a real submission -> `created` (one lead, unowned,
 *     nameless, the rule's pipeline and basis, one first touch, one `created`
 *     transition); the same submission again -> `duplicate` (still one lead); a
 *     tenant argument that is not the transaction tenant RAISES; a direct INSERT
 *     into a lead table, and a read of the rule table, are denied;
 *   as awcms_crm_lead_intaker: it can read no lead, and every INSERT that
 *     steps outside a floor (a name, an owner, a creator, a pipeline no enabled
 *     rule points to, a touch of another kind or legal basis, a `moved`
 *     transition) is refused.
 */
export async function probeCrmLeadWebsiteIntake(db: Bun.SQL): Promise<Probe> {
  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeCrmLeadWebsiteIntake", { ran: false });
  }

  const unexpected: string[] = [];
  const ROLLBACK = new Error("rollback");

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const source = crypto.randomUUID();
      const otherSource = crypto.randomUUID();
      const expect = (ok: boolean, message: string) => {
        if (!ok) unexpected.push(message);
      };

      await tx`SET LOCAL session_replication_role = replica`;

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;
      }

      const profile = (await tx`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenant}, 'person', 'probe staff') RETURNING id
      `) as { id: string }[];
      const identity = (await tx`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenant}, ${profile[0]!.id}, ${`probe-${crypto.randomUUID()}`}, 'x')
        RETURNING id
      `) as { id: string }[];
      const user = (await tx`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
      `) as { id: string }[];
      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
        VALUES (${tenant}, 'probe', 'probe', 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${tenant}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${user[0]!.id})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${tenant}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
      `;
      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${tenant}, ${revision[0]!.id}, 'won', 'Won', 2, 'converted')
      `;
      await tx`
        INSERT INTO awcms_crm_leads_settings (tenant_id, enabled)
        VALUES (${tenant}, true)
      `;

      for (const [id, code] of [
        [source, "probe-a"],
        [otherSource, "probe-b"]
      ] as const) {
        await tx`
          INSERT INTO awcms_engagement_sources
            (id, tenant_id, code, name, consent_copy_version, token_hash, token_prefix)
          VALUES (${id}, ${tenant}, ${code}, ${code}, 'v1', ${`h1:${"b".repeat(64)}`}, ${id.slice(0, 6)})
        `;
      }

      const submission = async (
        sourceId: string,
        kind: "lead" | "contact" | "interaction",
        status: "received" | "withdrawn" = "received",
        receivedDaysAgo = 0
      ): Promise<string> => {
        const id = crypto.randomUUID();

        if (kind === "interaction") {
          await tx`
            INSERT INTO awcms_engagement_submissions
              (id, tenant_id, source_id, event_id, kind, interaction_type, privacy_class,
               occurred_at, origin_host, origin_via, challenge_outcome)
            VALUES (${id}, ${tenant}, ${sourceId}, ${`ev-${id.slice(0, 12)}`}, 'interaction',
                    'cta_click', 'anonymous', now(), 'example.test', 'origin', 'not_required')
          `;
        } else {
          await tx`
            INSERT INTO awcms_engagement_submissions
              (id, tenant_id, source_id, event_id, kind, privacy_class, occurred_at,
               origin_host, origin_via, challenge_outcome, contact_encrypted, email_hash,
               consent_purposes, consent_copy_version, consent_at,
               utm_source, landing_path, referrer_host, received_at)
            VALUES (${id}, ${tenant}, ${sourceId}, ${`ev-${id.slice(0, 12)}`}, ${kind}, 'personal',
                    now(), 'example.test', 'origin', 'not_required', 'enc',
                    ${`h1:${"a".repeat(64)}`}, ARRAY['respond_to_inquiry'], 'v1', now(),
                    'probe-utm', '/probe', 'probe.example.test',
                    now() - make_interval(days => ${receivedDaysAgo}))
          `;
        }

        if (status === "withdrawn") {
          await tx`
            UPDATE awcms_engagement_submissions
            SET status = 'withdrawn', withdrawn_at = now(),
                withdrawal_reason = 'controller_decision',
                contact_encrypted = NULL, email_hash = NULL
            WHERE id = ${id}
          `;
        }

        return id;
      };

      const setRule = async (patch: {
        enabled: boolean;
        kinds?: string[];
        basis?: string;
      }) => {
        await tx`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${tenant}`;
        await tx`
          INSERT INTO awcms_crm_lead_intake_rules
            (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled, enabled_at)
          VALUES (${tenant}, 'website_form', ${source}, ${pipeline[0]!.id},
                  ${`{${(patch.kinds ?? ["lead"]).join(",")}}`}::text[],
                  ${patch.basis ?? "legitimate_interest"}, ${patch.enabled},
                  ${patch.enabled ? "2000-01-01T00:00:00Z" : null}::timestamptz)
        `;
      };

      // The probe runs with RLS in force: leave the replica mode before the roles act.
      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const sub = {
        lead: await submission(source, "lead"),
        contact: await submission(source, "contact"),
        interaction: await submission(source, "interaction"),
        withdrawn: await submission(source, "lead", "withdrawn"),
        otherSource: await submission(otherSource, "lead")
      };

      const call = async (
        submissionId: string,
        sourceId: string,
        kind: string,
        tenantArg: string = tenant
      ) => {
        const rows = (await tx`
          SELECT o_outcome, o_lead_id FROM awcms_crm_lead_website_intake(
            ${tenantArg}::uuid, ${sourceId}::uuid, ${submissionId}::uuid, ${kind}::text)
        `) as { o_outcome: string; o_lead_id: string | null }[];

        return rows[0]!;
      };
      const asRole = async <T>(
        roleName: string,
        fn: () => Promise<T>
      ): Promise<T> => {
        await tx`SELECT set_config('role', ${roleName}, true)`;

        try {
          return await fn();
        } finally {
          await tx`RESET ROLE`;
        }
      };
      const denied = async (
        label: string,
        role: string,
        fn: (sp: Bun.SQL) => Promise<unknown>
      ) => {
        let refused = false;

        try {
          await asRole(role, () =>
            tx.savepoint(async (sp) => {
              await fn(sp);
            })
          );
        } catch {
          refused = true;
        }

        expect(refused, `${label} was NOT refused`);
      };
      const leadCount = async () =>
        (
          (await tx`SELECT count(*)::int AS n FROM awcms_crm_leads WHERE tenant_id = ${tenant}`) as {
            n: number;
          }[]
        )[0]!.n;

      // The function, as the worker.
      const asWorker = (
        submissionId: string,
        sourceId: string,
        kind: string,
        tenantArg?: string
      ) =>
        asRole(WORKER_ROLE, () =>
          call(submissionId, sourceId, kind, tenantArg)
        );

      expect(
        (await asWorker(sub.lead, source, "lead")).o_outcome === "no_rule",
        "no rule did not answer no_rule"
      );
      await setRule({ enabled: false });
      expect(
        (await asWorker(sub.lead, source, "lead")).o_outcome === "no_rule",
        "a disabled rule did not answer no_rule"
      );
      await setRule({ enabled: true });
      expect(
        (await asWorker(sub.interaction, source, "interaction")).o_outcome ===
          "kind_not_ruled",
        "an interaction did not answer kind_not_ruled"
      );
      expect(
        (await asWorker(sub.contact, source, "contact")).o_outcome ===
          "no_rule",
        "a kind the rule does not name did not answer no_rule"
      );
      const stamped = (await tx`
        SELECT enabled_at > '2001-01-01'::timestamptz AS stamped
        FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${tenant}
      `) as { stamped: boolean }[];

      expect(
        stamped[0]?.stamped === true,
        "a client-sent enabled_at was not overwritten by the database stamp"
      );

      const old = await submission(source, "lead", "received", 1);

      expect(
        (await asWorker(old, source, "lead")).o_outcome === "before_activation",
        "a submission received before the rule was enabled did not answer before_activation"
      );

      expect(
        (await asWorker(crypto.randomUUID(), source, "lead")).o_outcome ===
          "submission_not_found",
        "an unknown submission did not answer submission_not_found"
      );
      expect(
        (await asWorker(sub.withdrawn, source, "lead")).o_outcome ===
          "submission_not_found",
        "a withdrawn submission did not answer submission_not_found"
      );
      expect(
        (await asWorker(sub.otherSource, source, "lead")).o_outcome ===
          "submission_not_found",
        "a submission of another source did not answer submission_not_found"
      );
      expect(
        (await asWorker(sub.lead, source, "contact")).o_outcome ===
          "submission_not_found",
        "a submission of another kind did not answer submission_not_found"
      );
      expect((await leadCount()) === 0, "a refused call left a lead behind");

      await tx`UPDATE awcms_crm_leads_settings SET enabled = false WHERE tenant_id = ${tenant}`;
      expect(
        (await asWorker(sub.lead, source, "lead")).o_outcome ===
          "tenant_disabled",
        "the module switch off did not answer tenant_disabled"
      );
      await tx`UPDATE awcms_crm_leads_settings SET enabled = true WHERE tenant_id = ${tenant}`;

      const created = await asWorker(sub.lead, source, "lead");

      expect(
        created.o_outcome === "created" && created.o_lead_id !== null,
        "an enabled rule and a real submission did not answer created"
      );

      const lead = (await tx`
        SELECT l.pipeline_id, l.display_name, l.owner_tenant_user_id, l.created_by, l.status,
               (SELECT count(*)::int FROM awcms_crm_lead_source_touches t WHERE t.lead_id = l.id
                  AND t.source_kind = 'website_form' AND t.touch_number = 1
                  AND t.channel_account_id = ${source} AND t.external_event_id = ${sub.lead}
                  AND t.legal_basis = 'legitimate_interest' AND t.utm_source = 'probe-utm'
                  AND t.landing_path = '/probe' AND t.referrer_host = 'probe.example.test') AS touches,
               (SELECT count(*)::int FROM awcms_crm_lead_transitions r WHERE r.lead_id = l.id
                  AND r.kind = 'created' AND r.sequence = 1) AS transitions
        FROM awcms_crm_leads l WHERE l.id = ${created.o_lead_id}
      `) as {
        pipeline_id: string;
        display_name: string | null;
        owner_tenant_user_id: string | null;
        created_by: string | null;
        status: string;
        touches: number;
        transitions: number;
      }[];

      expect(
        lead[0]?.pipeline_id === pipeline[0]!.id &&
          lead[0]!.display_name === null &&
          lead[0]!.owner_tenant_user_id === null &&
          lead[0]!.created_by === null &&
          lead[0]!.status === "open" &&
          lead[0]!.touches === 1 &&
          lead[0]!.transitions === 1,
        "the created lead is not the nameless, unowned lead of the rule's pipeline with one first touch and one created transition"
      );

      const again = await asWorker(sub.lead, source, "lead");

      expect(
        again.o_outcome === "duplicate" &&
          again.o_lead_id === created.o_lead_id &&
          (await leadCount()) === 1,
        "the same submission did not answer duplicate"
      );

      let raised = false;

      try {
        await asRole(WORKER_ROLE, () =>
          tx.savepoint(async () => {
            await call(sub.lead, source, "lead", other);
          })
        );
      } catch {
        raised = true;
      }

      expect(
        raised,
        "a tenant argument other than the transaction tenant did not raise"
      );

      await denied(
        "a direct INSERT of a lead as the worker",
        WORKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
           VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new')`
      );
      await denied(
        "a read of the rule table as the worker",
        WORKER_ROLE,
        (sp) => sp`SELECT 1 FROM awcms_crm_lead_intake_rules LIMIT 1`
      );

      // The owner role and its floors.
      const visible = await asRole(
        CRM_LEAD_INTAKER_ROLE,
        async () =>
          (
            (await tx`SELECT count(*)::int AS n FROM awcms_crm_leads`) as {
              n: number;
            }[]
          )[0]!.n
      );

      expect(visible === 0, "the owner role can read a lead");

      const lead2 = (cols: string) => cols;
      void lead2;
      const insertLead =
        (
          extra: "name" | "owner" | "creator" | "none",
          pipelineId = pipeline[0]!.id
        ) =>
        (sp: Bun.SQL) =>
          extra === "name"
            ? sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
                 VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new', 'x')`
            : extra === "owner"
              ? sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, owner_tenant_user_id)
                   VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new', ${user[0]!.id})`
              : extra === "creator"
                ? sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, created_by)
                     VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new', ${user[0]!.id})`
                : sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
                     VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new')`;

      await denied(
        "a lead with a name",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("name")
      );
      await denied(
        "a lead with an owner",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("owner")
      );
      await denied(
        "a lead with a creator",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("creator")
      );
      await tx`UPDATE awcms_crm_lead_intake_rules SET enabled = false, legal_basis = legal_basis WHERE tenant_id = ${tenant}`;
      await denied(
        "a lead of a pipeline no ENABLED rule points to",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("none")
      );
      await tx`UPDATE awcms_crm_lead_intake_rules SET enabled = true WHERE tenant_id = ${tenant}`;

      // Positive control: the same insert with the rule enabled is allowed.
      let allowed = true;

      try {
        await asRole(CRM_LEAD_INTAKER_ROLE, () =>
          tx.savepoint(async (sp) => {
            await insertLead("none")(sp);
          })
        );
      } catch {
        allowed = false;
      }

      expect(
        allowed,
        "the owner role cannot insert a plain lead under an enabled rule (positive control)"
      );

      await denied(
        "a touch of another kind",
        CRM_LEAD_INTAKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_lead_source_touches
             (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at)
           VALUES (${tenant}, ${created.o_lead_id}, 2, 'manual', ${source}, 'x-probe-1', 'legitimate_interest', now())`
      );
      await denied(
        "a touch with another legal basis",
        CRM_LEAD_INTAKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_lead_source_touches
             (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at)
           VALUES (${tenant}, ${created.o_lead_id}, 1, 'website_form', ${source}, 'x-probe-2', 'consent', now())`
      );
      await denied(
        "a transition that is not the created one",
        CRM_LEAD_INTAKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_lead_transitions
             (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id, to_stage_key, to_category, occurred_at)
           VALUES (${tenant}, ${created.o_lead_id}, 2, 'moved', ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new', now())`
      );

      // The deferred consistency guard (sql/721): a violation (a lead in a
      // converted stage with no conversion) is refused `23514` under the right
      // tenant setting, and a COMMIT whose setting names ANOTHER tenant, or none,
      // is refused `42501` (RLS alone would hide the lead and let it pass).
      const guardCode = async (
        setting: string
      ): Promise<string | undefined> => {
        try {
          await tx.savepoint(async (sp) => {
            await sp`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
            await sp`
              INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
              VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'won', 'converted')`;
            await sp`SELECT set_config('app.current_tenant_id', ${setting}, true)`;
            await sp`SET CONSTRAINTS awcms_crm_leads_conversion_consistency IMMEDIATE`;
          });
        } catch (error) {
          const e = error as { errno?: string; code?: string };

          return e.errno ?? e.code;
        }

        return undefined;
      };

      expect(
        (await guardCode(tenant)) === "23514",
        "the consistency guard did not refuse a converted lead without a conversion under the right tenant (positive control)"
      );
      expect(
        (await guardCode(other)) === "42501",
        "the consistency guard let a violation commit under ANOTHER tenant's setting"
      );
      expect(
        (await guardCode("")) === "42501",
        "the consistency guard let a violation commit with no tenant setting"
      );

      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) {
      return {
        ran: true,
        finding: `the website intake probe failed to run: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  return unexpected.length === 0
    ? { ran: true }
    : { ran: true, finding: unexpected.join("; ") };
}

/**
 * sql/721: the owner of the lead consistency guard is NOLOGIN, memberless,
 * without BYPASSRLS, holds exactly the reviewed column SELECTs and no
 * table-level privilege and no write.
 */
export async function checkCrmLeadConsistencyRole(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await db`
    SELECT rolcanlogin, rolsuper, rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
    FROM pg_roles r WHERE rolname = ${CRM_LEAD_CONSISTENCY_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
    memberships: number;
  }[];

  if (!role[0]) return [`${CRM_LEAD_CONSISTENCY_ROLE} does not exist`];

  if (
    role[0].rolcanlogin ||
    role[0].rolsuper ||
    role[0].rolbypassrls ||
    role[0].members > 0 ||
    role[0].memberships > 0
  ) {
    findings.push(
      `${CRM_LEAD_CONSISTENCY_ROLE} must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS, with no members and no memberships`
    );
  }

  const tableLevel = (await db`
    SELECT table_name, privilege_type FROM information_schema.role_table_grants
    WHERE grantee = ${CRM_LEAD_CONSISTENCY_ROLE} AND table_schema = current_schema()
  `) as { table_name: string; privilege_type: string }[];

  if (tableLevel.length > 0) {
    findings.push(
      `${CRM_LEAD_CONSISTENCY_ROLE} holds table-level privileges (${tableLevel.map((r) => `${r.privilege_type} on ${r.table_name}`).join(", ")})`
    );
  }

  const held = (await db`
    SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges
    WHERE grantee = ${CRM_LEAD_CONSISTENCY_ROLE} AND table_schema = current_schema()
  `) as { table_name: string; column_name: string; privilege_type: string }[];
  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    CRM_LEAD_CONSISTENCY_COLUMN_GRANTS
  )) {
    for (const column of grants.SELECT)
      expected.add(`SELECT ${table}.${column}`);
  }

  const actual = new Set(
    held.map((r) => `${r.privilege_type} ${r.table_name}.${r.column_name}`)
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${CRM_LEAD_CONSISTENCY_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${CRM_LEAD_CONSISTENCY_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  return findings;
}

/**
 * `security:readiness` pins and behavioural probe of the workflow retention
 * vocabulary (Issue #1818, ADR-0185, `sql/755` to `sql/759`, slice S1).
 *
 * Nothing in this slice deletes anything, so what is pinned is the VOCABULARY a
 * later purge stands on, each piece EXACTLY (a substring pin passes a function
 * that dropped a clause):
 *
 *   - the two read-only functions that state when an instance may go and who
 *     still holds it: body, language, volatility, SECURITY INVOKER, search path,
 *     and the complete list of roles that may EXECUTE them;
 *   - the completion clock trigger and the two tombstone triggers: enabled under
 *     the default `session_replication_role`, the exact event shape, the exact
 *     body; and the EXACT set of triggers on `awcms_workflow_instances` and on
 *     the tombstone table (a later-ordered trigger could rewrite `NEW` after the
 *     clock stamped it);
 *   - the floor table: exactly the four reviewed rows, and no privilege for any
 *     application role, `PUBLIC` included;
 *   - the tombstone table: `awcms_app` reads and writes nothing else, the worker
 *     holds nothing, FORCE row level security;
 *   - the `completed_at` CHECK (validated, exact expression) and the partial
 *     index the purge scan reads.
 *
 * The pins are imported by `scripts/security-readiness.ts`, which runs them and
 * the probe in one check of its own. Nothing here imports that file.
 *
 * The probe runs in ONE transaction that is always rolled back, in a throwaway
 * tenant, on a superuser connection. Its POSITIVE CONTROLS (an instance that IS
 * eligible) come first, so a function that refuses everything does not pass.
 */
import { probeConnection } from "./readiness-probe-connection";
import { readColumnGrants, readTableGrants } from "./catalog-grants";
import type {
  PinnedDefinerFunction,
  PinnedPolicy,
  PinnedTrigger
} from "../security-readiness";
import {
  DEDICATED_ROLE_SESSION_TIMEOUTS,
  findDedicatedRoleTimeoutFindings
} from "./dedicated-role-timeouts";
import { skipProbe } from "./readiness-probe-skips";

export const WORKFLOW_PURGE_OWNER_ROLE = "awcms_workflow_purge_owner";
export const WORKFLOW_PURGE_JOB_ROLE = "awcms_workflow_purge";

export const WORKFLOW_INSTANCES_TABLE = "awcms_workflow_instances";
export const WORKFLOW_TOMBSTONES_TABLE = "awcms_workflow_purge_tombstones";
export const WORKFLOW_RESOURCE_RETENTION_TABLE =
  "awcms_workflow_resource_retention";

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type PinnedPlainFunction = {
  /** `regprocedure` text. */
  signature: string;
  language: "sql" | "plpgsql";
  /** `pg_proc.provolatile`: `s` STABLE, `v` VOLATILE. */
  volatility: "s" | "v";
  returns: "boolean";
  /** The one `SET search_path` the function carries. */
  searchPath: string;
  /** Every role holding EXECUTE besides the owner (never PUBLIC). */
  executors: readonly string[];
  body: string;
};

/** sql/759: who still holds an instance, and when it may go. Read-only, SECURITY INVOKER. */
export const WORKFLOW_RETENTION_FUNCTIONS: readonly PinnedPlainFunction[] = [
  {
    signature: "awcms_workflow_instance_referenced(uuid,uuid)",
    language: "sql",
    volatility: "s",
    returns: "boolean",
    searchPath: "pg_catalog, public, pg_temp",
    executors: [WORKFLOW_PURGE_OWNER_ROLE],
    body: "SELECT p_tenant_id IS NULL OR p_instance_id IS NULL OR EXISTS ( SELECT 1 FROM public.awcms_hr_attendance_corrections c WHERE c.tenant_id = p_tenant_id AND c.workflow_instance_id = p_instance_id ) OR EXISTS ( SELECT 1 FROM public.awcms_procurement_documents d WHERE d.tenant_id = p_tenant_id AND d.approval_instance_id = p_instance_id ) OR EXISTS ( SELECT 1 FROM public.awcms_omes_operation_requests o WHERE o.tenant_id = p_tenant_id AND o.workflow_instance_id = p_instance_id ) OR EXISTS ( SELECT 1 FROM public.awcms_omes_ai_egress_approvals a WHERE a.tenant_id = p_tenant_id AND a.workflow_instance_id = p_instance_id )"
  },
  {
    signature: "awcms_workflow_instance_purge_eligible(uuid,uuid)",
    language: "sql",
    volatility: "s",
    returns: "boolean",
    searchPath: "pg_catalog, public, pg_temp",
    executors: [WORKFLOW_PURGE_OWNER_ROLE],
    body: "SELECT COALESCE(( SELECT i.status IN ('approved', 'rejected', 'cancelled') AND COALESCE(i.completed_at, i.updated_at) < LEAST( now() - interval '1825 days', now() - make_interval( months => COALESCE( (SELECT r.min_retention_months FROM public.awcms_workflow_resource_retention r WHERE r.resource_type = i.resource_type), 24 ) ) ) AND NOT public.awcms_workflow_instance_referenced(i.tenant_id, i.id) AND NOT EXISTS ( SELECT 1 FROM public.awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = i.tenant_id AND h.starts_at <= clock_timestamp() AND ( (h.status = 'active' AND (h.ends_at IS NULL OR h.ends_at > clock_timestamp() - interval '30 days')) OR (h.status = 'released' AND h.released_at > clock_timestamp() - interval '30 days') ) AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'workflow.%') ) FROM public.awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id ), false)"
  },
  {
    signature: "awcms_workflow_delegation_purge_eligible(uuid,uuid)",
    language: "sql",
    volatility: "s",
    returns: "boolean",
    searchPath: "pg_catalog, public, pg_temp",
    executors: [WORKFLOW_PURGE_OWNER_ROLE],
    body: "SELECT COALESCE(( SELECT COALESCE(d.revoked_at, d.effective_to) IS NOT NULL AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days' AND NOT EXISTS ( SELECT 1 FROM public.awcms_workflow_decisions x WHERE x.tenant_id = d.tenant_id AND x.on_behalf_of_tenant_user_id = d.delegator_tenant_user_id AND x.decided_by_tenant_user_id = d.delegate_tenant_user_id AND x.created_at >= d.effective_from AND x.created_at <= COALESCE(d.revoked_at, d.effective_to) ) AND NOT EXISTS ( SELECT 1 FROM public.awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = d.tenant_id AND h.starts_at <= clock_timestamp() AND ( (h.status = 'active' AND (h.ends_at IS NULL OR h.ends_at > clock_timestamp() - interval '30 days')) OR (h.status = 'released' AND h.released_at > clock_timestamp() - interval '30 days') ) AND (h.descriptor_key IS NULL OR h.descriptor_key = 'workflow.workflow_delegations') ) FROM public.awcms_workflow_delegations d WHERE d.tenant_id = p_tenant_id AND d.id = p_delegation_id ), false)"
  }
];

/** sql/755: the clock trigger. BEFORE INSERT OR UPDATE per row, SECURITY INVOKER. */
export const WORKFLOW_COMPLETED_CLOCK_TRIGGER: PinnedTrigger = {
  table: WORKFLOW_INSTANCES_TABLE,
  trigger: "awcms_workflow_instances_completed_clock",
  fn: "awcms_workflow_instances_completed_clock",
  searchPath: "pg_catalog, public, pg_temp",
  body: `
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_workflow: WORKFLOW_INSTANCE_COMPLETED_AT: completed_at is stamped by the database when an instance finishes and cannot be supplied'
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF OLD.status = 'pending'
     AND NEW.status IN ('approved', 'rejected', 'cancelled') THEN
    NEW.completed_at := clock_timestamp();

    RETURN NEW;
  END IF;

  IF NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION
      'awcms_workflow: WORKFLOW_INSTANCE_COMPLETED_AT: completed_at is stamped once, when the instance finishes, and never changes'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
`
};

const TOMBSTONE_REJECT_BODY = `
BEGIN
  RAISE EXCEPTION
    'awcms_workflow: awcms_workflow_purge_tombstones is append-only; % is not allowed',
    TG_OP
    USING ERRCODE = '55000';
END;
`;

/** sql/757: the tombstone is append-only for every role. */
export const WORKFLOW_TOMBSTONE_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: WORKFLOW_TOMBSTONES_TABLE,
    trigger: "awcms_workflow_purge_tombstones_no_update",
    fn: "awcms_workflow_purge_tombstones_reject_change",
    searchPath: "pg_catalog, public, pg_temp",
    events: "update",
    body: TOMBSTONE_REJECT_BODY
  },
  {
    table: WORKFLOW_TOMBSTONES_TABLE,
    trigger: "awcms_workflow_purge_tombstones_no_delete",
    fn: "awcms_workflow_purge_tombstones_reject_change",
    searchPath: "pg_catalog, public, pg_temp",
    events: "delete",
    body: TOMBSTONE_REJECT_BODY
  }
];

/**
 * The exact trigger sets (`pinTriggerSet`): a later-ordered trigger could rewrite
 * what the clock stamped, or answer a delete the guard would have refused. Every
 * workflow table the purge touches is listed.
 */
export const WORKFLOW_RETENTION_TRIGGER_SETS: readonly {
  table: string;
  triggers: readonly string[];
}[] = [
  {
    table: WORKFLOW_INSTANCES_TABLE,
    triggers: [
      "awcms_workflow_instances_completed_clock",
      "awcms_workflow_instances_guard"
    ]
  },
  {
    table: WORKFLOW_TOMBSTONES_TABLE,
    triggers: [
      "awcms_workflow_purge_tombstones_no_delete",
      "awcms_workflow_purge_tombstones_no_update"
    ]
  },
  {
    table: "awcms_workflow_decisions",
    triggers: [
      "awcms_workflow_decisions_append_only",
      "awcms_workflow_decisions_guard"
    ]
  },
  {
    table: "awcms_workflow_tasks",
    triggers: [
      "awcms_workflow_tasks_guard",
      "awcms_workflow_tasks_no_delete",
      "awcms_workflow_tasks_no_truncate"
    ]
  },
  {
    table: "awcms_workflow_task_assignments",
    triggers: [
      "awcms_workflow_reassignment_replacement",
      "awcms_workflow_task_assignments_guard",
      "awcms_workflow_task_assignments_insert_guard",
      "awcms_workflow_task_assignments_no_delete",
      "awcms_workflow_task_assignments_no_truncate"
    ]
  },
  {
    table: "awcms_workflow_join_arrivals",
    triggers: [
      "awcms_workflow_join_arrivals_no_delete",
      "awcms_workflow_join_arrivals_no_truncate"
    ]
  },
  {
    table: "awcms_workflow_delegations",
    triggers: [
      "awcms_workflow_delegations_guard",
      "awcms_workflow_delegations_no_delete"
    ]
  }
];

/**
 * sql/793: the three trigger functions that carry the delete exemption of the
 * purge owner, pinned to their EXACT bodies (a dropped `current_user` test, a
 * dropped eligibility call, a widened role name each changes the body).
 */
export const WORKFLOW_PURGE_EXEMPTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_workflow_decisions",
    trigger: "awcms_workflow_decisions_append_only",
    fn: "awcms_workflow_decisions_reject_mutation",
    searchPath: "pg_catalog, public, pg_temp",
    events: "delete",
    body: "BEGIN IF TG_OP = 'DELETE' THEN IF current_user = 'awcms_workflow_purge_owner' THEN IF public.awcms_workflow_instance_purge_eligible( OLD.tenant_id, (SELECT t.workflow_instance_id FROM public.awcms_workflow_tasks t WHERE t.id = OLD.workflow_task_id AND t.tenant_id = OLD.tenant_id) ) THEN RETURN OLD; END IF; END IF; END IF; RAISE EXCEPTION 'awcms_workflow: awcms_workflow_decisions is append-only; % is not allowed', TG_OP USING ERRCODE = '55000'; END;"
  },
  {
    table: WORKFLOW_INSTANCES_TABLE,
    trigger: "awcms_workflow_instances_guard",
    fn: "awcms_workflow_instances_guard",
    searchPath: "pg_catalog, public, pg_temp",
    body: "BEGIN IF TG_OP = 'INSERT' THEN IF NEW.status <> 'pending' OR NEW.cancelled_at IS NOT NULL OR NEW.cancelled_by_tenant_user_id IS NOT NULL OR NEW.cancel_reason IS NOT NULL THEN RAISE EXCEPTION 'awcms_workflow: WORKFLOW_INSTANCE_INSERT_STATUS: an instance is created pending and finishes only through the engine' USING ERRCODE = '55000'; END IF; -- The engine starts an instance on the ACTIVE version of a live -- definition and pins that version. (Later retiring the definition does -- not touch instances already started: this runs on INSERT only.) IF NOT awcms_workflow_role_is_exempt(TG_RELID) AND NOT EXISTS ( SELECT 1 FROM public.awcms_workflow_definitions d WHERE d.id = NEW.workflow_definition_id AND d.tenant_id = NEW.tenant_id AND d.lifecycle_status = 'active' AND d.deleted_at IS NULL AND d.version = NEW.workflow_definition_version) THEN RAISE EXCEPTION 'awcms_workflow: WORKFLOW_INSTANCE_DEFINITION: an instance starts only on the active version of a live definition, pinning that version' USING ERRCODE = '55000'; END IF; RETURN NEW; END IF; IF TG_OP = 'DELETE' THEN -- Issue #1818, ADR-0185: the ONE delete path. The purge owner, and only for -- an instance the eligibility function says may go. IF current_user = 'awcms_workflow_purge_owner' THEN IF public.awcms_workflow_instance_purge_eligible(OLD.tenant_id, OLD.id) THEN RETURN OLD; END IF; END IF; RAISE EXCEPTION 'awcms_workflow: awcms_workflow_instances rows are never deleted (cancel instead)' USING ERRCODE = '55000'; END IF; IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN RAISE EXCEPTION 'awcms_workflow: WORKFLOW_INSTANCE_TERMINAL: a % instance is final and cannot be updated', OLD.status USING ERRCODE = '55000'; END IF; IF (NEW.id, NEW.tenant_id, NEW.workflow_definition_id, NEW.workflow_definition_version, NEW.resource_type, NEW.resource_id, NEW.requested_by_tenant_user_id, NEW.facts, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.workflow_definition_id, OLD.workflow_definition_version, OLD.resource_type, OLD.resource_id, OLD.requested_by_tenant_user_id, OLD.facts, OLD.created_at) THEN RAISE EXCEPTION 'awcms_workflow: a workflow instance''s identity, requester, resource and facts are immutable' USING ERRCODE = '55000'; END IF; IF NEW.status IS DISTINCT FROM 'cancelled' AND (NEW.cancelled_at IS NOT NULL OR NEW.cancelled_by_tenant_user_id IS NOT NULL OR NEW.cancel_reason IS NOT NULL) THEN RAISE EXCEPTION 'awcms_workflow: cancel stamps may only be set together with status cancelled' USING ERRCODE = '55000'; END IF; IF NEW.status IN ('approved', 'rejected') AND NOT awcms_workflow_instance_verdict_justified(OLD.id, NEW.status) THEN RAISE EXCEPTION 'awcms_workflow: WORKFLOW_INSTANCE_VERDICT_UNJUSTIFIED: an instance reaches % only through the decisions of its completed tasks', NEW.status USING ERRCODE = '55000'; END IF; RETURN NEW; END;"
  },
  ...[
    "awcms_workflow_tasks",
    "awcms_workflow_task_assignments",
    "awcms_workflow_join_arrivals"
  ].map((table): PinnedTrigger => ({
    table,
    trigger: `${table}_no_delete`,
    fn: "awcms_workflow_reject_delete",
    searchPath: "pg_catalog, public, pg_temp",
    events: "delete",
    body: "DECLARE v_instance uuid; BEGIN IF awcms_workflow_role_is_exempt(TG_RELID) THEN IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NULL; END IF; -- Issue #1818, ADR-0185: the purge owner deletes the children of an instance -- it is purging, and only those. IF TG_OP = 'DELETE' THEN IF current_user = 'awcms_workflow_purge_owner' THEN IF TG_TABLE_NAME = 'awcms_workflow_task_assignments' THEN SELECT t.workflow_instance_id INTO v_instance FROM public.awcms_workflow_tasks t WHERE t.id = OLD.workflow_task_id AND t.tenant_id = OLD.tenant_id; ELSIF TG_TABLE_NAME IN ('awcms_workflow_tasks', 'awcms_workflow_join_arrivals') THEN v_instance := OLD.workflow_instance_id; END IF; IF v_instance IS NOT NULL AND public.awcms_workflow_instance_purge_eligible(OLD.tenant_id, v_instance) THEN RETURN OLD; END IF; END IF; END IF; RAISE EXCEPTION 'awcms_workflow: % is never deleted or truncated by the runtime (retire by status)', TG_TABLE_NAME USING ERRCODE = '55000'; END;"
  })),
  {
    table: "awcms_workflow_delegations",
    trigger: "awcms_workflow_delegations_no_delete",
    fn: "awcms_workflow_delegations_reject_delete",
    searchPath: "pg_catalog, public, pg_temp",
    events: "delete",
    body: "BEGIN IF awcms_workflow_role_is_exempt(TG_RELID) THEN RETURN OLD; END IF; -- Nested on purpose: PostgreSQL does not promise left-to-right evaluation of -- AND, and any other role may not call the predicate, so it must never be -- called for a role that is not the purge owner (it gets the refusal below). IF current_user = 'awcms_workflow_purge_owner' THEN IF public.awcms_workflow_delegation_purge_eligible(OLD.tenant_id, OLD.id) THEN RETURN OLD; END IF; END IF; RAISE EXCEPTION 'awcms_workflow: awcms_workflow_delegations is deleted only by the retention purge (revoke by status)' USING ERRCODE = '55000'; END;"
  },
  {
    table: "awcms_workflow_delegations",
    trigger: "awcms_workflow_delegations_guard",
    fn: "awcms_workflow_delegations_guard",
    searchPath: "pg_catalog, public, pg_temp",
    body: "BEGIN IF awcms_workflow_role_is_exempt(TG_RELID) THEN RETURN NEW; END IF; IF TG_OP = 'INSERT' THEN IF NEW.status <> 'active' OR NEW.revoked_at IS NOT NULL OR NEW.revoked_by_tenant_user_id IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN RAISE EXCEPTION 'awcms_workflow: WORKFLOW_DELEGATION_CLOCK: a delegation starts active and unrevoked' USING ERRCODE = '55000'; END IF; IF NEW.effective_to IS NOT NULL AND NEW.effective_to <= clock_timestamp() THEN RAISE EXCEPTION 'awcms_workflow: WORKFLOW_DELEGATION_CLOCK: a delegation cannot start already ended' USING ERRCODE = '55000'; END IF; NEW.created_at := clock_timestamp(); RETURN NEW; END IF; -- UPDATE: the revocation, and nothing else. IF OLD.status = 'active' AND NEW.status = 'revoked' AND (to_jsonb(NEW) - ARRAY['status', 'revoked_at', 'revoked_by_tenant_user_id', 'revoke_reason']) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'revoked_at', 'revoked_by_tenant_user_id', 'revoke_reason']) AND OLD.revoked_at IS NULL THEN NEW.revoked_at := clock_timestamp(); RETURN NEW; END IF; RAISE EXCEPTION 'awcms_workflow: WORKFLOW_DELEGATION_CLOCK: a delegation changes only by being revoked once; its window and parties are fixed' USING ERRCODE = '55000'; END;"
  }
];

/** The reviewed floors (sql/756), exactly. */
export const WORKFLOW_RESOURCE_FLOORS: readonly {
  resourceType: string;
  months: number;
}[] = [
  { resourceType: "hr_attendance_correction", months: 120 },
  { resourceType: "omes_ai_egress_approval", months: 24 },
  { resourceType: "omes_operation_request", months: 24 },
  { resourceType: "procurement_document", months: 120 }
];

export const WORKFLOW_COMPLETED_AT_CHECK = {
  name: "awcms_workflow_instances_completed_at_status_check",
  definition:
    "CHECK (((completed_at IS NULL) OR (status = ANY (ARRAY['approved'::text, 'rejected'::text, 'cancelled'::text]))))"
} as const;

export const WORKFLOW_PURGE_SCAN_INDEX = {
  name: "awcms_workflow_instances_purge_scan_idx",
  definition:
    "CREATE INDEX awcms_workflow_instances_purge_scan_idx ON public.awcms_workflow_instances USING btree (tenant_id, COALESCE(completed_at, updated_at), id) WHERE (status = ANY (ARRAY['approved'::text, 'rejected'::text, 'cancelled'::text]))"
} as const;

/** `null` when the plain function is exactly as pinned; else a finding. */
export async function pinPlainFunction(
  db: Bun.SQL,
  pin: PinnedPlainFunction
): Promise<string | null> {
  const rows = (await db`
    SELECT p.prosecdef AS definer,
           p.provolatile::text AS volatility,
           l.lanname AS language,
           p.prorettype::regtype::text AS return_type,
           p.proretset AS returns_set,
           COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
           pg_get_userbyid(p.proowner) AS owner,
           p.prosrc AS body,
           ARRAY(
             SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                         ELSE pg_get_userbyid(a.grantee) END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
             WHERE a.privilege_type = 'EXECUTE'
             ORDER BY 1
           ) AS executors
    FROM pg_proc p
    JOIN pg_language l ON l.oid = p.prolang
    WHERE p.oid = to_regprocedure(${pin.signature})
  `) as {
    definer: boolean;
    volatility: string;
    language: string;
    return_type: string;
    returns_set: boolean;
    config: string[];
    owner: string;
    body: string;
    executors: string[];
  }[];
  const row = rows[0];
  const label = `function ${pin.signature}`;

  if (!row) return `${label} is missing`;

  const differences: string[] = [];

  if (row.definer) {
    differences.push(
      "SECURITY DEFINER (it must see what the caller sees under row level security)"
    );
  }
  if (row.volatility !== pin.volatility) {
    differences.push(pin.volatility === "s" ? "not STABLE" : "not VOLATILE");
  }
  if (row.language !== pin.language) differences.push(`not ${pin.language}`);
  if (row.return_type !== pin.returns || row.returns_set) {
    differences.push(`does not return one ${pin.returns}`);
  }
  if (
    row.config.length !== 1 ||
    row.config[0] !== `search_path=${pin.searchPath}`
  ) {
    differences.push(`search_path is not exactly "${pin.searchPath}"`);
  }

  const expected = [...new Set([row.owner, ...pin.executors])].sort();
  const held = [...new Set(row.executors)].sort();

  if (held.join(",") !== expected.join(",")) {
    differences.push(
      `EXECUTE is held by ${held.join(", ")} (reviewed: ${expected.join(", ")})`
    );
  }
  if (normalise(row.body) !== normalise(pin.body)) {
    differences.push("its body is no longer the reviewed one");
  }

  return differences.length === 0
    ? null
    : `${label} differs from its reviewed definition: ${differences.join("; ")}`;
}

/** Exact pins of everything S1 added that is not a function or a trigger. Returns the findings. */
export async function pinWorkflowRetentionExpand(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];

  // The floors: exactly the reviewed rows. No application role may read this
  // table (checked below), so the documented login of the readiness run cannot
  // compare them: the read is then recorded as skipped, by name, instead of
  // failing the whole check with "permission denied" (Issue #2421).
  const probeDb = probeConnection(db);
  const readable = (await probeDb`
    SELECT has_table_privilege(current_user, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'SELECT') AS can
  `) as { can: boolean }[];
  const floors = !readable[0]?.can
    ? skipProbe("probeWorkflowRetentionFloorRows", null)
    : ((await probeDb`
    SELECT resource_type, min_retention_months
    FROM awcms_workflow_resource_retention ORDER BY resource_type
  `) as { resource_type: string; min_retention_months: number }[]);
  const actualFloors = (floors ?? [])
    .map((row) => `${row.resource_type}=${row.min_retention_months}`)
    .join(",");
  const reviewedFloors = [...WORKFLOW_RESOURCE_FLOORS]
    .sort((a, b) => a.resourceType.localeCompare(b.resourceType))
    .map((floor) => `${floor.resourceType}=${floor.months}`)
    .join(",");

  if (floors !== null && actualFloors !== reviewedFloors) {
    findings.push(
      `${WORKFLOW_RESOURCE_RETENTION_TABLE} holds [${actualFloors}], not the reviewed floors [${reviewedFloors}] (a floor is changed by a migration AND an edit of the pin, on purpose)`
    );
  }

  // No application role holds any privilege on the floor table, PUBLIC included.
  for (const role of ["awcms_app", "awcms_worker", "public"]) {
    const rows = (await db`
      SELECT has_table_privilege(${role}, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'SELECT') AS sel,
             has_table_privilege(${role}, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'INSERT') AS ins,
             has_table_privilege(${role}, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'UPDATE') AS upd,
             has_table_privilege(${role}, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'DELETE') AS del,
             has_table_privilege(${role}, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'TRUNCATE') AS trunc,
             has_any_column_privilege(${role}, ${WORKFLOW_RESOURCE_RETENTION_TABLE}, 'SELECT, INSERT, UPDATE') AS col
    `) as Record<string, boolean>[];
    const held = Object.entries(rows[0] ?? {})
      .filter(([, value]) => value)
      .map(([key]) => key);

    if (held.length > 0) {
      findings.push(
        `${role} holds ${held.join(", ")} on ${WORKFLOW_RESOURCE_RETENTION_TABLE}; no application role may touch the floors (a request path that could write one could shorten the evidence it depends on)`
      );
    }
  }

  // The tombstone: awcms_app reads, nothing else; the worker and PUBLIC hold nothing.
  const tomb = (await db`
    SELECT has_table_privilege('awcms_app', ${WORKFLOW_TOMBSTONES_TABLE}, 'INSERT') AS app_ins,
           has_table_privilege('awcms_app', ${WORKFLOW_TOMBSTONES_TABLE}, 'UPDATE') AS app_upd,
           has_table_privilege('awcms_app', ${WORKFLOW_TOMBSTONES_TABLE}, 'DELETE') AS app_del,
           has_table_privilege('awcms_app', ${WORKFLOW_TOMBSTONES_TABLE}, 'TRUNCATE') AS app_trunc,
           has_any_column_privilege('awcms_app', ${WORKFLOW_TOMBSTONES_TABLE}, 'INSERT, UPDATE') AS app_col,
           has_any_column_privilege('awcms_worker', ${WORKFLOW_TOMBSTONES_TABLE}, 'SELECT, INSERT, UPDATE') AS worker_any,
           has_table_privilege('awcms_worker', ${WORKFLOW_TOMBSTONES_TABLE}, 'DELETE') AS worker_del,
           has_any_column_privilege('public', ${WORKFLOW_TOMBSTONES_TABLE}, 'SELECT, INSERT, UPDATE') AS public_any,
           c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
    FROM pg_class c WHERE c.oid = to_regclass(${WORKFLOW_TOMBSTONES_TABLE})
  `) as Record<string, boolean>[];
  const t = tomb[0];

  if (!t) {
    findings.push(`${WORKFLOW_TOMBSTONES_TABLE} is missing`);
  } else {
    const heldTomb = Object.entries(t)
      .filter(([key, value]) => value && !["rls", "forced"].includes(key))
      .map(([key]) => key);

    if (heldTomb.length > 0) {
      findings.push(
        `${WORKFLOW_TOMBSTONES_TABLE}: ${heldTomb.join(", ")} must be false (the tombstone is append-only and written only by the purge definer function)`
      );
    }
    if (!t.rls || !t.forced) {
      findings.push(
        `${WORKFLOW_TOMBSTONES_TABLE} no longer has FORCE ROW LEVEL SECURITY`
      );
    }
  }

  // The CHECK on the clock, validated and exact.
  const check = (await db`
    SELECT pg_get_constraintdef(c.oid) AS def, c.convalidated AS validated
    FROM pg_constraint c
    WHERE c.conrelid = to_regclass(${WORKFLOW_INSTANCES_TABLE})
      AND c.conname = ${WORKFLOW_COMPLETED_AT_CHECK.name}
  `) as { def: string; validated: boolean }[];

  if (!check[0]) {
    findings.push(`${WORKFLOW_COMPLETED_AT_CHECK.name} is missing`);
  } else if (
    !check[0].validated ||
    normalise(check[0].def) !==
      normalise(WORKFLOW_COMPLETED_AT_CHECK.definition)
  ) {
    findings.push(
      `${WORKFLOW_COMPLETED_AT_CHECK.name} is not validated or no longer equals its reviewed expression (got: ${check[0].def.slice(0, 160)})`
    );
  }

  // The partial index the purge scan reads.
  const index = (await db`
    SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = to_regclass(${WORKFLOW_INSTANCES_TABLE})
      AND c.relname = ${WORKFLOW_PURGE_SCAN_INDEX.name}
  `) as { def: string; valid: boolean }[];

  if (!index[0]) {
    findings.push(`${WORKFLOW_PURGE_SCAN_INDEX.name} is missing`);
  } else if (
    !index[0].valid ||
    normalise(index[0].def) !== normalise(WORKFLOW_PURGE_SCAN_INDEX.definition)
  ) {
    findings.push(
      `${WORKFLOW_PURGE_SCAN_INDEX.name} is invalid or no longer equals its reviewed definition (got: ${index[0].def.slice(0, 200)})`
    );
  }

  return findings;
}

/**
 * sql/795: the two definer functions of the purge, pinned EXACTLY (body, owner,
 * volatility, `search_path`, return shape, and who may EXECUTE: the job role and
 * the owner, nobody else, PUBLIC never).
 */
export const WORKFLOW_PURGE_FUNCTIONS: readonly PinnedDefinerFunction[] = [
  {
    signature:
      "awcms_workflow_purge_candidates(uuid,integer,timestamp with time zone,uuid)",
    owner: WORKFLOW_PURGE_OWNER_ROLE,
    executors: [WORKFLOW_PURGE_JOB_ROLE],
    searchPath: "public, pg_temp",
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not an -- empty answer that reads as \"nothing is due\". IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'workflow purge candidates are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; -- A cursor is both halves or neither: half of one would restart the scan -- silently from the wrong place. IF (p_after_completed_at IS NULL) <> (p_after_id IS NULL) THEN RAISE EXCEPTION 'a workflow purge cursor is a completion instant and an id together' USING ERRCODE = '22023'; END IF; IF p_limit IS NULL OR p_limit < 1 THEN p_limit := 1; ELSIF p_limit > 1000 THEN p_limit := 1000; END IF; IF p_after_completed_at IS NULL THEN RETURN QUERY SELECT i.id, COALESCE(i.completed_at, i.updated_at) FROM awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.status IN ('approved', 'rejected', 'cancelled') AND char_length(i.resource_type) BETWEEN 1 AND 100 AND char_length(i.resource_id) BETWEEN 1 AND 200 AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days' AND awcms_workflow_instance_purge_eligible(i.tenant_id, i.id) ORDER BY COALESCE(i.completed_at, i.updated_at), i.id LIMIT p_limit; ELSE RETURN QUERY SELECT i.id, COALESCE(i.completed_at, i.updated_at) FROM awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.status IN ('approved', 'rejected', 'cancelled') AND (COALESCE(i.completed_at, i.updated_at), i.id) > (p_after_completed_at, p_after_id) AND char_length(i.resource_type) BETWEEN 1 AND 100 AND char_length(i.resource_id) BETWEEN 1 AND 200 AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days' AND awcms_workflow_instance_purge_eligible(i.tenant_id, i.id) ORDER BY COALESCE(i.completed_at, i.updated_at), i.id LIMIT p_limit; END IF; END;"
  },
  {
    signature: "awcms_workflow_purge_instance(uuid,uuid)",
    owner: WORKFLOW_PURGE_OWNER_ROLE,
    executors: [WORKFLOW_PURGE_JOB_ROLE],
    searchPath: "public, pg_temp",
    volatility: "v",
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_resource_type text; v_resource_id text; v_status text; v_completed_at timestamptz; v_legacy boolean; v_decisions integer; v_digest text; v_assignments integer; v_joins integer; v_tasks integer; v_instances integer; BEGIN -- Only the transaction's own tenant, checked HERE and not left to the row -- policies (they would answer \"not found\", which is a different thing to a -- caller than \"you named the wrong tenant\"). IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'a workflow instance is purged only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_instance_id IS NULL THEN RETURN QUERY SELECT false, 0, 0, 0, 0; RETURN; END IF; PERFORM pg_advisory_xact_lock( hashtextextended('awcms_workflow_purge_instance:' || p_instance_id::text, 0) ); SELECT i.resource_type, i.resource_id, i.status, COALESCE(i.completed_at, i.updated_at), i.completed_at IS NULL INTO v_resource_type, v_resource_id, v_status, v_completed_at, v_legacy FROM awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id; -- Unknown, another tenant's, pending, too young, held, referenced: one answer. IF NOT FOUND OR NOT awcms_workflow_instance_purge_eligible(p_tenant_id, p_instance_id) THEN RETURN QUERY SELECT false, 0, 0, 0, 0; RETURN; END IF; WITH gone AS ( DELETE FROM awcms_workflow_decisions d WHERE d.tenant_id = p_tenant_id AND d.workflow_task_id IN ( SELECT t.id FROM awcms_workflow_tasks t WHERE t.tenant_id = p_tenant_id AND t.workflow_instance_id = p_instance_id) RETURNING d.id, d.decision, d.decided_by_tenant_user_id, d.on_behalf_of_tenant_user_id, d.created_at ) SELECT count(*)::integer, encode(sha256(convert_to(COALESCE(string_agg( g.decision || '|' || g.decided_by_tenant_user_id::text || '|' || COALESCE(g.on_behalf_of_tenant_user_id::text, '') || '|' || to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'), chr(10) ORDER BY g.id), ''), 'UTF8')), 'hex') INTO v_decisions, v_digest FROM gone g; WITH gone AS ( DELETE FROM awcms_workflow_task_assignments a WHERE a.tenant_id = p_tenant_id AND a.workflow_task_id IN ( SELECT t.id FROM awcms_workflow_tasks t WHERE t.tenant_id = p_tenant_id AND t.workflow_instance_id = p_instance_id) RETURNING 1 ) SELECT count(*)::integer INTO v_assignments FROM gone; WITH gone AS ( DELETE FROM awcms_workflow_join_arrivals j WHERE j.tenant_id = p_tenant_id AND j.workflow_instance_id = p_instance_id RETURNING 1 ) SELECT count(*)::integer INTO v_joins FROM gone; WITH gone AS ( DELETE FROM awcms_workflow_tasks t WHERE t.tenant_id = p_tenant_id AND t.workflow_instance_id = p_instance_id RETURNING 1 ) SELECT count(*)::integer INTO v_tasks FROM gone; -- A last look before the instance goes: something that began to point at it -- since the eligibility test above ends the purge with a clean error here -- rather than later. A row committed by another session AFTER this look is -- handled by the instance guard (sql/793) and the foreign keys (sql/796). IF awcms_workflow_instance_referenced(p_tenant_id, p_instance_id) THEN RAISE EXCEPTION 'a workflow instance began to be referenced while it was being purged' USING ERRCODE = '40001'; END IF; WITH gone AS ( DELETE FROM awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id RETURNING 1 ) SELECT count(*)::integer INTO v_instances FROM gone; IF v_instances <> 1 THEN RAISE EXCEPTION 'the workflow instance was not deleted; the purge is rolled back' USING ERRCODE = '40001'; END IF; INSERT INTO awcms_workflow_purge_tombstones (tenant_id, instance_id, resource_type, resource_id, final_status, completed_at, completed_at_legacy, decisions_count, assignments_count, join_arrivals_count, tasks_count, decisions_digest) VALUES (p_tenant_id, p_instance_id, v_resource_type, v_resource_id, v_status, v_completed_at, v_legacy, v_decisions, v_assignments, v_joins, v_tasks, v_digest); RETURN QUERY SELECT true, v_decisions, v_assignments, v_joins, v_tasks; END;"
  },
  {
    signature:
      "awcms_workflow_delegation_purge_candidates(uuid,integer,timestamp with time zone,uuid)",
    owner: WORKFLOW_PURGE_OWNER_ROLE,
    executors: [WORKFLOW_PURGE_JOB_ROLE],
    searchPath: "public, pg_temp",
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'workflow delegation purge candidates are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF (p_after_ended_at IS NULL) <> (p_after_id IS NULL) THEN RAISE EXCEPTION 'a workflow purge cursor is an instant and an id together' USING ERRCODE = '22023'; END IF; IF p_limit IS NULL OR p_limit < 1 THEN p_limit := 1; ELSIF p_limit > 1000 THEN p_limit := 1000; END IF; RETURN QUERY SELECT d.id, COALESCE(d.revoked_at, d.effective_to) FROM awcms_workflow_delegations d WHERE d.tenant_id = p_tenant_id AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days' AND (p_after_id IS NULL OR (COALESCE(d.revoked_at, d.effective_to), d.id) > (p_after_ended_at, p_after_id)) AND awcms_workflow_delegation_purge_eligible(d.tenant_id, d.id) ORDER BY COALESCE(d.revoked_at, d.effective_to), d.id LIMIT p_limit; END;"
  },
  {
    signature: "awcms_workflow_purge_delegation(uuid,uuid)",
    owner: WORKFLOW_PURGE_OWNER_ROLE,
    executors: [WORKFLOW_PURGE_JOB_ROLE],
    searchPath: "public, pg_temp",
    volatility: "v",
    returns: "boolean",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_deleted integer; BEGIN IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'a workflow delegation is purged only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_delegation_id IS NULL THEN RETURN false; END IF; PERFORM pg_advisory_xact_lock( hashtextextended('awcms_workflow_purge_delegation:' || p_delegation_id::text, 0) ); -- Unknown, another tenant's, too young, still cited, held, open-ended: one answer. IF NOT awcms_workflow_delegation_purge_eligible(p_tenant_id, p_delegation_id) THEN RETURN false; END IF; WITH gone AS ( DELETE FROM awcms_workflow_delegations d WHERE d.tenant_id = p_tenant_id AND d.id = p_delegation_id RETURNING 1 ) SELECT count(*)::integer INTO v_deleted FROM gone; IF v_deleted <> 1 THEN RAISE EXCEPTION 'the workflow delegation was not deleted; the purge is rolled back' USING ERRCODE = '40001'; END IF; RETURN true; END;"
  },
  {
    signature: "awcms_workflow_purge_dry_run_breakdown(uuid,integer)",
    owner: WORKFLOW_PURGE_OWNER_ROLE,
    executors: [WORKFLOW_PURGE_JOB_ROLE],
    searchPath: "public, pg_temp",
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'the workflow purge breakdown is read only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_row_cap IS NULL OR p_row_cap < 1 THEN p_row_cap := 1; ELSIF p_row_cap > 5000 THEN p_row_cap := 5000; END IF; RETURN QUERY WITH base_all AS ( SELECT i.id, COALESCE(i.completed_at, i.updated_at) AS ended_at, char_length(i.resource_type) BETWEEN 1 AND 100 AND char_length(i.resource_id) BETWEEN 1 AND 200 AS tombstonable, COALESCE(i.completed_at, i.updated_at) < LEAST( now() - interval '1825 days', now() - make_interval( months => COALESCE( (SELECT r.min_retention_months FROM awcms_workflow_resource_retention r WHERE r.resource_type = i.resource_type), 24 ) ) ) AS past_floor FROM awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.status IN ('approved', 'rejected', 'cancelled') AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days' ORDER BY COALESCE(i.completed_at, i.updated_at), i.id LIMIT p_row_cap + 1 ), base_numbered AS ( SELECT a.*, row_number() OVER (ORDER BY a.ended_at, a.id) AS rn FROM base_all a ), base AS ( SELECT n.id, n.tombstonable, n.past_floor FROM base_numbered n WHERE n.rn <= p_row_cap ), flagged AS ( SELECT b.id, b.tombstonable, b.past_floor, b.past_floor AND EXISTS ( SELECT 1 FROM awcms_hr_attendance_corrections c WHERE c.tenant_id = p_tenant_id AND c.workflow_instance_id = b.id ) AS by_hr, b.past_floor AND EXISTS ( SELECT 1 FROM awcms_procurement_documents d WHERE d.tenant_id = p_tenant_id AND d.approval_instance_id = b.id ) AS by_procurement, b.past_floor AND EXISTS ( SELECT 1 FROM awcms_omes_operation_requests o WHERE o.tenant_id = p_tenant_id AND o.workflow_instance_id = b.id ) AS by_omes_request, b.past_floor AND EXISTS ( SELECT 1 FROM awcms_omes_ai_egress_approvals a WHERE a.tenant_id = p_tenant_id AND a.workflow_instance_id = b.id ) AS by_omes_egress FROM base b ), decided AS ( SELECT f.*, f.past_floor AND awcms_workflow_instance_referenced(p_tenant_id, f.id) AS referenced, CASE WHEN f.past_floor AND NOT awcms_workflow_instance_referenced(p_tenant_id, f.id) THEN awcms_workflow_instance_purge_eligible(p_tenant_id, f.id) END AS may_go FROM flagged f ), instance_counts AS ( SELECT count(*) AS finished, count(*) FILTER (WHERE NOT d.past_floor) AS by_floor, count(*) FILTER (WHERE d.referenced) AS by_referrer, count(*) FILTER ( WHERE d.referenced AND NOT (d.by_hr OR d.by_procurement OR d.by_omes_request OR d.by_omes_egress) ) AS by_other, count(*) FILTER (WHERE d.by_hr) AS r_hr, count(*) FILTER (WHERE d.by_procurement) AS r_procurement, count(*) FILTER (WHERE d.by_omes_request) AS r_omes_request, count(*) FILTER (WHERE d.by_omes_egress) AS r_omes_egress, count(*) FILTER (WHERE d.may_go IS NOT NULL AND NOT d.may_go) AS by_hold, count(*) FILTER (WHERE d.may_go AND NOT d.tombstonable) AS untomb, count(*) FILTER (WHERE d.may_go AND d.tombstonable) AS eligible FROM decided d ), delegation_flags AS ( SELECT d.id, EXISTS ( SELECT 1 FROM awcms_workflow_decisions x WHERE x.tenant_id = d.tenant_id AND x.on_behalf_of_tenant_user_id = d.delegator_tenant_user_id AND x.decided_by_tenant_user_id = d.delegate_tenant_user_id AND x.created_at >= d.effective_from AND x.created_at <= COALESCE(d.revoked_at, d.effective_to) ) AS cited FROM awcms_workflow_delegations d WHERE d.tenant_id = p_tenant_id AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days' ORDER BY COALESCE(d.revoked_at, d.effective_to), d.id LIMIT p_row_cap ), delegation_over AS ( SELECT count(*) > p_row_cap AS over FROM ( SELECT 1 FROM awcms_workflow_delegations d WHERE d.tenant_id = p_tenant_id AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days' LIMIT p_row_cap + 1 ) q ), delegation_decided AS ( SELECT f.cited, CASE WHEN f.cited THEN NULL ELSE awcms_workflow_delegation_purge_eligible(p_tenant_id, f.id) END AS may_go FROM delegation_flags f ), delegation_counts AS ( SELECT count(*) AS ended, count(*) FILTER (WHERE x.cited) AS cited, count(*) FILTER (WHERE x.may_go IS NOT NULL AND NOT x.may_go) AS by_hold, count(*) FILTER (WHERE x.may_go) AS eligible FROM delegation_decided x ) SELECT ic.finished, ic.by_floor, ic.by_referrer, ic.by_other, ic.r_hr, ic.r_procurement, ic.r_omes_request, ic.r_omes_egress, ic.by_hold, ic.untomb, ic.eligible, dc.ended, dc.cited, dc.by_hold, dc.eligible, (SELECT count(*) > p_row_cap FROM base_all) OR (SELECT over FROM delegation_over) FROM instance_counts ic CROSS JOIN delegation_counts dc; END;"
  }
];

const TENANT_ISOLATION =
  "(tenant_id = (current_setting('app.current_tenant_id'::text))::uuid)";
const TENANT_ISOLATION_LENIENT =
  "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";

/** sql/794: the six RESTRICTIVE floors of the purge owner, each pinned to its canonical expression. */
export const WORKFLOW_PURGE_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_workflow_decisions",
    policy: "awcms_workflow_decisions_purge_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "d",
    expression:
      "awcms_workflow_instance_purge_eligible(tenant_id, ( SELECT t.workflow_instance_id FROM awcms_workflow_tasks t WHERE ((t.id = awcms_workflow_decisions.workflow_task_id) AND (t.tenant_id = awcms_workflow_decisions.tenant_id))))"
  },
  {
    table: "awcms_workflow_instances",
    policy: "awcms_workflow_instances_purge_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "d",
    expression: "awcms_workflow_instance_purge_eligible(tenant_id, id)"
  },
  {
    table: "awcms_workflow_join_arrivals",
    policy: "awcms_workflow_join_arrivals_purge_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "d",
    expression:
      "awcms_workflow_instance_purge_eligible(tenant_id, workflow_instance_id)"
  },
  {
    table: "awcms_workflow_task_assignments",
    policy: "awcms_workflow_task_assignments_purge_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "d",
    expression:
      "awcms_workflow_instance_purge_eligible(tenant_id, ( SELECT t.workflow_instance_id FROM awcms_workflow_tasks t WHERE ((t.id = awcms_workflow_task_assignments.workflow_task_id) AND (t.tenant_id = awcms_workflow_task_assignments.tenant_id))))"
  },
  {
    table: "awcms_workflow_tasks",
    policy: "awcms_workflow_tasks_purge_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "d",
    expression:
      "awcms_workflow_instance_purge_eligible(tenant_id, workflow_instance_id)"
  },
  {
    table: "awcms_workflow_delegations",
    policy: "awcms_workflow_delegations_purge_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "d",
    expression: "awcms_workflow_delegation_purge_eligible(tenant_id, id)"
  },
  {
    table: WORKFLOW_TOMBSTONES_TABLE,
    policy: "awcms_workflow_purge_tombstones_owner_floor",
    role: WORKFLOW_PURGE_OWNER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "(NOT (EXISTS ( SELECT 1 FROM awcms_workflow_instances i WHERE ((i.tenant_id = awcms_workflow_purge_tombstones.tenant_id) AND (i.id = awcms_workflow_purge_tombstones.instance_id)))))"
  }
];

/**
 * sql/792: every privilege the purge owner holds, EXACTLY. All reads and the one
 * INSERT are column-scoped; DELETE (which has no column form) is table-level on
 * the five tables of the tree and nowhere else; there is no UPDATE, no TRUNCATE
 * and no INSERT on any workflow table (a row lock needs UPDATE, so the function
 * takes an advisory lock instead).
 */
export const WORKFLOW_PURGE_OWNER_COLUMN_GRANTS: Readonly<
  Record<
    string,
    Readonly<Record<"SELECT" | "INSERT" | "UPDATE", readonly string[]>>
  >
> = {
  awcms_data_lifecycle_legal_holds: {
    SELECT: [
      "descriptor_key",
      "ends_at",
      "released_at",
      "starts_at",
      "status",
      "tenant_id"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_hr_attendance_corrections: {
    SELECT: ["tenant_id", "workflow_instance_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_omes_ai_egress_approvals: {
    SELECT: ["tenant_id", "workflow_instance_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_omes_operation_requests: {
    SELECT: ["tenant_id", "workflow_instance_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_procurement_documents: {
    SELECT: ["approval_instance_id", "tenant_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_decisions: {
    SELECT: [
      "created_at",
      "decided_by_tenant_user_id",
      "decision",
      "id",
      "on_behalf_of_tenant_user_id",
      "tenant_id",
      "workflow_task_id"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_delegations: {
    SELECT: [
      "delegate_tenant_user_id",
      "delegator_tenant_user_id",
      "effective_from",
      "effective_to",
      "id",
      "revoked_at",
      "tenant_id"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_instances: {
    SELECT: [
      "completed_at",
      "id",
      "resource_id",
      "resource_type",
      "status",
      "tenant_id",
      "updated_at"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_join_arrivals: {
    SELECT: ["id", "tenant_id", "workflow_instance_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_purge_tombstones: {
    SELECT: ["instance_id", "tenant_id"],
    INSERT: [
      "assignments_count",
      "completed_at",
      "completed_at_legacy",
      "decisions_count",
      "decisions_digest",
      "final_status",
      "instance_id",
      "join_arrivals_count",
      "resource_id",
      "resource_type",
      "tasks_count",
      "tenant_id"
    ],
    UPDATE: []
  },
  awcms_workflow_resource_retention: {
    SELECT: ["min_retention_months", "resource_type"],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_task_assignments: {
    SELECT: ["id", "tenant_id", "workflow_task_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_workflow_tasks: {
    SELECT: ["id", "tenant_id", "workflow_instance_id"],
    INSERT: [],
    UPDATE: []
  }
};

/** The table-level privileges of the purge owner: DELETE on the five tables of the tree and on the delegations (sql/956), nothing else. */
export const WORKFLOW_PURGE_OWNER_TABLE_DELETES: readonly string[] = [
  "awcms_workflow_decisions",
  "awcms_workflow_delegations",
  "awcms_workflow_instances",
  "awcms_workflow_join_arrivals",
  "awcms_workflow_task_assignments",
  "awcms_workflow_tasks"
];

/**
 * sql/947: every privilege the job role `awcms_workflow_purge` holds besides
 * EXECUTE on the purge functions, EXACTLY: the one column of `awcms_tenants` it
 * walks (every tenant, whatever its status) and the twelve columns of the audit
 * INSERT its RESTRICTIVE policy bounds. Nothing on a workflow table, the legal
 * holds or the tombstones.
 */
export const WORKFLOW_PURGE_JOB_COLUMN_GRANTS: Readonly<
  Record<
    string,
    Readonly<Record<"SELECT" | "INSERT" | "UPDATE", readonly string[]>>
  >
> = {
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

/** sql/947: the job role's audit INSERT is bounded to its own module, action, constant message and counters. */
export const WORKFLOW_PURGE_JOB_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_audit_events",
    policy: "awcms_audit_events_workflow_purge_insert",
    role: WORKFLOW_PURGE_JOB_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((module_key = 'workflow'::text) AND (resource_id IS NULL) AND (severity = 'info'::text) AND (actor_tenant_user_id IS NULL) AND (actor_tenant_id IS NULL) AND (delegated_grant_id IS NULL) AND ((correlation_id IS NULL) OR (correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)) AND (jsonb_typeof(attributes) = 'object'::text) AND (((action = 'purge'::text) AND (resource_type = 'workflow_purge'::text) AND (message = 'Workflow retention purge of a tenant batch.'::text) AND ((attributes - ARRAY['instancesPurged'::text, 'decisionsDeleted'::text, 'assignmentsDeleted'::text, 'joinArrivalsDeleted'::text, 'tasksDeleted'::text, 'instancesSkipped'::text, 'passes'::text]) = '{}'::jsonb) AND (attributes ?& ARRAY['instancesPurged'::text, 'decisionsDeleted'::text, 'assignmentsDeleted'::text, 'joinArrivalsDeleted'::text, 'tasksDeleted'::text, 'instancesSkipped'::text, 'passes'::text]) AND (jsonb_typeof((attributes -> 'instancesPurged'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'decisionsDeleted'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'assignmentsDeleted'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'joinArrivalsDeleted'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'tasksDeleted'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'instancesSkipped'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'passes'::text)) = 'number'::text) AND ((attributes ->> 'instancesPurged'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'decisionsDeleted'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'assignmentsDeleted'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'joinArrivalsDeleted'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'tasksDeleted'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'instancesSkipped'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'passes'::text) ~ '^[1-9][0-9]{0,2}$'::text)) OR ((action = 'purge_delegations'::text) AND (resource_type = 'workflow_delegation_purge'::text) AND (message = 'Workflow retention purge of delegations of a tenant batch.'::text) AND ((attributes - ARRAY['delegationsPurged'::text, 'delegationsSkipped'::text, 'passes'::text]) = '{}'::jsonb) AND (attributes ?& ARRAY['delegationsPurged'::text, 'delegationsSkipped'::text, 'passes'::text]) AND (jsonb_typeof((attributes -> 'delegationsPurged'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'delegationsSkipped'::text)) = 'number'::text) AND (jsonb_typeof((attributes -> 'passes'::text)) = 'number'::text) AND ((attributes ->> 'delegationsPurged'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'delegationsSkipped'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text) AND ((attributes ->> 'passes'::text) ~ '^[1-9][0-9]{0,2}$'::text))))"
  }
];

/** The tables whose row policies reach the purge owner, with the one PERMISSIVE policy each may carry. */
const OWNER_REACHED_TABLES: Readonly<Record<string, string>> = {
  awcms_data_lifecycle_legal_holds: TENANT_ISOLATION,
  awcms_hr_attendance_corrections: TENANT_ISOLATION,
  awcms_omes_ai_egress_approvals: TENANT_ISOLATION_LENIENT,
  awcms_omes_operation_requests: TENANT_ISOLATION_LENIENT,
  awcms_procurement_documents: TENANT_ISOLATION,
  awcms_workflow_decisions: TENANT_ISOLATION,
  awcms_workflow_delegations: TENANT_ISOLATION,
  awcms_workflow_instances: TENANT_ISOLATION,
  awcms_workflow_join_arrivals: TENANT_ISOLATION,
  awcms_workflow_purge_tombstones: TENANT_ISOLATION,
  awcms_workflow_task_assignments: TENANT_ISOLATION,
  awcms_workflow_tasks: TENANT_ISOLATION
};

/**
 * The roles of the purge, their privileges, and every policy that reaches the
 * owner. Returns the findings:
 *
 *   - neither role is a superuser, bypasses RLS, creates roles or databases, or
 *     belongs to (or has) a member; the owner cannot log in;
 *   - the owner holds EXACTLY the reviewed column privileges and table-level
 *     DELETEs, and the job role holds EXACTLY the reviewed column privileges
 *     (the tenant ids it walks, its own audit INSERT) and no workflow table;
 *   - the owner owns exactly the two reviewed functions and no relation;
 *   - on every table whose rows the owner reads, the only PERMISSIVE policy that
 *     reaches it is that table's tenant isolation, EXACTLY, and the only
 *     RESTRICTIVE ones are the six pinned floors. A referencer table with some
 *     other row policy would hide a referencing row from the owner, and the
 *     instance would look free: the purge's one blind spot, pinned shut.
 */
export async function pinWorkflowPurgeRoles(db: Bun.SQL): Promise<string[]> {
  const findings: string[] = [];

  for (const role of [WORKFLOW_PURGE_OWNER_ROLE, WORKFLOW_PURGE_JOB_ROLE]) {
    const rows = (await db`
      SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
             r.rolcanlogin, r.rolreplication,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
      FROM pg_roles r WHERE r.rolname = ${role}
    `) as Record<string, boolean | number>[];
    const row = rows[0];

    if (!row) {
      findings.push(`role ${role} is missing`);
      continue;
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
    if (role === WORKFLOW_PURGE_OWNER_ROLE && row.rolcanlogin) {
      findings.push(
        `role ${role} can log in (it owns the definer functions and must be assumable only through them)`
      );
    }
    if (Number(row.members) > 0 || Number(row.memberships) > 0) {
      findings.push(
        `role ${role} has role memberships (${row.members} member(s), ${row.memberships} membership(s)); the owner exemption would be assumable`
      );
    }
  }

  // Exact privileges of the owner.
  const columns = await readColumnGrants(db, WORKFLOW_PURGE_OWNER_ROLE);
  const tables = await readTableGrants(db, WORKFLOW_PURGE_OWNER_ROLE);
  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    WORKFLOW_PURGE_OWNER_COLUMN_GRANTS
  )) {
    for (const [privilege, list] of Object.entries(grants)) {
      for (const column of list)
        expected.add(`${privilege} ${table}.${column}`);
    }
  }

  const deletes = new Set(WORKFLOW_PURGE_OWNER_TABLE_DELETES);

  for (const row of tables) {
    if (row.privilege_type !== "DELETE" || !deletes.has(row.table_name)) {
      findings.push(
        `${WORKFLOW_PURGE_OWNER_ROLE} holds ${row.privilege_type} on ${row.table_name} at table level, which is not a reviewed privilege`
      );
    }
  }
  for (const table of deletes) {
    if (
      !tables.some(
        (row) => row.table_name === table && row.privilege_type === "DELETE"
      )
    ) {
      findings.push(`${WORKFLOW_PURGE_OWNER_ROLE} lost DELETE on ${table}`);
    }
  }

  // A table-level DELETE does not appear as a column privilege; every other
  // privilege here is column-scoped, and a table-level SELECT/INSERT/UPDATE would
  // have been flagged above.
  const actual = new Set(
    columns
      .filter((row) => row.privilege_type !== "DELETE")
      .map(
        (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
      )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${WORKFLOW_PURGE_OWNER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }
  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${WORKFLOW_PURGE_OWNER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  // The job role holds EXACTLY the reviewed column privileges (sql/947) and no
  // table-level one: the tenants it walks, and its own audit rows. No privilege
  // on any workflow table, the legal holds or the tombstones.
  const jobTables = await readTableGrants(db, WORKFLOW_PURGE_JOB_ROLE);
  const jobColumns = await readColumnGrants(db, WORKFLOW_PURGE_JOB_ROLE);
  const jobExpected = new Set<string>();

  for (const [table, grants] of Object.entries(
    WORKFLOW_PURGE_JOB_COLUMN_GRANTS
  )) {
    for (const [privilege, list] of Object.entries(grants)) {
      for (const column of list)
        jobExpected.add(`${privilege} ${table}.${column}`);
    }
  }

  // A column-only grant never shows in `role_table_grants` (it lists a table
  // privilege only when it covers the whole table), so ANY row here is a
  // table-level privilege.
  for (const row of jobTables) {
    findings.push(
      `${WORKFLOW_PURGE_JOB_ROLE} holds ${row.privilege_type} on ${row.table_name} at table level; it may hold only the reviewed column privileges and EXECUTE on the purge functions`
    );
  }

  const jobActual = new Set(
    jobColumns.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );

  for (const grant of jobActual) {
    if (!jobExpected.has(grant)) {
      findings.push(
        `${WORKFLOW_PURGE_JOB_ROLE} holds ${grant}, which is not a reviewed privilege (it may hold only the reviewed column privileges and EXECUTE on the purge functions)`
      );
    }
  }
  for (const grant of jobExpected) {
    if (!jobActual.has(grant)) {
      findings.push(
        `${WORKFLOW_PURGE_JOB_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  // Session bounds (sql/947, the sql/428 convention).
  findings.push(
    ...(await findDedicatedRoleTimeoutFindings(
      db,
      WORKFLOW_PURGE_JOB_ROLE,
      // sql/956: the job's session does its interval arithmetic in UTC.
      { ...DEDICATED_ROLE_SESSION_TIMEOUTS, TimeZone: "UTC" }
    ))
  );

  // What the owner owns.
  const ownedFunctions = (await db`
    SELECT p.oid::regprocedure::text AS signature FROM pg_proc p
    WHERE p.proowner = to_regrole(${WORKFLOW_PURGE_OWNER_ROLE})::oid ORDER BY 1
  `) as { signature: string }[];
  const reviewed = new Set(
    WORKFLOW_PURGE_FUNCTIONS.map((pin) => pin.signature)
  );

  for (const row of ownedFunctions) {
    if (!reviewed.has(row.signature)) {
      findings.push(
        `function ${row.signature} is owned by ${WORKFLOW_PURGE_OWNER_ROLE} and is not a reviewed pin (it would run with that role's reads and DELETEs)`
      );
    }
  }

  const ownedRelations = (await db`
    SELECT c.relname FROM pg_class c
    WHERE c.relowner = to_regrole(${WORKFLOW_PURGE_OWNER_ROLE})::oid
  `) as { relname: string }[];

  for (const row of ownedRelations) {
    findings.push(`${WORKFLOW_PURGE_OWNER_ROLE} owns relation ${row.relname}`);
  }

  // Every policy that reaches the owner.
  const pinnedFloors = new Set(
    WORKFLOW_PURGE_FLOOR_POLICIES.map((pin) => pin.policy)
  );
  const policies = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polpermissive AS permissive,
           p.polcmd::text AS command,
           pg_get_expr(p.polqual, p.polrelid) AS expression
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE c.relname = ANY (${db.array(Object.keys(OWNER_REACHED_TABLES), "text")})
      AND (0::oid = ANY (p.polroles)
           OR to_regrole(${WORKFLOW_PURGE_OWNER_ROLE})::oid = ANY (p.polroles))
  `) as {
    table_name: string;
    policy: string;
    permissive: boolean;
    command: string;
    expression: string | null;
  }[];

  for (const row of policies) {
    if (row.permissive) {
      if (
        row.policy !== `${row.table_name}_tenant_isolation` ||
        row.command !== "*" ||
        normalise(row.expression ?? "") !== OWNER_REACHED_TABLES[row.table_name]
      ) {
        findings.push(
          `${row.table_name} has a PERMISSIVE policy ${row.policy} that reaches ${WORKFLOW_PURGE_OWNER_ROLE} and is not the table's tenant isolation exactly (a widened view, or a referencing row hidden from the owner)`
        );
      }
    } else if (!pinnedFloors.has(row.policy)) {
      findings.push(
        `${row.table_name} has a RESTRICTIVE policy ${row.policy} that reaches ${WORKFLOW_PURGE_OWNER_ROLE} and is not a reviewed floor (it could hide a referencing row from the owner, so the instance would look free)`
      );
    }
  }

  // sql/956: the application role no longer deletes a delegation (a revocation
  // is a status change); only the purge owner holds DELETE.
  const appDelete = (await db`
    SELECT has_table_privilege('awcms_app', 'awcms_workflow_delegations', 'DELETE') AS app_del,
           has_table_privilege('awcms_worker', 'awcms_workflow_delegations', 'DELETE') AS worker_del,
           has_table_privilege('public', 'awcms_workflow_delegations', 'DELETE') AS public_del
  `) as { app_del: boolean; worker_del: boolean; public_del: boolean }[];

  for (const [role, held] of [
    ["awcms_app", appDelete[0]?.app_del],
    ["awcms_worker", appDelete[0]?.worker_del],
    ["PUBLIC", appDelete[0]?.public_del]
  ] as const) {
    if (held) {
      findings.push(
        `${role} holds DELETE on awcms_workflow_delegations; only ${WORKFLOW_PURGE_OWNER_ROLE} may (a revocation is a status change)`
      );
    }
  }

  // sql/796: every key from another table to an instance refuses the delete
  // (NO ACTION) and is validated. A SET NULL / CASCADE key would let the purge
  // null or remove a referencing row silently when a reference appears in the
  // window between its last look and the DELETE.
  const keys = (await db`
    SELECT c.conrelid::regclass::text AS tbl, c.conname, c.confdeltype::text AS action,
           c.convalidated AS validated
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.confrelid = to_regclass('awcms_workflow_instances')
      AND c.conrelid <> to_regclass('awcms_workflow_instances')
  `) as { tbl: string; conname: string; action: string; validated: boolean }[];

  for (const key of keys) {
    if (key.action !== "a" || !key.validated) {
      findings.push(
        `${key.tbl} key ${key.conname} to a workflow instance is ${key.action === "a" ? "NO ACTION" : `confdeltype ${key.action}`}${key.validated ? "" : " and NOT VALIDATED"}; it must be a validated NO ACTION key so a late reference aborts the purge instead of being nulled or removed (sql/796)`
      );
    }
  }

  return findings;
}

class RollbackProbe extends Error {}

/**
 * The behavioural half of the S1 pins. In ONE transaction that is always rolled
 * back, in a throwaway tenant (and a second one):
 *
 *   - POSITIVE CONTROLS: a cancelled instance back-dated 61 months is eligible
 *     and carries a `completed_at` the database stamped;
 *   - a `completed_at` supplied on the finishing UPDATE is overwritten; one
 *     supplied on INSERT, or on a pending row, is refused;
 *   - a back-dated `updated_at` written with the verdict does not make an
 *     instance eligible; a 59-month instance, a pending one, one of a 120-month
 *     resource type at 90 months, another tenant's id and a NULL are not;
 *   - an active tenant-wide hold, and one on a workflow descriptor, hold it; one
 *     on another descriptor does not.
 *
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeWorkflowRetentionExpand(
  db: Bun.SQL
): Promise<{ ran: boolean; findings: string[] }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeWorkflowRetentionExpand", {
      ran: false,
      findings: []
    });
  }

  const findings: string[] = [];
  // A transaction handle has `savepoint` and no `begin`; the root client is the
  // reverse. Either way the work is rolled back, so a test that mutated the
  // schema inside a transaction can hand it in.
  const nested = (db as { savepoint?: unknown }).savepoint !== undefined;
  const scope = (
    work: (tx: Bun.TransactionSQL) => Promise<void>
  ): Promise<unknown> =>
    nested ? (db as Bun.TransactionSQL).savepoint(work) : db.begin(work);

  try {
    await scope(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const actor = crypto.randomUUID();
      const definitions: Record<string, string> = {};

      await tx`SET LOCAL session_replication_role = replica`;

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;

        const definition = (await tx`
          INSERT INTO awcms_workflow_definitions
            (tenant_id, workflow_key, name, version, lifecycle_status, graph)
          VALUES (${id}, 'probe', 'probe', 1, 'active',
                  ${{ startNodeId: "end", nodes: [{ id: "end", type: "end", outcome: "approved" }] }}::jsonb)
          RETURNING id
        `) as { id: string }[];

        definitions[id] = definition[0]!.id;
      }

      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const start = async (
        resourceType: string,
        id: string = tenant
      ): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id,
             requested_by_tenant_user_id)
          VALUES (${id}, ${definitions[id]!}, ${resourceType}, ${crypto.randomUUID()}, ${actor})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };

      const cancel = async (id: string, setSql = ""): Promise<void> => {
        await tx.unsafe(
          `UPDATE awcms_workflow_instances SET status = 'cancelled'${setSql} WHERE id = '${id}'`
        );
      };

      const age = async (id: string, months: number): Promise<void> => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_workflow_instances
          SET completed_at = now() - make_interval(months => ${months})
          WHERE id = ${id}
        `;
        await tx`SET LOCAL session_replication_role = origin`;
      };

      const eligible = async (
        id: string | null,
        forTenant: string | null = tenant
      ): Promise<boolean> => {
        const rows = (await tx`
          SELECT awcms_workflow_instance_purge_eligible(${forTenant}::uuid, ${id}::uuid) AS ok
        `) as { ok: boolean }[];

        return rows[0]!.ok;
      };

      const refuses = async (
        label: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<void> => {
        let message = "";

        try {
          await tx.savepoint(async (savepoint) => {
            await statement(savepoint);
          });
        } catch (error) {
          // tx-swallow-ok: savepoint -- the clock trigger refusing is the
          // expected outcome; only a success is a finding.
          message = error instanceof Error ? error.message : String(error);
        }

        if (!message.includes("WORKFLOW_INSTANCE_COMPLETED_AT")) {
          findings.push(
            `${label}: expected the completion clock to refuse it, got ${message === "" ? "success" : message.slice(0, 120)}`
          );
        }
      };

      // POSITIVE CONTROL: a finished instance 61 months old is eligible, with a
      // clock the database stamped.
      const old = await start("probe_type");

      await cancel(old);

      const stamped = (await tx`
        SELECT completed_at IS NOT NULL
               AND completed_at > now() - interval '1 hour' AS ok
        FROM awcms_workflow_instances WHERE id = ${old}
      `) as { ok: boolean }[];

      if (!stamped[0]?.ok) {
        findings.push(
          "an instance that finished did not get a database-stamped completed_at"
        );
      }

      await age(old, 61);

      if (!(await eligible(old))) {
        findings.push(
          "positive control failed: a cancelled instance 61 months old is not eligible"
        );
      }

      // A supplied value on the finishing UPDATE is overwritten.
      const forged = await start("probe_type");

      await cancel(forged, ", completed_at = now() - interval '60 months'");

      const overwritten = (await tx`
        SELECT completed_at > now() - interval '1 hour' AS ok
        FROM awcms_workflow_instances WHERE id = ${forged}
      `) as { ok: boolean }[];

      if (!overwritten[0]?.ok) {
        findings.push(
          "a completed_at supplied on the finishing UPDATE was kept instead of overwritten"
        );
      }

      // Refused on INSERT, and on a pending row.
      await refuses(
        "INSERT with completed_at",
        (savepoint) =>
          savepoint`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id,
             requested_by_tenant_user_id, completed_at)
          VALUES (${tenant}, ${definitions[tenant]!}, 'probe_type', ${crypto.randomUUID()},
                  ${actor}, now())
        `
      );

      const pending = await start("probe_type");

      await refuses(
        "UPDATE of completed_at on a pending instance",
        (savepoint) =>
          savepoint`UPDATE awcms_workflow_instances SET completed_at = now() WHERE id = ${pending}`
      );

      // The pending instance is OLD, so only its status keeps it from being
      // eligible: a function that dropped the status test would say yes.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE awcms_workflow_instances
        SET created_at = now() - interval '99 months',
            updated_at = now() - interval '99 months'
        WHERE id = ${pending}
      `;
      await tx`SET LOCAL session_replication_role = origin`;

      // A back-dated updated_at does not make an instance eligible.
      const backDated = await start("probe_type");

      await cancel(backDated, ", updated_at = now() - interval '66 months'");

      if (await eligible(backDated)) {
        findings.push(
          "an instance whose verdict carried a back-dated updated_at became eligible (the clock must be completed_at)"
        );
      }

      // Negative controls.
      const young = await start("probe_type");

      await cancel(young);
      await age(young, 59);

      if (await eligible(young)) {
        findings.push("an instance 59 months old is eligible");
      }
      if (await eligible(pending)) {
        findings.push("a pending instance is eligible");
      }

      const regulated = await start("hr_attendance_correction");

      await cancel(regulated);
      await age(regulated, 90);

      if (await eligible(regulated)) {
        findings.push(
          "a 90-month instance of a 120-month resource type is eligible (the floor does not lengthen retention)"
        );
      }
      if (await eligible(old, other)) {
        findings.push("an instance is eligible for another tenant's id");
      }
      if ((await eligible(null)) || (await eligible(old, null))) {
        findings.push("a NULL argument is eligible");
      }

      // Legal holds.
      const hold = async (descriptor: string | null): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason,
             authority_reference, requested_by)
          VALUES (${tenant}, ${descriptor}, 's', 'r', 'a', ${actor})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };
      const release = async (id: string): Promise<void> => {
        await tx`
          UPDATE awcms_data_lifecycle_legal_holds
          SET status = 'released', released_at = now(), released_by = ${actor},
              release_reason = 'probe'
          WHERE id = ${id}
        `;
      };

      const other_ = await hold("crm_leads.leads");

      if (!(await eligible(old))) {
        findings.push("a hold on another descriptor held a workflow instance");
      }

      await release(other_);

      const wide = await hold(null);

      if (await eligible(old)) {
        findings.push("a tenant-wide active hold did not hold the instance");
      }

      await release(wide);

      const scoped = await hold("workflow.workflow_instances");

      if (await eligible(old)) {
        findings.push(
          "an active hold on a workflow descriptor did not hold the instance"
        );
      }

      await release(scoped);

      // The grace period (sql/956, owner decision of 17 December 2026): a hold
      // released moments ago STILL holds; one released 29 days ago still holds;
      // one released 31 days ago no longer does. `released_at` is database-stamped
      // and final, so the back-dating is done with triggers off, then restored.
      if (await eligible(old)) {
        findings.push(
          "a hold released a moment ago did not hold the instance (the 30-day grace is gone)"
        );
      }

      const backdate = async (days: number): Promise<void> => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_data_lifecycle_legal_holds
          SET released_at = clock_timestamp() - make_interval(days => ${days})
          WHERE tenant_id = ${tenant} AND status = 'released'
        `;
        await tx`SET LOCAL session_replication_role = origin`;
      };

      await backdate(29);

      if (await eligible(old)) {
        findings.push(
          "a hold released 29 days ago did not hold the instance (the grace period is shorter than 30 days)"
        );
      }

      await backdate(31);

      if (!(await eligible(old))) {
        findings.push(
          "a hold released 31 days ago still holds the instance (the grace period is longer than 30 days)"
        );
      }

      // An ACTIVE hold whose ends_at lapsed holds for the same 30 days after it.
      const lapse = async (days: number): Promise<string> => {
        await tx`SET LOCAL session_replication_role = replica`;

        const rows = (await tx`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason,
             authority_reference, requested_by, starts_at, ends_at)
          VALUES (${tenant}, NULL, 's', 'r', 'a', ${actor},
                  now() - interval '200 days',
                  clock_timestamp() - make_interval(days => ${days}))
          RETURNING id
        `) as { id: string }[];

        await tx`SET LOCAL session_replication_role = origin`;

        return rows[0]!.id;
      };
      const lapsed = await lapse(29);

      if (await eligible(old)) {
        findings.push(
          "an active hold that lapsed 29 days ago did not hold the instance"
        );
      }

      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM awcms_data_lifecycle_legal_holds WHERE id = ${lapsed}`;
      await tx`SET LOCAL session_replication_role = origin`;
      await lapse(31);

      if (!(await eligible(old))) {
        findings.push(
          "an active hold that lapsed 31 days ago still holds the instance"
        );
      }

      // Delegations (sql/956): the control, the clock, the holds and the grace.
      const delegation = async (
        revokedMonths: number | null
      ): Promise<string> => {
        await tx`SET LOCAL session_replication_role = replica`;

        const rows = (await tx`
          INSERT INTO awcms_workflow_delegations
            (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id,
             effective_from, reason, status, created_by_tenant_user_id, revoked_at)
          VALUES (${tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
                  now() - interval '90 months', 'probe',
                  ${revokedMonths === null ? "active" : "revoked"}, ${actor},
                  ${
                    revokedMonths === null
                      ? null
                      : tx`now() - make_interval(months => ${revokedMonths})`
                  })
          RETURNING id
        `) as { id: string }[];

        await tx`SET LOCAL session_replication_role = origin`;

        return rows[0]!.id;
      };
      const delegationEligible = async (
        id: string | null,
        forTenant: string | null = tenant
      ): Promise<boolean> => {
        const rows = (await tx`
          SELECT awcms_workflow_delegation_purge_eligible(${forTenant}::uuid, ${id}::uuid) AS ok
        `) as { ok: boolean }[];

        return rows[0]!.ok;
      };

      // The earlier holds of this probe are on the same tenant: clear them so the
      // delegation checks start from no hold at all.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM awcms_data_lifecycle_legal_holds WHERE tenant_id = ${tenant}`;
      await tx`SET LOCAL session_replication_role = origin`;

      const oldDelegation = await delegation(61);

      if (!(await delegationEligible(oldDelegation))) {
        findings.push(
          "positive control failed: a delegation revoked 61 months ago is not eligible"
        );
      }
      if (await delegationEligible(await delegation(59))) {
        findings.push("a delegation revoked 59 months ago is eligible");
      }
      if (await delegationEligible(await delegation(null))) {
        findings.push(
          "an open-ended, never-revoked delegation is eligible (it must never be)"
        );
      }
      if (await delegationEligible(oldDelegation, other)) {
        findings.push("a delegation is eligible for another tenant's id");
      }
      if (
        (await delegationEligible(null)) ||
        (await delegationEligible(oldDelegation, null))
      ) {
        findings.push("a NULL argument made a delegation eligible");
      }

      const delegationHold = await hold(null);

      if (await delegationEligible(oldDelegation)) {
        findings.push("a tenant-wide active hold did not hold the delegation");
      }

      await release(delegationHold);

      if (await delegationEligible(oldDelegation)) {
        findings.push(
          "a hold released a moment ago did not hold the delegation (the 30-day grace is gone)"
        );
      }

      const backdateDelegationHold = async (days: number): Promise<void> => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_data_lifecycle_legal_holds
          SET released_at = clock_timestamp() - make_interval(days => ${days})
          WHERE id = ${delegationHold}
        `;
        await tx`SET LOCAL session_replication_role = origin`;
      };

      await backdateDelegationHold(29);

      if (await delegationEligible(oldDelegation)) {
        findings.push(
          "a hold released 29 days ago did not hold the delegation"
        );
      }

      await backdateDelegationHold(31);

      if (!(await delegationEligible(oldDelegation))) {
        findings.push("a hold released 31 days ago still holds the delegation");
      }

      // The clock no writer can set (sql/956): as `awcms_app`, a forged INSERT
      // (a window that already ended) and a forged UPDATE (moving
      // `effective_from`) are refused by the guard trigger, with the triggers back
      // ON for these two statements.
      await tx`SET LOCAL session_replication_role = origin`;

      const activeDelegation = await delegation(null);
      const guardRefuses = async (
        label: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<void> => {
        let message = "";

        try {
          await tx.savepoint(async (savepoint) => {
            await savepoint.unsafe("SET LOCAL ROLE awcms_app");
            await statement(savepoint);
          });
        } catch (error) {
          // tx-swallow-ok: savepoint -- the guard refusing is the expected
          // outcome; only a success (or another error) is a finding.
          message = error instanceof Error ? error.message : String(error);
        }

        if (!message.includes("WORKFLOW_DELEGATION_CLOCK")) {
          findings.push(
            `${label}: expected the delegation clock guard to refuse it, got ${message === "" ? "success" : message.slice(0, 120)}`
          );
        }
      };

      await guardRefuses(
        "awcms_app INSERT of a delegation that has already ended",
        (db) => db`
          INSERT INTO awcms_workflow_delegations
            (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id,
             effective_from, effective_to, reason, created_by_tenant_user_id)
          VALUES (${tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
                  now() - interval '90 months', now() - interval '60 months',
                  'forged', ${actor})
        `
      );
      await guardRefuses(
        "awcms_app UPDATE of effective_from on a delegation",
        (db) => db`
          UPDATE awcms_workflow_delegations
          SET effective_from = now() - interval '120 months'
          WHERE id = ${activeDelegation}
        `
      );

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      findings.push(
        `the workflow retention probe could not run: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { ran: true, findings };
}

/**
 * The behavioural half of the S2 pins. In ONE transaction that is always rolled
 * back, in a throwaway tenant (and a second one), with the guards off for the
 * FIXTURE only:
 *
 *   - POSITIVE CONTROL: AS `awcms_workflow_purge` the candidate list names the
 *     one eligible tree (61 months, with a task, a seat, two decisions and a join
 *     arrival) and nothing else, `awcms_workflow_purge_instance` removes it whole
 *     with the right counts, and a tombstone with the digest of its decisions
 *     exists;
 *   - the same call answers `purged = false` and zeros for a young tree, a
 *     pending one, one held by an OMES request (whose column is NOT nulled) and
 *     an unknown id, and RAISES for a tenant that is not the transaction's;
 *   - AS THE JOB ROLE it cannot read or delete a workflow table;
 *   - AS THE OWNER ROLE a direct DELETE of a young tree's decision removes
 *     nothing (the floor), an UPDATE and a row lock are refused, and nothing it
 *     did leaves the young tree short of a row.
 *
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeWorkflowPurge(
  db: Bun.SQL
): Promise<{ ran: boolean; findings: string[] }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeWorkflowPurge", { ran: false, findings: [] });
  }

  const findings: string[] = [];
  const nested = (db as { savepoint?: unknown }).savepoint !== undefined;
  const scope = (
    work: (tx: Bun.TransactionSQL) => Promise<void>
  ): Promise<unknown> =>
    nested ? (db as Bun.TransactionSQL).savepoint(work) : db.begin(work);

  try {
    await scope(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const actor = crypto.randomUUID();
      const definitions: Record<string, string> = {};

      await tx`SET LOCAL session_replication_role = replica`;

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;

        const definition = (await tx`
          INSERT INTO awcms_workflow_definitions
            (tenant_id, workflow_key, name, version, lifecycle_status, graph)
          VALUES (${id}, 'probe', 'probe', 1, 'active',
                  ${{ startNodeId: "end", nodes: [{ id: "end", type: "end", outcome: "approved" }] }}::jsonb)
          RETURNING id
        `) as { id: string }[];

        definitions[id] = definition[0]!.id;
      }

      const tree = async (
        forTenant: string,
        status: string,
        months: number
      ): Promise<{ id: string; task: string }> => {
        const instance = (await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, completed_at, updated_at)
          VALUES (${forTenant}, ${definitions[forTenant]!}, 'probe_type', ${crypto.randomUUID()},
                  ${status}, ${actor},
                  ${status === "pending" ? null : tx`now() - make_interval(months => ${months})`},
                  ${status === "pending" ? tx`now() - make_interval(months => ${months})` : tx`now()`})
          RETURNING id
        `) as { id: string }[];
        const task = (await tx`
          INSERT INTO awcms_workflow_tasks (tenant_id, workflow_instance_id, node_id, status)
          VALUES (${forTenant}, ${instance[0]!.id}, 'n', 'completed') RETURNING id
        `) as { id: string }[];

        await tx`
          INSERT INTO awcms_workflow_task_assignments (tenant_id, workflow_task_id, tenant_user_id, status)
          VALUES (${forTenant}, ${task[0]!.id}, ${actor}, 'decided')
        `;
        await tx`
          INSERT INTO awcms_workflow_decisions
            (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id, created_at)
          VALUES (${forTenant}, ${task[0]!.id}, 'approve', ${actor}, '2026-01-02 03:04:05.123456+00'),
                 (${forTenant}, ${task[0]!.id}, 'reject', ${crypto.randomUUID()}, '2026-01-03 03:04:05.654321+00')
        `;
        await tx`
          INSERT INTO awcms_workflow_join_arrivals (tenant_id, workflow_instance_id, join_node_id, branch_node_id)
          VALUES (${forTenant}, ${instance[0]!.id}, 'j', 'b')
        `;

        return { id: instance[0]!.id, task: task[0]!.id };
      };

      const eligible = await tree(tenant, "cancelled", 61);
      const young = await tree(tenant, "cancelled", 59);
      const pending = await tree(tenant, "pending", 99);
      const held = await tree(tenant, "approved", 66);
      const foreign = await tree(other, "cancelled", 66);

      await tx`
        INSERT INTO awcms_omes_operation_requests
          (tenant_id, request_id, server_id, operation, workflow_instance_id)
        VALUES (${tenant}, 'probe-held', 'srv', 'stop', ${held.id})
      `;
      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const remaining = async (id: string): Promise<number> => {
        const rows = (await tx`
          SELECT (SELECT count(*) FROM awcms_workflow_instances WHERE id = ${id})
               + (SELECT count(*) FROM awcms_workflow_decisions d
                  JOIN awcms_workflow_tasks t ON t.id = d.workflow_task_id
                  WHERE t.workflow_instance_id = ${id}) AS n
        `) as { n: string }[];

        return Number(rows[0]!.n);
      };

      /** A statement as `role`, in a savepoint; true when PostgreSQL refused it. */
      const refused = async (
        role: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<boolean> => {
        try {
          await tx.savepoint(async (savepoint) => {
            await savepoint.unsafe(`SET LOCAL ROLE ${role}`);
            await statement(savepoint);
          });
        } catch {
          // tx-swallow-ok: savepoint -- a refusal is the expected outcome here.
          return true;
        }

        return false;
      };

      // AS THE JOB ROLE.
      await tx.unsafe(`SET LOCAL ROLE ${WORKFLOW_PURGE_JOB_ROLE}`);

      const candidates = (await tx`
        SELECT * FROM awcms_workflow_purge_candidates(${tenant}, 100)
      `) as { instance_id: string }[];

      if (
        candidates.length !== 1 ||
        candidates[0]!.instance_id !== eligible.id
      ) {
        findings.push(
          `positive control failed: the candidate list is [${candidates.map((row) => row.instance_id).join(", ")}], not the one eligible tree`
        );
      }

      const answer = async (id: string | null): Promise<string> => {
        const rows = (await tx`
          SELECT * FROM awcms_workflow_purge_instance(${tenant}, ${id}::uuid)
        `) as Record<string, unknown>[];

        return JSON.stringify(rows[0]);
      };
      const none = JSON.stringify({
        purged: false,
        decisions_deleted: 0,
        assignments_deleted: 0,
        join_arrivals_deleted: 0,
        tasks_deleted: 0
      });

      for (const [label, id] of [
        ["a young tree", young.id],
        ["a pending tree", pending.id],
        ["a tree held by an OMES request", held.id],
        ["another tenant's tree", foreign.id],
        ["an unknown id", crypto.randomUUID()],
        ["NULL", null]
      ] as const) {
        if ((await answer(id)) !== none) {
          findings.push(
            `${label} was purged or answered differently from "not eligible"`
          );
        }
      }

      const purged = await answer(eligible.id);

      if (
        purged !==
        JSON.stringify({
          purged: true,
          decisions_deleted: 2,
          assignments_deleted: 1,
          join_arrivals_deleted: 1,
          tasks_deleted: 1
        })
      ) {
        findings.push(
          `positive control failed: purging the eligible tree answered ${purged}`
        );
      }

      // A tenant that is not the transaction's raises.
      if (
        !(await refused(
          WORKFLOW_PURGE_JOB_ROLE,
          (savepoint) =>
            savepoint`SELECT * FROM awcms_workflow_purge_instance(${other}, ${foreign.id})`
        ))
      ) {
        findings.push(
          "the purge accepted a tenant that is not the transaction tenant"
        );
      }

      // The job role holds no table privilege.
      for (const statement of [
        (savepoint: Bun.SQL) =>
          savepoint`SELECT id FROM awcms_workflow_instances`,
        (savepoint: Bun.SQL) =>
          savepoint`DELETE FROM awcms_workflow_decisions WHERE tenant_id = ${tenant}`
      ]) {
        if (!(await refused(WORKFLOW_PURGE_JOB_ROLE, statement))) {
          findings.push(
            `${WORKFLOW_PURGE_JOB_ROLE} could read or delete a workflow table directly`
          );
        }
      }

      await tx`RESET ROLE`;

      // The tombstone, read as the superuser.
      const tombstone = (await tx`
        SELECT decisions_count, tasks_count, final_status,
               decisions_digest ~ '^[0-9a-f]{64}$' AS digest_ok
        FROM awcms_workflow_purge_tombstones WHERE instance_id = ${eligible.id}
      `) as {
        decisions_count: number;
        tasks_count: number;
        final_status: string;
        digest_ok: boolean;
      }[];

      if (
        tombstone.length !== 1 ||
        tombstone[0]!.decisions_count !== 2 ||
        tombstone[0]!.tasks_count !== 1 ||
        tombstone[0]!.final_status !== "cancelled" ||
        !tombstone[0]!.digest_ok
      ) {
        findings.push("the purge did not leave its tombstone");
      }
      if ((await remaining(eligible.id)) !== 0) {
        findings.push("the purged tree left rows behind");
      }
      for (const [label, other_] of [
        ["young", young],
        ["pending", pending],
        ["held", held],
        ["foreign", foreign]
      ] as const) {
        if ((await remaining(other_.id)) !== 3) {
          findings.push(`the ${label} tree lost rows (it must keep all three)`);
        }
      }

      const omes = (await tx`
        SELECT workflow_instance_id FROM awcms_omes_operation_requests
        WHERE request_id = 'probe-held'
      `) as { workflow_instance_id: string | null }[];

      if (omes[0]?.workflow_instance_id !== held.id) {
        findings.push("an OMES request lost its workflow_instance_id");
      }

      // AS THE OWNER ROLE: the floor hides a young tree's rows; no UPDATE, no lock.
      await tx.unsafe(`SET LOCAL ROLE ${WORKFLOW_PURGE_OWNER_ROLE}`);

      const direct = (await tx`
        DELETE FROM awcms_workflow_decisions
        WHERE workflow_task_id = ${young.task} RETURNING id
      `) as unknown[];

      if (direct.length !== 0) {
        findings.push(
          `${WORKFLOW_PURGE_OWNER_ROLE} deleted ${direct.length} decision(s) of a young instance directly`
        );
      }

      for (const statement of [
        (savepoint: Bun.SQL) =>
          savepoint`UPDATE awcms_workflow_decisions SET decision = 'approve' WHERE workflow_task_id = ${young.task}`,
        (savepoint: Bun.SQL) =>
          savepoint`SELECT id FROM awcms_workflow_instances WHERE id = ${young.id} FOR UPDATE`
      ]) {
        if (!(await refused(WORKFLOW_PURGE_OWNER_ROLE, statement))) {
          findings.push(
            `${WORKFLOW_PURGE_OWNER_ROLE} could UPDATE or lock a workflow row`
          );
        }
      }

      await tx`RESET ROLE`;

      if ((await remaining(young.id)) !== 3) {
        findings.push("the young tree lost rows to the owner role");
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      findings.push(
        `the workflow purge probe could not run: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { ran: true, findings };
}

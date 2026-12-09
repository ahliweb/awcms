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
import type { PinnedTrigger } from "../security-readiness";
import { skipProbe } from "./readiness-probe-skips";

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
    executors: [],
    body: "SELECT p_tenant_id IS NULL OR p_instance_id IS NULL OR EXISTS ( SELECT 1 FROM public.awcms_hr_attendance_corrections c WHERE c.tenant_id = p_tenant_id AND c.workflow_instance_id = p_instance_id ) OR EXISTS ( SELECT 1 FROM public.awcms_procurement_documents d WHERE d.tenant_id = p_tenant_id AND d.approval_instance_id = p_instance_id ) OR EXISTS ( SELECT 1 FROM public.awcms_omes_operation_requests o WHERE o.tenant_id = p_tenant_id AND o.workflow_instance_id = p_instance_id ) OR EXISTS ( SELECT 1 FROM public.awcms_omes_ai_egress_approvals a WHERE a.tenant_id = p_tenant_id AND a.workflow_instance_id = p_instance_id )"
  },
  {
    signature: "awcms_workflow_instance_purge_eligible(uuid,uuid)",
    language: "sql",
    volatility: "s",
    returns: "boolean",
    searchPath: "pg_catalog, public, pg_temp",
    executors: [],
    body: "SELECT COALESCE(( SELECT i.status IN ('approved', 'rejected', 'cancelled') AND COALESCE(i.completed_at, i.updated_at) < now() - make_interval( months => GREATEST( 24, COALESCE( (SELECT r.min_retention_months FROM public.awcms_workflow_resource_retention r WHERE r.resource_type = i.resource_type), 24 ) ) ) AND NOT public.awcms_workflow_instance_referenced(i.tenant_id, i.id) AND NOT EXISTS ( SELECT 1 FROM public.awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = i.tenant_id AND h.status = 'active' AND h.starts_at <= now() AND (h.ends_at IS NULL OR h.ends_at > now()) AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'workflow.%') ) FROM public.awcms_workflow_instances i WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id ), false)"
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

/** The exact trigger sets (`pinTriggerSet`): a later-ordered trigger could rewrite what the clock stamped. */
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

  // The floors: exactly the reviewed rows.
  const floors = (await db`
    SELECT resource_type, min_retention_months
    FROM awcms_workflow_resource_retention ORDER BY resource_type
  `) as { resource_type: string; min_retention_months: number }[];
  const actualFloors = floors
    .map((row) => `${row.resource_type}=${row.min_retention_months}`)
    .join(",");
  const reviewedFloors = [...WORKFLOW_RESOURCE_FLOORS]
    .sort((a, b) => a.resourceType.localeCompare(b.resourceType))
    .map((floor) => `${floor.resourceType}=${floor.months}`)
    .join(",");

  if (actualFloors !== reviewedFloors) {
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

class RollbackProbe extends Error {}

/**
 * The behavioural half of the S1 pins. In ONE transaction that is always rolled
 * back, in a throwaway tenant (and a second one):
 *
 *   - POSITIVE CONTROLS: a cancelled instance back-dated 25 months is eligible
 *     and carries a `completed_at` the database stamped;
 *   - a `completed_at` supplied on the finishing UPDATE is overwritten; one
 *     supplied on INSERT, or on a pending row, is refused;
 *   - a back-dated `updated_at` written with the verdict does not make an
 *     instance eligible; a 23-month instance, a pending one, one of a 120-month
 *     resource type at 30 months, another tenant's id and a NULL are not;
 *   - an active tenant-wide hold, and one on a workflow descriptor, hold it; one
 *     on another descriptor does not.
 *
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeWorkflowRetentionExpand(
  db: Bun.SQL
): Promise<{ ran: boolean; findings: string[] }> {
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

      // POSITIVE CONTROL: a finished instance 25 months old is eligible, with a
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

      await age(old, 25);

      if (!(await eligible(old))) {
        findings.push(
          "positive control failed: a cancelled instance 25 months old is not eligible"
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

      await cancel(backDated, ", updated_at = now() - interval '30 months'");

      if (await eligible(backDated)) {
        findings.push(
          "an instance whose verdict carried a back-dated updated_at became eligible (the clock must be completed_at)"
        );
      }

      // Negative controls.
      const young = await start("probe_type");

      await cancel(young);
      await age(young, 23);

      if (await eligible(young)) {
        findings.push("an instance 23 months old is eligible");
      }
      if (await eligible(pending)) {
        findings.push("a pending instance is eligible");
      }

      const regulated = await start("hr_attendance_correction");

      await cancel(regulated);
      await age(regulated, 30);

      if (await eligible(regulated)) {
        findings.push(
          "a 30-month instance of a 120-month resource type is eligible (the floor does not lengthen retention)"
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

      if (!(await eligible(old))) {
        findings.push("a released hold still holds the instance");
      }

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

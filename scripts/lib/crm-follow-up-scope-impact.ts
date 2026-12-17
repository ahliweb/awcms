/**
 * The impact report of ADR-0183 section 7 (Issue #1813): who stops seeing which
 * follow-up tasks, rules and stop signals when the business-scope confinement
 * is ON, computed BEFORE it is relied on for a tenant. Read-only: it issues no
 * INSERT, UPDATE or DELETE.
 *
 * It lives under `scripts/lib` and not under `src/modules/crm-follow-up/`
 * because it reads the pipeline catalogue (`awcms_crm_pipelines`, a `crm_leads`
 * table), which the module boundary of ADR-0183 section 3 keeps out of
 * `crm_follow_up` (`crm-follow-up:scope:check`). A one-off operator dry run is
 * not a request path, so it may look across the boundary the runtime may not.
 *
 * ## What it answers
 *
 * Today every `crm_follow_up` permission is tenant-wide, so a person confined
 * to a brand or an office sees every brand's queue. With the confinement ON
 * they see the work of the pipelines whose scope they cover. Per tenant:
 *
 *   - the OPEN tasks (open or escalated), the active rules (by the pipeline of
 *     their CURRENT revision) and the stop signals, each split into
 *     tenant-wide (visible to tenant-wide callers only), scoped and resolvable,
 *     scoped but unresolvable (visible to no confined caller), and unresolved (a
 *     NULL stamp, or a pipeline the catalogue no longer has: tenant-wide staff
 *     only, ADR-0183 section 1);
 *   - the callers who hold `crm_follow_up.tasks.read` or `.rules.read` and are
 *     NOT tenant-wide for that key (confined, or a key held only through a
 *     scoped grant), how many of them would lose sight of at least one item,
 *     and the largest number of tasks, rules and stop signals one of them would
 *     lose.
 *
 * ## What it deliberately does not do
 *
 * No name, no e-mail, no id of a person, task, rule or lead: counts only. It
 * does not evaluate an ABAC `deny` policy (that needs a session), so the "still
 * sees" side is an UPPER bound; the chokepoint can only remove more, never add.
 * The coverage it uses is the one the runtime uses (`queryHeldScopeCandidates`:
 * held started assignments and scoped grants plus their descendants, `exact` and
 * `descendant`, never `ancestor`). Like the runtime's list it counts only what
 * the first `MAX_COVERED_PIPELINES` covered pipelines would show, so a caller
 * holding more is reported on the capped (smaller) side; the cap is the runtime's
 * own and the report names it.
 */
import type { BusinessScopeHierarchyPort } from "../../src/modules/_shared/ports/business-scope-hierarchy-port";
import {
  fetchGrantedPermissionKeys,
  holdsTenantWidePermissionKey
} from "../../src/modules/identity-access/application/auth-context";
import {
  queryCallerScopeConfined,
  queryHeldScopeCandidates
} from "../../src/modules/identity-access/application/business-scope-confinement";
import { SCOPE_NARROWING_ENABLED } from "../../src/modules/identity-access/domain/scope-narrowing";

type Sql = Bun.SQL;

const TASKS_READ = "crm_follow_up.tasks.read";
const RULES_READ = "crm_follow_up.rules.read";

/** At most this many callers are examined per tenant; the rest are counted, not examined. */
export const MAX_EXAMINED_CALLERS = 500;

/** At most this many active people are scanned per tenant. */
export const MAX_SCANNED_PEOPLE = 5_000;

/** The runtime's own cap on the pipelines one confined list covers (`MAX_COVERED_PIPELINES`). */
export const REPORT_COVERED_PIPELINE_CAP = 25;

export type Split = {
  total: number;
  /** Visible to tenant-wide callers only: the pipeline has no business scope. */
  tenantWidePipelines: number;
  scopedPipelines: number;
  /** Of the scoped ones, those whose scope the hierarchy port cannot resolve: visible to NO confined caller. */
  unresolvedScopePipelines: number;
  /** A NULL stamp, or a pipeline the catalogue no longer has: tenant-wide staff only. */
  unresolvedRows: number;
};

export type FollowUpScopeImpactReport = {
  tenantId: string;
  openTasks: Split;
  activeRules: Split;
  stopSignals: Split;
  /** Callers holding a follow-up read key who are not tenant-wide for it (confined, or scoped-grant only). */
  affectedCallers: number;
  /** Of the examined ones, how many would stop seeing at least one task, rule or stop signal. */
  callersLosingSight: number;
  maxTasksLostByOneCaller: number;
  maxRulesLostByOneCaller: number;
  maxStopSignalsLostByOneCaller: number;
  /** Callers beyond {@link MAX_EXAMINED_CALLERS}, counted but not examined. */
  callersNotExamined: number;
  /** Active people beyond {@link MAX_SCANNED_PEOPLE}, not even scanned (0 for every ordinary tenant). */
  peopleNotScanned: number;
  /** The cap the runtime applies to the pipelines one confined list covers. */
  coveredPipelineCap: number;
  /** True while the report cannot see an ABAC deny: the "still sees" side is an upper bound. */
  upperBound: true;
};

type PipelineRow = {
  id: string;
  scope_type: string | null;
  scope_id: string | null;
};

type Counts = Map<string | null, number>;

async function countBy(query: Promise<unknown>): Promise<Counts> {
  const rows = (await query) as { pipeline_id: string | null; n: number }[];

  return new Map(rows.map((row) => [row.pipeline_id, row.n]));
}

/**
 * `now` is the instant "started" and "ended" are judged at, the same instant the
 * runtime's own confinement test uses.
 */
export async function buildFollowUpScopeImpactReport(
  tx: Sql,
  tenantId: string,
  now: Date,
  hierarchy: BusinessScopeHierarchyPort
): Promise<FollowUpScopeImpactReport> {
  const pipelines = (await tx`
    SELECT id, scope_type, scope_id::text AS scope_id
    FROM awcms_crm_pipelines
    WHERE tenant_id = ${tenantId}
  `) as PipelineRow[];
  const byId = new Map(pipelines.map((p) => [p.id, p]));

  const tasks = await countBy(
    tx`
      SELECT pipeline_id, count(*)::int AS n
      FROM awcms_crm_follow_up_tasks
      WHERE tenant_id = ${tenantId} AND status IN ('open', 'escalated')
      GROUP BY pipeline_id
    `
  );
  const signals = await countBy(
    tx`
      SELECT pipeline_id, count(*)::int AS n
      FROM awcms_crm_follow_up_stop_signals
      WHERE tenant_id = ${tenantId}
      GROUP BY pipeline_id
    `
  );
  // A rule's scope is the pipeline filter of its CURRENT revision; a rule with no
  // filter (NULL) acts on every brand and is tenant-wide staff's only.
  const rules = await countBy(
    tx`
      SELECT cr.pipeline_id, count(*)::int AS n
      FROM awcms_crm_follow_up_rules r
      JOIN awcms_crm_follow_up_rule_revisions cr
        ON cr.tenant_id = r.tenant_id AND cr.rule_id = r.id
       AND cr.revision_number = r.current_revision_number
      WHERE r.tenant_id = ${tenantId} AND r.status = 'active'
      GROUP BY cr.pipeline_id
    `
  );

  // Which scoped pipelines the hierarchy port can resolve right now.
  const resolvable = new Set<string>();

  for (const pipeline of pipelines) {
    if (!pipeline.scope_type || !pipeline.scope_id) continue;

    const resolution = await hierarchy.resolveScope(
      tx,
      tenantId,
      pipeline.scope_type,
      pipeline.scope_id
    );

    if (resolution.resolved) resolvable.add(pipeline.id);
  }

  const split = (counts: Counts): Split => {
    const out: Split = {
      total: 0,
      tenantWidePipelines: 0,
      scopedPipelines: 0,
      unresolvedScopePipelines: 0,
      unresolvedRows: 0
    };

    for (const [pipelineId, n] of counts) {
      out.total += n;

      const pipeline = pipelineId === null ? undefined : byId.get(pipelineId);

      if (pipelineId === null || !pipeline) {
        // A rule with no pipeline filter is tenant-wide by design; a NULL
        // stamp on a task or signal is an unresolved row. Both are tenant-wide
        // staff's only, so they are counted with the unresolved side.
        out.unresolvedRows += n;
      } else if (!pipeline.scope_type || !pipeline.scope_id) {
        out.tenantWidePipelines += n;
      } else {
        out.scopedPipelines += n;

        if (!resolvable.has(pipeline.id)) out.unresolvedScopePipelines += n;
      }
    }

    return out;
  };

  // Everyone who holds a follow-up read key by ANY grant, and whether it is
  // tenant-wide. Asked of `identity_access` one person at a time: a dry run, not
  // a hot path, and bounded below.
  const people = (await tx`
    SELECT id FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId}
      AND status = 'active'
      AND principal_kind = 'user'
    ORDER BY id
    LIMIT ${MAX_SCANNED_PEOPLE + 1}
  `) as { id: string }[];
  const holders: {
    tenantUserId: string;
    tasks: boolean;
    rules: boolean;
    tenantWide: boolean;
  }[] = [];

  for (const person of people.slice(0, MAX_SCANNED_PEOPLE)) {
    const granted = await fetchGrantedPermissionKeys(tx, tenantId, person.id);
    const hasTasks = granted.has(TASKS_READ);
    const hasRules = granted.has(RULES_READ);

    if (!hasTasks && !hasRules) continue;

    holders.push({
      tenantUserId: person.id,
      tasks: hasTasks,
      rules: hasRules,
      // Tenant-wide for EVERY key the person holds: one scoped key is enough to
      // confine that part of their view.
      tenantWide:
        (!hasTasks ||
          (await holdsTenantWidePermissionKey(
            tx,
            tenantId,
            person.id,
            TASKS_READ
          ))) &&
        (!hasRules ||
          (await holdsTenantWidePermissionKey(
            tx,
            tenantId,
            person.id,
            RULES_READ
          )))
    });
  }

  const taskTotal = [...tasks.values()].reduce((a, b) => a + b, 0);
  const ruleTotal = [...rules.values()].reduce((a, b) => a + b, 0);
  const signalTotal = [...signals.values()].reduce((a, b) => a + b, 0);

  let affected = 0;
  let examined = 0;
  let losing = 0;
  let maxTasks = 0;
  let maxRules = 0;
  let maxSignals = 0;

  for (const holder of holders) {
    const confined = await queryCallerScopeConfined(
      tx,
      tenantId,
      holder.tenantUserId,
      now
    );

    // Tenant-wide today and tomorrow: not confined AND the keys held tenant-wide.
    if (!confined && holder.tenantWide) continue;

    affected += 1;

    if (examined >= MAX_EXAMINED_CALLERS) continue;

    examined += 1;

    const candidates = await queryHeldScopeCandidates(
      tx,
      tenantId,
      holder.tenantUserId,
      now,
      hierarchy,
      { includeScopedGrants: SCOPE_NARROWING_ENABLED }
    );
    const covered = new Set(candidates.map((c) => `${c.type}:${c.id}`));
    // The runtime's list covers the first `cap` pipelines under the held scopes
    // (active first, then by id); the report counts the first `cap` by id, which is the same set unless the caller holds more than the cap.
    const visiblePipelines = pipelines
      .filter(
        (pipeline) =>
          pipeline.scope_type &&
          pipeline.scope_id &&
          resolvable.has(pipeline.id) &&
          covered.has(`${pipeline.scope_type}:${pipeline.scope_id}`)
      )
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, REPORT_COVERED_PIPELINE_CAP);
    const sum = (counts: Counts) =>
      visiblePipelines.reduce((n, p) => n + (counts.get(p.id) ?? 0), 0);
    const lostTasks = holder.tasks ? taskTotal - sum(tasks) : 0;
    const lostSignals = holder.tasks ? signalTotal - sum(signals) : 0;
    const lostRules = holder.rules ? ruleTotal - sum(rules) : 0;

    if (lostTasks > 0 || lostRules > 0 || lostSignals > 0) losing += 1;
    if (lostTasks > maxTasks) maxTasks = lostTasks;
    if (lostRules > maxRules) maxRules = lostRules;
    if (lostSignals > maxSignals) maxSignals = lostSignals;
  }

  return {
    tenantId,
    openTasks: split(tasks),
    activeRules: split(rules),
    stopSignals: split(signals),
    affectedCallers: affected,
    callersLosingSight: losing,
    maxTasksLostByOneCaller: maxTasks,
    maxRulesLostByOneCaller: maxRules,
    maxStopSignalsLostByOneCaller: maxSignals,
    callersNotExamined: affected - examined,
    peopleNotScanned: Math.max(0, people.length - MAX_SCANNED_PEOPLE),
    coveredPipelineCap: REPORT_COVERED_PIPELINE_CAP,
    upperBound: true
  };
}

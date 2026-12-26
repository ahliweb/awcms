/**
 * `bun run crm-follow-up:dispatch` — the unattended half of follow-up work
 * (Issue #1165, ADR-0159 section 6), one bounded pass per tenant:
 *
 *   1. ESCALATE: an `open` task whose escalation instant has passed becomes
 *      `escalated` (an action row), and the rule's escalation recipient, if
 *      any, is owed an `escalated` notice.
 *   2. DISPATCH: every pending notice whose time has come is RE-CHECKED and
 *      then either handed to the `WorkflowNotificationPort` (one INSERT into
 *      the e-mail outbox; the provider is called later by `email:dispatch`,
 *      outside any transaction), deferred, or settled without sending:
 *
 *        task no longer live              -> cancelled  task_closed
 *        lead has a stop signal           -> cancelled  lead_stopped
 *        recipient no longer the assignee -> cancelled  recipient_changed
 *        recipient not an ACTIVE user     -> suppressed recipient_inactive
 *        recipient lost the scope         -> suppressed scope_lost
 *        recipient lacks the task key     -> suppressed permission_missing
 *        outside the rule's working hours -> deferred to the next working instant
 *        recipient over the hourly cap    -> deferred
 *
 * Every decision about one task runs under the same per-lead advisory lock the
 * stop path takes (taken BEFORE any row lock, the order every writer uses), so
 * a stop and a dispatch never interleave: a notice is either handed over
 * before the stop committed (reported by the stop as already enqueued) or
 * cancelled by it.
 *
 * Nothing here is ever sent to a lead: every recipient is a tenant user.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  fetchActiveTenants,
  iterateTenantsInBatches
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import { log } from "../../../lib/logging/logger";
import type { WorkflowNotificationPort } from "../../_shared/ports/workflow-notification-port";
import {
  CRM_FOLLOW_UP_MODULE_KEY,
  isCrmFollowUpEnabled,
  isCrmFollowUpScopeRecheckEnabled,
  LIVE_TASK_STATUSES,
  NOTIFICATION_TEMPLATE_KEYS,
  type NotificationKind,
  type TaskSource,
  type TaskStatus
} from "../domain/crm-follow-up-constants";
import {
  calendarOf,
  definitionFromRow,
  type RevisionRow,
  type RuleDefinition
} from "../domain/rule-definition";
import { nextWorkingInstant } from "../domain/working-calendar";
import {
  countPendingConsentStops,
  sweepConsentWithdrawals,
  type ConsentSweepDeps
} from "./consent-withdrawal-sweep";
import { fetchSettings, isActiveForTenant } from "./settings-directory";
import {
  contactConsentHolds,
  isActiveTenantUser,
  leadStopApplies,
  lockLead,
  nextWorkingInstantOr,
  scheduleNotification
} from "./task-engine";

type Sql = Bun.SQL;

export const DISPATCH_BATCH_SIZE = 50;
/** How long a notice waits when the recipient is over the hourly cap or the port failed. */
export const DEFER_MINUTES = 15;

export type DispatchPass = {
  count: number;
  /** Stops newly recorded by the consent sweep (ADR-0187 slice S3). */
  stopped: number;
  /** Consent events whose handling failed and stays pending for the next pass. */
  stopFailed: number;
  escalated: number;
  enqueued: number;
  cancelled: number;
  suppressed: number;
  deferred: number;
  failed: number;
};

const EMPTY_PASS: DispatchPass = {
  count: 0,
  stopped: 0,
  stopFailed: 0,
  escalated: 0,
  enqueued: 0,
  cancelled: 0,
  suppressed: 0,
  deferred: 0,
  failed: 0
};

async function fetchDefinition(
  tx: Sql,
  tenantId: string,
  revisionId: string
): Promise<RuleDefinition | null> {
  const rows = (await tx`
    SELECT trigger_kind, pipeline_id, stage_category, stage_key, task_title,
           due_after_minutes, escalate_after_minutes, escalation_tenant_user_id,
           assignee_mode, fixed_assignee_tenant_user_id, notify_on_assign,
           notify_on_due, max_open_per_lead, time_zone, working_days,
           work_start_minute, work_end_minute, holidays
    FROM awcms_crm_follow_up_rule_revisions
    WHERE tenant_id = ${tenantId} AND id = ${revisionId}
  `) as RevisionRow[];

  return rows[0] ? definitionFromRow(rows[0]) : null;
}

/**
 * Rule definitions read during ONE pass of ONE tenant, keyed by revision id
 * (Issue #1991). A revision row is immutable, so the first read stays correct
 * for the rest of the pass; a `null` (missing revision) is cached too. It is
 * created by `runFollowUpDispatchPass` and dropped with it: never module-level
 * (a later pass must see rules published since), and never shared across
 * tenants (each pass runs for exactly one tenant).
 */
export type PassDefinitionCache = Map<string, RuleDefinition | null>;

async function cachedDefinition(
  tx: Sql,
  tenantId: string,
  cache: PassDefinitionCache,
  revisionId: string
): Promise<RuleDefinition | null> {
  if (cache.has(revisionId)) return cache.get(revisionId) ?? null;

  const definition = await fetchDefinition(tx, tenantId, revisionId);

  cache.set(revisionId, definition);

  return definition;
}

/** Exported for tests; production callers go through `runFollowUpDispatchPass`. */
export async function escalateDueTasks(
  tx: Sql,
  tenantId: string,
  now: Date,
  cache: PassDefinitionCache
): Promise<number> {
  const candidates = (await tx`
    SELECT id, lead_id FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${tenantId} AND status = 'open'
      AND escalate_at IS NOT NULL AND escalate_at <= ${now}
    ORDER BY escalate_at, id
    LIMIT ${DISPATCH_BATCH_SIZE}
  `) as { id: string; lead_id: string }[];
  let escalated = 0;

  for (const candidate of candidates) {
    await lockLead(tx, tenantId, candidate.lead_id);

    const rows = (await tx`
      SELECT id, status, rule_revision_id FROM awcms_crm_follow_up_tasks
      WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
        AND status = 'open' AND escalate_at <= ${now}
      FOR UPDATE SKIP LOCKED
    `) as { id: string; status: TaskStatus; rule_revision_id: string }[];
    const task = rows[0];

    if (!task) continue;

    await tx`
      UPDATE awcms_crm_follow_up_tasks
      SET status = 'escalated', escalated_at = ${now}, version = version + 1,
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${task.id}
    `;
    await tx`
      INSERT INTO awcms_crm_follow_up_task_actions
        (tenant_id, task_id, action, from_status, to_status, reason)
      VALUES (${tenantId}, ${task.id}, 'escalated', 'open', 'escalated', 'overdue')
    `;

    const definition = await cachedDefinition(
      tx,
      tenantId,
      cache,
      task.rule_revision_id
    );
    const recipient = definition?.escalation?.recipientTenantUserId ?? null;

    if (definition && recipient) {
      await scheduleNotification(tx, tenantId, {
        taskId: task.id,
        kind: "escalated",
        recipient,
        // An unschedulable calendar never stops the pass (audit MEDIUM-1):
        // the notice is due now, and the quiet-hours check below suppresses it.
        scheduledAt: nextWorkingInstantOr(calendarOf(definition), now)
      });
    }

    escalated += 1;
  }

  return escalated;
}

type DueNotice = {
  id: string;
  task_id: string;
  kind: NotificationKind;
  recipient_tenant_user_id: string;
  deferrals: number;
};

type NoticeTask = {
  id: string;
  lead_id: string;
  status: TaskStatus;
  source: TaskSource;
  title: string | null;
  due_at: Date;
  assignee_tenant_user_id: string | null;
  /** NULL for a staff task: no rule, so no calendar either. */
  rule_revision_id: string | null;
  /** The pipeline stamped on the task (sql/750); NULL = the lead is gone. */
  pipeline_id: string | null;
};

async function settle(
  tx: Sql,
  tenantId: string,
  noticeId: string,
  status: "enqueued" | "cancelled" | "suppressed",
  reason: string | null
): Promise<void> {
  await tx`
    UPDATE awcms_crm_follow_up_notifications
    SET status = ${status}, settle_reason = ${reason}, settled_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${noticeId}
  `;
}

async function defer(
  tx: Sql,
  tenantId: string,
  noticeId: string,
  until: Date
): Promise<void> {
  await tx`
    UPDATE awcms_crm_follow_up_notifications
    SET scheduled_at = ${until}, deferrals = LEAST(deferrals + 1, 1000)
    WHERE tenant_id = ${tenantId} AND id = ${noticeId}
  `;
}

async function recentlyEnqueuedFor(
  tx: Sql,
  tenantId: string,
  recipient: string,
  now: Date
): Promise<number> {
  const rows = (await tx`
    SELECT count(*)::int AS n FROM awcms_crm_follow_up_notifications
    WHERE tenant_id = ${tenantId} AND recipient_tenant_user_id = ${recipient}
      AND status = 'enqueued'
      AND settled_at > ${new Date(now.getTime() - 3_600_000)}
  `) as { n: number }[];

  return Number(rows[0]?.n ?? 0);
}

export type RecipientCoverage = "covered" | "permission_missing" | "scope_lost";

/**
 * Can the recipient still open the task, and does the recipient still cover the
 * business scope of the task's pipeline? ONE answer from a narrow definer
 * function (`sql/768`): `covered`, `permission_missing` (the key that opens a
 * task is not held tenant-wide by an unconfined person, or not held at all by a
 * confined one) or `scope_lost`. The dispatcher is a system actor with no
 * session and holds nothing on the pipeline catalogue, the office tree or the
 * grants, so it cannot ask the chokepoint. ABAC denies and the coverage a
 * scoped grant confers are not evaluated (they need a session; the chokepoint
 * still applies them on every request the person makes).
 */
export async function recipientCoverage(
  tx: Sql,
  tenantId: string,
  pipelineId: string | null,
  recipient: string,
  now: Date
): Promise<RecipientCoverage> {
  const rows = (await tx`
    SELECT awcms_crm_follow_up_recipient_coverage(
      ${tenantId}::uuid, ${pipelineId}::uuid, ${recipient}::uuid,
      ${now}::timestamptz) AS coverage
  `) as { coverage: string }[];
  const coverage = rows[0]?.coverage;

  // Fail closed: anything but the three known answers suppresses.
  return coverage === "covered" || coverage === "permission_missing"
    ? coverage
    : "scope_lost";
}

/** Exported for tests; production callers go through `runFollowUpDispatchPass`. */
export async function dispatchDueNotices(
  tx: Bun.TransactionSQL,
  tenantId: string,
  port: WorkflowNotificationPort,
  now: Date,
  pass: DispatchPass,
  cache: PassDefinitionCache
): Promise<void> {
  const settings = await fetchSettings(tx, tenantId);
  const candidates = (await tx`
    SELECT n.id, t.lead_id
    FROM awcms_crm_follow_up_notifications n
    JOIN awcms_crm_follow_up_tasks t
      ON t.tenant_id = n.tenant_id AND t.id = n.task_id
    WHERE n.tenant_id = ${tenantId} AND n.status = 'pending'
      AND n.scheduled_at <= ${now}
    ORDER BY n.scheduled_at, n.id
    LIMIT ${DISPATCH_BATCH_SIZE}
  `) as { id: string; lead_id: string }[];

  for (const candidate of candidates) {
    await lockLead(tx, tenantId, candidate.lead_id);

    const notices = (await tx`
      SELECT id, task_id, kind, recipient_tenant_user_id, deferrals
      FROM awcms_crm_follow_up_notifications
      WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
        AND status = 'pending' AND scheduled_at <= ${now}
      FOR UPDATE SKIP LOCKED
    `) as DueNotice[];
    const notice = notices[0];

    if (!notice) continue;

    const tasks = (await tx`
      SELECT id, lead_id, status, title, source, due_at,
             assignee_tenant_user_id, rule_revision_id, pipeline_id
      FROM awcms_crm_follow_up_tasks
      WHERE tenant_id = ${tenantId} AND id = ${notice.task_id}
    `) as NoticeTask[];
    const task = tasks[0]!;
    const recipient = notice.recipient_tenant_user_id;

    if (!LIVE_TASK_STATUSES.includes(task.status)) {
      await settle(tx, tenantId, notice.id, "cancelled", "task_closed");
      pass.cancelled += 1;
      continue;
    }

    // The ONE ordering predicate (sql/970): a stop ordered before the start of
    // the lead's cadence never applies; one after it does, for every task of a
    // rule. A reply does not reach a staff task; every other stop does.
    if (await leadStopApplies(tx, tenantId, task.lead_id, null, task.source)) {
      await settle(tx, tenantId, notice.id, "cancelled", "lead_stopped");
      pass.cancelled += 1;
      continue;
    }

    // An opt-out IN FORCE of the lead's linked contact holds the cadence (ADR-0187
    // slice S3): a running cadence whose opt-out is ordered before its start is
    // never recorded as a stop, so the re-check asks the state itself (audit of
    // #1904, LOW-A).
    if (await contactConsentHolds(tx, tenantId, task.lead_id)) {
      await settle(tx, tenantId, notice.id, "cancelled", "lead_stopped");
      pass.cancelled += 1;
      continue;
    }

    if (
      notice.kind !== "escalated" &&
      task.assignee_tenant_user_id !== recipient
    ) {
      await settle(tx, tenantId, notice.id, "cancelled", "recipient_changed");
      pass.cancelled += 1;
      continue;
    }

    if (!(await isActiveTenantUser(tx, tenantId, recipient))) {
      await settle(tx, tenantId, notice.id, "suppressed", "recipient_inactive");
      pass.suppressed += 1;
      continue;
    }

    // ADR-0183 section 2 (Issue #1877): a person is not mailed about a task they
    // can no longer open. The task itself stays open and visible to tenant-wide
    // staff; only the notice is settled, with a closed reason: `scope_lost` (the
    // recipient no longer covers the scope) or `permission_missing` (the
    // recipient does not hold the key that opens a task).
    if (isCrmFollowUpScopeRecheckEnabled()) {
      const coverage = await recipientCoverage(
        tx,
        tenantId,
        task.pipeline_id,
        recipient,
        now
      );

      if (coverage !== "covered") {
        await settle(tx, tenantId, notice.id, "suppressed", coverage);
        pass.suppressed += 1;
        continue;
      }
    }

    // A staff task has no rule and so no working hours: a person chose the time.
    const definition =
      task.rule_revision_id === null
        ? null
        : await cachedDefinition(tx, tenantId, cache, task.rule_revision_id);

    if (definition) {
      const calendar = calendarOf(definition);
      let next: Date;

      try {
        next = nextWorkingInstant(calendar, now);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        // A calendar with no working time ahead: the notice can never be
        // inside working hours. Settle it instead of failing the tenant pass
        // (audit of PR #1266, MEDIUM-1).
        await settle(
          tx,
          tenantId,
          notice.id,
          "suppressed",
          "calendar_unschedulable"
        );
        pass.suppressed += 1;
        continue;
      }

      if (next.getTime() !== now.getTime()) {
        await defer(tx, tenantId, notice.id, next);
        pass.deferred += 1;
        continue;
      }
    }

    // The hourly cap is counted and consumed under a per-(tenant, recipient)
    // lock, so two dispatchers on two hosts cannot both see "one left" and
    // both send (audit of PR #1266, LOW-6). Taken after the lead lock, the
    // order every dispatcher uses.
    await tx`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`crm_follow_up:recipient:${tenantId}:${recipient}`}, 0)
      )
    `;

    if (
      (await recentlyEnqueuedFor(tx, tenantId, recipient, now)) >=
      settings.maxNoticesPerRecipientHour
    ) {
      await defer(
        tx,
        tenantId,
        notice.id,
        new Date(now.getTime() + DEFER_MINUTES * 60_000)
      );
      pass.deferred += 1;
      continue;
    }

    const taskReference = task.id.slice(0, 8);
    let queued = 0;

    try {
      // A savepoint: a failing enqueue rolls back the outbox row alone, and
      // the notice waits for the next run instead of failing the pass.
      await tx.savepoint(async (savepoint) => {
        const outcome = await port.enqueueNotification(
          savepoint as unknown as Bun.SQL,
          {
            tenantId,
            templateKey: NOTIFICATION_TEMPLATE_KEYS[notice.kind],
            recipientTenantUserIds: [recipient],
            // The title of a RULE's task (tenant configuration), its due instant
            // and a short opaque reference. Never anything about the lead: the
            // title of a staff task is free text about one, so its mail carries
            // the reference in that place.
            variables: {
              taskTitle:
                task.source === "rule" && task.title !== null
                  ? task.title
                  : taskReference,
              dueAt: task.due_at.toISOString(),
              taskReference
            },
            correlationId: `${CRM_FOLLOW_UP_MODULE_KEY}.notice:${notice.id}`
          }
        );

        queued = outcome.queued;
      });
    } catch (error) {
      // Class and code only: a database error's message can carry a value.
      const code = (error as { code?: unknown } | null)?.code;

      log("warning", "crm_follow_up.notice_enqueue_failed", {
        tenantId,
        moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
        noticeId: notice.id,
        errorClass:
          error instanceof Error ? error.constructor.name : typeof error,
        ...(typeof code === "string" ? { errorCode: code } : {})
      });
      await defer(
        tx,
        tenantId,
        notice.id,
        new Date(now.getTime() + DEFER_MINUTES * 60_000)
      );
      pass.failed += 1;
      continue;
    }

    if (queued === 0) {
      // No active template for the tenant (or no reachable address): nothing
      // was queued, so it is not recorded as sent and does not use up the
      // recipient's hourly quota (audit of PR #1266, LOW-5).
      await settle(tx, tenantId, notice.id, "suppressed", "not_queued");
      pass.suppressed += 1;
      continue;
    }

    await settle(tx, tenantId, notice.id, "enqueued", null);
    pass.enqueued += 1;
  }
}

/** One bounded pass for one tenant, in the caller's tenant transaction. */
export async function runFollowUpDispatchPass(
  tx: Bun.TransactionSQL,
  tenantId: string,
  port: WorkflowNotificationPort,
  /**
   * REQUIRED (audit of #1904, MEDIUM-1): a caller that forgot it would silently
   * run a pass with no consent sweep, so the type refuses it. The production
   * wiring is `createDispatchComposition` in `scripts/crm-follow-up-dispatch.ts`.
   */
  contactStop: ConsentSweepDeps,
  now: Date = new Date()
): Promise<DispatchPass> {
  if (!(await isActiveForTenant(tx, tenantId))) return { ...EMPTY_PASS };

  const pass: DispatchPass = { ...EMPTY_PASS };

  // BEFORE the escalation and the notices (ADR-0187 slice S3): a consent
  // withdrawal recorded before this pass is applied before any notice of the
  // same pass is handed over, because the dispatch re-check reads the stop.
  const swept = await sweepConsentWithdrawals(tx, tenantId, contactStop);

  pass.stopped = swept.stopped;
  pass.stopFailed = swept.failed;

  // One cache per pass: each rule revision is read once, shared by the
  // escalation and the dispatch below (Issue #1991).
  const definitions: PassDefinitionCache = new Map();

  pass.escalated = await escalateDueTasks(tx, tenantId, now, definitions);
  await dispatchDueNotices(tx, tenantId, port, now, pass, definitions);
  // Deferred notices are not "work done": counting them would make the batch
  // loop spin on a notice that waits for working hours.
  pass.count =
    pass.stopped +
    pass.escalated +
    pass.enqueued +
    pass.cancelled +
    pass.suppressed;

  return pass;
}

/** `--dry-run`: what is due now, without settling anything. */
export async function countDueFollowUpWork(
  tx: Sql,
  tenantId: string,
  contactStop: ConsentSweepDeps,
  now: Date = new Date()
): Promise<number> {
  if (!(await isActiveForTenant(tx, tenantId))) return 0;

  const owedStops = await countPendingConsentStops(
    tx,
    tenantId,
    contactStop.leadPort
  );

  const rows = (await tx`
    SELECT
      (SELECT count(*) FROM awcms_crm_follow_up_tasks
        WHERE tenant_id = ${tenantId} AND status = 'open'
          AND escalate_at IS NOT NULL AND escalate_at <= ${now})
      +
      (SELECT count(*) FROM awcms_crm_follow_up_notifications
        WHERE tenant_id = ${tenantId} AND status = 'pending'
          AND scheduled_at <= ${now}) AS n
  `) as { n: number | string }[];

  return Number(rows[0]?.n ?? 0) + owedStops;
}

export type FollowUpDispatchJobResult = {
  tenantsChecked: number;
  totals: Omit<DispatchPass, "count">;
  tenantsHitPassLimit: string[];
  /** Tenants whose pass threw (rolled back, logged); the others still ran. */
  failedTenants: string[];
  aborted: boolean;
};

function zeroTotals(): FollowUpDispatchJobResult["totals"] {
  return {
    stopped: 0,
    stopFailed: 0,
    escalated: 0,
    enqueued: 0,
    cancelled: 0,
    suppressed: 0,
    deferred: 0,
    failed: 0
  };
}

/**
 * Iterates active tenants (a deployment with `CRM_FOLLOW_UP_ENABLED` unset
 * visits none and exits 0). `--dry-run` counts due work and settles nothing.
 */
export async function runCrmFollowUpDispatch(
  sql: Sql,
  ctx: Pick<JobContext, "dryRun"> & Partial<Pick<JobContext, "signal">>,
  port: WorkflowNotificationPort,
  contactStop: ConsentSweepDeps,
  now: () => Date = () => new Date()
): Promise<FollowUpDispatchJobResult> {
  if (!isCrmFollowUpEnabled()) {
    return {
      tenantsChecked: 0,
      totals: zeroTotals(),
      tenantsHitPassLimit: [],
      failedTenants: [],
      aborted: false
    };
  }

  if (ctx.dryRun) {
    const tenants = await fetchActiveTenants(sql);
    const totals = zeroTotals();

    for (const tenant of tenants) {
      totals.enqueued += await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => countDueFollowUpWork(tx, tenant.id, contactStop, now()),
        { workClass: "maintenance" }
      );
    }

    return {
      tenantsChecked: tenants.length,
      totals,
      tenantsHitPassLimit: [],
      failedTenants: [],
      aborted: false
    };
  }

  const totals = zeroTotals();
  const failedTenants: string[] = [];
  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      try {
        const pass = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) =>
            runFollowUpDispatchPass(tx, tenantId, port, contactStop, now()),
          { workClass: "maintenance" }
        );

        for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
          totals[key] += pass[key];
        }

        return pass;
      } catch (error) {
        // One tenant's failure rolls back that tenant's pass only and never
        // stops the others (audit of PR #1266, MEDIUM-1). Class and code only.
        const code = (error as { code?: unknown } | null)?.code;

        log("error", "crm_follow_up.dispatch_tenant_failed", {
          tenantId,
          moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
          errorClass:
            error instanceof Error ? error.constructor.name : typeof error,
          ...(typeof code === "string" ? { errorCode: code } : {})
        });
        failedTenants.push(tenantId);

        return { ...EMPTY_PASS };
      }
    },
    { ...(ctx.signal ? { signal: ctx.signal } : {}), maxPasses: 50 }
  );

  // Issue #1598: a throw that escaped the inner catch (e.g. the tenant
  // lookup around it) is isolated by the helper; merge it so it is reported.
  for (const failure of outcome.failedTenants) {
    if (!failedTenants.includes(failure.tenantId)) {
      failedTenants.push(failure.tenantId);
    }
  }

  return {
    tenantsChecked: outcome.tenants.length,
    totals,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    failedTenants,
    aborted: outcome.aborted
  };
}

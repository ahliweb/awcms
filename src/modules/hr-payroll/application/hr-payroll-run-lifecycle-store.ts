/**
 * The steps of a payroll run (Issue #960; `docs/awcms/hr-payroll.md` sections 7.4, 7.5
 * and 8): create, cancel, calculate a reversal, approve, finalize, record as paid, and
 * request a reversal. Of these only the calculation of a reversal writes lines; that of a
 * regular run is in `hr-payroll-run-calculation-store.ts`. No step moves money.
 *
 * The triggers of `sql/1153` and `sql/1154` are the rule. A function here asks the same
 * functions of the database first, only to answer with the right status; if the two ever
 * differ, the trigger refuses and the request fails with a 500 and no change. It waits for
 * the row and the tenant lock in the order of the triggers (the run, then the run it
 * undoes, then for a step the employments of the run, then the tenant), and asks in a
 * second statement, which sees what the previous writer committed.
 *
 * No amount leaves the database: the figures are compared inside it, and the lines of a
 * reversal are written from the original by the database itself. An audit row names
 * ids, a state and codes, and for an approval the digest of what was approved.
 */
import type { ProcessingRestrictionPort } from "../../_shared/ports/processing-restriction-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type {
  PayrollSodMode,
  ReversalInput,
  RunInput
} from "../domain/hr-payroll-validation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";
import { isOneMonth } from "../domain/hr-payroll-run-calculation";
import {
  askPayrollRestrictions,
  checkRunCalculation,
  lockRunPeople,
  profilesOfRun
} from "./hr-payroll-run-calculation-inputs";
import type { PayrollRunKind, PayrollRunStatus } from "./hr-payroll-run-store";

/** The state of a run, without its figures and without a person. */
export type RunState = {
  id: string;
  periodId: string;
  runNo: number;
  kind: PayrollRunKind;
  currencyCode: string;
  status: PayrollRunStatus;
  sodMode: PayrollSodMode | null;
  calculationRevision: number;
  reversesRunId: string | null;
  createdAt: string;
  approvedAt: string | null;
  finalizedAt: string | null;
  paidAt: string | null;
  cancelledAt: string | null;
};

export type StateRow = {
  id: string;
  period_id: string;
  run_no: number;
  kind: PayrollRunKind;
  currency_code: string;
  status: PayrollRunStatus;
  sod_mode: PayrollSodMode | null;
  calculation_revision: string;
  totals_digest: string | null;
  reverses_run_id: string | null;
  created_at: Date;
  approved_at: Date | null;
  finalized_at: Date | null;
  paid_at: Date | null;
  cancelled_at: Date | null;
};

export const STATE_COLUMNS = `id, period_id, run_no, kind, currency_code, status, sod_mode,
  calculation_revision::text AS calculation_revision, totals_digest, reverses_run_id,
  created_at, approved_at, finalized_at, paid_at, cancelled_at`;

export function toState(row: StateRow): RunState {
  return {
    id: row.id,
    periodId: row.period_id,
    runNo: row.run_no,
    kind: row.kind,
    currencyCode: row.currency_code,
    status: row.status,
    sodMode: row.sod_mode,
    calculationRevision: Number(row.calculation_revision),
    reversesRunId: row.reverses_run_id,
    createdAt: row.created_at.toISOString(),
    approvedAt: row.approved_at?.toISOString() ?? null,
    finalizedAt: row.finalized_at?.toISOString() ?? null,
    paidAt: row.paid_at?.toISOString() ?? null,
    cancelledAt: row.cancelled_at?.toISOString() ?? null
  };
}

export type RunRefusalReason =
  | "period_not_found"
  | "period_not_open"
  | "period_before_original"
  | "own_pay"
  | "preparer"
  | "reversal_requester"
  | "original_payer"
  | "approver_pays"
  | "finalizer_pays"
  | "stale_revision"
  | "changed_after_calculation"
  | "payout_account_changed"
  | "deduction_type_withdrawn"
  | "recovery_problem"
  | "reversal_open"
  | "reversal_canceler"
  | "reversal_not_paid"
  | "calculation_not_available"
  | "other_regular_run"
  | "replacement_not_built"
  | "calculation_limit"
  | "run_too_large"
  | "restriction_unknown"
  | "processing_restricted"
  | "calculation_record_missing"
  | "open_findings"
  | "inputs_changed"
  | "period_not_one_month"
  | "processing_restricted_payment"
  | "rules_changed";

export type RunRefusal =
  | { outcome: "not_found" }
  | { outcome: "invalid_state"; status: PayrollRunStatus }
  | { outcome: "refused"; reason: RunRefusalReason };

export type RunResult = { outcome: "ok"; run: RunState } | RunRefusal;

const NOT_FOUND: RunRefusal = { outcome: "not_found" };
const refuse = (reason: RunRefusalReason): RunRefusal => ({
  outcome: "refused",
  reason
});

type RunAction =
  | "created"
  | "cancelled"
  | "calculated"
  | "approved"
  | "finalized"
  | "paid"
  | "reversal_requested"
  | "reversed";

const SEVERITY: Record<RunAction, "info" | "warning" | "critical"> = {
  created: "info",
  cancelled: "warning",
  calculated: "warning",
  approved: "warning",
  finalized: "warning",
  paid: "warning",
  reversal_requested: "critical",
  reversed: "critical"
};

export async function auditRunStep(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  action: RunAction,
  run: RunState,
  more: Record<string, string> = {},
  severity: "info" | "warning" | "critical" = SEVERITY[action]
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: `hr_payroll.run.${action}`,
    resourceType: "payroll_run",
    resourceId: run.id,
    severity,
    message: `Payroll run: ${action.replace("_", " ")}.`,
    attributes: {
      periodId: run.periodId,
      kind: run.kind,
      calculationRevision: run.calculationRevision,
      sodMode: run.sodMode,
      ...more
    },
    correlationId: actor.correlationId
  });
}

/** Waits for the run. Every writer of a run and of its lines starts with this row. */
export async function lockRun(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<RunState | null> {
  const rows = (await tx`
    SELECT ${tx.unsafe(STATE_COLUMNS)} FROM awcms_hr_payroll_runs
    WHERE tenant_id = ${tenantId} AND id = ${id}
    FOR UPDATE
  `) as StateRow[];

  return rows[0] ? toState(rows[0]) : null;
}

/**
 * An empty draft. `mayPayTwice` says that another run of the period can hold the same
 * employees: the database refuses that between two regular runs only.
 */
export async function createRun(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: RunInput
): Promise<
  { outcome: "ok"; run: RunState; mayPayTwice: boolean } | RunRefusal
> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const found = (await tx`
    SELECT p.status, p.starts_on::text AS starts_on, p.ends_on::text AS ends_on,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs o
             WHERE o.tenant_id = p.tenant_id AND o.period_id = p.id
               AND o.kind <> 'reversal'
               AND (o.kind = 'off_cycle' OR ${input.kind}::text = 'off_cycle')
               AND (o.status NOT IN ('cancelled', 'reversed')
                    OR o.paid_at IS NOT NULL)
           ) AS may_pay_twice
    FROM awcms_hr_payroll_periods p
    WHERE p.tenant_id = ${tenantId} AND p.id = ${input.periodId}
  `) as {
    status: string;
    starts_on: string;
    ends_on: string;
    may_pay_twice: boolean;
  }[];
  const period = found[0];

  if (!period) return refuse("period_not_found");
  if (period.status !== "open") return refuse("period_not_open");
  // Refused here because a period with any run, a cancelled one too, cannot be voided:
  // the calculation would find the mistake when the month can no longer be replaced.
  if (
    input.kind === "regular" &&
    !isOneMonth(period.starts_on, period.ends_on)
  ) {
    return refuse("period_not_one_month");
  }

  const rows = (await tx`
    INSERT INTO awcms_hr_payroll_runs (tenant_id, period_id, kind, currency_code)
    VALUES (${tenantId}, ${input.periodId}, ${input.kind}, ${input.currencyCode})
    RETURNING ${tx.unsafe(STATE_COLUMNS)}
  `) as StateRow[];
  const run = toState(rows[0]!);
  await auditRunStep(tx, tenantId, actor, "created", run);

  return { outcome: "ok", run, mayPayTwice: period.may_pay_twice };
}

/**
 * For good. Canceling a run also stays open to a person it pays: that pays nobody.
 * Canceling a reversal is different, because it keeps the original payment standing:
 * not for a person the original run pays, and not for the person who paid it.
 */
export async function cancelRun(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  reasonCode: string
): Promise<RunResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  const current = await lockRun(tx, tenantId, id);

  if (!current) return NOT_FOUND;
  if (!["draft", "calculated", "approved"].includes(current.status)) {
    return { outcome: "invalid_state", status: current.status };
  }

  const isReversal = current.kind === "reversal";

  if (isReversal) {
    await lockPayrollTenant(tx, tenantId, "shared");

    const facts = await readFacts(tx, tenantId, actor.actorTenantUserId, id);

    if (facts.pays_actor) return refuse("own_pay");
    if (facts.paid_original) return refuse("original_payer");
  }

  const rows = (await tx`
    UPDATE awcms_hr_payroll_runs
    SET status = 'cancelled', cancel_reason_code = ${reasonCode}
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(STATE_COLUMNS)}
  `) as StateRow[];
  const run = toState(rows[0]!);
  await auditRunStep(
    tx,
    tenantId,
    actor,
    "cancelled",
    run,
    { reasonCode },
    isReversal ? "critical" : SEVERITY.cancelled
  );

  return { outcome: "ok", run };
}

/**
 * Writes the lines of a draft reversal from the run it undoes, and calculates it: the
 * negation of every line, and for a run that was paid one claim per employee over what
 * they received. Nothing is taken from the caller, and no rule or rate is applied. A
 * regular run is calculated elsewhere, an off-cycle run not at all.
 */
export async function calculateReversalRun(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string
): Promise<RunResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  const current = await lockRun(tx, tenantId, id);

  if (!current) return NOT_FOUND;
  if (current.kind !== "reversal") return refuse("calculation_not_available");
  // A reversal is calculated once: its lines follow from the original, which is frozen.
  if (current.status !== "draft") {
    return { outcome: "invalid_state", status: current.status };
  }

  const originalId = current.reversesRunId!;
  await lockRun(tx, tenantId, originalId);
  // Exclusive, as the trigger takes it for a calculation.
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const facts = await readFacts(tx, tenantId, actor.actorTenantUserId, id);

  if (facts.pays_actor) return refuse("own_pay");
  if (facts.requested_reversal) return refuse("reversal_requester");

  await tx`
    INSERT INTO awcms_hr_payroll_run_lines
      (tenant_id, run_id, employment_id, element_kind, element_code, amount, basis,
       worked_minutes, units, deduction_type_id, evidence_ref, compensation_id,
       rule_version_id, reverses_line_id)
    SELECT tenant_id, ${id}::uuid, employment_id, element_kind, element_code, -amount,
           basis, worked_minutes, units, deduction_type_id, evidence_ref,
           compensation_id, rule_version_id, id
    FROM awcms_hr_payroll_run_lines
    WHERE tenant_id = ${tenantId} AND run_id = ${originalId} AND removed_at IS NULL
    ORDER BY created_at, id
  `;
  // What a person received, as the trigger counts it. A run that was never paid leaves no
  // claim, and neither does a person who received nothing.
  await tx`
    INSERT INTO awcms_hr_payroll_run_lines
      (tenant_id, run_id, employment_id, element_kind, element_code, amount, basis)
    SELECT l.tenant_id, v.id, l.employment_id, 'recovery', 'overpayment',
           -sum(CASE l.element_kind
                  WHEN 'earning' THEN l.amount
                  WHEN 'recovery' THEN l.amount
                  WHEN 'deduction' THEN -l.amount
                  WHEN 'withholding' THEN -l.amount
                  ELSE 0
                END),
           'original_net'
    FROM awcms_hr_payroll_runs v
    JOIN awcms_hr_payroll_run_lines l
      ON l.tenant_id = v.tenant_id AND l.run_id = v.reverses_run_id
    WHERE v.tenant_id = ${tenantId} AND v.id = ${id}
      AND v.reverses_paid_by IS NOT NULL AND l.removed_at IS NULL
    GROUP BY l.tenant_id, v.id, l.employment_id
    HAVING sum(CASE l.element_kind
                 WHEN 'earning' THEN l.amount
                 WHEN 'recovery' THEN l.amount
                 WHEN 'deduction' THEN -l.amount
                 WHEN 'withholding' THEN -l.amount
                 ELSE 0
               END) > 0
  `;

  const rows = (await tx`
    UPDATE awcms_hr_payroll_runs SET status = 'calculated'
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(STATE_COLUMNS)}
  `) as StateRow[];
  const run = toState(rows[0]!);
  await auditRunStep(tx, tenantId, actor, "calculated", run, {
    reversesRunId: originalId
  });

  return { outcome: "ok", run };
}

export type RunStep = "approved" | "finalized" | "paid";

const STATUS_BEFORE: Record<RunStep, PayrollRunStatus> = {
  approved: "calculated",
  finalized: "approved",
  paid: "finalized"
};

type Facts = {
  pays_actor: boolean;
  prepared: boolean;
  requested_reversal: boolean;
  paid_original: boolean;
  approved: boolean;
  finalized: boolean;
  changed: boolean;
  payout_changed: boolean;
  withdrawn_type: boolean;
  recovery_problem: boolean;
  reversal_open: boolean;
  canceled_reversal: boolean;
};

/** What the trigger will ask about this person and this run, asked before the write. */
async function readFacts(
  tx: Bun.SQL,
  tenantId: string,
  actorId: string,
  id: string
): Promise<Facts> {
  const rows = (await tx`
    SELECT awcms_hr_payroll_run_pays(r.tenant_id, r.id, a.id)
             OR (r.reverses_run_id IS NOT NULL
                 AND awcms_hr_payroll_run_pays(r.tenant_id, r.reverses_run_id, a.id))
             AS pays_actor,
           COALESCE(awcms_hr_payroll_run_prepared_by(
             r.tenant_id, r.id, r.calculated_by, a.id), false) AS prepared,
           r.kind = 'reversal'
             AND awcms_hr_payroll_same_person(r.tenant_id, a.id, r.created_by)
             AS requested_reversal,
           COALESCE(awcms_hr_payroll_same_person(
             r.tenant_id, a.id, r.reverses_paid_by), false) AS paid_original,
           COALESCE(awcms_hr_payroll_same_person(
             r.tenant_id, a.id, r.approved_by), false) AS approved,
           COALESCE(awcms_hr_payroll_same_person(
             r.tenant_id, a.id, r.finalized_by), false) AS finalized,
           (f.line_count, f.employee_count, f.gross_total, f.deduction_total,
            f.withholding_total, f.employer_total, f.recovery_total, f.claim_total,
            f.net_total, f.totals_digest)
             IS DISTINCT FROM
             (r.line_count, r.employee_count, r.gross_total, r.deduction_total,
              r.withholding_total, r.employer_total, r.recovery_total, r.claim_total,
              r.net_total, r.totals_digest) AS changed,
           awcms_hr_payroll_run_payout_changed(r.tenant_id, r.id) AS payout_changed,
           r.kind <> 'reversal' AND EXISTS (
             SELECT 1 FROM awcms_hr_payroll_run_lines l
             JOIN awcms_hr_payroll_deduction_types t
               ON t.tenant_id = l.tenant_id AND t.id = l.deduction_type_id
             WHERE l.tenant_id = r.tenant_id AND l.run_id = r.id
               AND l.removed_at IS NULL AND t.status <> 'published'
           ) AS withdrawn_type,
           CASE WHEN r.kind <> 'reversal'
                THEN awcms_hr_payroll_recovery_problem(r.tenant_id, r.id) IS NOT NULL
                ELSE false END AS recovery_problem,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs v
             WHERE v.tenant_id = r.tenant_id AND v.reverses_run_id = r.id
               AND v.status <> 'cancelled'
           ) AS reversal_open,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs v
             WHERE v.tenant_id = r.tenant_id AND v.reverses_run_id = r.id
               AND v.status = 'cancelled'
               AND awcms_hr_payroll_same_person(r.tenant_id, a.id, v.cancelled_by)
           ) AS canceled_reversal
    FROM awcms_hr_payroll_runs r
    CROSS JOIN (SELECT ${actorId}::uuid AS id) a
    CROSS JOIN LATERAL awcms_hr_payroll_run_figures(r.tenant_id, r.id) f
    WHERE r.tenant_id = ${tenantId} AND r.id = ${id}
  `) as Facts[];

  return rows[0]!;
}

/**
 * What holds a step of a run that is not a reversal, beyond what the database asks: for
 * an approval and a finalization, the rules it was calculated with still apply (a
 * publication or a retirement since then is seen here); for those and a payment, nobody
 * in it is restricted now. A restriction that lets the payroll run go on does not count.
 * Open findings are also refused by the database (`sql/1530`).
 */
async function calculationProblem(
  tx: Bun.SQL,
  tenantId: string,
  step: RunStep,
  id: string,
  kind: RunState["kind"],
  restricted: ReadonlySet<string> | null
): Promise<RunRefusalReason | null> {
  // A payment is a recorded fact: the rules are not judged again.
  const check =
    step === "paid" ? null : await checkRunCalculation(tx, tenantId, id);

  // A regular run that was not calculated here has lines nothing vouches for.
  if (step !== "paid" && kind === "regular" && !check) {
    return "calculation_record_missing";
  }
  if (step === "approved" && check?.openFindings) return "open_findings";
  if (check?.inputsChanged) return "inputs_changed";
  if (check?.rulesChanged) return "rules_changed";
  if (!restricted) return "restriction_unknown";

  if (restricted.size === 0) return null;

  // Money may have left already, so the answer to a payment says more.
  return step === "paid"
    ? "processing_restricted_payment"
    : "processing_restricted";
}

/** The first rule that stands in the way: the person first, then what they read. */
function findProblem(
  step: RunStep,
  run: RunState,
  facts: Facts,
  calculationRevision: number
): RunRefusalReason | null {
  // As the trigger does: anything but a stored `relaxed` is strict.
  const strict = run.sodMode !== "relaxed";

  if (facts.pays_actor) return "own_pay";

  if (step === "approved") {
    if (facts.requested_reversal) return "reversal_requester";
    if (facts.prepared) return "preparer";
    if (facts.paid_original) return "original_payer";
  } else {
    if (strict && facts.prepared) return "preparer";
    if (step === "paid" && facts.approved) return "approver_pays";
    if (step === "paid" && strict && facts.finalized) return "finalizer_pays";
    // In every mode: they cleared the way for this payment themselves.
    if (step === "paid" && facts.canceled_reversal) return "reversal_canceler";
  }

  if (run.calculationRevision !== calculationRevision) return "stale_revision";
  if (facts.changed) return "changed_after_calculation";

  if (step === "approved") {
    if (facts.withdrawn_type) return "deduction_type_withdrawn";
    if (facts.recovery_problem) return "recovery_problem";
  }

  if (step === "paid" && facts.reversal_open) return "reversal_open";

  // Finding PS-12: the database refuses the same (`sql/1470`).
  return step !== "approved" && facts.payout_changed
    ? "payout_account_changed"
    : null;
}

/**
 * Approves, finalizes or records the payment of the calculation the caller read.
 * Finalizing a reversal also turns the run it undoes into `reversed`, by a trigger.
 * Finalize and pay are refused when a payout account of an employee the run pays changed
 * after the approval; that refusal is audited and names no account and no employee.
 */
export async function takeRunStep(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  step: RunStep,
  calculationRevision: number,
  restrictions: ProcessingRestrictionPort
): Promise<RunResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  const current = await lockRun(tx, tenantId, id);

  if (!current) return NOT_FOUND;
  if (current.status !== STATUS_BEFORE[step]) {
    return { outcome: "invalid_state", status: current.status };
  }
  if (step === "paid" && current.kind === "reversal") {
    return refuse("reversal_not_paid");
  }

  const original = current.reversesRunId
    ? await lockRun(tx, tenantId, current.reversesRunId)
    : null;

  // The persons first, as a calculation does.
  const restricted =
    current.kind === "reversal"
      ? new Set<string>()
      : await askPayrollRestrictions(
          tx,
          tenantId,
          restrictions,
          await profilesOfRun(tx, tenantId, id)
        );

  // Waits for a payout account that is being approved or retired, so that the facts
  // below see it. Before the tenant lock, as `sql/1470` says.
  if (current.kind !== "reversal") {
    await tx`SELECT awcms_hr_payroll_lock_run_payees(${tenantId}::uuid, ${id}::uuid)`;
  }
  // The inputs of a regular run are compared before it is approved or finalized: nothing
  // that a payroll write changes may move under the comparison.
  const compares = current.kind === "regular" && step !== "paid";

  if (compares) await lockRunPeople(tx, tenantId, id);
  await lockPayrollTenant(tx, tenantId, compares ? "exclusive" : "shared");

  const problem =
    findProblem(
      step,
      current,
      await readFacts(tx, tenantId, actor.actorTenantUserId, id),
      calculationRevision
    ) ??
    (current.kind === "reversal"
      ? null
      : await calculationProblem(
          tx,
          tenantId,
          step,
          id,
          current.kind,
          restricted
        ));

  if (problem === "payout_account_changed") {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor.actorTenantUserId,
      moduleKey: HR_PAYROLL_MODULE_KEY,
      action: "hr_payroll.run.payout_account_changed",
      resourceType: "payroll_run",
      resourceId: current.id,
      severity: "critical",
      message:
        "Payroll run: step refused, a payout account changed after the approval.",
      attributes: {
        periodId: current.periodId,
        kind: current.kind,
        calculationRevision: current.calculationRevision,
        step
      },
      correlationId: actor.correlationId
    });
  }
  if (problem) return refuse(problem);

  const rows = (await tx`
    UPDATE awcms_hr_payroll_runs
    SET status = ${step},
        approved_revision = CASE WHEN ${step}::text = 'approved'
          THEN ${calculationRevision}::bigint ELSE approved_revision END,
        finalized_revision = CASE WHEN ${step}::text = 'finalized'
          THEN ${calculationRevision}::bigint ELSE finalized_revision END
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(STATE_COLUMNS)}
  `) as StateRow[];
  const run = toState(rows[0]!);
  await auditRunStep(
    tx,
    tenantId,
    actor,
    step,
    run,
    // Finding PS-03: which figures were approved. The lines it covers carry random ids,
    // so an amount cannot be guessed from it.
    step === "approved" ? { totalsDigest: rows[0]!.totals_digest! } : {}
  );

  if (step === "finalized" && original) {
    await auditRunStep(tx, tenantId, actor, "reversed", original, {
      reversalRunId: run.id
    });
  }

  return { outcome: "ok", run };
}

/**
 * An empty draft that will undo `originalId`. Its lines are written when it is
 * calculated, by somebody else; until it is finalized the original keeps its state.
 */
export async function requestReversal(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  originalId: string,
  input: ReversalInput
): Promise<RunResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  const original = await lockRun(tx, tenantId, originalId);

  if (!original) return NOT_FOUND;
  if (
    original.kind === "reversal" ||
    !["finalized", "paid"].includes(original.status)
  ) {
    return { outcome: "invalid_state", status: original.status };
  }

  await lockPayrollTenant(tx, tenantId, "exclusive");

  const found = (await tx`
    SELECT p.status AS period_status,
           p.starts_on < op.starts_on AS before_original,
           awcms_hr_payroll_run_pays(
             o.tenant_id, o.id, ${actor.actorTenantUserId}::uuid) AS pays_actor,
           COALESCE(awcms_hr_payroll_same_person(
             o.tenant_id, ${actor.actorTenantUserId}::uuid, o.paid_by), false)
             AS paid_it,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs v
             WHERE v.tenant_id = o.tenant_id AND v.reverses_run_id = o.id
               AND v.status <> 'cancelled'
           ) AS reversal_open
    FROM awcms_hr_payroll_runs o
    JOIN awcms_hr_payroll_periods op
      ON op.tenant_id = o.tenant_id AND op.id = o.period_id
    LEFT JOIN awcms_hr_payroll_periods p
      ON p.tenant_id = o.tenant_id AND p.id = ${input.periodId}
    WHERE o.tenant_id = ${tenantId} AND o.id = ${originalId}
  `) as {
    period_status: string | null;
    before_original: boolean | null;
    pays_actor: boolean;
    paid_it: boolean;
    reversal_open: boolean;
  }[];
  const facts = found[0]!;

  if (facts.pays_actor) return refuse("own_pay");
  if (facts.paid_it) return refuse("original_payer");
  if (facts.reversal_open) return refuse("reversal_open");
  if (facts.period_status === null) return refuse("period_not_found");
  if (facts.period_status !== "open") return refuse("period_not_open");
  if (facts.before_original) return refuse("period_before_original");

  const rows = (await tx`
    INSERT INTO awcms_hr_payroll_runs
      (tenant_id, period_id, kind, currency_code, reverses_run_id)
    VALUES (${tenantId}, ${input.periodId}, 'reversal', ${original.currencyCode},
            ${originalId})
    RETURNING ${tx.unsafe(STATE_COLUMNS)}
  `) as StateRow[];
  const run = toState(rows[0]!);
  await auditRunStep(tx, tenantId, actor, "reversal_requested", run, {
    reversesRunId: originalId,
    reasonCode: input.reasonCode
  });

  return { outcome: "ok", run };
}

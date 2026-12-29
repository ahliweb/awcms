/**
 * Commission and a restriction of processing (Issue #2462, ADR-0203).
 *
 * Posting, approving, releasing and paying a commission ask through the port of
 * `data_lifecycle` inside the transaction that writes. The port locks the person
 * until that transaction ends, so a restriction applied while a step runs waits
 * for it, and a step that starts later sees the restriction.
 *
 * A step that has to wait is one row of `awcms_hr_commission_restriction_holds`,
 * and an approver decides it. The decision counts for that step, that item and
 * that restriction only. It never changes the restriction. When the restriction
 * ends, the step no longer waits: a queued request is posted by the next run,
 * and a person has to repeat an approve, release or pay.
 *
 * When the question cannot be answered, the step does not go on.
 *
 * Logs and audit rows carry ids, codes and the legal ground: no amount, no
 * source reference and no free text.
 */
import { log } from "../../../lib/logging/logger";
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetCursorCreatedAtSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import type {
  ProcessingRestrictionPort,
  RestrictionLegalGround
} from "../../_shared/ports/processing-restriction-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_COMMISSION_MODULE_KEY } from "../domain/hr-commission-permissions";
import type {
  RestrictionDecision,
  RestrictionStep
} from "../domain/hr-commission-restriction";
import { employmentsOfOffices } from "./office-employments";

export const RESTRICTION_HOLD_PAGE_SIZE = 50;

/** What one step is about. The source identity is the same for all four steps. */
export type StepSubject = {
  employmentId: string;
  sourceType: string;
  sourceRef: string;
  sourceLine: string;
};

export type StepGate =
  /** `holdId` is set when the step goes on under an approver's decision. */
  | { outcome: "go"; holdId?: string }
  | {
      outcome: "processing_restricted";
      holdId: string;
      state: "waiting" | "left";
    }
  | { outcome: "restriction_unknown" };

/**
 * The restrictions in force for the persons of `profileIds`, or `null` when the
 * question could not be answered. The savepoint keeps the transaction usable
 * after a failed question, and the lock of an answered one is held until the
 * transaction ends.
 */
async function askCommissionRestrictions(
  tx: Bun.SQL,
  tenantId: string,
  restrictions: ProcessingRestrictionPort,
  profileIds: readonly string[]
): Promise<ReadonlyMap<string, string> | null> {
  const transaction = tx as Bun.TransactionSQL;

  try {
    return await transaction.savepoint((sp) =>
      restrictions.restrictedProfiles(sp, tenantId, profileIds, "commission")
    );
  } catch (error) {
    const errno = (error as { errno?: unknown } | null)?.errno;

    // The class and SQLSTATE only: a driver message can echo row values.
    log("warning", "hr_commission.restriction.unknown", {
      tenantId,
      errorName: error instanceof Error ? error.constructor.name : "unknown",
      ...(typeof errno === "string" ? { sqlstate: errno } : {})
    });

    return null;
  }
}

async function profileOfEmployment(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string
): Promise<string | null> {
  const rows = (await tx`
    SELECT profile_id FROM awcms_hr_employments
    WHERE tenant_id = ${tenantId} AND id = ${employmentId}::uuid
  `) as { profile_id: string | null }[];

  return rows[0]?.profile_id ?? null;
}

/**
 * May this step go on? `go`, or the waiting row that says why not. Call it
 * inside the transaction that writes. A transition asks after every other
 * refusal; posting asks before the rule is read and the amount calculated.
 */
export async function askRestrictionForStep(
  tx: Bun.SQL,
  tenantId: string,
  restrictions: ProcessingRestrictionPort,
  step: RestrictionStep,
  subject: StepSubject,
  accrualId: string | null,
  requestedBy: string | null
): Promise<StepGate> {
  const profileId = await profileOfEmployment(
    tx,
    tenantId,
    subject.employmentId
  );

  if (profileId === null) return { outcome: "restriction_unknown" };

  const restricted = await askCommissionRestrictions(
    tx,
    tenantId,
    restrictions,
    [profileId]
  );

  if (restricted === null) return { outcome: "restriction_unknown" };

  const restrictionId = restricted.get(profileId);

  if (restrictionId === undefined) return { outcome: "go" };

  await tx`
    INSERT INTO awcms_hr_commission_restriction_holds
      (tenant_id, restriction_id, step, employment_id, source_type, source_ref,
       source_line, accrual_id, requested_by)
    VALUES (${tenantId}, ${restrictionId}, ${step},
            ${subject.employmentId}::uuid, ${subject.sourceType},
            ${subject.sourceRef}, ${subject.sourceLine}, ${accrualId}::uuid,
            ${requestedBy}::uuid)
    ON CONFLICT ON CONSTRAINT awcms_hr_commission_restriction_holds_subject_key
      DO NOTHING
  `;
  const rows = (await tx`
    SELECT id, decision FROM awcms_hr_commission_restriction_holds
    WHERE tenant_id = ${tenantId} AND step = ${step}
      AND employment_id = ${subject.employmentId}::uuid
      AND source_type = ${subject.sourceType}
      AND source_ref = ${subject.sourceRef}
      AND source_line = ${subject.sourceLine}
      AND restriction_id = ${restrictionId}
  `) as { id: string; decision: RestrictionDecision | null }[];
  const hold = rows[0];

  if (!hold) return { outcome: "restriction_unknown" };
  if (hold.decision === "proceed") return { outcome: "go", holdId: hold.id };

  return {
    outcome: "processing_restricted",
    holdId: hold.id,
    state: hold.decision === "leave" ? "left" : "waiting"
  };
}

/**
 * The step was taken, or there is nothing left to take: its rows stop being
 * listed. `step` `null` closes every step of the source (a void, a refusal).
 */
export async function closeRestrictionHolds(
  tx: Bun.SQL,
  tenantId: string,
  step: RestrictionStep | null,
  subject: StepSubject
): Promise<void> {
  await tx`
    UPDATE awcms_hr_commission_restriction_holds
    SET closed_at = now()
    WHERE tenant_id = ${tenantId} AND closed_at IS NULL
      AND (${step}::text IS NULL OR step = ${step}::text)
      AND employment_id = ${subject.employmentId}::uuid
      AND source_type = ${subject.sourceType}
      AND source_ref = ${subject.sourceRef}
      AND source_line = ${subject.sourceLine}
  `;
}

type HoldRow = {
  id: string;
  restriction_id: string;
  step: RestrictionStep;
  employment_id: string;
  source_type: string;
  source_ref: string;
  source_line: string;
  accrual_id: string | null;
  profile_id: string;
  decision: RestrictionDecision | null;
  legal_ground: RestrictionLegalGround | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
  cursor_ts: string;
};

/**
 * `waiting` for a decision; `left` by a decision; `cleared` by a decision, not
 * yet taken; `restriction_ended` when the restriction it waited for is over, so
 * the step no longer waits.
 */
export type RestrictionHoldState =
  "waiting" | "left" | "cleared" | "restriction_ended";

export type RestrictionHold = {
  id: string;
  /** Why it is listed. */
  waitingReason: "processing_restricted";
  state: RestrictionHoldState;
  step: RestrictionStep;
  employmentId: string;
  sourceType: string;
  sourceRef: string;
  sourceLine: string;
  accrualId: string | null;
  decision: RestrictionDecision | null;
  legalGround: RestrictionLegalGround | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
};

export function parseRestrictionHoldCursor(
  cursor: string
): KeysetCursor | null {
  return decodeKeysetCursor(cursor);
}

const iso = (value: Date | string): string => new Date(value).toISOString();

/**
 * The steps that have not been taken, newest first, keyset paginated.
 * `officeIds` is `coveredOfficeIds(...)`: `null` is no limit. `null` as the
 * answer means the restrictions could not be asked about.
 */
export async function listRestrictionHolds(
  tx: Bun.SQL,
  tenantId: string,
  officeIds: readonly string[] | null,
  restrictions: ProcessingRestrictionPort,
  cursor?: KeysetCursor
): Promise<{ holds: RestrictionHold[]; nextCursor: string | null } | null> {
  const limit = RESTRICTION_HOLD_PAGE_SIZE;
  const rows = (await tx`
    SELECT h.id, h.restriction_id, h.step, h.employment_id, h.source_type,
           h.source_ref, h.source_line, h.accrual_id, e.profile_id, h.decision,
           h.legal_ground, h.decided_by, h.decided_at, h.created_at,
           ${tx.unsafe(keysetCursorCreatedAtSql("h"))} AS cursor_ts
    FROM awcms_hr_commission_restriction_holds h
    JOIN awcms_hr_employments e
      ON e.tenant_id = h.tenant_id AND e.id = h.employment_id
    WHERE h.tenant_id = ${tenantId} AND h.closed_at IS NULL
      AND ${
        officeIds
          ? tx`h.employment_id IN (${employmentsOfOffices(tx, tenantId, officeIds)})`
          : tx`true`
      }
      AND (${cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (h.created_at, h.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    ORDER BY h.created_at DESC, h.id DESC
    LIMIT ${limit + 1}
  `) as HoldRow[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const restricted = await askCommissionRestrictions(
    tx,
    tenantId,
    restrictions,
    page.map((row) => row.profile_id)
  );

  if (restricted === null) return null;

  return {
    holds: page.map((row) => ({
      id: row.id,
      waitingReason: "processing_restricted",
      state:
        restricted.get(row.profile_id) !== row.restriction_id
          ? "restriction_ended"
          : row.decision === "proceed"
            ? "cleared"
            : row.decision === "leave"
              ? "left"
              : "waiting",
      step: row.step,
      employmentId: row.employment_id,
      sourceType: row.source_type,
      sourceRef: row.source_ref,
      sourceLine: row.source_line,
      accrualId: row.accrual_id,
      decision: row.decision,
      legalGround: row.legal_ground,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at === null ? null : iso(row.decided_at),
      createdAt: iso(row.created_at)
    })),
    nextCursor:
      rows.length > limit && last
        ? encodeKeysetCursor(last.cursor_ts, last.id)
        : null
  };
}

/** Whose step this is, for the office rule. An id only. */
export async function employmentOfRestrictionHold(
  tx: Bun.SQL,
  tenantId: string,
  holdId: string
): Promise<string | null> {
  const rows = (await tx`
    SELECT employment_id FROM awcms_hr_commission_restriction_holds
    WHERE tenant_id = ${tenantId} AND id = ${holdId}
  `) as { employment_id: string }[];

  return rows[0]?.employment_id ?? null;
}

export type DecideRestrictionHoldInput = {
  decision: RestrictionDecision;
  legalGround: RestrictionLegalGround;
  reason: string;
};

export type DecideRestrictionHoldOutcome =
  | {
      outcome: "ok";
      holdId: string;
      step: RestrictionStep;
      decision: RestrictionDecision;
    }
  | { outcome: "not_found" }
  | { outcome: "already_decided" }
  | { outcome: "nothing_waits" }
  | { outcome: "own_commission" }
  | { outcome: "restriction_unknown" };

/**
 * An approver lets one waiting step go on, or leaves it. The caller authorizes;
 * this writes the decision and the audit row. Nobody decides a step of their own
 * commission, by login or by person (the database refuses it too).
 */
export async function decideRestrictionHold(
  tx: Bun.SQL,
  tenantId: string,
  holdId: string,
  deciderTenantUserId: string,
  input: DecideRestrictionHoldInput,
  restrictions: ProcessingRestrictionPort,
  correlationId: string | undefined
): Promise<DecideRestrictionHoldOutcome> {
  const rows = (await tx`
    SELECT restriction_id, step, employment_id, source_type, source_ref,
           source_line, accrual_id, decision, closed_at
    FROM awcms_hr_commission_restriction_holds
    WHERE tenant_id = ${tenantId} AND id = ${holdId}
    FOR UPDATE
  `) as (Pick<
    HoldRow,
    | "restriction_id"
    | "step"
    | "employment_id"
    | "source_type"
    | "source_ref"
    | "source_line"
    | "accrual_id"
    | "decision"
  > & { closed_at: Date | string | null })[];
  const hold = rows[0];

  if (!hold) return { outcome: "not_found" };
  if (hold.closed_at !== null) return { outcome: "nothing_waits" };
  if (hold.decision !== null) return { outcome: "already_decided" };

  const [own] = (await tx`
    SELECT e.profile_id,
           (e.tenant_user_id IS NOT DISTINCT FROM ${deciderTenantUserId}::uuid
            OR e.profile_id IS NOT DISTINCT FROM (
                 SELECT i.profile_id
                 FROM awcms_tenant_users tu
                 JOIN awcms_identities i
                   ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
                 WHERE tu.tenant_id = ${tenantId}
                   AND tu.id = ${deciderTenantUserId}::uuid)) AS is_own
    FROM awcms_hr_employments e
    WHERE e.tenant_id = ${tenantId} AND e.id = ${hold.employment_id}
  `) as { profile_id: string; is_own: boolean }[];

  if (!own || own.is_own) return { outcome: "own_commission" };

  const restricted = await askCommissionRestrictions(
    tx,
    tenantId,
    restrictions,
    [own.profile_id]
  );

  if (restricted === null) return { outcome: "restriction_unknown" };

  if (restricted.get(own.profile_id) !== hold.restriction_id) {
    return { outcome: "nothing_waits" };
  }

  await tx`
    UPDATE awcms_hr_commission_restriction_holds
    SET decision = ${input.decision}, legal_ground = ${input.legalGround},
        reason = ${input.reason}, decided_by = ${deciderTenantUserId}::uuid,
        decided_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${holdId}
  `;

  // A queued request that was cleared is looked at in the next run, not after
  // the deferral delay.
  if (hold.step === "post" && input.decision === "proceed") {
    await tx`
      UPDATE awcms_hr_commission_intents
      SET next_attempt_at = now()
      WHERE tenant_id = ${tenantId} AND status = 'pending'
        AND waiting_reason = 'processing_restricted' AND kind = 'accrue'
        AND employment_id = ${hold.employment_id}
        AND source_type = ${hold.source_type}
        AND source_ref = ${hold.source_ref}
        AND source_line = ${hold.source_line}
    `;
  }

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: deciderTenantUserId,
    moduleKey: HR_COMMISSION_MODULE_KEY,
    action: "hr_commission.restriction_step.decided",
    resourceType: "hr_commission_restriction_hold",
    resourceId: holdId,
    severity: "warning",
    message:
      "A commission step of a person with restricted processing was decided.",
    attributes: {
      employmentId: hold.employment_id,
      accrualId: hold.accrual_id,
      step: hold.step,
      decision: input.decision,
      legalGround: input.legalGround
    },
    correlationId
  });

  return {
    outcome: "ok",
    holdId,
    step: hold.step,
    decision: input.decision
  };
}

/**
 * Whether the commission of the caller waits because their processing is
 * restricted, for their own screen. `false` when it cannot be told: this only
 * explains, and no step depends on it.
 */
export async function ownCommissionRestricted(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  restrictions: ProcessingRestrictionPort
): Promise<boolean> {
  const rows = (await tx`
    SELECT profile_id FROM awcms_hr_employments
    WHERE tenant_id = ${tenantId} AND tenant_user_id = ${tenantUserId}
      AND deleted_at IS NULL
  `) as { profile_id: string }[];

  if (rows.length === 0) return false;

  const restricted = await askCommissionRestrictions(
    tx,
    tenantId,
    restrictions,
    rows.map((row) => row.profile_id)
  );

  return restricted !== null && restricted.size > 0;
}

/**
 * Requests to restrict the processing of one person's data (Issue #2403,
 * ADR-0203): record, decide, tell, lift, list. Every step is one conditional
 * write plus one audit row in the caller's transaction. The audit row carries no
 * free text: the note and the reasons stay in the restriction itself.
 */
import { lockTenantRetentionExclusive } from "../../../lib/database/tenant-retention-lock";
import { otherAccountHoldsPermission } from "../../identity-access/application/auth-context";
import {
  recordAuditEvent,
  type AuditEventInput
} from "../../logging/application/audit-log";
import { DATA_LIFECYCLE_MODULE_KEY } from "../domain/data-lifecycle-permissions";
import { PROCESSING_RESTRICTION_PERMISSIONS } from "../domain/processing-restriction-permissions";
import {
  restrictionClock,
  RESTRICTION_CLOCK_HOURS,
  type CloseCause,
  type ContinueGround,
  type DecideRestrictionInput,
  type InformedInput,
  type LiftCause,
  type LiftRestrictionInput,
  type RecordRestrictionInput,
  type RefusalGround,
  type RestrictionStatus
} from "../domain/processing-restriction";
import { isLockWaitFailure } from "./legal-hold-service";
import { lockPersonExclusive } from "./processing-restriction-port-adapter";

/** One row without its free text. Safe to keep in an idempotency record. */
export type RestrictionView = {
  id: string;
  profileId: string;
  status: RestrictionStatus;
  receivedAt: string;
  recordedBy: string;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  continues: { processing: string; ground: ContinueGround }[];
  refusalGround: RefusalGround | null;
  closeCause: CloseCause | null;
  informedBy: string | null;
  informedAt: string | null;
  liftedBy: string | null;
  liftedAt: string | null;
  liftCause: LiftCause | null;
  decideBy: string;
  informBy: string | null;
  overdue: boolean;
  late: boolean;
};

export type RestrictionDetail = RestrictionView & {
  note: string;
  decisionReason: string | null;
  liftReason: string | null;
};

type Row = {
  id: string;
  profile_id: string;
  status: RestrictionStatus;
  received_at: Date;
  request_note: string;
  recorded_by: string;
  created_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  continues: Record<string, ContinueGround>;
  refusal_ground: RefusalGround | null;
  close_cause: CloseCause | null;
  informed_by: string | null;
  informed_at: Date | null;
  lifted_by: string | null;
  lifted_at: Date | null;
  lift_cause: LiftCause | null;
  lift_reason: string | null;
};

function toView(row: Row, now: Date): RestrictionView {
  const clock = restrictionClock(
    {
      status: row.status,
      receivedAt: row.received_at,
      decidedAt: row.decided_at,
      informedAt: row.informed_at
    },
    now
  );

  return {
    id: row.id,
    profileId: row.profile_id,
    status: row.status,
    receivedAt: row.received_at.toISOString(),
    recordedBy: row.recorded_by,
    createdAt: row.created_at.toISOString(),
    decidedBy: row.decided_by,
    decidedAt: row.decided_at?.toISOString() ?? null,
    continues: Object.entries(row.continues).map(([processing, ground]) => ({
      processing,
      ground
    })),
    refusalGround: row.refusal_ground,
    closeCause: row.close_cause,
    informedBy: row.informed_by,
    informedAt: row.informed_at?.toISOString() ?? null,
    liftedBy: row.lifted_by,
    liftedAt: row.lifted_at?.toISOString() ?? null,
    liftCause: row.lift_cause,
    decideBy: clock.decideBy.toISOString(),
    informBy: clock.informBy?.toISOString() ?? null,
    overdue: clock.overdue,
    late: clock.late
  };
}

export type RestrictionActor = {
  tenantUserId: string;
  correlationId?: string;
};

export type RestrictionRefusal =
  | "not_found"
  | "profile_not_found"
  | "already_open"
  | "wrong_step"
  | "own_request"
  | "told_before_decision"
  | "busy";

export type RestrictionResult =
  | { ok: true; restriction: RestrictionView }
  | { ok: false; refused: RestrictionRefusal };

const refuse = (refused: RestrictionRefusal): RestrictionResult => ({
  ok: false,
  refused
});

async function audit(
  tx: Bun.SQL,
  tenantId: string,
  actor: RestrictionActor,
  restriction: RestrictionView,
  step: Pick<AuditEventInput, "action" | "severity" | "message"> & {
    attributes?: Record<string, unknown>;
  }
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.tenantUserId,
    moduleKey: DATA_LIFECYCLE_MODULE_KEY,
    resourceType: "processing_restriction",
    resourceId: restriction.id,
    correlationId: actor.correlationId,
    ...step,
    attributes: {
      profileId: restriction.profileId,
      late: restriction.late,
      ...step.attributes
    }
  });
}

/**
 * Takes locks in a savepoint, so that a wait that takes too long is an answer
 * and not a broken transaction. `false` when it took too long.
 */
async function lockedInTime(
  tx: Bun.TransactionSQL,
  lock: (sp: Bun.SQL) => Promise<void>
): Promise<boolean> {
  try {
    await tx.savepoint(lock);
    return true;
  } catch (error) {
    if (isLockWaitFailure(error)) return false;
    throw error;
  }
}

export async function recordRestriction(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: RestrictionActor,
  input: RecordRestrictionInput
): Promise<RestrictionResult> {
  // A request already stops the purge by age, so a purge batch under way has
  // to end first.
  if (
    !(await lockedInTime(tx, (sp) =>
      lockTenantRetentionExclusive(sp, tenantId)
    ))
  ) {
    return refuse("busy");
  }

  // FOR SHARE: a merge of this profile has to wait, and then sees the request.
  const profiles = (await tx`
    SELECT id FROM awcms_profiles
    WHERE tenant_id = ${tenantId} AND id = ${input.profileId}
      AND merged_into_profile_id IS NULL
    FOR SHARE
  `) as unknown[];

  if (profiles.length === 0) return refuse("profile_not_found");

  // LEAST: the clocks of the application and the database can differ a little.
  const rows = (await tx`
    INSERT INTO awcms_processing_restrictions
      (tenant_id, profile_id, received_at, request_note, recorded_by)
    VALUES (${tenantId}, ${input.profileId},
            LEAST(${input.receivedAt}::timestamptz, now()), ${input.note},
            ${actor.tenantUserId})
    ON CONFLICT (tenant_id, profile_id)
      WHERE status IN ('requested', 'applied') DO NOTHING
    RETURNING *
  `) as Row[];

  if (!rows[0]) return refuse("already_open");

  const restriction = toView(rows[0], new Date());

  await audit(tx, tenantId, actor, restriction, {
    action: "processing_restriction.requested",
    severity: "warning",
    message: "Request to restrict processing recorded."
  });

  return { ok: true, restriction };
}

async function findRow(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<Row | null> {
  const rows = (await tx`
    SELECT * FROM awcms_processing_restrictions
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as Row[];

  return rows[0] ?? null;
}

/**
 * Whether the request is about the person who acts, and whether they may decide
 * it anyway: only when no other active account of the tenant could.
 */
async function ownRequest(
  tx: Bun.SQL,
  tenantId: string,
  actor: RestrictionActor,
  profileId: string,
  permission: string
): Promise<{ own: boolean; allowed: boolean }> {
  const rows = (await tx`
    SELECT 1 FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
    WHERE tu.tenant_id = ${tenantId} AND tu.id = ${actor.tenantUserId}
      AND i.profile_id = ${profileId}
  `) as unknown[];

  if (rows.length === 0) return { own: false, allowed: true };

  return {
    own: true,
    allowed: !(await otherAccountHoldsPermission(
      tx,
      tenantId,
      permission,
      profileId
    ))
  };
}

export async function decideRestriction(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: RestrictionActor,
  id: string,
  input: DecideRestrictionInput
): Promise<RestrictionResult> {
  const existing = await findRow(tx, tenantId, id);

  if (!existing) return refuse("not_found");
  if (existing.status !== "requested") return refuse("wrong_step");

  const { own, allowed } = await ownRequest(
    tx,
    tenantId,
    actor,
    existing.profile_id,
    PROCESSING_RESTRICTION_PERMISSIONS.approve
  );

  // Anybody may restrict the processing of their own data.
  if (!allowed && input.decision !== "apply") return refuse("own_request");

  // Applying: the retention lock of the tenant, so that a purge under way ends
  // first, then the lock of the person.
  if (
    input.decision === "apply" &&
    !(await lockedInTime(tx, async (sp) => {
      await lockTenantRetentionExclusive(sp, tenantId);
      await lockPersonExclusive(sp, tenantId, existing.profile_id);
    }))
  ) {
    return refuse("busy");
  }

  const status = (
    { apply: "applied", refuse: "refused", close: "closed" } as const
  )[input.decision];
  const continues = input.decision === "apply" ? input.continues : {};
  const rows = (await tx`
    UPDATE awcms_processing_restrictions
    SET status = ${status}, decided_by = ${actor.tenantUserId},
        decided_at = now(), decision_reason = ${input.reason},
        continues = ${continues}::jsonb,
        refusal_ground = ${input.decision === "refuse" ? input.ground : null},
        close_cause = ${input.decision === "close" ? input.cause : null}
    WHERE tenant_id = ${tenantId} AND id = ${id} AND status = 'requested'
    RETURNING *
  `) as Row[];

  // Somebody else decided in between.
  if (!rows[0]) return refuse("wrong_step");

  const restriction = toView(rows[0], new Date());

  await audit(tx, tenantId, actor, restriction, {
    action: `processing_restriction.${status}`,
    severity: status === "refused" ? "critical" : "warning",
    message: `Request to restrict processing ${status}.`,
    attributes: {
      ownRequest: own,
      ...(input.decision === "apply" && {
        continues: Object.keys(input.continues)
      }),
      ...(input.decision === "refuse" && { ground: input.ground }),
      ...(input.decision === "close" && { cause: input.cause })
    }
  });

  return { ok: true, restriction };
}

export async function recordInformed(
  tx: Bun.SQL,
  tenantId: string,
  actor: RestrictionActor,
  id: string,
  input: InformedInput
): Promise<RestrictionResult> {
  const existing = await findRow(tx, tenantId, id);

  if (!existing) return refuse("not_found");
  if (!existing.decided_at || existing.informed_at) return refuse("wrong_step");
  if (input.informedAt < existing.decided_at) {
    return refuse("told_before_decision");
  }

  // GREATEST: the instant of the caller has milliseconds, the decision
  // microseconds.
  const rows = (await tx`
    UPDATE awcms_processing_restrictions
    SET informed_by = ${actor.tenantUserId},
        informed_at = GREATEST(decided_at,
          LEAST(${input.informedAt}::timestamptz, now()))
    WHERE tenant_id = ${tenantId} AND id = ${id} AND informed_at IS NULL
    RETURNING *
  `) as Row[];

  if (!rows[0]) return refuse("wrong_step");

  const restriction = toView(rows[0], new Date());

  await audit(tx, tenantId, actor, restriction, {
    action: "processing_restriction.informed",
    severity: "info",
    message: "The person was told about the decision on their request."
  });

  return { ok: true, restriction };
}

export async function liftRestriction(
  tx: Bun.SQL,
  tenantId: string,
  actor: RestrictionActor,
  id: string,
  input: LiftRestrictionInput
): Promise<RestrictionResult> {
  const existing = await findRow(tx, tenantId, id);

  if (!existing) return refuse("not_found");
  if (existing.status !== "applied") return refuse("wrong_step");

  const { own, allowed } = await ownRequest(
    tx,
    tenantId,
    actor,
    existing.profile_id,
    PROCESSING_RESTRICTION_PERMISSIONS.release
  );

  if (!allowed) return refuse("own_request");

  const rows = (await tx`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = ${actor.tenantUserId}, lifted_at = now(),
        lift_cause = ${input.cause}, lift_reason = ${input.reason}
    WHERE tenant_id = ${tenantId} AND id = ${id} AND status = 'applied'
    RETURNING *
  `) as Row[];

  if (!rows[0]) return refuse("wrong_step");

  const restriction = toView(rows[0], new Date());

  await audit(tx, tenantId, actor, restriction, {
    action: "processing_restriction.lifted",
    severity: "critical",
    message: "Restriction of processing lifted.",
    attributes: { ownRequest: own, cause: input.cause }
  });

  return { ok: true, restriction };
}

export const RESTRICTION_LIST_LIMIT = 200;

/**
 * What waits comes first, the shortest time left before the rest, so an overdue
 * request is on top. After that the newest. At most `RESTRICTION_LIST_LIMIT`.
 */
export async function listRestrictions(
  tx: Bun.SQL,
  tenantId: string,
  filter: { status: RestrictionStatus | null; profileId: string | null }
): Promise<{ restrictions: RestrictionDetail[]; truncated: boolean }> {
  const rows = (await tx`
    SELECT * FROM awcms_processing_restrictions
    WHERE tenant_id = ${tenantId}
      AND (${filter.status}::text IS NULL OR status = ${filter.status})
      AND (${filter.profileId}::uuid IS NULL OR profile_id = ${filter.profileId})
    ORDER BY
      CASE
        WHEN status = 'requested'
          THEN received_at + make_interval(hours => ${RESTRICTION_CLOCK_HOURS})
        WHEN status <> 'closed' AND informed_at IS NULL
          THEN decided_at + make_interval(hours => ${RESTRICTION_CLOCK_HOURS})
      END ASC NULLS LAST,
      created_at DESC, id
    LIMIT ${RESTRICTION_LIST_LIMIT + 1}
  `) as Row[];
  const now = new Date();

  return {
    restrictions: rows.slice(0, RESTRICTION_LIST_LIMIT).map((row) => ({
      ...toView(row, now),
      note: row.request_note,
      decisionReason: row.decision_reason,
      liftReason: row.lift_reason
    })),
    truncated: rows.length > RESTRICTION_LIST_LIMIT
  };
}

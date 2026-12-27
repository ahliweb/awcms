/**
 * Suspend and restore a tenant — Issue #429, ADR-0073.
 *
 * `awcms_tenants.status` has admitted `'suspended'` since `sql/002`, and until
 * this landed nothing but the login path read it. The enforcement half lives in
 * `identity-access`'s chokepoint; this file is the surface that flips the bit
 * and records who did it, when, and why.
 *
 * ## Why `awcms_tenants` is written from here and not from `identity_access`
 *
 * `tenant_admin` owns that table (`modules:table-writes:check` enforces it).
 * The module that ENFORCES a state and the module that OWNS it are deliberately
 * different — the same split `module_management` and the chokepoint already
 * have for module enablement.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";

/** Statuses a tenant can be moved between by this surface. */
const SUSPENDED = "suspended";
const ACTIVE = "active";
/** Ended service (Issue #1698): `inactive` with `service_ended_at` set. */
const ENDED = "inactive";

export type TenantLifecycleOutcome =
  | { outcome: "changed"; fromStatus: string; toStatus: string }
  | { outcome: "unchanged"; status: string }
  | { outcome: "not_found" };

/**
 * Suspension can additionally refuse. `restore` cannot produce this, and the
 * TYPE says so rather than a comment: the platform guard lives in
 * `suspendTenant`, not in the shared transition, so the restore route has no
 * unreachable branch to write and no reviewer has to verify a claim by reading.
 */
export type TenantSuspendOutcome =
  | TenantLifecycleOutcome
  | { outcome: "platform_blocked" }
  | { outcome: "service_ended" };

/** Restoring an ended tenant also lifts the end, which needs its own authority. */
export type TenantRestoreOutcome =
  TenantLifecycleOutcome | { outcome: "end_authority_required" };

export type TenantEndOutcome =
  | { outcome: "changed"; serviceEndedAt: Date }
  | { outcome: "unchanged"; serviceEndedAt: Date }
  | { outcome: "not_found" }
  | { outcome: "platform_blocked" };

export type TenantLifecycleActor = {
  tenantUserId: string;
  /** The tenant the ACTOR belongs to — the platform tenant, not the target. */
  tenantId: string;
  correlationId?: string;
};

type TenantState = { status: string; serviceEndedAt: Date | null };

/**
 * Reads and LOCKS the target's state, so two lifecycle actions on one tenant
 * cannot undo each other. `NO KEY UPDATE` is the lock the status UPDATE takes
 * itself: the stronger `FOR UPDATE` would also wait for every open write of the
 * tenant that references this row. `awcms_tenants` is the RLS-free root table
 * (ADR-0003), so this is readable while acting as the platform tenant — which
 * is the only way a cross-tenant lifecycle action can work at all.
 */
async function lockState(
  tx: Bun.SQL,
  targetTenantId: string
): Promise<TenantState | null> {
  const rows = (await tx`
    SELECT status, service_ended_at AS "serviceEndedAt"
    FROM awcms_tenants WHERE id = ${targetTenantId}
    FOR NO KEY UPDATE
  `) as TenantState[];

  return rows[0] ?? null;
}

/** Writes the new status and its trail. The caller holds the row lock. */
async function writeTransition(
  tx: Bun.SQL,
  targetTenantId: string,
  fromStatus: string,
  toStatus: string,
  reason: string | null,
  actor: TenantLifecycleActor,
  auditAction: string
): Promise<Date | null> {
  const updated = (await tx`
    UPDATE awcms_tenants
    SET status = ${toStatus},
        suspended_at = ${toStatus === SUSPENDED ? new Date() : null},
        suspension_reason = ${toStatus === SUSPENDED ? reason : null},
        service_ended_at = CASE WHEN ${toStatus === ENDED} THEN now() END,
        updated_at = now()
    WHERE id = ${targetTenantId}
    RETURNING service_ended_at AS "serviceEndedAt"
  `) as { serviceEndedAt: Date | null }[];

  // The trail belongs to the TARGET tenant and both tables are FORCE ROW LEVEL
  // SECURITY, so the runtime role writes it under the target's context. The
  // caller's context is restored below; a failed write aborts the transaction,
  // which drops the setting with it.
  const context = (await tx`
    SELECT current_setting('app.current_tenant_id') AS "tenantId"
  `) as { tenantId: string }[];
  await tx`SELECT set_config('app.current_tenant_id', ${targetTenantId}, true)`;

  // `awcms_tenant_status_transitions` has a CHECK forbidding from = to.
  if (fromStatus !== toStatus) {
    await tx`
      INSERT INTO awcms_tenant_status_transitions
        (tenant_id, from_status, to_status, reason, actor_tenant_user_id, actor_tenant_id)
      VALUES (${targetTenantId}, ${fromStatus}, ${toStatus}, ${reason},
              ${actor.tenantUserId}, ${actor.tenantId})
    `;
  }

  // Audited in the TARGET tenant's trail: a customer is entitled to see that
  // their service was stopped, by whom, and why. `actor_tenant_user_id` names
  // someone who is not their member — that asymmetry is the record, not a bug.
  // Set only when the actor is from another tenant (ADR-0091).
  const fromOutside = actor.tenantId !== targetTenantId;
  const message = `Tenant status ${fromStatus} -> ${toStatus}`;

  await recordAuditEvent(tx, {
    tenantId: targetTenantId,
    actorTenantUserId: actor.tenantUserId,
    actorTenantId: fromOutside ? actor.tenantId : undefined,
    moduleKey: "tenant_admin",
    action: auditAction,
    resourceType: "tenant",
    resourceId: targetTenantId,
    severity: "critical",
    message,
    attributes: { fromStatus, toStatus, reason },
    correlationId: actor.correlationId
  });

  await tx`SELECT set_config('app.current_tenant_id', ${context[0]!.tenantId}, true)`;

  // The acting tenant keeps its own record of what its operator did. The reason
  // is free text about the other party and stays in that party's trail.
  if (fromOutside) {
    await recordAuditEvent(tx, {
      tenantId: actor.tenantId,
      actorTenantUserId: actor.tenantUserId,
      moduleKey: "tenant_admin",
      action: auditAction,
      resourceType: "tenant",
      resourceId: targetTenantId,
      severity: "critical",
      message,
      attributes: { fromStatus, toStatus },
      correlationId: actor.correlationId
    });
  }

  return updated[0]?.serviceEndedAt ?? null;
}

async function transition(
  tx: Bun.SQL,
  targetTenantId: string,
  state: TenantState,
  toStatus: string,
  reason: string | null,
  actor: TenantLifecycleActor,
  auditAction: string
): Promise<TenantLifecycleOutcome> {
  if (state.status === toStatus) {
    // Not an error: re-suspending an already-suspended tenant is the caller
    // getting what they asked for. Reported distinctly so the endpoint can skip
    // the audit row rather than writing a transition that did not happen.
    return { outcome: "unchanged", status: state.status };
  }

  await writeTransition(
    tx,
    targetTenantId,
    state.status,
    toStatus,
    reason,
    actor,
    auditAction
  );

  return { outcome: "changed", fromStatus: state.status, toStatus };
}

/**
 * Stop serving a tenant. Live sessions and machine credentials are refused at
 * the chokepoint from the next request — no revocation sweep is needed, because
 * the check is on the tenant, not on the credential.
 */
export async function suspendTenant(
  tx: Bun.SQL,
  targetTenantId: string,
  reason: string | null,
  actor: TenantLifecycleActor,
  platformTenantId: string | null
): Promise<TenantSuspendOutcome> {
  // The platform tenant may never be suspended. Suspending it would refuse the
  // operator at the chokepoint for EVERY action, including the one that lifts
  // the suspension — there is no in-band recovery. The chokepoint exempts it as
  // a second belt (`isSuspensionExemptTenant`); this is the braces, and it is
  // the one that produces a comprehensible error instead of a locked door.
  if (platformTenantId !== null && targetTenantId === platformTenantId) {
    return { outcome: "platform_blocked" };
  }

  const state = await lockState(tx, targetTenantId);

  if (state === null) return { outcome: "not_found" };
  // A suspension would remove the end date; only a restore may do that.
  if (state.serviceEndedAt !== null) return { outcome: "service_ended" };

  return transition(
    tx,
    targetTenantId,
    state,
    SUSPENDED,
    reason,
    actor,
    "tenant_admin.tenant.suspended"
  );
}

/**
 * End a tenant's service (Issue #1698). Stops service like a suspension and
 * records the date the tenant row's retention period counts from, on the
 * database clock: the caller cannot supply or move it. Asking again keeps the
 * first date. Only `restoreTenant` removes it.
 */
export async function endTenantService(
  tx: Bun.SQL,
  targetTenantId: string,
  reason: string,
  actor: TenantLifecycleActor,
  platformTenantId: string | null
): Promise<TenantEndOutcome> {
  if (platformTenantId !== null && targetTenantId === platformTenantId) {
    return { outcome: "platform_blocked" };
  }

  const state = await lockState(tx, targetTenantId);

  if (state === null) return { outcome: "not_found" };
  if (state.serviceEndedAt !== null) {
    return { outcome: "unchanged", serviceEndedAt: state.serviceEndedAt };
  }

  const serviceEndedAt = await writeTransition(
    tx,
    targetTenantId,
    state.status,
    ENDED,
    reason,
    actor,
    "tenant_admin.tenant.service_ended"
  );

  return { outcome: "changed", serviceEndedAt: serviceEndedAt! };
}

/**
 * Lift a suspension or an end of service and resume service. `mayLiftEnd` is
 * asked only for an ended tenant, after its row is locked.
 */
export async function restoreTenant(
  tx: Bun.SQL,
  targetTenantId: string,
  reason: string | null,
  actor: TenantLifecycleActor,
  mayLiftEnd: () => Promise<boolean>
): Promise<TenantRestoreOutcome> {
  const state = await lockState(tx, targetTenantId);

  if (state === null) return { outcome: "not_found" };
  if (state.serviceEndedAt !== null && !(await mayLiftEnd())) {
    return { outcome: "end_authority_required" };
  }

  return transition(
    tx,
    targetTenantId,
    state,
    ACTIVE,
    reason,
    actor,
    "tenant_admin.tenant.restored"
  );
}

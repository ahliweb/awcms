/**
 * Names the person who acts, for the triggers of `sql/1151` and `sql/1153` (Issue
 * #957, finding PS-05). The database writes every actor stamp from this setting and refuses a
 * write without it, so a store calls this before its first payroll write.
 *
 * Transaction-local: it ends with the transaction and cannot reach the next user
 * of a pooled connection. Pass the tenant user the chokepoint authorized, never a
 * value from the request.
 */
export async function setPayrollActor(
  tx: Bun.SQL,
  actorTenantUserId: string
): Promise<void> {
  await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actorTenantUserId}, true)`;
}

export type PayrollActor = {
  actorTenantUserId: string;
  correlationId?: string;
};

/**
 * The lock every payroll writer of a tenant meets on: alone for a change of the
 * calendar or the segregation mode, shared for a write that depends on them. The
 * triggers take the same lock; a store takes it first so that its own checks read
 * what the previous writer committed.
 */
export async function lockPayrollTenant(
  tx: Bun.SQL,
  tenantId: string,
  mode: "shared" | "exclusive"
): Promise<void> {
  await tx`SELECT awcms_hr_payroll_tenant_lock(${tenantId}::uuid, ${mode === "exclusive"})`;
}

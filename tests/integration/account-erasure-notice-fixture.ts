/**
 * For tests that approve a retention proposal: the notice before the erasure of an
 * account (Issue #2405) as if it had been queued `hours` ago. Without it the database
 * refuses the approval.
 */
export async function accountToldHoursAgo(
  admin: Bun.SQL,
  tenantUserId: string,
  hours = 80
): Promise<void> {
  await admin`
    INSERT INTO awcms_data_lifecycle_erasure_notices
      (tenant_id, tenant_user_id, episode_started_at, before_outcome,
       before_recorded_at, before_message_id)
    SELECT tu.tenant_id, tu.id, tu.deactivated_at, 'queued',
           now() - make_interval(hours => ${hours}::int), gen_random_uuid()
    FROM awcms_tenant_users tu WHERE tu.id = ${tenantUserId}
    ON CONFLICT (tenant_id, tenant_user_id, episode_started_at) DO UPDATE
      SET before_outcome = excluded.before_outcome,
          before_recorded_at = excluded.before_recorded_at,
          before_message_id = excluded.before_message_id
  `;
}

/**
 * For tests that complete a proposal with a statement of their own: the notice after the
 * erasure, which the database wants in the same transaction.
 */
export async function accountToldNow(
  tx: Bun.SQL,
  tenantUserId: string
): Promise<void> {
  await tx`
    UPDATE awcms_data_lifecycle_erasure_notices
    SET after_outcome = 'queued', after_recorded_at = now(),
        after_message_id = gen_random_uuid()
    WHERE tenant_user_id = ${tenantUserId}
  `;
}

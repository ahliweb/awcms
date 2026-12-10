/**
 * A test fixture, not a suite: gives a staff member the key that opens a
 * follow-up task (`crm_follow_up.tasks.read`) through a TENANT-scope grant.
 *
 * Since Issue #1877 the dispatcher mails a notice only to a recipient who can
 * still open the task (a person with no confining assignment is covered only if
 * they hold that key tenant-wide), so a fixture person who is meant to RECEIVE a
 * notice has to hold it, as a real assignee does.
 */
let roleCounter = 0;

export async function grantTasksReadTenantWide(
  admin: Bun.SQL,
  tenantId: string,
  tenantUserId: string
): Promise<void> {
  roleCounter += 1;

  const role = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`tasks-read-${roleCounter}`}, 'Follow-up tasks reader')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenantId}, ${role[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'crm_follow_up' AND activity_code = 'tasks'
      AND action = 'read'
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
       granted_by_tenant_user_id, effective_from)
    VALUES (${tenantId}, 'tenant_user', ${tenantUserId}, ${role[0]!.id},
            'tenant', ${tenantId}, ${tenantUserId}, now() - interval '1 hour')
  `;
}

/**
 * The live grant behind a support session (ADR-0090). Without it the general
 * guard refuses the session first, and a test of a narrower rule would pass
 * without that rule. Everything here is invented.
 */
export async function seedLiveSupportGrant(
  sql: Bun.SQL,
  tenantId: string,
  users: { support: string; approver: string }
): Promise<void> {
  const tag = `partner-${crypto.randomUUID().slice(0, 8)}`;
  const partner = (await sql`
    INSERT INTO awcms_tenants (tenant_code, tenant_name)
    VALUES (${tag}, 'Invented Partner') RETURNING id`) as { id: string }[];
  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${tag}, 'Support') RETURNING id`) as { id: string }[];

  await sql`
    INSERT INTO awcms_partners
      (tenant_id, partner_tenant_id, partner_code, display_name)
    VALUES (${tenantId}, ${partner[0]!.id}, ${tag}, 'Invented Partner')`;
  await sql`
    INSERT INTO awcms_partner_managed_tenants
      (tenant_id, partner_tenant_id, engaged_by_tenant_user_id)
    VALUES (${tenantId}, ${partner[0]!.id}, ${users.approver})`;
  await sql`
    INSERT INTO awcms_delegated_access_grants
      (tenant_id, partner_tenant_id, role_id, approved_by_tenant_user_id,
       purpose, granted_tenant_user_id, redeemed_at, expires_at)
    VALUES (${tenantId}, ${partner[0]!.id}, ${role[0]!.id}, ${users.approver},
            'support', ${users.support}, now(), now() + interval '7 days')`;
}

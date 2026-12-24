/**
 * The language a tenant's mail is written in: its `default_locale`.
 *
 * The subject of a mail is rendered when it is queued, and the dispatcher keeps
 * that stored subject. The body is rendered when it is sent. Both ask here, so
 * one mail is not written in two languages (Issue #2255).
 *
 * `awcms_tenants` is the root table and has no RLS, so this needs no tenant
 * context. A tenant row that is missing (defensive: it never is for an active
 * tenant) falls back to English, which every template has.
 */
const FALLBACK_MAIL_LOCALE = "en";

export async function fetchTenantMailLocale(
  sql: Bun.SQL,
  tenantId: string
): Promise<string> {
  const rows = (await sql`
    SELECT default_locale FROM awcms_tenants WHERE id = ${tenantId}
  `) as { default_locale: string }[];

  return rows[0]?.default_locale ?? FALLBACK_MAIL_LOCALE;
}

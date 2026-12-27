/**
 * The language a mail is written in.
 *
 * The subject of a mail is rendered when it is queued, and the dispatcher keeps
 * that stored subject. The body is rendered when it is sent, in the language of
 * the queue row (`awcms_email_messages.locale`, Issue #2315). A row without one
 * uses the tenant's `default_locale`, so one mail is not written in two
 * languages (Issue #2255).
 *
 * `awcms_tenants` is the root table and has no RLS, so this needs no tenant
 * context. A tenant row that is missing (defensive: it never is for an active
 * tenant) falls back to English, which every template has.
 */
const FALLBACK_MAIL_LOCALE = "en";

/**
 * The template language for a requested or stored locale. Templates are keyed by
 * a two-letter lower-case code, so `ID`, `id_ID` and `id-ID` are all `id`.
 * Anything that is not a language tag becomes the fallback the renderer would use.
 */
export function toMailLocale(value: string): string {
  return (
    /^([a-z]{2})(?:[-_]|$)/.exec(value.trim().toLowerCase())?.[1] ??
    FALLBACK_MAIL_LOCALE
  );
}

export async function fetchTenantMailLocale(
  sql: Bun.SQL,
  tenantId: string
): Promise<string> {
  const rows = (await sql`
    SELECT default_locale FROM awcms_tenants WHERE id = ${tenantId}
  `) as { default_locale: string }[];

  return toMailLocale(rows[0]?.default_locale ?? FALLBACK_MAIL_LOCALE);
}

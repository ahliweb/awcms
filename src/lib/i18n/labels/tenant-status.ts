/**
 * Translated label for the status of a tenant (`awcms_tenants.status`,
 * `sql/002`), shown on the dashboard and on `/admin/tenants`. A value outside the
 * column's `CHECK` falls back to itself.
 */
import type { Translator } from "../catalog";

type TenantStatus = "active" | "inactive" | "suspended";

export function tenantStatusLabel(t: Translator["t"], status: string): string {
  const LABELS: Record<TenantStatus, string> = {
    active: t("Active"),
    inactive: t("Inactive"),
    suspended: t("Suspended")
  };

  return (LABELS as Record<string, string>)[status] ?? status;
}

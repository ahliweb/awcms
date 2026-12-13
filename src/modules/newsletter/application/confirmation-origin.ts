/**
 * The database half of `resolveConfirmationOrigin`: read the tenant's verified
 * domain, but only for the one decision that needs it.
 *
 * Runs on the `tx` the subscribe route already holds (tenant-scoped, RLS
 * `FORCE`d), so it opens no second connection. A cross-origin grant already
 * carries its origin and a refusal never reaches mail, so neither pays the read.
 */
import { fetchPrimaryVerifiedTenantDomainHostname } from "../../tenant-domain/application/tenant-domain-directory";
import type { NewsletterOriginDecision } from "../domain/newsletter-cors";
import { resolveConfirmationOrigin } from "../domain/newsletter-mail";

export async function resolveConfirmationOriginForTenant(
  tx: Bun.SQL,
  tenantId: string,
  decision: NewsletterOriginDecision,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const hostname =
    decision.kind === "same_origin"
      ? await fetchPrimaryVerifiedTenantDomainHostname(tx, tenantId)
      : null;

  return resolveConfirmationOrigin(decision, hostname, env);
}

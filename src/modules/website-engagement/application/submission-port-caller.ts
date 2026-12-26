/**
 * What both methods of `website_submission` (Issue #2340) check first: the
 * transaction belongs to the tenant that is named, and the module that asks
 * declared itself.
 */
import { log } from "../../../lib/logging/logger";
import type { ModuleDescriptor } from "../../_shared/module-contract";
import { declaresWebsiteSubmission } from "../domain/submission-port-consumer";

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The tenant id in lower case, as the hashes are bound to it. Throws when `tx` is
 * not scoped to it: RLS would hide every row, and the caller would hear "there is
 * none" about a tenant that was never asked.
 */
export async function requireTenantScope(
  tx: Bun.SQL,
  tenantId: string
): Promise<string> {
  const [scope] = (await tx`
    SELECT current_setting('app.current_tenant_id', true) AS tenant_id
  `) as { tenant_id: string | null }[];
  const wanted = tenantId.toLowerCase();

  if (
    !UUID_PATTERN.test(wanted) ||
    scope?.tenant_id?.toLowerCase() !== wanted
  ) {
    throw new Error(
      "website_submission needs a transaction that is scoped to the tenant it is asked about."
    );
  }

  return wanted;
}

/** Whether the module declared the capability; says so in the log when it did not. */
export function isDeclaredCaller(
  modules: readonly ModuleDescriptor[],
  requestingModule: string
): boolean {
  const declared = declaresWebsiteSubmission(modules, requestingModule);

  if (!declared) {
    log("warning", "website_engagement.submission_port.caller_not_declared", {
      requestingModule
    });
  }

  return declared;
}

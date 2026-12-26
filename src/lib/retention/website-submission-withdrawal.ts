/**
 * The withdrawal half of `website_submission` (Issue #2340), as a caller builds
 * it. The legal-hold guard is bound here and cannot be passed in, so a caller
 * cannot forget it or replace it. `tests/website-submission-port.test.ts` refuses
 * any other use of the factory outside a test.
 *
 * It has its own file because a job may import it: the search needs the key
 * rings, and a job has none.
 *
 * Why this lives in `src/lib`: see `manual-purge-legal-hold.ts`.
 */
import { listModules } from "../../modules";
import type { ModuleDescriptor } from "../../modules/_shared/module-contract";
import type { WebsiteSubmissionWithdrawalPort } from "../../modules/_shared/ports/website-submission-port";
import { legalHoldGuardPortAdapter } from "../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { createWebsiteSubmissionWithdrawalPort } from "../../modules/website-engagement/application/website-submission-withdrawal-port-adapter";

/** `modules` is for tests: a caller leaves it out. */
export function websiteSubmissionWithdrawalPort(
  modules: readonly ModuleDescriptor[] = listModules()
): WebsiteSubmissionWithdrawalPort {
  return createWebsiteSubmissionWithdrawalPort({
    modules,
    legalHoldGuard: legalHoldGuardPortAdapter
  });
}

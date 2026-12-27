/**
 * The search half of `website_submission` (Issue #2340), as a caller builds it:
 * for a request, never for a job. See `website-submission-withdrawal.ts`.
 */
import { listModules } from "../../modules";
import type { ModuleDescriptor } from "../../modules/_shared/module-contract";
import type { WebsiteSubmissionLookupPort } from "../../modules/_shared/ports/website-submission-port";
import { createWebsiteSubmissionLookupPort } from "../../modules/website-engagement/application/website-submission-lookup-port-adapter";

/** `modules` is for tests: a caller leaves it out. */
export function websiteSubmissionLookupPort(
  modules: readonly ModuleDescriptor[] = listModules()
): WebsiteSubmissionLookupPort {
  return createWebsiteSubmissionLookupPort({ modules });
}

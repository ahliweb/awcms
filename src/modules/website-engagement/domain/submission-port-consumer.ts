/**
 * Whether a module declared that it uses `website_submission` (Issue #2340). A
 * declaration, not a lock: see `_shared/ports/website-submission-port.ts`.
 *
 * Pure module: the descriptors are passed in, never read from the registry.
 */
import type { ModuleDescriptor } from "../../_shared/module-contract";
import { WEBSITE_ENGAGEMENT_MODULE_KEY } from "./website-engagement-constants";

export const WEBSITE_SUBMISSION_CAPABILITY = "website_submission";

export function declaresWebsiteSubmission(
  modules: readonly ModuleDescriptor[],
  moduleKey: string
): boolean {
  return modules.some(
    (module) =>
      module.key === moduleKey &&
      (module.capabilities?.consumes ?? []).some(
        (entry) =>
          entry.capability === WEBSITE_SUBMISSION_CAPABILITY &&
          entry.providedBy === WEBSITE_ENGAGEMENT_MODULE_KEY
      )
  );
}

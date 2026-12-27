import { log } from "../../../lib/logging/logger";
import type { ProcessingRestrictionPort } from "../../_shared/ports/processing-restriction-port";
import { HR_WORKFORCE_MODULE_KEY } from "../domain/hr-workforce-permissions";

/**
 * Whether no verdict may be made about this person (ADR-0203): the processing of
 * their data is restricted, or the question could not be answered. In a
 * savepoint, so that a failed question costs the verdict and not the clock-in.
 *
 * In a file of its own: it writes a log line, and the file that holds the position
 * of a clock-in may not (`tests/hr-geolocation.test.ts`).
 */
export async function verdictIsRestricted(
  tx: Bun.TransactionSQL,
  tenantId: string,
  employmentId: string,
  restrictions: ProcessingRestrictionPort
): Promise<boolean> {
  try {
    return await tx.savepoint(async (sp) => {
      const rows = (await sp`
        SELECT profile_id FROM awcms_hr_employments
        WHERE tenant_id = ${tenantId} AND id = ${employmentId}
      `) as { profile_id: string }[];
      const profileId = rows[0]!.profile_id;
      const restricted = await restrictions.restrictedProfiles(
        sp,
        tenantId,
        [profileId],
        "location_verdict"
      );

      return restricted.has(profileId);
    });
  } catch (error) {
    log("error", "hr_workforce.location_verdict.restriction_unknown", {
      tenantId,
      moduleKey: HR_WORKFORCE_MODULE_KEY,
      error: error instanceof Error ? error.name : "unknown"
    });
    return true;
  }
}

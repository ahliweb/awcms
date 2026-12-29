import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  handleReasonStep,
  prepareReasonStep,
  type ReasonStepPrepared
} from "../../../../../../modules/hr-workforce/application/hr-correction-reason-release-route";
import { HR_WORKFORCE_GUARDS } from "../../../../../../modules/hr-workforce/domain/hr-workforce-permissions";
import { authorizeInTransaction } from "../../../../../../modules/identity-access/application/access-guard";
import { recordSensitiveRead } from "../../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `POST /api/v1/hr-workforce/attendance-corrections/{id}/release-reason` — declare that the reason reveals nobody else, so the data
 * export of the person it is about may carry it (#2407).
 * Needs `corrections.release` and `corrections.read`.
 */
export const POST = defineTenantRoute<ReasonStepPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareReasonStep,
  authorize: HR_WORKFORCE_GUARDS.corrections.release,
  handler: (context) =>
    handleReasonStep("release", context, {
      requireSecondPermission: async () => {
        const second = await authorizeInTransaction(
          context.tx,
          context.tenantId,
          context.tokenHash,
          context.now,
          {
            ...HR_WORKFORCE_GUARDS.corrections.read,
            resourceType: "hr_attendance_correction",
            resourceId: context.prepared.id
          },
          { machineWrite: "refuse" }
        );

        return second.allowed ? null : second.denied;
      },
      recordAccess: (employmentId) =>
        recordSensitiveRead(context.tx, {
          tenantId: context.tenantId,
          actorTenantUserId: context.auth.context.tenantUserId,
          permission: "hr_workforce.corrections.read",
          mode: "role_grant",
          itemCount: 1,
          resourceIds: [employmentId],
          correlationId: context.locals.correlationId
        })
    })
});

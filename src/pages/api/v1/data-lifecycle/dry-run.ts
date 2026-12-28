import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { listModules } from "../../../../modules";
import { collectHighVolumeTableDescriptors } from "../../../../modules/data-lifecycle/domain/lifecycle-registry";
import { INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS } from "../../../../modules/data-lifecycle/domain/infrastructure-lifecycle-registry";
import { planLifecycleDryRun } from "../../../../modules/data-lifecycle/application/dry-run-planner";
import { fetchActiveLegalHoldsForPlanning } from "../../../../modules/data-lifecycle/application/legal-hold-service";

type DryRunBody = {
  descriptorKey?: unknown;
  retentionDaysOverride?: unknown;
};

type DryRunPrepared = {
  malformed: boolean;
  body: DryRunBody;
};

/**
 * `POST /api/v1/data-lifecycle/dry-run` (ADR-0037) — on-demand, read-only
 * dry-run lifecycle plan for ONE descriptor. Deliberately POST (a request body
 * is required to name the target descriptor) but genuinely zero-mutation — no
 * `Idempotency-Key` is required ("dry-run performs no mutation") and, unlike the
 * scheduled job's own dry-run mode, this on-demand endpoint does NOT persist a
 * row to `awcms_data_lifecycle_runs` either — it is a pure computation with no
 * side effect at all, safe to call repeatedly with no idempotency concern by
 * construction.
 *
 * The body is read in `prepare`, before the transaction and with the same
 * bounded reader as before (the finding A4 reason this file was first: an
 * unbounded pre-auth read). The `action` is `analyze`, outside the ADR-0092
 * write ceiling, so a machine credential is refused as before.
 *
 * ADR-0193 step 4: default `write` class.
 */
export const POST = defineTenantRoute<DryRunPrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<DryRunBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      malformed: bodyRead.malformed,
      body: (bodyRead.value ?? {}) as DryRunBody
    };
  },
  authorize: {
    moduleKey: "data_lifecycle",
    activityCode: "plan",
    action: "analyze"
  },
  handler: async ({ tx, tenantId, prepared, now }) => {
    const { malformed, body } = prepared;

    if (malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    if (
      typeof body.descriptorKey !== "string" ||
      body.descriptorKey.length === 0
    ) {
      return fail(400, "VALIDATION_ERROR", "descriptorKey is required.");
    }

    const { retentionDaysOverride } = body;

    if (
      retentionDaysOverride !== undefined &&
      (typeof retentionDaysOverride !== "number" ||
        !Number.isInteger(retentionDaysOverride))
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "retentionDaysOverride must be an integer."
      );
    }

    const descriptor = collectHighVolumeTableDescriptors(listModules()).find(
      (candidate) => candidate.key === body.descriptorKey
    );

    if (!descriptor) {
      // An infrastructure descriptor (ADR-0076) is a real, registered key that
      // this planner cannot serve. Answering 404 "unknown" would send the caller
      // hunting for a typo that is not there, so the two cases are told apart.
      const isInfrastructure = INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS.some(
        (candidate) => candidate.key === body.descriptorKey
      );

      if (isInfrastructure) {
        return fail(
          400,
          "VALIDATION_ERROR",
          `Descriptor "${body.descriptorKey}" is owned by infrastructure, not by a module. On-demand dry-run is not available for it: its purge is delegated to \`bun run edge-cache:purge\`, and this planner has no status predicate, so any count it produced would include rows that purge will never touch.`
        );
      }

      return fail(
        404,
        "NOT_FOUND",
        `Unknown descriptor key: "${body.descriptorKey}".`
      );
    }
    if (descriptor.scope !== "tenant") {
      return fail(
        400,
        "VALIDATION_ERROR",
        `Descriptor "${descriptor.key}" has scope "global" — on-demand dry-run is only supported for scope: "tenant" descriptors today.`
      );
    }

    const activeHolds = await fetchActiveLegalHoldsForPlanning(tx, tenantId);
    const result = await planLifecycleDryRun(
      tx,
      descriptor,
      tenantId,
      activeHolds,
      now,
      retentionDaysOverride
    );

    return ok({ plan: result });
  }
});

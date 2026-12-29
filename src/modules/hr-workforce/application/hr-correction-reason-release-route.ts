/**
 * What the two routes of Issue #2407 share: `release-reason` declares,
 * `withhold-reason` takes it back. Each route file declares its own
 * `defineTenantRoute`, so the route gates read its guard where it is.
 *
 * Declaring needs `hr_workforce.corrections.release` AND `.corrections.read`
 * (export permission alone opens neither). Taking a declaration back needs the
 * same two, except for the person the correction is about, who needs only the
 * read permission, because it only closes. The author of the reason may release
 * it (owner decision, ADR-0142 amendment). No machine credential
 * (`machineWrite: "refuse"` in the route) and no support session (here).
 * Somebody has to have read the reason, so each step also records a sensitive
 * read under the read permission (ids only; it coalesces with the read the
 * reviewer just made).
 */
import { fail } from "../../_shared/api-response";
import { validateEmptyBody } from "../domain/hr-workforce-validation";
import {
  isSomebodyElsesCorrection,
  releaseCorrectionReason,
  withholdCorrectionReason,
  type ReasonReleaseResult
} from "./hr-correction-reason-release";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "./hr-workforce-route-support";

export type ReasonStepPrepared = { id: string; idempotencyKey: string };

function refusal(
  outcome: Exclude<ReasonReleaseResult["outcome"], "ok">
): Response {
  switch (outcome) {
    case "not_found":
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Attendance correction not found."
      );
    case "self_release":
      return fail(
        409,
        "REASON_SELF_RELEASE",
        "The employee the correction is about cannot declare its reason releasable."
      );
    case "already_released":
      return fail(
        409,
        "REASON_ALREADY_RELEASED",
        "The reason is already declared releasable."
      );
    case "not_released":
      return fail(
        409,
        "REASON_NOT_RELEASED",
        "The reason is not declared releasable."
      );
  }
}

export async function prepareReasonStep({
  request,
  params
}: {
  request: Request;
  params: Record<string, string | undefined>;
}): Promise<ReasonStepPrepared | Response> {
  const id = asUuid(params.id);

  if (!id) return badId();

  const idempotencyKey = readIdempotencyKey(request);

  if (idempotencyKey instanceof Response) return idempotencyKey;

  const body = await readValidatedBody(request, validateEmptyBody);

  return body instanceof Response ? body : { id, idempotencyKey };
}

export async function handleReasonStep(
  step: "release" | "withhold",
  {
    tx,
    tenantId,
    auth,
    prepared,
    locals,
    now
  }: {
    tx: Bun.SQL;
    tenantId: string;
    auth: {
      context: { tenantUserId: string; principalKind?: "user" | "delegated" };
    };
    prepared: ReasonStepPrepared;
    locals: { correlationId?: string };
    now: Date;
  },
  {
    requireSecondPermission,
    recordAccess
  }: {
    /** The refusal, or `null` when the caller also holds the other permission. */
    requireSecondPermission: () => Promise<Response | null>;
    recordAccess: (employmentId: string) => Promise<unknown>;
  }
): Promise<Response> {
  if (auth.context.principalKind === "delegated") {
    return fail(
      403,
      "SUPPORT_SESSION_FORBIDDEN",
      "A support session cannot decide what a data export discloses."
    );
  }

  const actor = {
    actorTenantUserId: auth.context.tenantUserId,
    correlationId: locals.correlationId
  };

  // Before the idempotency replay, so a lost permission also stops a retry.
  if (
    step === "release" ||
    (await isSomebodyElsesCorrection(
      tx,
      tenantId,
      prepared.id,
      actor.actorTenantUserId
    ))
  ) {
    const denied = await requireSecondPermission();

    if (denied) return denied;
  }

  return runIdempotent(
    tx,
    tenantId,
    `hr_workforce_correction_reason_${step}`,
    prepared.idempotencyKey,
    actor.actorTenantUserId,
    { id: prepared.id },
    async () => {
      const result =
        step === "release"
          ? await releaseCorrectionReason(tx, tenantId, prepared.id, actor, now)
          : await withholdCorrectionReason(tx, tenantId, prepared.id, actor);

      if (result.outcome !== "ok") return refusal(result.outcome);

      await recordAccess(result.employmentId);

      return { status: 200, body: result.state };
    }
  );
}

/**
 * What the routes under `/api/v1/data-lifecycle/processing-restrictions` share
 * (Issue #2403, ADR-0203): reading the request, running one step at most once per
 * `Idempotency-Key`, and one answer per refusal.
 *
 * The stored answer keeps no free text: `RestrictionView` has none.
 */
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../lib/security/request-body-limit";
import { fail, jsonResponse } from "../../_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../_shared/idempotency";
import { PROCESSING_COVERAGE } from "../domain/processing-coverage";
import type { Validated } from "../domain/processing-restriction";
import type {
  RestrictionRefusal,
  RestrictionResult
} from "./processing-restriction-service";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export type PreparedStep<T> = { idempotencyKey: string; input: T };

/** The `Idempotency-Key` and the checked body, or the 4xx that says why not. */
export async function readStep<T>(
  request: Request,
  validate: (body: unknown) => Validated<T>
): Promise<PreparedStep<T> | Response> {
  const idempotencyKey = request.headers.get("idempotency-key");

  if (!idempotencyKey || idempotencyKey.length > 255) {
    return fail(
      400,
      "IDEMPOTENCY_REQUIRED",
      "Idempotency-Key header is required (at most 255 characters)."
    );
  }

  const body = await readJsonBody(request);

  if (body.tooLarge) return bodyTooLargeResponse(body.limitBytes);
  if (body.malformed) {
    return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
  }

  const checked = validate(body.value);

  return checked.valid
    ? { idempotencyKey, input: checked.value }
    : fail(400, "VALIDATION_ERROR", "Request is invalid.", {}, checked.errors);
}

/** A support session may not decide for the tenant, nor stop its clock. */
export function refuseSupportSession(auth: {
  context: { principalKind?: string };
}): Response | null {
  return auth.context.principalKind === "delegated"
    ? fail(
        403,
        "SUPPORT_SESSION_FORBIDDEN",
        "A support session cannot decide about a restriction of processing."
      )
    : null;
}

const BUSY_RETRY_AFTER_SECONDS = 5;

function answerRefusal(refused: RestrictionRefusal): Response {
  switch (refused) {
    case "not_found":
      return fail(404, "RESOURCE_NOT_FOUND", "Restriction not found.");
    case "profile_not_found":
      return fail(
        404,
        "PROFILE_NOT_FOUND",
        "profileId does not name a profile of this tenant that is in use."
      );
    case "already_open":
      return fail(
        409,
        "RESTRICTION_ALREADY_OPEN",
        "This person already has a request that waits or a restriction in force."
      );
    case "wrong_step":
      return fail(
        409,
        "RESTRICTION_STEP_NOT_ALLOWED",
        "The restriction is not in the state that this step needs."
      );
    case "own_request":
      return fail(
        403,
        "OWN_RESTRICTION",
        "This is about your own data. Another account with this permission has to do it."
      );
    case "told_before_decision":
      return fail(
        400,
        "VALIDATION_ERROR",
        "informedAt must not be before the decision."
      );
    case "busy":
      return fail(
        503,
        "RESTRICTION_BUSY",
        "Work with the data of this tenant is still running, so nothing was changed. Retry shortly with the same Idempotency-Key.",
        {},
        undefined,
        { "Retry-After": String(BUSY_RETRY_AFTER_SECONDS) }
      );
  }
}

/** Runs `step` at most once per key and user, and answers with its result. */
export async function runRestrictionStep(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  scope: string,
  request: { idempotencyKey: string; payload: unknown },
  successStatus: 200 | 201,
  step: () => Promise<RestrictionResult>
): Promise<Response> {
  const actor = userIdempotencyActor(tenantUserId);
  const requestHash = computeRequestHash(request.payload);
  const existing = await findIdempotencyRecord(
    tx,
    tenantId,
    scope,
    request.idempotencyKey,
    actor
  );

  if (existing) {
    return existing.requestHash === requestHash
      ? jsonResponse(existing.responseBody, { status: existing.responseStatus })
      : fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
  }

  const result = await step();

  if (!result.ok) return answerRefusal(result.refused);

  const body = {
    success: true as const,
    data: { restriction: result.restriction, coverage: PROCESSING_COVERAGE },
    meta: {}
  };

  await saveIdempotencyRecord(
    tx,
    tenantId,
    scope,
    request.idempotencyKey,
    actor,
    requestHash,
    successStatus,
    body
  );

  return jsonResponse(body, { status: successStatus });
}

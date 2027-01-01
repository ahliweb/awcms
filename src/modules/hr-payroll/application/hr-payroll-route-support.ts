/**
 * Shared plumbing for the `/api/v1/hr-payroll/*` route files (Issue #957,
 * ADR-0132): body parsing, `Idempotency-Key` handling, query parsing and the
 * path helpers. Kept here so the route files stay thin and cannot drift into
 * different spellings of the same 409.
 */
import { fail, jsonResponse } from "../../_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../_shared/idempotency";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../lib/security/request-body-limit";
import {
  validateEmptyBody,
  type Validated
} from "../domain/hr-payroll-validation";
import type { CompensationRefusal } from "./hr-payroll-compensation-store";
import type { DecideDeductionTypeResult } from "./hr-payroll-deduction-type-store";
import type {
  CreatePayRuleSetResult,
  DraftPayRuleVersionResult,
  EditPayRuleVersionResult,
  PublishPayRuleVersionResult
} from "./hr-payroll-pay-rule-store";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `Idempotency-Key` header, or the 400 that names it. Checked in `prepare`. */
export function readIdempotencyKey(request: Request): string | Response {
  const key = request.headers.get("idempotency-key");

  if (!key || key.length > 255) {
    return fail(
      400,
      "IDEMPOTENCY_REQUIRED",
      "Idempotency-Key header is required (at most 255 characters)."
    );
  }

  return key;
}

/** Parses + validates a JSON body (absent body = `null`), answering the right 4xx without touching the database. */
export async function readValidatedBody<T>(
  request: Request,
  validate: (raw: unknown) => Validated<T>
): Promise<T | Response> {
  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) {
    return bodyTooLargeResponse(bodyRead.limitBytes);
  }

  if (bodyRead.malformed) {
    return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
  }

  const validation = validate(bodyRead.value);

  if (!validation.valid) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "Request is invalid.",
      {},
      validation.errors
    );
  }

  return validation.value;
}

/** A uuid path/query parameter, or `null` when it is not one. */
export function asUuid(value: string | undefined | null): string | null {
  return value && UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}

export function badId(field = "id"): Response {
  return fail(400, "VALIDATION_ERROR", `${field} must be a UUID.`);
}

/**
 * Runs `produce` at most once per `(scope, Idempotency-Key, acting user)`:
 *
 *   * same key + same request hash  -> the STORED response, byte for byte;
 *   * same key + different hash     -> 409 IDEMPOTENCY_CONFLICT;
 *   * unseen key                    -> `produce()`, and a SUCCESS is stored.
 *
 * Refusals are NOT stored: the caller fixes something and retries.
 */
export async function runIdempotent(
  tx: Bun.SQL,
  tenantId: string,
  scope: string,
  idempotencyKey: string,
  actorTenantUserId: string,
  requestPayload: unknown,
  produce: () => Promise<{ status: number; body: unknown } | Response>,
  /**
   * Projects the STORED body before it is returned on a replay (Issue #1095,
   * L1): whatever the stored row holds, only the masked receipt leaves.
   */
  projectStoredBody?: (storedBody: unknown) => unknown
): Promise<Response> {
  // Binding the actor into the hash means a second user presenting the same key
  // does not get the first user's response replayed.
  const requestHash = computeRequestHash({
    actor: actorTenantUserId,
    request: requestPayload
  });
  const existing = await findIdempotencyRecord(
    tx,
    tenantId,
    scope,
    idempotencyKey,
    userIdempotencyActor(actorTenantUserId)
  );

  if (existing) {
    if (existing.requestHash !== requestHash) {
      return fail(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key was already used with a different request."
      );
    }

    return jsonResponse(
      projectStoredBody
        ? projectStoredBody(existing.responseBody)
        : existing.responseBody,
      { status: existing.responseStatus }
    );
  }

  const produced = await produce();

  if (produced instanceof Response) {
    return produced;
  }

  const body = { success: true as const, data: produced.body, meta: {} };

  await saveIdempotencyRecord(
    tx,
    tenantId,
    scope,
    idempotencyKey,
    userIdempotencyActor(actorTenantUserId),
    requestHash,
    produced.status,
    body
  );

  return jsonResponse(body, { status: produced.status });
}

export type DecisionPrepared = { id: string; idempotencyKey: string };

/** `prepare` of the decision routes: an id, an `Idempotency-Key`, no body. */
export async function prepareDecision(context: {
  request: Request;
  params: Record<string, string | undefined>;
}): Promise<DecisionPrepared | Response> {
  const id = asUuid(context.params.id);

  if (!id) {
    return badId();
  }

  const idempotencyKey = readIdempotencyKey(context.request);

  if (idempotencyKey instanceof Response) {
    return idempotencyKey;
  }

  const body = await readValidatedBody(context.request, validateEmptyBody);

  return body instanceof Response ? body : { id, idempotencyKey };
}

/** One spelling per refusal, for the routes that propose and decide. */
export function compensationRefusal(refusal: CompensationRefusal): Response {
  switch (refusal.outcome) {
    case "not_found":
      return fail(404, "RESOURCE_NOT_FOUND", "Compensation version not found.");
    case "employment_not_found":
      return fail(404, "EMPLOYMENT_NOT_FOUND", "Employment not found.");
    case "own_compensation":
      return fail(
        403,
        "OWN_COMPENSATION_FORBIDDEN",
        "Nobody proposes or decides their own compensation."
      );
    case "own_proposal":
      return fail(
        403,
        "APPROVE_OWN_PROPOSAL_FORBIDDEN",
        "The person who proposed a version cannot approve it."
      );
    case "invalid_state":
      return fail(
        409,
        "COMPENSATION_INVALID_STATE",
        `This version is already ${refusal.status}.`
      );
    case "employment_not_live":
      return fail(
        409,
        "EMPLOYMENT_NOT_ELIGIBLE",
        "The date is not inside a live employment."
      );
    case "period_locked":
      return fail(
        409,
        "PERIOD_LOCKED",
        "The date would change the pay of a locked period. Use a date after the last locked period."
      );
    case "reason_required":
      return fail(
        400,
        "REASON_CODE_REQUIRED",
        "A date in the past needs a reasonCode."
      );
    case "date_passed":
      return fail(
        409,
        "COMPENSATION_DATE_PASSED",
        "The date passed while the proposal waited. Reject it and propose it again with a reasonCode."
      );
    case "proposal_open":
      return fail(
        409,
        "PROPOSAL_ALREADY_OPEN",
        "This employment already has an open proposal for this date."
      );
  }
}

/** What the publish and the retire route answer. */
export function deductionTypeAnswer(
  result: DecideDeductionTypeResult
): { status: number; body: unknown } | Response {
  switch (result.outcome) {
    case "ok":
      return { status: 200, body: result.deductionType };
    case "not_found":
      return fail(404, "RESOURCE_NOT_FOUND", "Deduction type not found.");
    case "own_draft":
      return fail(
        403,
        "PUBLISH_OWN_DRAFT_FORBIDDEN",
        "The person who drafted a deduction type cannot publish it."
      );
    case "already_published":
      return fail(
        409,
        "DEDUCTION_TYPE_ALREADY_PUBLISHED",
        "Another version of this code is in force. Withdraw it first."
      );
    case "invalid_state":
      return fail(
        409,
        "DEDUCTION_TYPE_INVALID_STATE",
        `This deduction type is already ${result.status}.`
      );
  }
}

type PayRuleRefusal = Exclude<
  | CreatePayRuleSetResult
  | DraftPayRuleVersionResult
  | EditPayRuleVersionResult
  | PublishPayRuleVersionResult,
  { outcome: "ok" }
>;

/** One spelling per refusal, for the routes that write pay rules (Issue #958). */
export function payRuleRefusal(refusal: PayRuleRefusal): Response {
  switch (refusal.outcome) {
    case "not_found":
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Pay rule set or version not found."
      );
    case "deduction_type_unusable":
      return fail(
        409,
        "PAY_RULE_DEDUCTION_TYPE_UNUSABLE",
        "A deduction set takes the code of a published deduction type whose evidence is on the type."
      );
    case "set_retired":
      return fail(
        409,
        "PAY_RULE_SET_RETIRED",
        "This set is retired, so it takes no draft and no publication."
      );
    case "rule_base_required":
      return fail(
        409,
        "PAY_RULE_BASE_REQUIRED",
        "This set names no base (ruleBase), so it takes fixed rules only."
      );
    case "code_taken":
      return fail(
        409,
        "PAY_RULE_SET_CODE_TAKEN",
        "A pay rule set with this code already exists."
      );
    case "limit_reached":
      return fail(
        409,
        "PAY_RULE_LIMIT_REACHED",
        "The highest number of pay rule sets, or of versions of this set, is reached."
      );
    case "not_author":
      return fail(
        403,
        "EDIT_FOREIGN_DRAFT_FORBIDDEN",
        "Only the person who drafted a version edits it."
      );
    case "own_draft":
      return fail(
        403,
        "PUBLISH_OWN_DRAFT_FORBIDDEN",
        "The person who drafted or last edited a version cannot publish it."
      );
    case "already_published":
      return fail(
        409,
        "PAY_RULE_VERSION_PUBLISHED",
        "This version is published and never changes. Draft a new version."
      );
    case "stale_revision":
      return fail(
        409,
        "PAY_RULE_REVISION_STALE",
        "The draft was edited after it was read. Read it again.",
        {},
        { revision: refusal.revision }
      );
    case "terms_invalid":
      return fail(
        409,
        "PAY_RULE_TERMS_INVALID",
        "The stored terms cannot be read by the calculation. Edit the draft."
      );
    case "decisions_mismatch":
      return fail(
        409,
        "PAY_RULE_RUN_DECISIONS_MISMATCH",
        "Name one decision for each finalized run this version affects, and for no other run.",
        {},
        {
          affectedRuns: refusal.affected.runs,
          affectedRunCount: refusal.affected.total
        }
      );
  }
}

/** The two ids of a version route, or the 400 that names the wrong one. */
export function readVersionPath(
  params: Record<string, string | undefined>
): { setId: string; versionId: string } | Response {
  const setId = asUuid(params.id);
  const versionId = asUuid(params.versionId);

  if (!setId) return badId();

  return versionId ? { setId, versionId } : badId("versionId");
}

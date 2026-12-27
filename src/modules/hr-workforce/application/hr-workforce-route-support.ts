/**
 * Shared plumbing for the `/api/v1/hr-workforce/*` route files (Issue #945,
 * ADR-0132): body parsing, `Idempotency-Key` handling, query parsing and the
 * ownership basis. Kept here so the route files stay thin and cannot drift into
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
import type { Validated } from "../domain/hr-workforce-validation";
import { employmentOwnedBy } from "./hr-workforce-directory";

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
 * The `ownershipGrant` basis for a route addressed by employment id (ADR-0063):
 * granted when the employment is linked to the CALLER's login. Widens only — the
 * chokepoint still applies ABAC, scope and SoD — and never applies to a machine
 * credential (`defineTenantRoute` resolves no tenant user for one). A missing id
 * or someone else's row is `granted: false`, the same as no row, so a refusal
 * does not reveal which employments exist.
 */
export async function ownEmploymentGrant(context: {
  tx: Bun.TransactionSQL;
  tenantId: string;
  tenantUserId: string;
  params: Record<string, string | undefined>;
}): Promise<{ granted: boolean; reason: string }> {
  const id = asUuid(context.params.id);
  const owned = id
    ? await employmentOwnedBy(
        context.tx,
        context.tenantId,
        id,
        context.tenantUserId
      )
    : false;

  return { granted: owned, reason: "employee reads their own employment" };
}

/**
 * Runs `produce` at most once per `(scope, Idempotency-Key, acting user)`:
 *
 *   * same key + same request hash  -> the STORED response, byte for byte;
 *   * same key + different hash     -> 409 IDEMPOTENCY_CONFLICT;
 *   * unseen key                    -> `produce()`, and a SUCCESS is stored.
 *
 * Refusals are NOT stored: the caller fixes something and retries.
 *
 * `current` is for a field that must not outlive its own row (a location verdict,
 * #2402). Its value is read from the database whenever a body is answered, on a
 * replay too, and the stored body never carries it.
 */
export async function runIdempotent(
  tx: Bun.SQL,
  tenantId: string,
  scope: string,
  idempotencyKey: string,
  actorTenantUserId: string,
  requestPayload: unknown,
  produce: () => Promise<{ status: number; body: unknown } | Response>,
  current?: {
    field: string;
    read: (data: Record<string, unknown>) => Promise<unknown>;
  }
): Promise<Response> {
  const withCurrent = async (body: unknown): Promise<unknown> => {
    if (!current) return body;

    const stored = body as { data: Record<string, unknown> };

    return {
      ...stored,
      data: {
        ...stored.data,
        [current.field]: await current.read(stored.data)
      }
    };
  };
  // Binding the actor into the hash means a second user presenting the same key
  // does not get the first user's response replayed (it can carry HR data).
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

    return jsonResponse(await withCurrent(existing.responseBody), {
      status: existing.responseStatus
    });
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

  return jsonResponse(await withCurrent(body), { status: produced.status });
}

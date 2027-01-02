/**
 * What the administrative sync node routes share before the transaction: the
 * `Idempotency-Key` header, the body and the id in the path.
 */
import { fail } from "../../_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../lib/security/request-body-limit";
import type { ValidationError } from "../domain/node-management";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readSyncIdempotencyKey(request: Request): string | Response {
  const key = request.headers.get("idempotency-key");

  return !key || key.length > 255
    ? fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required (at most 255 characters)."
      )
    : key;
}

export function readSyncPathId(
  value: string | undefined,
  field: string
): string | Response {
  return value && UUID_PATTERN.test(value)
    ? value.toLowerCase()
    : fail(400, "VALIDATION_ERROR", `${field} must be a UUID.`);
}

export async function readSyncAdminBody<T>(
  request: Request,
  validate: (
    body: unknown
  ) => { valid: true; value: T } | { valid: false; errors: ValidationError[] }
): Promise<{ value: T } | Response> {
  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

  if (bodyRead.malformed) {
    return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
  }

  const validation = validate(bodyRead.value ?? {});

  return validation.valid
    ? { value: validation.value }
    : fail(
        400,
        "VALIDATION_ERROR",
        "Request is invalid.",
        {},
        validation.errors
      );
}

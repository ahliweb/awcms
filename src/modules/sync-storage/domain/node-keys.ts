/**
 * Pure rules of the administration of sync nodes and their keys (ADR-0200
 * sections 1, 4 and 5): what a new node code may be, what the request bodies
 * carry and what a key looks like. Unknown fields are refused.
 */
import type { ValidationError } from "./node-management";

/**
 * Printable ASCII without a space at either end: the code travels in a header,
 * which drops the spaces around it, and version 3 signs no other character.
 */
export const SYNC_NODE_CODE_PATTERN = /^[!-~](?:[ -~]{0,126}[!-~])?$/;

export const SYNC_NODE_NAME_MAX_LENGTH = 200;
export const SYNC_NODE_KEY_OVERLAP_DEFAULT_DAYS = 7;
export const SYNC_NODE_KEY_OVERLAP_MAX_DAYS = 30;
/** At most two live keys of a node: the one in use and its successor. */
export const SYNC_NODE_KEY_SLOTS = [1, 2] as const;

const REASON_MAX_LENGTH = 500;

type Result<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

function objectWithOnly(
  body: unknown,
  allowed: readonly string[],
  errors: ValidationError[]
): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    errors.push({ field: "body", message: "body must be a JSON object." });

    return {};
  }

  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      errors.push({ field: key, message: "Unknown field." });
    }
  }

  return body as Record<string, unknown>;
}

function result<T>(errors: ValidationError[], value: T): Result<T> {
  return errors.length > 0 ? { valid: false, errors } : { valid: true, value };
}

export function validateCreateSyncNodeInput(
  body: unknown
): Result<{ nodeCode: string; nodeName: string }> {
  const errors: ValidationError[] = [];
  const record = objectWithOnly(body, ["nodeCode", "nodeName"], errors);
  const nodeCode = record.nodeCode;
  const nodeName =
    typeof record.nodeName === "string" ? record.nodeName.trim() : "";

  if (typeof nodeCode !== "string" || !SYNC_NODE_CODE_PATTERN.test(nodeCode)) {
    errors.push({
      field: "nodeCode",
      message:
        "nodeCode must be 1 to 128 printable ASCII characters without a space at either end."
    });
  }

  if (nodeName === "" || nodeName.length > SYNC_NODE_NAME_MAX_LENGTH) {
    errors.push({
      field: "nodeName",
      message: `nodeName must be 1 to ${SYNC_NODE_NAME_MAX_LENGTH} characters.`
    });
  }

  return result(errors, { nodeCode: nodeCode as string, nodeName });
}

export function validateIssueSyncNodeKeyInput(
  body: unknown
): Result<{ overlapDays: number }> {
  const errors: ValidationError[] = [];
  const record = objectWithOnly(body, ["overlapDays"], errors);
  const overlapDays =
    record.overlapDays === undefined
      ? SYNC_NODE_KEY_OVERLAP_DEFAULT_DAYS
      : record.overlapDays;

  if (
    typeof overlapDays !== "number" ||
    !Number.isInteger(overlapDays) ||
    overlapDays < 0 ||
    overlapDays > SYNC_NODE_KEY_OVERLAP_MAX_DAYS
  ) {
    errors.push({
      field: "overlapDays",
      message: `overlapDays must be an integer from 0 to ${SYNC_NODE_KEY_OVERLAP_MAX_DAYS}.`
    });
  }

  return result(errors, { overlapDays: overlapDays as number });
}

/** The body of a revocation and of a return to the shared secret. */
export function validateReasonInput(body: unknown): Result<{ reason: string }> {
  const errors: ValidationError[] = [];
  const record = objectWithOnly(body, ["reason"], errors);
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";

  if (reason === "" || reason.length > REASON_MAX_LENGTH) {
    errors.push({
      field: "reason",
      message: `reason must be 1 to ${REASON_MAX_LENGTH} characters.`
    });
  }

  return result(errors, { reason });
}

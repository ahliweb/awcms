/**
 * Validation of the request to export ONE lead for a data subject's access
 * request (Issue #1684, ADR-0153 section 7 and T-P1).
 *
 * The body carries one thing: why the disclosure is made. It is required so the
 * act is never anonymous, but it is FREE TEXT, so it is never stored: the audit
 * row keeps its length only (ADR-0153 L6: no reason, note or name in an audit
 * row), and the idempotency record keeps a hash of the request.
 */
import type { FieldError, Validated } from "./crm-leads-validation";

/**
 * Why a disclosure is made, as a CLOSED code (owner decision on Issue #1684).
 * The code goes into the critical audit row (a fixed code, never free text), so
 * a reviewer can tell an answered access request from any other disclosure
 * without reading a person's words. The free-text `reason` stays unstored.
 *
 * - `data_subject_access_request`: the data subject's own request (UU PDP right
 *   of access); the normal case.
 * - `legal_obligation`: a statutory duty or an order of a court or regulator.
 * - `other`: anything else; the controller keeps the justification in its own
 *   request file.
 */
export const SUBJECT_EXPORT_REASON_CODES = [
  "data_subject_access_request",
  "legal_obligation",
  "other"
] as const;
export type SubjectExportReasonCode =
  (typeof SUBJECT_EXPORT_REASON_CODES)[number];

export function isSubjectExportReasonCode(
  value: unknown
): value is SubjectExportReasonCode {
  return (
    typeof value === "string" &&
    (SUBJECT_EXPORT_REASON_CODES as readonly string[]).includes(value)
  );
}

/** The shortest reason a requester may give (the issue's own floor). */
export const SUBJECT_EXPORT_REASON_MIN = 8;
/** The longest reason accepted: it is a sentence, not a document. */
export const SUBJECT_EXPORT_REASON_MAX = 500;

/**
 * `reasonCode` is carried as received (`null` when absent): the route answers a
 * missing or unknown code `422 REASON_CODE_INVALID`, not the `400` of a
 * malformed body, so the validator only fixes its SHAPE.
 */
export type LeadSubjectExportInput = {
  reason: string;
  reasonCode: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateLeadSubjectExport(
  raw: unknown
): Validated<LeadSubjectExportInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Request body must be an object." }]
    };
  }

  const errors: FieldError[] = [];

  for (const key of Object.keys(raw)) {
    if (key !== "reason" && key !== "reasonCode") {
      errors.push({ field: key, message: "Unknown field." });
    }
  }

  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";

  if (
    reason.length < SUBJECT_EXPORT_REASON_MIN ||
    reason.length > SUBJECT_EXPORT_REASON_MAX ||
    reason.includes("\u0000")
  ) {
    errors.push({
      field: "reason",
      message: `reason is required and must say why the disclosure is made (${SUBJECT_EXPORT_REASON_MIN} to ${SUBJECT_EXPORT_REASON_MAX} characters).`
    });
  }

  if (raw.reasonCode !== undefined && typeof raw.reasonCode !== "string") {
    errors.push({
      field: "reasonCode",
      message: "reasonCode must be a string."
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          reason,
          reasonCode: typeof raw.reasonCode === "string" ? raw.reasonCode : null
        }
      };
}

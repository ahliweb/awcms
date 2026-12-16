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

/** The shortest reason a requester may give (the issue's own floor). */
export const SUBJECT_EXPORT_REASON_MIN = 8;
/** The longest reason accepted: it is a sentence, not a document. */
export const SUBJECT_EXPORT_REASON_MAX = 500;

export type LeadSubjectExportInput = { reason: string };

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
    if (key !== "reason") {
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

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { reason } };
}

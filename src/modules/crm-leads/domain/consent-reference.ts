/**
 * Validation of a lead's OPAQUE consent reference (Issue #1676, ADR-0153 N3,
 * owner decision of 6 December 2026). Pure module: no database, no I/O.
 *
 * The module stores a reference the consent authority issued and nothing else:
 * there is no status, purpose or channel field here, and no function that turns
 * a reference into a decision. The request is a closed shape; every field is
 * checked against the SAME patterns the database CHECKs repeat (`sql/951`), and
 * an error never echoes a submitted value.
 */
import type { LeadConsentReferenceRequest } from "../../_shared/ports/lead-consent-reference-port";
import { EARLIEST_BUSINESS_DATE } from "./crm-leads-constants";
import {
  MAX_FUTURE_SKEW_MS,
  isUuid,
  type FieldError,
  type Validated
} from "./crm-leads-validation";

/** The platform's opaque-reference shape (the milestone and conversion evidence references use it too). */
export const CONSENT_REFERENCE_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** The code of a consent authority: lowercase, starts with a letter, 2 to 63 characters. */
export const CONSENT_AUTHORITY_KEY_PATTERN = /^[a-z][a-z0-9_.-]{1,62}$/;

const EARLIEST_INSTANT = new Date(`${EARLIEST_BUSINESS_DATE}T00:00:00Z`);

const REQUEST_KEYS: readonly string[] = [
  "leadId",
  "authorityKey",
  "changeRef",
  "reference",
  "occurredAt"
];

export type ValidatedConsentReferenceRequest = {
  leadId: string;
  authorityKey: string;
  changeRef: string;
  reference: string | null;
  occurredAt: Date;
};

/**
 * Validates a port request (the port is typed, but a downstream caller is
 * another codebase, so the adapter never trusts the shape). `now` is injected
 * for the future-skew bound.
 */
export function validateConsentReferenceRequest(
  raw: LeadConsentReferenceRequest | Record<string, unknown>,
  now: Date = new Date()
): Validated<ValidatedConsentReferenceRequest> {
  const errors: FieldError[] = [];
  const record = raw as Record<string, unknown>;

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      valid: false,
      errors: [{ field: "request", message: "The request must be an object." }]
    };
  }

  for (const key of Object.keys(record)) {
    if (!REQUEST_KEYS.includes(key)) {
      errors.push({ field: key, message: "Unknown field." });
    }
  }

  if (!isUuid(record.leadId)) {
    errors.push({ field: "leadId", message: "leadId must be a UUID." });
  }

  if (
    typeof record.authorityKey !== "string" ||
    !CONSENT_AUTHORITY_KEY_PATTERN.test(record.authorityKey)
  ) {
    errors.push({
      field: "authorityKey",
      message:
        "authorityKey must be a lowercase code of 2 to 63 characters (a-z, 0-9, _ . -), starting with a letter."
    });
  }

  if (
    typeof record.changeRef !== "string" ||
    !CONSENT_REFERENCE_PATTERN.test(record.changeRef)
  ) {
    errors.push({
      field: "changeRef",
      message:
        "changeRef must be an opaque id of at most 128 characters (A-Z, a-z, 0-9, . _ : -)."
    });
  }

  if (
    record.reference !== null &&
    (typeof record.reference !== "string" ||
      !CONSENT_REFERENCE_PATTERN.test(record.reference))
  ) {
    errors.push({
      field: "reference",
      message:
        "reference must be null or an opaque id of at most 128 characters (A-Z, a-z, 0-9, . _ : -)."
    });
  }

  const occurredAt = record.occurredAt;

  if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) {
    errors.push({
      field: "occurredAt",
      message: "occurredAt must be a valid date."
    });
  } else if (occurredAt.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS) {
    errors.push({
      field: "occurredAt",
      message: "occurredAt cannot be in the future."
    });
  } else if (occurredAt.getTime() < EARLIEST_INSTANT.getTime()) {
    errors.push({
      field: "occurredAt",
      message: `occurredAt cannot be before ${EARLIEST_BUSINESS_DATE}.`
    });
  }

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    value: {
      leadId: (record.leadId as string).toLowerCase(),
      authorityKey: record.authorityKey as string,
      changeRef: record.changeRef as string,
      reference: record.reference as string | null,
      occurredAt: occurredAt as Date
    }
  };
}

/**
 * Validation of the optional lead-to-profile link (Issue #1678, ADR-0153 section
 * 5 and N2, owner decision O6). The link is recorded by a signed-in person, backed
 * by a live `contact_link_evidence` row of the SAME lead; nothing here accepts a
 * name, an identifier or any free text.
 */
import {
  isUuid,
  type FieldError,
  type Validated
} from "./crm-leads-validation";

export const PROFILE_LINK_MODULE_KEY = "crm_leads";
export const PROFILE_LINK_ENTITY_TYPE = "lead";

export const PROFILE_LINK_REMOVE_REASONS = [
  "wrong_person",
  "customer_request",
  "no_longer_valid"
] as const;
export type ProfileLinkRemoveReason =
  (typeof PROFILE_LINK_REMOVE_REASONS)[number];

export type LinkProfileInput = { profileId: string; evidenceId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateLinkProfile(raw: unknown): Validated<LinkProfileInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Request body must be an object." }]
    };
  }

  const errors: FieldError[] = [];

  for (const key of Object.keys(raw)) {
    if (key !== "profileId" && key !== "evidenceId") {
      errors.push({ field: key, message: "Unknown field." });
    }
  }

  for (const name of ["profileId", "evidenceId"] as const) {
    if (!isUuid(raw[name])) {
      errors.push({ field: name, message: `${name} must be a UUID.` });
    }
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          profileId: (raw.profileId as string).toLowerCase(),
          evidenceId: (raw.evidenceId as string).toLowerCase()
        }
      };
}

export type RemoveProfileLinkInput = { reason: ProfileLinkRemoveReason };

export function validateRemoveProfileLink(
  raw: unknown
): Validated<RemoveProfileLinkInput> {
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

  if (
    typeof raw.reason !== "string" ||
    !PROFILE_LINK_REMOVE_REASONS.includes(raw.reason as ProfileLinkRemoveReason)
  ) {
    errors.push({
      field: "reason",
      message: `reason must be one of: ${PROFILE_LINK_REMOVE_REASONS.join(", ")}.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { reason: raw.reason as ProfileLinkRemoveReason } };
}

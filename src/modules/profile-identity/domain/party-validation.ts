import {
  normalizeNameAllowingAt,
  normalizeOwnDisplayName
} from "../../_shared/display-name-normalizer";

export type ValidationError = { field: string; message: string };

export type ValidationResult<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

export const PARTY_TYPES = ["person", "organization"] as const;
export type PartyType = (typeof PARTY_TYPES)[number];

export const PARTY_RISK_LEVELS = ["low", "normal", "high"] as const;
export type PartyRiskLevel = (typeof PARTY_RISK_LEVELS)[number];

export const PARTY_VERIFICATION_STATUSES = [
  "unverified",
  "pending",
  "verified"
] as const;
export type PartyVerificationStatus =
  (typeof PARTY_VERIFICATION_STATUSES)[number];

/** `merged` is never settable directly — only a future merge workflow transitions a profile to `merged`. */
export const PARTY_SETTABLE_STATUSES = ["active", "inactive"] as const;
export type PartySettableStatus = (typeof PARTY_SETTABLE_STATUSES)[number];

const MAX_DISPLAY_NAME_LENGTH = 200;
const MAX_LEGAL_NAME_LENGTH = 200;

const INVALID_LEGAL_NAME = Symbol("invalid-legal-name");

const LEGAL_NAME_MESSAGE = `legalName must be a visible name of at most ${MAX_LEGAL_NAME_LENGTH} characters that is not an email address.`;

/**
 * Issue #1940: `legalName` goes through the shared name rule (control, bidi and
 * other invisible characters removed; an address-shaped value refused; an `@`
 * inside an ordinary name, such as a brand, is kept). The earlier checks stay:
 * a non-string or a value whose trimmed length is over the bound is refused
 * before any cleaning, and a blank string is still "no legal name" (null). The
 * refusal never repeats the submitted value.
 */
function parseLegalName(
  raw: unknown
): string | null | typeof INVALID_LEGAL_NAME {
  if (typeof raw !== "string" || raw.trim().length > MAX_LEGAL_NAME_LENGTH) {
    return INVALID_LEGAL_NAME;
  }

  if (raw.trim().length === 0) {
    return null;
  }

  return (
    normalizeNameAllowingAt(raw, MAX_LEGAL_NAME_LENGTH) ?? INVALID_LEGAL_NAME
  );
}

export type CreatePartyInput = {
  profileType: PartyType;
  displayName: string;
  legalName: string | null;
  riskLevel: PartyRiskLevel;
};

export function validateCreatePartyInput(
  body: unknown
): ValidationResult<CreatePartyInput> {
  const record = (body ?? {}) as Record<string, unknown>;
  const errors: ValidationError[] = [];

  if (
    typeof record.profileType !== "string" ||
    !PARTY_TYPES.includes(record.profileType as PartyType)
  ) {
    errors.push({
      field: "profileType",
      message: "profileType must be one of: person, organization."
    });
  }

  // Issue #1922: the one shared display-name rule (no control, bidi or other
  // invisible characters, a visible letter or digit, no `@`, at most
  // MAX_DISPLAY_NAME_LENGTH code points). The refusal never echoes the value.
  const createDisplayName =
    typeof record.displayName === "string"
      ? normalizeOwnDisplayName(record.displayName)
      : null;

  if (createDisplayName === null) {
    errors.push({
      field: "displayName",
      message: `displayName is required: a visible name of at most ${MAX_DISPLAY_NAME_LENGTH} characters that is not an email address.`
    });
  }

  let legalName: string | null = null;

  if (record.legalName !== undefined && record.legalName !== null) {
    const parsed = parseLegalName(record.legalName);

    if (parsed === INVALID_LEGAL_NAME) {
      errors.push({ field: "legalName", message: LEGAL_NAME_MESSAGE });
    } else {
      legalName = parsed;
    }
  }

  let riskLevel: PartyRiskLevel = "normal";

  if (record.riskLevel !== undefined) {
    if (
      typeof record.riskLevel !== "string" ||
      !PARTY_RISK_LEVELS.includes(record.riskLevel as PartyRiskLevel)
    ) {
      errors.push({
        field: "riskLevel",
        message: "riskLevel must be one of: low, normal, high."
      });
    } else {
      riskLevel = record.riskLevel as PartyRiskLevel;
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      profileType: record.profileType as PartyType,
      displayName: createDisplayName as string,
      legalName,
      riskLevel
    }
  };
}

export type UpdatePartyInput = {
  displayName?: string;
  legalName?: string | null;
  riskLevel?: PartyRiskLevel;
  verificationStatus?: PartyVerificationStatus;
  status?: PartySettableStatus;
};

export function validateUpdatePartyInput(
  body: unknown
): ValidationResult<UpdatePartyInput> {
  const record = (body ?? {}) as Record<string, unknown>;
  const errors: ValidationError[] = [];
  const value: UpdatePartyInput = {};

  if (record.displayName !== undefined) {
    const normalized =
      typeof record.displayName === "string"
        ? normalizeOwnDisplayName(record.displayName)
        : null;

    if (normalized === null) {
      errors.push({
        field: "displayName",
        message: `displayName must be a visible name of at most ${MAX_DISPLAY_NAME_LENGTH} characters that is not an email address.`
      });
    } else {
      value.displayName = normalized;
    }
  }

  if (record.legalName !== undefined) {
    if (record.legalName === null) {
      value.legalName = null;
    } else {
      const parsed = parseLegalName(record.legalName);

      if (parsed === INVALID_LEGAL_NAME) {
        errors.push({
          field: "legalName",
          message: LEGAL_NAME_MESSAGE
        });
      } else {
        value.legalName = parsed;
      }
    }
  }

  if (record.riskLevel !== undefined) {
    if (
      typeof record.riskLevel !== "string" ||
      !PARTY_RISK_LEVELS.includes(record.riskLevel as PartyRiskLevel)
    ) {
      errors.push({
        field: "riskLevel",
        message: "riskLevel must be one of: low, normal, high."
      });
    } else {
      value.riskLevel = record.riskLevel as PartyRiskLevel;
    }
  }

  if (record.verificationStatus !== undefined) {
    if (
      typeof record.verificationStatus !== "string" ||
      !PARTY_VERIFICATION_STATUSES.includes(
        record.verificationStatus as PartyVerificationStatus
      )
    ) {
      errors.push({
        field: "verificationStatus",
        message:
          "verificationStatus must be one of: unverified, pending, verified."
      });
    } else {
      value.verificationStatus =
        record.verificationStatus as PartyVerificationStatus;
    }
  }

  if (record.status !== undefined) {
    if (
      typeof record.status !== "string" ||
      !PARTY_SETTABLE_STATUSES.includes(record.status as PartySettableStatus)
    ) {
      errors.push({
        field: "status",
        message: "status must be one of: active, inactive."
      });
    } else {
      value.status = record.status as PartySettableStatus;
    }
  }

  if (Object.keys(value).length === 0) {
    errors.push({
      field: "body",
      message: "At least one updatable field must be provided."
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, value };
}

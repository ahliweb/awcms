import {
  passwordFieldError,
  validateNewPassword
} from "../../../lib/auth/password-policy";
import { normalizeNameAllowingAt } from "../../_shared/display-name-normalizer";

export type SetupInitializeInput = {
  tenantCode: string;
  tenantName: string;
  officeCode: string;
  officeName: string;
  ownerLoginIdentifier: string;
  ownerPassword: string;
  ownerDisplayName: string;
};

export type ValidationError = { field: string; message: string };

export type SetupInitializeValidationResult =
  | { valid: true; value: SetupInitializeInput }
  | { valid: false; errors: ValidationError[] };

/** Same ceiling as `awcms_profiles.display_name` writers (profile-identity). */
const MAX_OWNER_DISPLAY_NAME_LENGTH = 200;
/**
 * Issue #2016: the tenant's and the office's own names follow the SAME rule as
 * the owner's below. Owner decision of 2026-12-12: an organisation name is
 * cleaned and an entirely address-shaped value refused, exactly as a person's,
 * so this module holds one rule instead of four behaviours.
 */
const MAX_TENANT_NAME_LENGTH = 200;
const MAX_OFFICE_NAME_LENGTH = 200;

const REQUIRED_STRING_FIELDS: Array<keyof SetupInitializeInput> = [
  "tenantCode",
  "tenantName",
  "officeCode",
  "officeName",
  "ownerLoginIdentifier",
  "ownerPassword",
  "ownerDisplayName"
];

export function validateSetupInitializeInput(
  body: unknown
): SetupInitializeValidationResult {
  const errors: ValidationError[] = [];
  const record = (body ?? {}) as Record<string, unknown>;

  for (const field of REQUIRED_STRING_FIELDS) {
    const value = record[field];

    if (typeof value !== "string" || value.trim().length === 0) {
      errors.push({ field, message: `${field} is required.` });
    }
  }

  // Issue #1961: the shared password policy. The owner has no MFA factor yet
  // (the account is being created), so the stricter minimum applies; the
  // identifier comes from the same request. A missing or blank password was
  // already reported by the required-field loop above.
  if (
    typeof record.ownerPassword === "string" &&
    record.ownerPassword.length > 0
  ) {
    const verdict = validateNewPassword(record.ownerPassword, {
      mfaEnrolled: false,
      loginIdentifier:
        typeof record.ownerLoginIdentifier === "string"
          ? record.ownerLoginIdentifier
          : null
    });

    if (!verdict.valid) {
      errors.push(
        passwordFieldError(
          "ownerPassword",
          verdict.violation,
          verdict.minLength
        )
      );
    }
  }

  // Issue #2016: present-but-unusable is a DIFFERENT refusal from absent, so
  // these run only once the required-field loop above has accepted the field;
  // a value made only of invisible characters survives `trim()` and is caught
  // here, which is the whole point.
  const tenantName =
    typeof record.tenantName === "string" && record.tenantName.trim().length > 0
      ? normalizeNameAllowingAt(record.tenantName, MAX_TENANT_NAME_LENGTH)
      : undefined;

  if (tenantName === null) {
    errors.push({
      field: "tenantName",
      message: `tenantName must be a visible name of at most ${MAX_TENANT_NAME_LENGTH} characters that is not an email address.`
    });
  }

  const officeName =
    typeof record.officeName === "string" && record.officeName.trim().length > 0
      ? normalizeNameAllowingAt(record.officeName, MAX_OFFICE_NAME_LENGTH)
      : undefined;

  if (officeName === null) {
    errors.push({
      field: "officeName",
      message: `officeName must be a visible name of at most ${MAX_OFFICE_NAME_LENGTH} characters that is not an email address.`
    });
  }

  // Issue #1940: the owner's name is the first profile a tenant has and is
  // shown to operators, so it goes through the shared name rule (no control,
  // bidi or other invisible characters; an address-shaped value refused; an
  // `@` inside an ordinary name kept). The refusal never repeats the value.
  const ownerDisplayName =
    typeof record.ownerDisplayName === "string" &&
    record.ownerDisplayName.trim().length > 0
      ? normalizeNameAllowingAt(
          record.ownerDisplayName,
          MAX_OWNER_DISPLAY_NAME_LENGTH
        )
      : undefined;

  if (ownerDisplayName === null) {
    errors.push({
      field: "ownerDisplayName",
      message: `ownerDisplayName must be a visible name of at most ${MAX_OWNER_DISPLAY_NAME_LENGTH} characters that is not an email address.`
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      tenantCode: (record.tenantCode as string).trim(),
      tenantName: tenantName as string,
      officeCode: (record.officeCode as string).trim(),
      officeName: officeName as string,
      ownerLoginIdentifier: (record.ownerLoginIdentifier as string).trim(),
      ownerPassword: record.ownerPassword as string,
      ownerDisplayName: ownerDisplayName as string
    }
  };
}

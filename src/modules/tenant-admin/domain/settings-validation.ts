/**
 * Issue #2016 (continuing #1940, #1935, #1922): the tenant's own names go
 * through the ONE shared name rule, not a bare `trim()`. Control, bidi and
 * other invisible characters are dropped, so two names that look alike on
 * screen cannot be stored differently and a value made only of invisible
 * characters no longer passes as "not empty"; a value that is ENTIRELY
 * address-shaped is refused, while an `@` inside an ordinary name (a brand) is
 * kept. Owner decision of 2026-12-12: organisation names follow the same rule
 * as a person's, so there is one rule rather than four behaviours.
 *
 * The refusals never repeat the submitted value.
 */
import { canonicalTimeZone } from "../../../lib/time/zoned-formatter";
import { normalizeNameAllowingAt } from "../../_shared/display-name-normalizer";

export type ValidationError = { field: string; message: string };

export type UpdateTenantSettingsInput = {
  tenantName?: string;
  legalName?: string | null;
  defaultLocale?: "id" | "en" | "ms" | "ar";
  defaultTheme?: "light" | "dark" | "system";
  timezone?: string;
  featureFlags?: Record<string, unknown>;
};

type Result<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

/** The ceiling the house already uses for a written name (#1940). */
const MAX_TENANT_NAME_LENGTH = 200;
const MAX_LEGAL_NAME_LENGTH = 200;

const INVALID_LEGAL_NAME = Symbol("invalid-legal-name");

const TENANT_NAME_MESSAGE = `tenantName must be a visible name of at most ${MAX_TENANT_NAME_LENGTH} characters that is not an email address.`;
const LEGAL_NAME_MESSAGE = `legalName must be a visible name of at most ${MAX_LEGAL_NAME_LENGTH} characters that is not an email address, or null.`;

/**
 * `legalName` is optional, so a blank string stays "no legal name" (null) as it
 * always did, and only a value that is present but unusable is refused.
 */
function parseLegalName(
  raw: unknown
): string | null | typeof INVALID_LEGAL_NAME {
  if (typeof raw !== "string") return INVALID_LEGAL_NAME;
  if (raw.trim().length === 0) return null;

  return (
    normalizeNameAllowingAt(raw, MAX_LEGAL_NAME_LENGTH) ?? INVALID_LEGAL_NAME
  );
}

const VALID_LOCALES = new Set(["id", "en", "ms", "ar"]);
const VALID_THEMES = new Set(["light", "dark", "system"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || Array.isArray(value)) return false;

  return typeof value === "object";
}

export function validateUpdateTenantSettingsInput(
  body: unknown,
  /** A value equal to it is accepted: an unchanged setting never fails a PATCH. */
  storedTimezone?: string
): Result<UpdateTenantSettingsInput> {
  const errors: ValidationError[] = [];
  const record = (body ?? {}) as Record<string, unknown>;
  const value: UpdateTenantSettingsInput = {};

  if (record.tenantName !== undefined) {
    const tenantName = normalizeNameAllowingAt(
      record.tenantName,
      MAX_TENANT_NAME_LENGTH
    );

    if (tenantName === null) {
      errors.push({ field: "tenantName", message: TENANT_NAME_MESSAGE });
    } else {
      value.tenantName = tenantName;
    }
  }

  if (record.legalName !== undefined) {
    if (record.legalName === null) {
      value.legalName = null;
    } else {
      const parsed = parseLegalName(record.legalName);

      if (parsed === INVALID_LEGAL_NAME) {
        errors.push({ field: "legalName", message: LEGAL_NAME_MESSAGE });
      } else {
        value.legalName = parsed;
      }
    }
  }

  if (record.defaultLocale !== undefined) {
    if (
      typeof record.defaultLocale !== "string" ||
      !VALID_LOCALES.has(record.defaultLocale)
    ) {
      errors.push({
        field: "defaultLocale",
        message: "defaultLocale must be one of id, en, ms, ar."
      });
    } else {
      value.defaultLocale = record.defaultLocale as "id" | "en" | "ms" | "ar";
    }
  }

  if (record.defaultTheme !== undefined) {
    if (
      typeof record.defaultTheme !== "string" ||
      !VALID_THEMES.has(record.defaultTheme)
    ) {
      errors.push({
        field: "defaultTheme",
        message: "defaultTheme must be one of light, dark, system."
      });
    } else {
      value.defaultTheme = record.defaultTheme as "light" | "dark" | "system";
    }
  }

  if (record.timezone !== undefined) {
    if (record.timezone === storedTimezone) {
      value.timezone = storedTimezone;
    } else if (
      typeof record.timezone !== "string" ||
      record.timezone.trim().length === 0
    ) {
      errors.push({
        field: "timezone",
        message: "timezone must be a non-empty string."
      });
    } else if (canonicalTimeZone(record.timezone.trim()) === null) {
      errors.push({
        field: "timezone",
        message:
          "timezone must be a known IANA time zone, such as Asia/Jakarta."
      });
    } else {
      value.timezone = record.timezone.trim();
    }
  }

  if (record.featureFlags !== undefined) {
    if (!isPlainObject(record.featureFlags)) {
      errors.push({
        field: "featureFlags",
        message: "featureFlags must be a JSON object."
      });
    } else {
      value.featureFlags = record.featureFlags;
    }
  }

  if (errors.length === 0 && Object.keys(value).length === 0) {
    errors.push({
      field: "body",
      message:
        "Provide at least one of tenantName, legalName, defaultLocale, defaultTheme, timezone, featureFlags."
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, value };
}

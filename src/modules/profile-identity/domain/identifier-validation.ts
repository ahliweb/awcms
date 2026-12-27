import { IDENTIFIER_TYPES, type IdentifierType } from "./identifier";

export type ValidationError = { field: string; message: string };

export type ValidationResult<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

/**
 * The longest identifier value, in UTF-8 BYTES, a profile accepts (audit
 * MEDIUM-1 of PR #1787). A protected value is stored as an AES-GCM envelope,
 * about 52 characters plus 4/3 of the value's bytes; 512 bytes keeps the
 * envelope (and the 3x worst case a case mapping can add to an email) far under
 * the 4096-character limit of the CHECK in sql/690, so an over-long value is a
 * 400 here and never a database error. Measured in bytes, not characters: the
 * ciphertext is of the bytes.
 */
export const MAX_IDENTIFIER_VALUE_BYTES = 512;

export type AddIdentifierInput = {
  identifierType: IdentifierType;
  value: string;
  isPrimary: boolean;
};

export function validateAddIdentifierInput(
  body: unknown
): ValidationResult<AddIdentifierInput> {
  const record = (body ?? {}) as Record<string, unknown>;
  const errors: ValidationError[] = [];

  if (
    typeof record.identifierType !== "string" ||
    !IDENTIFIER_TYPES.includes(record.identifierType as IdentifierType)
  ) {
    errors.push({
      field: "identifierType",
      message: `identifierType must be one of: ${IDENTIFIER_TYPES.join(", ")}.`
    });
  }

  if (typeof record.value !== "string" || record.value.trim().length === 0) {
    errors.push({ field: "value", message: "value is required." });
  } else if (
    Buffer.byteLength(record.value.trim(), "utf8") > MAX_IDENTIFIER_VALUE_BYTES
  ) {
    errors.push({
      field: "value",
      message: `value must be at most ${MAX_IDENTIFIER_VALUE_BYTES} bytes (UTF-8).`
    });
  }

  const isPrimary = record.isPrimary === undefined ? false : record.isPrimary;

  if (typeof isPrimary !== "boolean") {
    errors.push({
      field: "isPrimary",
      message: "isPrimary must be a boolean."
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      identifierType: record.identifierType as IdentifierType,
      value: (record.value as string).trim(),
      isPrimary: isPrimary as boolean
    }
  };
}

export type ResolveProfileQuery = {
  identifierType: IdentifierType;
  value: string;
};

export function validateResolveProfileQuery(query: {
  type: string | null;
  value: string | null;
}): ValidationResult<ResolveProfileQuery> {
  const errors: ValidationError[] = [];

  if (!query.type || !IDENTIFIER_TYPES.includes(query.type as IdentifierType)) {
    errors.push({
      field: "type",
      message: `type must be one of: ${IDENTIFIER_TYPES.join(", ")}.`
    });
  }

  if (!query.value || query.value.trim().length === 0) {
    errors.push({ field: "value", message: "value is required." });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      identifierType: query.type as IdentifierType,
      value: query.value!.trim()
    }
  };
}

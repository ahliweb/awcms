/**
 * The ONE normalization of a visitor's address and number (Issue #2340). Intake
 * hashes its result and the contact lookup hashes its result; if the two ever
 * differed, a stored submission would silently not be found.
 *
 * Pure module: no database, no I/O.
 */
import { normalizeIdentifierValue } from "../../profile-identity/domain/identifier";

export const MAX_EMAIL_LENGTH = 254;
/** As typed, separators included. */
export const MAX_PHONE_LENGTH = 32;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_SHAPE = /^\+?\d{6,16}$/;

/** `value` is what is hashed; it is only usable when `valid`. */
export type NormalizedContactValue = { value: string; valid: boolean };

const clean = (raw: string) => raw.normalize("NFC").trim();

export function normalizeSubmissionEmail(raw: string): NormalizedContactValue {
  const typed = clean(raw);

  return {
    value: normalizeIdentifierValue("email", typed),
    valid: typed.length <= MAX_EMAIL_LENGTH && EMAIL_SHAPE.test(typed)
  };
}

/** Digits and a leading plus. `0812...` and `+62812...` stay different values. */
export function normalizeSubmissionPhone(raw: string): NormalizedContactValue {
  const typed = clean(raw);
  const value = normalizeIdentifierValue("phone", typed);

  return {
    value,
    valid: typed.length <= MAX_PHONE_LENGTH && PHONE_SHAPE.test(value)
  };
}

/**
 * The one password policy (issue #1961). Every path that creates or replaces a
 * password (first tenant setup, platform tenant creation, password reset, own
 * password change, invitation acceptance) calls `validateNewPassword`; there is
 * no per-route copy of any rule.
 *
 * Pure: no I/O and no network. The common-password check reads a list bundled
 * with the application (`password-blocklist.ts`) and never calls an external
 * service.
 *
 * Named `validateNewPassword`, which contains "password"; see the note in
 * `identity-access/domain/password-reset-validation.ts` on why validators there
 * avoid that word. This one is the shared policy the issue asks for by name, and
 * it returns a verdict, never a hash or a credential.
 *
 * ## What it checks, in this order
 *
 * 1. The value is a string and not empty.
 * 2. At most `MAX_PASSWORD_LENGTH` characters. This runs first and without
 *    allocating, so an oversized input is refused before anything else touches
 *    it and long before it could reach argon2id.
 * 3. At least the minimum for the account: `MIN_PASSWORD_LENGTH.withMfa` when the
 *    account has MFA enrolled, `.withoutMfa` otherwise. `mfaEnrolled` is a
 *    REQUIRED field: a caller that does not know must say `false`, never guess
 *    `true`.
 * 4. Not equal to the login identifier (case-insensitive).
 * 5. Not a common password (list, then structural patterns).
 *
 * Length is counted in Unicode code points, so one emoji is one character.
 */
import { COMMON_PASSWORDS } from "./password-blocklist";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH
} from "./password-requirements";

export { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH };

export type PasswordViolation =
  "required" | "too_long" | "too_short" | "same_as_identifier" | "too_common";

export type PasswordPolicyContext = {
  /** Whether the account already has an active MFA factor. `false` when unknown. */
  mfaEnrolled: boolean;
  /** The login identifier of the account, or `null` when there is none yet. */
  loginIdentifier: string | null;
};

export type PasswordPolicyResult =
  | { valid: true }
  | { valid: false; violation: PasswordViolation; minLength: number };

export type PasswordFieldError = { field: string; message: string };

/** Fixed number of UTF-16 units that already proves "too long" for any content. */
const MAX_CODE_UNITS = MAX_PASSWORD_LENGTH * 2;

/** Counts code points of a string already known to be short. */
function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

/**
 * The context-free part of the policy: the value is present, and not so long
 * that it must not be hashed. Routes whose account is not known until after the
 * database is read (reset, invitation) call this on the way in; it is also the
 * first step of `validateNewPassword`, so the two cannot disagree.
 */
export function checkPasswordBounds(
  password: unknown
): PasswordViolation | null {
  if (typeof password !== "string" || password.length === 0) return "required";

  // A code point is at most two UTF-16 units, so more than twice the limit is
  // too long whatever it contains, and is decided without iterating.
  if (password.length > MAX_CODE_UNITS) return "too_long";
  if (codePointLength(password) > MAX_PASSWORD_LENGTH) return "too_long";

  return null;
}

/** Keyboard rows; a password that is a slice of one (either direction) is a walk. */
const KEYBOARD_ROWS = ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm"];
const KEYBOARD_ROWS_BOTH_WAYS = [
  ...KEYBOARD_ROWS,
  ...KEYBOARD_ROWS.map((row) => [...row].reverse().join(""))
];

/** Trailing digits and punctuation people append to a base word. */
const TRAILING_DECORATION = /[0-9!@#$%^&*()_+=.,?~-]+$/;

/** One short block repeated: `abab`, `123123123`, `passpass`. */
const REPEATED_BLOCK = /^(.{1,4})\1+$/su;

/**
 * `12345678`, `87654321`, `abcdefgh`, `zyxwvuts`, and digit runs that wrap
 * (`7890123456`): every character is the previous one plus one, or minus one.
 */
function isConsecutiveRun(value: string): boolean {
  const chars = [...value];
  if (chars.length < 2) return false;

  const allDigits = chars.every((c) => c >= "0" && c <= "9");
  const allLetters = chars.every((c) => c >= "a" && c <= "z");
  if (!allDigits && !allLetters) return false;

  const alphabet = allDigits ? 10 : 26;
  const origin = (allDigits ? "0" : "a").codePointAt(0)!;
  const positions = chars.map((c) => c.codePointAt(0)! - origin);
  const modulo = (n: number) => ((n % alphabet) + alphabet) % alphabet;
  const step = modulo(positions[1]! - positions[0]!);

  if (step !== 1 && step !== alphabet - 1) return false;

  return positions.every(
    (position, index) =>
      index === 0 || modulo(position - positions[index - 1]!) === step
  );
}

/** Whether `candidate` (already lower-cased) is a common or trivially patterned password. */
export function isCommonPassword(candidate: string): boolean {
  const folded = candidate.toLowerCase();

  if (COMMON_PASSWORDS.has(folded)) return true;

  // `dragon2024!` and `Football123` are the list entry plus a decoration. Only
  // a decoration that leaves a listed base counts, so a long unrelated
  // passphrase is never refused for merely ending in a digit.
  const stripped = folded.replace(TRAILING_DECORATION, "");
  if (
    stripped.length > 0 &&
    stripped !== folded &&
    COMMON_PASSWORDS.has(stripped)
  ) {
    return true;
  }

  if (REPEATED_BLOCK.test(folded)) return true;
  if (isConsecutiveRun(folded)) return true;

  return KEYBOARD_ROWS_BOTH_WAYS.some(
    (row) => folded.length >= 6 && row.includes(folded)
  );
}

export function validateNewPassword(
  password: unknown,
  context: PasswordPolicyContext
): PasswordPolicyResult {
  const minLength = context.mfaEnrolled
    ? MIN_PASSWORD_LENGTH.withMfa
    : MIN_PASSWORD_LENGTH.withoutMfa;

  const bounds = checkPasswordBounds(password);
  if (bounds !== null) return { valid: false, violation: bounds, minLength };

  const value = password as string;

  if (codePointLength(value) < minLength) {
    return { valid: false, violation: "too_short", minLength };
  }

  const identifier = context.loginIdentifier?.trim().toLowerCase();
  if (identifier && value.trim().toLowerCase() === identifier) {
    return { valid: false, violation: "same_as_identifier", minLength };
  }

  if (isCommonPassword(value)) {
    return { valid: false, violation: "too_common", minLength };
  }

  return { valid: true };
}

/**
 * The refusal as a field error. One wording per violation for every path, and
 * the submitted value is never echoed.
 */
export function passwordFieldError(
  field: string,
  violation: PasswordViolation,
  minLength: number = MIN_PASSWORD_LENGTH.withoutMfa
): PasswordFieldError {
  switch (violation) {
    case "required":
      return { field, message: `${field} is required.` };
    case "too_long":
      return {
        field,
        message: `${field} must be at most ${MAX_PASSWORD_LENGTH} characters.`
      };
    case "too_short":
      return {
        field,
        message: `${field} must be at least ${minLength} characters.`
      };
    case "same_as_identifier":
      return {
        field,
        message: `${field} must not be the same as the login identifier.`
      };
    case "too_common":
      return {
        field,
        message: `${field} is too common. Choose a less predictable password.`
      };
  }
}

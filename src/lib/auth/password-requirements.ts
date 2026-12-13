/**
 * The numbers of the password policy (issue #1961, owner decision of
 * 2026-12-12), kept apart from the validator so that a browser script can
 * import them for its form hints without bundling the blocklist.
 *
 * The minimum depends on whether the account has multi-factor authentication
 * enrolled (NIST SP 800-63B-4: length replaces composition rules, and a second
 * factor carries the residual risk). `validateNewPassword` in
 * `password-policy.ts` is the ONLY place that picks between the two values; every
 * other file reads them from here and never restates a number.
 *
 * A path that cannot prove MFA is enrolled uses `withoutMfa`: the first tenant
 * setup, and the acceptance of an invitation, both create an account that has no
 * factor yet.
 */
export const MIN_PASSWORD_LENGTH = {
  /** The account has an active MFA factor. */
  withMfa: 8,
  /** The account has no active MFA factor, or the caller cannot say. */
  withoutMfa: 12
} as const;

/**
 * Upper bound, in characters. argon2id runs over the whole input, so an
 * unbounded password is a cheap way to make the server do expensive work; the
 * bound is enforced before anything is hashed.
 */
export const MAX_PASSWORD_LENGTH = 128;

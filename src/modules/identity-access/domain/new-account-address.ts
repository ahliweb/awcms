/**
 * The shape of an address that may open a NEW account (Issue #2260).
 *
 * An invitation and a self-registration both end in a mail to the address that
 * was typed. An address that mail cannot reach is refused there, while it can
 * still be corrected, and not after the mail has failed in the queue.
 *
 * The rule is the one a browser applies to `<input type="email">` (HTML
 * Standard, "valid email address"), plus the two things that rule leaves out:
 *
 * - a dot before the `@` only stands between other characters (RFC 5321,
 *   `Dot-string`);
 * - the domain contains a dot.
 *
 * Accounts that already exist are not checked. `isMailableLoginIdentifier`
 * (`password-reset-policy.ts`) stays loose on purpose, so that nobody is locked
 * out of recovery over an address their tenant once accepted.
 */
const LOCAL_PART_ATOM = "[a-zA-Z0-9!#$%&'*+\\/=?^_`\\{\\|\\}~\\-]+";
const DOMAIN_LABEL = "[a-zA-Z0-9](?:[a-zA-Z0-9\\-]{0,61}[a-zA-Z0-9])?";

/**
 * The rule as the `pattern` of a form field. A browser compiles a `pattern`
 * with the `v` flag, and so does the check below: the field and the server
 * give the same answer.
 */
export const NEW_ACCOUNT_ADDRESS_PATTERN = `${LOCAL_PART_ATOM}(?:\\.${LOCAL_PART_ATOM})*@${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})+`;

const NEW_ACCOUNT_ADDRESS = new RegExp(
  `^(?:${NEW_ACCOUNT_ADDRESS_PATTERN})$`,
  "v"
);

/** For a trimmed value whose length the caller has already bounded. */
export function isNewAccountAddress(address: string): boolean {
  return NEW_ACCOUNT_ADDRESS.test(address);
}

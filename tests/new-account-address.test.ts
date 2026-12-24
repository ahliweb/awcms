/**
 * Which address may open a NEW account (Issue #2260).
 *
 * An invitation and a self-registration both end in a mail to the address that
 * was typed. An address that mail cannot reach has to be refused while it can
 * still be corrected, not after the mail has failed in the queue.
 *
 * Password recovery keeps its looser check on purpose: an account that already
 * has such an address must not be locked out of its own link. It also has to
 * take every address that a new account may have.
 */
import { describe, expect, test } from "bun:test";

import { validateCreateInvitationInput } from "../src/modules/identity-access/domain/invitation-policy";
import { isMailableLoginIdentifier } from "../src/modules/identity-access/domain/password-reset-policy";
import { validateRegistrationInput } from "../src/modules/identity-access/domain/self-registration-validation";

/** What the looser check of password recovery takes, and a new account may not. */
const REFUSED = [
  "name.@example.test",
  ".name@example.test",
  "name..x@example.test",
  "<name@example.test>",
  "Name <name@example.test>",
  "name@example.test;",
  "name@example.test,other@example.test",
  "first last@example.test",
  "name@example",
  "name@.example.test",
  "name@example..test",
  "name@example.test.",
  "name@-example.test",
  "name@example-.test",
  "name@@example.test",
  // A zero-width space, which nobody can see in a form.
  "name\u200b@example.test"
];

const ACCEPTED = [
  "first.last+test@sub-domain.example.test",
  "Name@Example.TEST",
  "o'brien@example.test",
  "first_last-2@example.co.id",
  "a@b.co"
];

for (const [name, validate] of [
  ["an invitation", validateCreateInvitationInput],
  ["a self-registration", validateRegistrationInput]
] as const) {
  describe(name, () => {
    test.each(REFUSED)("refuses %j", (loginIdentifier) => {
      expect(
        validate({ loginIdentifier, displayName: "New Colleague" })
      ).toEqual({
        valid: false,
        errors: [
          {
            field: "loginIdentifier",
            message: "loginIdentifier must be an email address."
          }
        ]
      });
    });

    test.each(ACCEPTED)("takes %j, spaces around it aside", (address) => {
      const result = validate({
        loginIdentifier: `  ${address} `,
        displayName: "New Colleague"
      });

      expect(result.valid && result.value.loginIdentifier).toBe(address);
    });
  });
}

describe("password recovery", () => {
  test.each([...REFUSED, ...ACCEPTED])(
    "still answers for an account with %j",
    (address) => {
      expect(isMailableLoginIdentifier(address)).toBe(true);
    }
  );
});

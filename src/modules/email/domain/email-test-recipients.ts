/**
 * The rules of the test-send recipient allowlist's management routes (Issue
 * #1627, follow-up of #1521). Pure: no I/O, no clock, no environment.
 *
 * The list is the second kind of address (besides a person's own login) that
 * `POST /email/senders/{accountId}/test-send` may mail. Managing it is its own
 * authority (`email.test_recipients.manage`), separate from `senders.test`.
 */
export type ValidationError = { field: string; message: string };

type Result<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

/** `Idempotency-Key` scopes of the two mutations. */
export const EMAIL_TEST_RECIPIENT_ADD_SCOPE = "email_test_recipient_add";
export const EMAIL_TEST_RECIPIENT_REMOVE_SCOPE = "email_test_recipient_remove";

/**
 * The most addresses one tenant may list. The list is a short, deliberate set of
 * people who agreed to receive probe mail, not a mailing list: a small fixed
 * bound keeps `GET` unpaged and the blast radius of a compromised manager small.
 */
export const EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT = 25;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ADDRESS_LENGTH = 254;

export type EmailTestRecipientInput = {
  /** Trimmed, as typed; the application layer normalises it. */
  recipient: string;
};

/** Messages never echo the submitted value. */
export function validateEmailTestRecipientInput(
  body: unknown
): Result<EmailTestRecipientInput> {
  const record =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};

  if (
    typeof record.recipient !== "string" ||
    record.recipient.trim().length > MAX_ADDRESS_LENGTH ||
    !EMAIL_PATTERN.test(record.recipient.trim())
  ) {
    return {
      valid: false,
      errors: [
        {
          field: "recipient",
          message: "recipient must be a valid email address."
        }
      ]
    };
  }

  return { valid: true, value: { recipient: record.recipient.trim() } };
}

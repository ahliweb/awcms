/**
 * The "send a test email" rules of `email` (Issue #1521, follow-up of #1162).
 * Pure: no I/O, no clock, no environment.
 *
 * A test send is ONE fixed message, through the ordinary outbox and dispatcher,
 * as one ready tenant-owned sender, to an address the tenant has said a test may
 * go to. Everything a caller could vary is removed on purpose: there is no
 * template to pick, no variable to fill and no subject to type, so the endpoint
 * can never be used to mail arbitrary content to arbitrary people as the
 * tenant's brand.
 */
import type { EmailTemplateSource } from "./email-template-render";

/**
 * The category (and template key) of a test message. It is deliberately NOT in
 * `BASE_EMAIL_TEMPLATE_CATEGORIES`: it is not a template a tenant edits, so it
 * cannot be created, edited or listed on the template screen. The dispatcher
 * renders it from {@link EMAIL_TEST_SEND_TEMPLATE}, never from a tenant row.
 */
export const EMAIL_TEST_SEND_CATEGORY = "system.test_send";

/** `Idempotency-Key` scope of the route. */
export const EMAIL_TEST_SEND_IDEMPOTENCY_SCOPE = "email_sender_test_send";

/**
 * Fixed and small. Counted from the queue itself in the last hour, so the
 * figure cannot drift from what was really enqueued, and a cancelled message
 * still counts (cancelling is not a way to send again).
 */
export const EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR = 10;
export const EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR = 3;
export const EMAIL_TEST_SEND_WINDOW_SECONDS = 3600;

/** No variable is substituted: the content is the same for everybody. */
export const EMAIL_TEST_SEND_TEMPLATE: EmailTemplateSource = Object.freeze({
  subjectTemplate: Object.freeze({
    en: "Test email",
    id: "Email uji coba"
  }),
  textBodyTemplate: Object.freeze({
    en: "This is a test message sent from the email senders screen to check that this sender can deliver. No action is needed. If you were not expecting it, you can ignore it.",
    id: "Ini adalah pesan uji coba yang dikirim dari layar pengirim email untuk memeriksa bahwa pengirim ini dapat mengirim. Tidak perlu tindakan apa pun. Jika Anda tidak mengharapkannya, abaikan saja."
  }),
  htmlBodyTemplate: null
});

export type ValidationError = { field: string; message: string };

export type EmailTestSendInput = {
  /** Trimmed, as typed; the application layer normalises it. */
  recipient: string;
};

type Result<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ADDRESS_LENGTH = 254;

/**
 * `confirm` must be the boolean `true`: the endpoint refuses on its own, the
 * UI's dialog is a convenience and never the control. Messages never echo the
 * submitted value.
 */
export function validateEmailTestSendInput(
  body: unknown
): Result<EmailTestSendInput> {
  const record =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const errors: ValidationError[] = [];
  let recipient = "";

  if (
    typeof record.recipient !== "string" ||
    record.recipient.trim().length > MAX_ADDRESS_LENGTH ||
    !EMAIL_PATTERN.test(record.recipient.trim())
  ) {
    errors.push({
      field: "recipient",
      message: "recipient must be a valid email address."
    });
  } else {
    recipient = record.recipient.trim();
  }

  if (record.confirm !== true) {
    errors.push({
      field: "confirm",
      message:
        "confirm must be true: a test send needs an explicit confirmation."
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { recipient } };
}

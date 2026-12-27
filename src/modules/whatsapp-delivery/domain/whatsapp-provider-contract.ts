import type { OutcomeKind } from "../../../lib/integration/provider-outcome";

/** Issue #2324: the provider may have the message, and it is not sent again. */
export const OUTCOME_UNKNOWN_FAILURE_CODE = "outcome_unknown";

/**
 * Provider-neutral WhatsApp contract (Issue #963, ADR-0133 section 2/5). Pure
 * types. `WhatsappProvider` is the adapter port (`send`, `healthCheck`); the
 * dispatcher calls it OUTSIDE any DB transaction. Not a multi-channel facade:
 * the shape is WhatsApp's, and a channel parameter here would be notification
 * orchestration admitted by the back door (ADR-0133 section 7).
 */

/**
 * `to` is the RAW E.164 number — credential-grade personal data. It reaches an
 * adapter because delivery is impossible without it, and must not reach
 * anything else: logs and error text read `toMasked`.
 */
export type WhatsappSendRequest = {
  to: string;
  /**
   * Issue #2347. `user_id`: `to` is Meta's business-scoped user id. Any other
   * provider ends the message without a call. Omitted: a number.
   */
  recipientKind?: "phone" | "user_id";
  toMasked: string;
  /** Rendered free text. Used by adapters that send free text. */
  body: string;
  templateKey: string;
  /** Pre-approved template identity for providers that require one (Meta). */
  providerTemplate?: { name: string; language: string };
  /** The allow-listed variables in the template's declared order, for template parameters. */
  parameters: readonly string[];
  /**
   * Issue #2254. The one-time code of a `security` message, for a provider whose
   * template for codes takes the code and nothing else (Meta). `parameters` is
   * then not used. Never logged.
   */
  authenticationCode?: string;
  /** Propagated to provider requests and logs. Never a dedupe key. */
  correlationId?: string;
  /**
   * The queue row's own id, for an `at_most_once` message (Issue #2324). An adapter whose provider hands an
   * opaque value back in its status reports sends it along, so a report can be
   * matched even when the answer to this request was lost. It says nothing
   * about the person.
   */
  messageId?: string;
  /**
   * Issue #1143, Meta only. Set by the DISPATCHER (never a caller) when the row
   * has no provider template and it verified, immediately before the send,
   * that the recipient's 24-hour customer-service window with THIS sender is
   * open: the adapter may then send `body` as a free-text service message.
   * Absent: a Meta adapter sends templates only, exactly as before.
   */
  serviceWindowOpen?: boolean;
  /** Issue #2342. A file `uploadMedia` has stored. `body` is then the text under it. Only with `serviceWindowOpen`. */
  media?: { id: string; kind: "document" | "image"; fileName: string };
};

/**
 * - `retryable`: timeout/429/5xx — schedule a backoff; a 4xx rejection of the
 *   MESSAGE is terminal.
 * - `recipientInvalid`: the provider says this number cannot receive WhatsApp.
 *   Not an error to chase and not an outage: the dispatcher suppresses the
 *   number (`hard_failure`) so nothing else is queued to it.
 * - `outcome`: what the failure proves about the provider having the message
 *   (`provider-outcome.ts`, Issue #2324). For a template with
 *   `deliveryPolicy: "at_most_once"` the dispatcher repeats a send only when
 *   this is `not_sent` or `confirmed_failed`; a missing value counts as unknown.
 * - `failureCode`: a coarse, non-sensitive code the dispatcher stores and emits.
 */
export type WhatsappSendResult =
  | { ok: true; providerMessageId?: string }
  | {
      ok: false;
      error: string;
      retryable: boolean;
      failureCode: string;
      outcome?: OutcomeKind;
      recipientInvalid?: boolean;
      /**
       * The circuit breaker refused the call (open, or its single half-open
       * probe is held by another send): NOTHING reached the provider (Issue
       * #1409). The dispatcher holds the row without recording an attempt or
       * spending a retry.
       */
      skipped?: true;
    };

/** An upload is not a message: whatever its outcome, it may be repeated. */
export type WhatsappUploadResult =
  | { ok: true; mediaId: string }
  | {
      ok: false;
      retryable: boolean;
      failureCode: string;
      /** As in {@link WhatsappSendResult}: the breaker refused, nothing was tried. */
      skipped?: true;
    };

/**
 * What a provider that knows only phone numbers answers for a user id (Issue
 * #2347). The enqueue refuses it before; this is for a row that reaches the
 * wrong adapter all the same.
 */
export const RECIPIENT_NOT_SUPPORTED: Extract<
  WhatsappSendResult,
  { ok: false }
> = {
  ok: false,
  error: "This provider sends to phone numbers only.",
  retryable: false,
  failureCode: "recipient_not_supported",
  outcome: "not_sent"
};

export type WhatsappHealthResult = { ok: true } | { ok: false; error: string };

export type WhatsappProvider = {
  send(request: WhatsappSendRequest): Promise<WhatsappSendResult>;
  healthCheck(): Promise<WhatsappHealthResult>;
  /** Issue #2342. Absent: this provider sends no files, and the dispatcher ends the message instead of sending its text alone. */
  uploadMedia?(request: {
    bytes: Uint8Array;
    mimeType: string;
  }): Promise<WhatsappUploadResult>;
  /** Takes an uploaded file back when no message used it. Best effort; never throws. */
  deleteMedia?(mediaId: string): Promise<void>;
};

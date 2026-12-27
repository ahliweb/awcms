import type { WhatsappAttachmentInput } from "../whatsapp-attachment-contract";
import type { WhatsappInboundSender } from "../whatsapp-inbound-contract";
import type { WhatsappMediaFailureReason } from "../whatsapp-media-contract";
import type { LegalHoldGuardPort } from "./legal-hold-guard-port";

/**
 * `WhatsappDeliveryPort` — the capability port of `whatsapp_delivery`
 * (Issue #963, ADR-0133 section 8, ADR-0011).
 *
 * Booking (reminders), hr_payroll (notices), and a downstream commerce adapter
 * depend on THIS type, never on `whatsapp_delivery`'s `application/` or
 * `domain/` code. It is WhatsApp-specific on purpose: a `channel` parameter
 * would be notification orchestration admitted by the back door (ADR-0133
 * section 7). A caller that wants e-mail calls the e-mail port.
 *
 * ## Rules a consumer must honour
 *
 * - `enqueue` and `cancelByCorrelation` are plain DB writes in the CALLER's
 *   transaction (so a rolled-back booking never sends a reminder). There is no
 *   `send`: the provider is called only by the dispatcher job, outside any
 *   transaction. The caller never learns the provider's answer synchronously.
 * - `refused` and `suppressed` are RETURNED, never thrown, so a booking is not
 *   rolled back because a reminder could not be queued. NOTE the converse
 *   hazard: a handler that RETURNS a 4xx `Response` after a refusal still
 *   COMMITS the transaction.
 * - The port performs NO access check and writes NO audit row: the consumer's
 *   composition root authorises its OWN business action and audits it.
 * - Status is read back by `correlationId` and is never copied into the
 *   caller's table, so it cannot drift.
 * - A consumer registers its templates (module-prefixed keys) through
 *   `registerWhatsappTemplate`; it never adds its own WhatsApp table,
 *   dispatcher or provider call (ADR-0133 section 3: one queue per channel).
 *
 * ## Port version 1.1.0 — sender-aware routing (Issue #1141, ADR-0148 section 4)
 *
 * `1.0.0` was the shape of Issue #963. `1.1.0` is ADDITIVE: three OPTIONAL
 * input fields (`senderAccountId`, `inReplyToMessageId`, `businessScope`) and
 * three new refusal reasons. No existing signature or field changed, so every
 * existing consumer (booking, the commerce adapter behind `awcms-one`'s
 * `legacy`/`upstream` mode router, ADR-0047) compiles and behaves exactly as
 * before: a call that sets none of the new fields and a tenant with no sender
 * policy is queued with `senderAccountId = null`, which IS the deployment
 * sender, and takes the same path, the same provider and the same credential as
 * `1.0.0`. A consumer that does an exhaustive `switch` over the refusal reasons
 * (none in this repository does; booking maps an unknown reason to a coarse
 * code) must add the three new members before it passes a sender.
 *
 * ## Port version 1.2.0 — brand-scoped marketing consent (Issue #1231 M4)
 *
 * ADDITIVE: two new refusal reasons, `CONSENT_SCOPE_REQUIRED` and
 * `BUSINESS_SCOPE_UNRESOLVED` (a marketing message's scope must resolve in the
 * tenant). A marketing
 * opt-in covers only the business scope (brand) it was collected for; an
 * unscoped or legacy opt-in covers only marketing that names no scope. Opt-out
 * and suppression stay tenant-wide. Transactional and security messages are
 * unchanged.
 *
 * ## Port version 1.3.0 — Meta multi-WABA sender binding (Issue #1143)
 *
 * ADDITIVE: two new refusal reasons, `TEMPLATE_NOT_APPROVED` and
 * `OUTSIDE_SERVICE_WINDOW`, returned only for a message through a TENANT-OWNED
 * Meta Cloud API number (never for the deployment sender, never for
 * StarSender). The verified sender identity (phone number id and WABA id) is
 * snapshotted on the row; no input field changed.
 *
 * ## Port version 1.4.0: nothing is cut (Issue #2324)
 *
 * ADDITIVE: one new refusal reason, `TEXT_TOO_LONG`. A variable over 1,000
 * characters used to be cut without a word and sent; now nothing is queued. A
 * template declares `multilineVariables` for a text that keeps its line breaks
 * (up to 4,096 characters), and `deliveryPolicy: "at_most_once"` for a message
 * that must not arrive twice. Such a message can end `failed` with the failure
 * code `outcome_unknown`: the person MAY have it. Do not enqueue it again
 * without asking someone. A later status from Meta can still change that row
 * to `sent`.
 *
 * ## Port version 1.5.0: erase a recipient (Issue #2341)
 *
 * ADDITIVE: `eraseRecipient`. It empties the number and the content of every
 * message to one number, cancels what still waits, and KEEPS the ban of
 * somebody who asked to stop. A consumer that erases a lead or a guest calls it
 * with the number, in the transaction of its own erasure, before it forgets the
 * number itself. A cancelled message then reads `recipient_erased`.
 *
 * ## Port version 1.6.0: one file with a reply (Issue #2342)
 *
 * ADDITIVE: the optional input `attachment` and two refusal reasons,
 * `ATTACHMENT_INVALID` and `ATTACHMENT_NOT_SUPPORTED`. The template must declare
 * `attachment: "required"`; its text becomes the text under the file. Only
 * through a tenant-owned Meta number, inside the 24-hour window, and only when
 * the deployment switched it on (`WHATSAPP_ATTACHMENTS_ENABLED`). The file stays
 * with the consumer, which declares a source for it in its descriptor
 * (`whatsappAttachmentSources`): keep it until the message has ended. New failure
 * codes: `attachment_unavailable`, `attachment_mismatch`, `attachment_rejected`,
 * `attachment_unsupported`, `attachment_source_error`. Without `expiresAt` such a
 * message expires 24 hours after it is due.
 *
 * ## Still 1.6.0: one-time codes through Meta (Issue #2254)
 *
 * No field and no reason is new, but two existing reasons now also answer a
 * `security` message through a tenant-owned Meta number: `TEMPLATE_NOT_APPROVED`
 * when its template has no usable name at Meta, also inside an open 24-hour
 * window (it used to go out as free text), and `TEXT_TOO_LONG` for a code over 15
 * characters. New failure code: `authentication_code_invalid`, for a code that is
 * empty or too long when it is sent.
 *
 * ## Port version 1.7.0: somebody without a number (Issue #2347)
 *
 * ADDITIVE: the recipient `{ kind: "user_id" }` and the refusal
 * `RECIPIENT_NOT_SUPPORTED`; `eraseRecipient` takes a `userId` in place of a
 * `phone`. The user id is the one an inbound handler receives as its sender. It
 * works only through a tenant-owned Meta number, only for a `transactional`
 * template, and only when the deployment switched it on
 * (`WHATSAPP_USER_ID_RECIPIENTS_ENABLED`). Free text needs the 24-hour window
 * that person opened. Name the sender they wrote to (`senderAccountId`). New
 * failure code: `recipient_not_supported`.
 *
 * Ban and erasure know the id or the number, never one through the other, and a
 * data-subject request finds no message to an id. So a module that sends to an
 * id MUST also erase by that id (`eraseRecipient({ userId })`) when it erases the
 * person, and one that knows both calls for both.
 *
 * ## Port version 1.8.0: a file somebody sent (Issue #2359)
 *
 * ADDITIVE: `requestInboundMedia` and `getInboundMediaStatus`. A module that
 * declares a receiver (`whatsappMediaReceivers`) asks for one file with the
 * values of the webhook message, and gets it later from a job. Ask from your own
 * job or when a member of staff opens the message, not from an inbound handler,
 * which may write only its own tables. This port does not know that member of
 * staff: check that they may see the message before you ask. Off by default
 * (`WHATSAPP_MEDIA_FETCH_ENABLED`). `eraseRecipient` also cancels what the
 * person's files still wait for; a file already handed over is the module's: it
 * calls `eraseRecipient` first and erases its own files after it, in the same
 * transaction.
 *
 * - The sender is `senderAccountId`, else the prospective default of the
 *   message's business scope, else the deployment sender, and is SNAPSHOTTED on
 *   the queue row. It is never a token, a phone number id or a device id: the
 *   adapter and the credential are resolved from the tenant's own account
 *   record, never from the caller.
 * - A sender that is not usable gives `refused: SENDER_UNAVAILABLE`. There is
 *   NO fallback to the default, to the deployment sender, to another number or
 *   to another provider (ADR-0148 I5); an explicit reroute is a NEW enqueue.
 * - A caller that accepts a sender id from a USER must authorise that choice
 *   itself (the port performs no access check): tenant authority is enforced
 *   here, per-person assignment is not.
 */
export type WhatsappTenantTx = Bun.TransactionSQL;

export type WhatsappPurpose = "transactional" | "security" | "marketing";

export type WhatsappRecipient =
  | { kind: "profile"; profileId: string }
  | { kind: "address"; phone: string }
  /** Port 1.7.0. Meta's business-scoped user id (`US.1349…`), not a parent id. */
  | { kind: "user_id"; userId: string };

/** Port 1.7.0. Exactly one of the two. */
export type WhatsappRecipientIdentifier =
  { phone: string; userId?: undefined } | { userId: string; phone?: undefined };

export type EnqueueWhatsappInput = {
  tenantId: string;
  templateKey: string;
  variables: Record<string, string>;
  recipient: WhatsappRecipient;
  /** Required. Unique per `(tenantId, idempotencyKey)`; a replay returns `duplicate`. */
  idempotencyKey: string;
  correlationId?: string;
  /** Scheduled send (a reminder). Defaults to "as soon as the dispatcher runs". */
  notBefore?: Date;
  /** Mandatory when the template's purpose is `security`; a message past it is expired, not sent late. */
  expiresAt?: Date;
  /** The acting tenant user, when there is one, for the row's `created_by`. */
  createdBy?: string;
  /**
   * Port 1.1.0. The tenant-owned `channel_accounts` row that should send this
   * message. Omitted: the default sender of `businessScope`, else the
   * deployment sender. Pinned on the row at enqueue. A foreign, unknown,
   * revoked, disabled, disconnected or unapproved account is
   * `refused: SENDER_UNAVAILABLE`.
   */
  senderAccountId?: string;
  /**
   * Port 1.1.0. Thread affinity: this message continues the thread of an
   * earlier message of the SAME tenant and recipient, and so keeps that
   * message's sender (the provider's customer-service window is per sender and
   * recipient). A `senderAccountId` that names a different sender is
   * `refused: SENDER_AFFINITY_CONFLICT`; an unknown or foreign target, or one
   * addressed to someone else, is `refused: REPLY_TARGET_UNKNOWN`.
   */
  inReplyToMessageId?: string;
  /**
   * Port 1.1.0. The business scope (a brand or unit) this message belongs to,
   * the key of the default-sender policy. A scoped sender account may only
   * send for its own scope; a tenant-wide account may send for any.
   */
  businessScope?: { type: string; id: string };
  /** Port 1.6.0. Required by, and only allowed for, a template with `attachment: "required"`. */
  attachment?: WhatsappAttachmentInput;
};

export type EnqueueWhatsappRefusalReason =
  | "CONSENT_REQUIRED"
  | "TEMPLATE_UNKNOWN"
  | "DISABLED"
  | "RATE_LIMITED"
  | "RECIPIENT_INVALID"
  | "RECIPIENT_UNRESOLVED"
  | "EXPIRY_REQUIRED"
  /** The deployment has no usable recipient-hash key ring; nothing is queued (fail closed). */
  | "MISCONFIGURED"
  /** Port 1.1.0. The chosen sender may not send (foreign, unknown, revoked, disabled, disconnected, unapproved, no adapter). Never falls to another sender. */
  | "SENDER_UNAVAILABLE"
  /** Port 1.1.0. `senderAccountId` names a different sender than the thread's. A reroute is a separate, authorised request. */
  | "SENDER_AFFINITY_CONFLICT"
  /** Port 1.1.0. `inReplyToMessageId` is unknown, foreign, or addressed to another recipient. */
  | "REPLY_TARGET_UNKNOWN"
  /**
   * Issue #1231 M4. A marketing message whose recipient HAS a granted opt-in,
   * but not for this message's business scope (brand): the opt-in lists other
   * brands, or it is unscoped while the message names a brand, or it names
   * brands while the message names none. Nothing is queued; record a consent
   * for that brand first. Never downgraded to another purpose.
   */
  | "CONSENT_SCOPE_REQUIRED"
  /**
   * Issue #1231 M4. A MARKETING message names a `businessScope` that is not a
   * real scope of the tenant (unknown type, unknown, foreign, deleted or
   * inactive id; only `office` resolves today). Nothing is queued.
   */
  | "BUSINESS_SCOPE_UNRESOLVED"
  /**
   * Port 1.3.0 (Issue #1143). The message goes through a tenant-owned Meta
   * Cloud API number, and its template has no APPROVED (or REINSTATED)
   * approval of the category the purpose requires on THAT number's WABA; or
   * it is marketing or a one-time code without a provider template. Nothing is
   * queued, never sent as free text, never through another number.
   */
  | "TEMPLATE_NOT_APPROVED"
  /**
   * Port 1.3.0 (Issue #1143). A free-text (no provider template) message
   * through a tenant-owned Meta number while the recipient's 24-hour
   * customer-service window with THAT number is closed. Nothing is queued.
   */
  | "OUTSIDE_SERVICE_WINDOW"
  /**
   * Port 1.4.0 (Issue #2324). A variable or the whole text is over its limit,
   * or a one-time code has more than the 15 characters a tenant-owned Meta
   * number can carry. Nothing is queued and nothing is cut.
   */
  | "TEXT_TOO_LONG"
  /**
   * Port 1.6.0 (Issue #2342). The template wants a file and there is none, or
   * the other way around; or the file's type, size, name, hash or reference has
   * no accepted form; or it was not scanned; or no module declares its source.
   */
  | "ATTACHMENT_INVALID"
  /**
   * Port 1.6.0 (Issue #2342). The sender is not a tenant-owned Meta number, or
   * the deployment has not switched files on.
   */
  | "ATTACHMENT_NOT_SUPPORTED"
  /**
   * Port 1.7.0 (Issue #2347). The recipient is a business-scoped user id, and
   * the sender is not a tenant-owned Meta number or the message is a one-time
   * code. Nothing is queued and no other sender is tried.
   */
  | "RECIPIENT_NOT_SUPPORTED";

export type EnqueueWhatsappResult =
  | { status: "queued"; messageId: string }
  | { status: "duplicate"; messageId: string }
  | { status: "suppressed"; reason: "hard_failure" | "opt_out" }
  | { status: "refused"; reason: EnqueueWhatsappRefusalReason };

export type WhatsappMessageStatus =
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "retry_wait"
  | "cancelled"
  | "expired";

/** What a caller may read back: ids, state and the MASKED recipient. Never the number, body or variables. */
export type WhatsappStatus = {
  messageId: string;
  templateKey: string;
  purpose: WhatsappPurpose;
  status: WhatsappMessageStatus;
  recipientMasked: string;
  failureCode: string | null;
  sentAt: string | null;
  createdAt: string;
};

export interface WhatsappDeliveryPort {
  /** One INSERT in the CALLER's transaction. No network I/O. */
  enqueue(
    tx: WhatsappTenantTx,
    input: EnqueueWhatsappInput
  ): Promise<EnqueueWhatsappResult>;
  /** Reads the outbox row back by correlation id. */
  getStatusByCorrelation(
    tx: WhatsappTenantTx,
    tenantId: string,
    correlationId: string
  ): Promise<WhatsappStatus[]>;
  /** Cancels still-queued messages (booking cancelled before the reminder). A no-op (0) once sent. */
  cancelByCorrelation(
    tx: WhatsappTenantTx,
    tenantId: string,
    correlationId: string
  ): Promise<number>;
  /**
   * Port 1.5.0. Irreversible. Runs as the application role only (a worker's
   * transaction is refused by the database), makes no access check, and writes
   * its own audit row with counts. It reaches every message to the number,
   * whichever profile it was sent for: ask first when a number is shared.
   * Port 1.7.0: or to one user id.
   */
  eraseRecipient(
    tx: WhatsappTenantTx,
    input: EraseWhatsappRecipientInput
  ): Promise<EraseWhatsappRecipientResult>;
  /** Port 1.8.0. One INSERT in the CALLER's transaction. No network I/O, no access check. */
  requestInboundMedia(
    tx: WhatsappTenantTx,
    input: RequestWhatsappInboundMediaInput
  ): Promise<RequestWhatsappInboundMediaResult>;
  /** Port 1.8.0. `null` when unknown, and again some days after the end. */
  getInboundMediaStatus(
    tx: WhatsappTenantTx,
    tenantId: string,
    requestId: string
  ): Promise<WhatsappInboundMediaStatus | null>;
}

/** Port 1.8.0. No other key is accepted. */
export type RequestWhatsappInboundMediaInput = {
  tenantId: string;
  /** The key of a declared receiver. */
  receiver: string;
  /**
   * Your own id of the file, 1..200 of `A-Z a-z 0-9 . _ : -`; it comes back with
   * the file. One request per receiver and reference: after a failure, ask again
   * under a new one.
   */
  reference: string;
  /** `accountId` of the inbound message, exactly as received. */
  accountId: string;
  /** Meta's id of the file: digits. */
  mediaId: string;
  /** Meta's `sha256` of the file, in base64 or as 64 lower-case hex characters. */
  sha256: string;
  /**
   * `sender` of the inbound message, exactly as received. Kept as a keyed hash,
   * for an erasure. Nothing ties the file to it: with another sender an erasure
   * misses this request, or cancels somebody else's.
   */
  sender: WhatsappInboundSender;
  /** `at` of the inbound message. Meta keeps a file for seven days. */
  sentAt: Date;
  /** 1..16 MB; 16 MB when omitted. */
  maxBytes?: number;
};

export type RequestWhatsappInboundMediaResult =
  | { status: "requested"; requestId: string }
  /** Asked for before; `getInboundMediaStatus` says how it went. */
  | { status: "duplicate"; requestId: string }
  | {
      status: "refused";
      reason:
        /** For this deployment, or `whatsapp_delivery` for this tenant. */
        | "DISABLED"
        /** The recipient-hash key ring is missing: an erasure would not find the request. */
        | "MISCONFIGURED"
        | "RECEIVER_UNKNOWN"
        | "INPUT_INVALID"
        /** Not a live Meta number of this tenant. */
        | "ACCOUNT_NOT_SUPPORTED"
        /** Older than seven days. */
        | "EXPIRED"
        /** 1,000 files of this tenant wait already. */
        | "RATE_LIMITED";
    };

export type WhatsappInboundMediaStatus =
  | { status: "waiting" | "delivered"; reason: null }
  | { status: "failed"; reason: WhatsappMediaFailureReason }
  /**
   * The receiver is gone, the tenant switched its module or `whatsapp_delivery`
   * off, or the sender was erased. The receiver is not called: only this answer
   * tells.
   */
  | {
      status: "cancelled";
      reason: "receiver_unavailable" | "sender_erased";
    };

export type EraseWhatsappRecipientInput = WhatsappRecipientIdentifier & {
  tenantId: string;
  /** The composition root's adapter; a hold on the WhatsApp queue wins over the erasure. */
  legalHoldGuard: LegalHoldGuardPort;
  /** Who asked for it, for the audit row. */
  actorTenantUserId?: string;
  correlationId?: string;
};

export type EraseWhatsappRecipientResult =
  | {
      outcome: "erased";
      messages: number;
      /** Of those, the ones that will not be sent any more. */
      cancelled: number;
      /** Of those, the ones that were being sent: the person may still get them. */
      outcomeUnknown: number;
      attempts: number;
      consents: number;
      suppressions: number;
      serviceWindows: number;
      /** Port 1.8.0. Requests for files the person sent. */
      mediaRequests: number;
    }
  /** Nothing was written. */
  | { outcome: "invalid_phone" }
  /** Port 1.7.0. Also when a number came with it. */
  | { outcome: "invalid_user_id" }
  | { outcome: "misconfigured" }
  /** A legal hold covers the WhatsApp queue or one of its registers. Repeat after its release. */
  | { outcome: "held" };

/**
 * A file somebody sent over WhatsApp, handed to a module of the app (Issue
 * #2359, ADR-0133 and ADR-0150 addenda of 27 December 2026).
 *
 * Pure types, in `_shared`, like every descriptor-declared extension point
 * (ADR-0164). `whatsapp_delivery` keeps no file. A module that wants one
 * declares a receiver in its OWN `module.ts`
 * (`ModuleDescriptor.whatsappMediaReceivers`) and asks for each file with
 * `WhatsappDeliveryPort.requestInboundMedia`. Nothing is fetched by itself, and
 * the platform declares no receiver.
 */

/** Found in the first bytes of the file, never Meta's or the sender's claim. */
export type WhatsappMediaMimeType =
  | "application/pdf"
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "audio/aac"
  | "audio/amr"
  | "audio/mpeg"
  | "audio/mp4"
  | "audio/ogg"
  | "video/3gpp"
  /** Also a sound file that names itself only as MP4. */
  | "video/mp4";

/** Why there is no file. None of them is tried again. */
export type WhatsappMediaFailureReason =
  /** Meta keeps a file for seven days. */
  | "expired"
  | "too_large"
  /** The number was disconnected, or its access was withdrawn. */
  | "account_unavailable"
  | "type_not_supported"
  /** Not the file the webhook announced. */
  | "hash_mismatch"
  /** Meta named an address that is not its own file host. */
  | "refused"
  /** Every attempt failed. */
  | "not_fetched";

export type WhatsappMediaResult =
  | {
      kind: "file";
      bytes: Uint8Array;
      mimeType: WhatsappMediaMimeType;
      /** 64 lower-case hex characters, computed from `bytes`. */
      sha256: string;
    }
  | { kind: "failed"; reason: WhatsappMediaFailureReason };

export type WhatsappMediaReceiveInput = {
  tenantId: string;
  requestId: string;
  /** What the module gave when it asked. */
  reference: string;
  result: WhatsappMediaResult;
  /** Fires when the time for this hand-over is over. */
  signal: AbortSignal;
  /**
   * Runs `fn` in one short transaction of this tenant, as `awcms_worker`: no
   * storage call inside. An erasure of the sender waits for it. When the person
   * was erased, or another run took the file over, it throws an error named
   * `WhatsappMediaWithdrawnError` instead of calling `fn`.
   */
  runInTenant<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T>;
};

export type ModuleWhatsappMediaReceiver = {
  /** `<moduleKey>.<name>`, lower-case snake case. */
  key: string;
  description: string;
  /**
   * Called by the job that fetches the file, outside any transaction, once a
   * request has ended with a file or without one. Only for a tenant that has
   * switched off neither the module nor `whatsapp_delivery`. A cancelled request
   * is not reported here: only `getInboundMediaStatus` tells.
   *
   * - Record the file in `runInTenant`, after the bytes are stored. When that
   *   throws `WhatsappMediaWithdrawnError`, remove the bytes and stop: the person
   *   was erased while you stored them, or another run has the file. When it
   *   fails for ANY other reason, remove them too, then throw. Bytes
   *   without a record are left behind when a run stops in between. This module
   *   does not know where you store them, so your own cleanup job must remove
   *   them: keep the bytes under the request id, and delete those older than a
   *   day that have no record.
   * - The request ends after this returns, so while it runs
   *   `getInboundMediaStatus` still says `waiting`. An ended one is never opened
   *   again.
   * - Store the bytes and leave. Do NOT open, unpack or convert them here: this
   *   job holds the key ring of every tenant's sender credentials, and the file
   *   comes from a stranger. Scan it in your own job before anybody opens it.
   * - It may be called AGAIN with the same `requestId`, when the job stopped
   *   just after it returned. Store under that id, so that twice is once.
   * - The second call may even say `failed` after you recorded the file: by then
   *   Meta may have deleted it. KEEP the file you recorded and ignore the
   *   failure. `getInboundMediaStatus` then says `failed`; your record counts.
   * - Throw when the file cannot be stored right now. It is fetched and handed
   *   over again later, a few times. Only the NAME of the error is logged.
   * - Stop when `signal` fires; what is returned after that is ignored.
   * - Do not write to the person from here: this job has no key for recipients.
   *   Publish a domain event in `runInTenant` and answer from its consumer.
   * - Erase the file yourself when the person is erased: this module forgets
   *   the link to the sender and cannot find it any more. Call `eraseRecipient`
   *   FIRST, then erase your files in the same transaction: it waits for a file
   *   that is being recorded, and only then do you see that record.
   *
   * An approved data-subject request does not keep that order. All erasers run
   * before the generic erasure, sorted by descriptor key, and yours may sort
   * before this module's (a module named `helpdesk` would). And this module
   * cancels a request only by a number known for the person and for nobody else,
   * never by a user id. What holds in every order:
   *
   * - Record the file with one UPDATE of your own row that `reference` names, in
   *   `runInTenant`, whose WHERE leaves an erased row out. ITS row count decides,
   *   never a read before it. No row: remove the bytes, as for a withdrawal.
   * - Your eraser takes the key of the stored file from the row it locks
   *   (`DELETE ... RETURNING`), never from an earlier read.
   * - When the two overlap, expect a deadlock: PostgreSQL ends one of them. If
   *   it is yours, `receive` may never be called again for this file, so the
   *   bytes must go now. If it is the erasure, it has to be started again.
   *
   * Do not call `eraseRecipient` for a number two people share: it erases
   * everything about the number.
   *
   * `runInTenant` is the agreed way to the database, not a sandbox. A module
   * that declares a receiver needs a security review, and the review checks
   * what an erasure finds in either order.
   */
  receive: (input: WhatsappMediaReceiveInput) => Promise<void>;
};

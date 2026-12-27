/**
 * One file with a WhatsApp reply (Issue #2342, ADR-0133 addendum).
 *
 * Pure types, in `_shared`, like every descriptor-declared extension point
 * (ADR-0164). `whatsapp_delivery` stores no file. The module that owns it
 * declares a source in its OWN `module.ts`
 * (`ModuleDescriptor.whatsappAttachmentSources`), and the dispatcher asks that
 * source for the file just before it is sent. The platform declares none.
 */

export type WhatsappAttachmentMimeType =
  "application/pdf" | "image/jpeg" | "image/png";

/** What a consumer passes to `enqueue`. Every field is required and no other key is accepted. */
export type WhatsappAttachmentInput = {
  /** The key of a declared source. */
  source: string;
  /** The file's id in that source: 1..200 of `A-Z a-z 0-9 . _ : -`. Never a URL, a path or a name. */
  reference: string;
  mimeType: WhatsappAttachmentMimeType;
  /** PDF up to 16 MB, pictures up to 5 MB. */
  sizeBytes: number;
  /** 64 lower-case hex characters. The file is not sent when it no longer matches. */
  sha256: string;
  /** What the person sees, 1..200 characters, with the extension of the type. */
  displayName: string;
  /** The caller's statement that a malware scan found nothing. There is no value for "not scanned". */
  scannedClean: true;
};

export type WhatsappAttachmentFetchInput = {
  tenantId: string;
  reference: string;
  /** The size given at enqueue. More than this is refused, so do not read on. */
  maxBytes: number;
  /** Fires when the time for this file is over. */
  signal: AbortSignal;
  /**
   * Runs `fn` in one short transaction of this tenant, as `awcms_worker`. Look
   * up the file in it and leave it: no storage call inside.
   */
  runInTenant<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T>;
};

export type ModuleWhatsappAttachmentSource = {
  /** `<moduleKey>.<name>`, lower-case snake case. */
  key: string;
  description: string;
  /**
   * Called by `bun run whatsapp:dispatch`, outside any transaction, only for a
   * tenant that has not switched the module off and only while the message may
   * still be sent.
   *
   * - Return the bytes, or `null` when the file is gone or may not be sent any
   *   more. `null` ends the message.
   * - Throw when it cannot be read right now. The message waits and is tried
   *   again, a few times. Only the NAME of the error is logged.
   * - Check yourself that `reference` belongs to `tenantId`.
   * - It runs in the job that holds the key ring of every tenant's sender
   *   credentials. `runInTenant` is the agreed way to the database, not a
   *   sandbox. A module that declares a source needs a security review.
   * - Stop when `signal` fires; the answer is ignored after that.
   */
  fetch: (input: WhatsappAttachmentFetchInput) => Promise<Uint8Array | null>;
};

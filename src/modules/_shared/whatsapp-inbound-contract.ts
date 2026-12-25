/**
 * Inbound WhatsApp content for a module of the app (Issue #2323, ADR-0150
 * addendum of 26 December 2026).
 *
 * Pure types, in `_shared`, like every descriptor-declared extension point
 * (ADR-0164). A module that wants what customers write declares a handler in
 * its OWN `module.ts` (`ModuleDescriptor.whatsappInboundHandlers`). The
 * platform declares none, and keeps no content itself.
 */

export type WhatsappInboundSender =
  /** `+` and the digits of the number the person wrote from. */
  | { kind: "phone"; e164: string }
  /** Meta's business-scoped id of somebody who hides the number. */
  | { kind: "user_id"; userId: string };

/**
 * One message. The first four fields are checked, and `null` when Meta's value
 * has no form known here. Without a `sender` or `at` no reply window was opened,
 * nor for a `system` notice. `raw` and `contacts` are whatever Meta sent, NOT
 * checked (`raw` may even be `null`): read them as untrusted input.
 */
export type WhatsappInboundMessage = {
  /** Meta's `wamid`. */
  providerMessageId: string | null;
  sender: WhatsappInboundSender | null;
  /** When it was written, never later than its arrival. */
  at: Date | null;
  /** Meta's type, for example `text`. `system` is a notice of WhatsApp itself, not something a person wrote. */
  type: string | null;
  raw: unknown;
  /** The `contacts` of the same change: profile names and WhatsApp ids. */
  contacts: readonly unknown[];
};

export type WhatsappInboundInput = {
  tenantId: string;
  /** The `channel_accounts` id of the number that was written to. */
  accountId: string;
  /** Meta's id of that number. */
  phoneNumberId: string;
  messages: readonly WhatsappInboundMessage[];
};

export type ModuleWhatsappInboundHandler = {
  /** `<moduleKey>.<name>`, lower-case snake case. It names the handler in the log. */
  key: string;
  description: string;
  /**
   * Called once for each NEW webhook with messages, after Meta's signature was
   * verified, inside the transaction that records the webhook. Only for a
   * tenant that has not switched the module off.
   *
   * ALL OR NOTHING: when this throws, hides a failed statement, or takes too
   * long, nothing of the webhook is kept and Meta sends it again, for up to
   * seven days. Until it succeeds, that tenant's delivery statuses and reply
   * windows in the same webhook wait too.
   *
   * What it must do:
   * - use only the given `tx`, and only its own tables;
   * - skip a message it has already stored (`ON CONFLICT DO NOTHING` on the
   *   tenant and `providerMessageId`): Meta may put one message in two webhooks;
   * - never fail because of ONE message: skip or store as unreadable what it
   *   cannot use (no id, another form, a NUL character PostgreSQL refuses).
   *   Meta repeats the same webhook, so it would fail for seven days and then
   *   be lost, with everything else in it;
   * - write all messages with ONE statement. A webhook may bring 1,000, and all
   *   handlers together have `WHATSAPP_INBOUND_BUDGET_MS`. That limit also stops
   *   a single slow statement; the total is checked only after each handler;
   * - await everything it starts, and call no provider and nothing else slow;
   * - keep the content out of logs, error messages, events and the audit trail;
   * - declare `subjectData` and `dataLifecycle` for the table it stores in.
   *
   * What it must not do: change a consent or a suppression, or queue a message.
   * Answer from a job that reads the module's own table.
   */
  handle(tx: Bun.SQL, input: WhatsappInboundInput): Promise<void>;
};

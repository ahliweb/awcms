/**
 * The list of executed erasures that `deploy/backup/export-erasures.sh` writes
 * (ADR-0202, Issue #2404), parsed with an allow-list: an unknown key, kind or
 * form refuses the whole list, so nothing is ever replayed from a guess.
 *
 * It also lists final revocations of access (ADR-0208, Issue #2437), so that the
 * same replay repeats them, and changes of a password or second factor (ADR-0209),
 * so that the old one does not work again. And it lists opt-outs and processing
 * restrictions (ADR-0210), so that nothing is sent or processed again. An entry
 * of a suppression list carries the keyed hash of the recipient.
 */
export const CREDENTIAL_CHANGE_KINDS = [
  "password_changed",
  "mfa_changed"
] as const;

export type CredentialChangeKind = (typeof CREDENTIAL_CHANGE_KINDS)[number];

export const isCredentialChangeKind = (
  kind: string
): kind is CredentialChangeKind =>
  (CREDENTIAL_CHANGE_KINDS as readonly string[]).includes(kind);

export const REVOCATION_KINDS = [
  "access_policy_revoked",
  "scope_assignment_revoked",
  "machine_credential_revoked",
  "delegated_grant_revoked"
] as const;

export type RevocationKind = (typeof REVOCATION_KINDS)[number];

/** An addition to the e-mail or WhatsApp suppression list, and how far it reaches. */
export const SUPPRESSION_KINDS = [
  "email_suppressed_all",
  "email_suppressed_except_security",
  "whatsapp_suppressed_all",
  "whatsapp_suppressed_except_security"
] as const;

export type SuppressionKind = (typeof SUPPRESSION_KINDS)[number];

export const isSuppressionKind = (kind: string): kind is SuppressionKind =>
  (SUPPRESSION_KINDS as readonly string[]).includes(kind);

/**
 * A Telegram opt-out, which names the contact, or an ended staff chat link,
 * which names the binding.
 */
export const TELEGRAM_STOP_KINDS = [
  "telegram_support_consent_withdrawn",
  "telegram_transactional_consent_withdrawn",
  "telegram_marketing_consent_withdrawn",
  "telegram_binding_ended"
] as const;

export type TelegramStopKind = (typeof TELEGRAM_STOP_KINDS)[number];

export const isTelegramStopKind = (kind: string): kind is TelegramStopKind =>
  (TELEGRAM_STOP_KINDS as readonly string[]).includes(kind);

/**
 * A push subscription that ended (the subscription), a stopped CRM follow-up
 * (the lead; a reply reaches the tasks of rules only) and a revoked Telegram bot
 * endpoint (the endpoint).
 */
export const DELIVERY_STOP_KINDS = [
  "push_subscription_removed",
  "crm_follow_up_stopped",
  "crm_follow_up_reply_stopped",
  "telegram_bot_endpoint_revoked"
] as const;

export type DeliveryStopKind = (typeof DELIVERY_STOP_KINDS)[number];

export const isDeliveryStopKind = (kind: string): kind is DeliveryStopKind =>
  (DELIVERY_STOP_KINDS as readonly string[]).includes(kind);

/** An opt-out or a restriction. Only the stop is listed, never its reversal. */
export const STOP_KINDS = [
  "newsletter_unsubscribed",
  "newsletter_suppressed",
  "newsletter_removed",
  "whatsapp_consent_withdrawn",
  "processing_restriction_requested",
  "processing_restriction_applied",
  ...SUPPRESSION_KINDS,
  ...TELEGRAM_STOP_KINDS,
  ...DELIVERY_STOP_KINDS
] as const;

export type StopKind = (typeof STOP_KINDS)[number];

export const isStopKind = (kind: string): kind is StopKind =>
  (STOP_KINDS as readonly string[]).includes(kind);

/** These happen more than once to one record: the time is part of the entry. */
export const isRepeatableKind = (kind: string): boolean =>
  isCredentialChangeKind(kind) || isStopKind(kind);

export const ERASURE_KINDS = [
  "subject_request",
  "crm_lead",
  "form_submission",
  "telegram_contact",
  "crm_lead_note",
  "whatsapp_recipient",
  ...REVOCATION_KINDS,
  ...CREDENTIAL_CHANGE_KINDS,
  ...STOP_KINDS
] as const;

export const isRevocationKind = (kind: string): kind is RevocationKind =>
  (REVOCATION_KINDS as readonly string[]).includes(kind);

export type ErasureKind = (typeof ERASURE_KINDS)[number];

export type ErasureEntry = {
  /** 1-based line of the list: the only way the output names an entry. */
  line: number;
  tenantId: string;
  kind: ErasureKind;
  id: string | null;
  scope: "full" | "account_class" | null;
  subjectTenantUserId: string | null;
  recipientHashes: string | null;
  /** As written, with microseconds. */
  executedAt: string;
};

export type ErasureList = {
  /** The database the list was read from. */
  sourceDatabase: string;
  generatedAt: Date;
  coversFrom: Date;
  entries: ErasureEntry[];
};

export class ErasureListError extends Error {}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const HASHES = /^[^,:]+:[0-9a-f]{64}(,[^,:]+:[0-9a-f]{64})*$/;
const KEYED_HASH = /^[^,:]+:[0-9a-f]{64}$/;
const HEADER_KEYS = [
  "format",
  "source_database",
  "generated_at",
  "covers_from"
];
const ENTRY_KEYS = [
  "tenant_id",
  "kind",
  "id",
  "scope",
  "subject_tenant_user_id",
  "recipient_hashes",
  "executed_at"
];
const TRAILER_KEYS = ["count", "manual_repeat"];

function object(
  line: string,
  number: number,
  keys: readonly string[]
): Record<string, unknown> {
  let value: unknown;

  try {
    value = JSON.parse(line);
  } catch {
    throw new ErasureListError(`line ${number} is not JSON`);
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ErasureListError(`line ${number} is not an object`);
  }

  const found = Object.keys(value);

  if (found.length !== keys.length || !keys.every((k) => found.includes(k))) {
    throw new ErasureListError(`line ${number} has unexpected fields`);
  }

  return value as Record<string, unknown>;
}

function instant(value: unknown, number: number): string {
  if (typeof value !== "string" || !INSTANT.test(value)) {
    throw new ErasureListError(`line ${number} has an unreadable time`);
  }

  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const uuid = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);

/** A suppression has exactly one keyed hash; only an erased number may have none. */
function hashesOk(kind: ErasureKind, value: unknown): boolean {
  if (isSuppressionKind(kind)) {
    return typeof value === "string" && KEYED_HASH.test(value);
  }
  if (value === null) return true;

  return (
    kind === "whatsapp_recipient" &&
    typeof value === "string" &&
    HASHES.test(value)
  );
}

function entry(line: string, number: number): ErasureEntry {
  const raw = object(line, number, ENTRY_KEYS);
  const kind = raw.kind as ErasureKind;
  const subject = kind === "subject_request";
  const byNumber = kind === "whatsapp_recipient";
  const valid =
    ERASURE_KINDS.includes(kind) &&
    uuid(raw.tenant_id) &&
    (byNumber ? raw.id === null : uuid(raw.id)) &&
    (subject
      ? raw.scope === "full" || raw.scope === "account_class"
      : raw.scope === null) &&
    (subject
      ? uuid(raw.subject_tenant_user_id)
      : raw.subject_tenant_user_id === null) &&
    hashesOk(kind, raw.recipient_hashes);

  if (!valid) throw new ErasureListError(`line ${number} is not an entry`);

  return {
    line: number,
    tenantId: raw.tenant_id as string,
    kind,
    id: raw.id as string | null,
    scope: raw.scope as ErasureEntry["scope"],
    subjectTenantUserId: raw.subject_tenant_user_id as string | null,
    recipientHashes: raw.recipient_hashes as string | null,
    executedAt: instant(raw.executed_at, number)
  };
}

export function parseErasureList(text: string): ErasureList {
  const lines = text.split("\n").filter((line) => line !== "");

  if (lines.length < 2) {
    throw new ErasureListError("the list has no header and trailer");
  }

  const header = object(lines[0]!, 1, HEADER_KEYS);

  if (header.format !== "awcms-erasures/1") {
    throw new ErasureListError("the list has an unknown format");
  }

  if (
    typeof header.source_database !== "string" ||
    header.source_database === ""
  ) {
    throw new ErasureListError("the list names no source database");
  }

  const trailer = object(lines.at(-1)!, lines.length, TRAILER_KEYS);
  const entries = lines
    .slice(1, -1)
    .map((line, index) => entry(line, index + 2));
  const manual = entries.filter(
    (e) => e.kind === "whatsapp_recipient" && e.recipientHashes === null
  ).length;

  if (trailer.count !== entries.length || trailer.manual_repeat !== manual) {
    throw new ErasureListError("the trailer does not match the entries");
  }

  return {
    sourceDatabase: header.source_database,
    generatedAt: new Date(instant(header.generated_at, 1)),
    coversFrom: new Date(instant(header.covers_from, 1)),
    entries
  };
}

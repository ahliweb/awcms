/**
 * `contact_link_evidence` (Issue #1500, owner decision K19.9; ADR-0148 section 6
 * and invariant I7): the pure part. The CLOSED method list, the closed revoke
 * reasons, the request validators and the keyset cursor.
 *
 * ## The method list is closed ON PURPOSE
 *
 * The list is also a CHECK constraint (`sql/464`, widened by `sql/1007`). Adding a value is an
 * amendment of ADR-0148 section 6, never a code change on its own:
 * `tests/contact-link-evidence-contract.test.ts` pins the exact list and the
 * SQL CHECK, so a further method fails the build until the ADR is amended.
 * Probabilistic, fuzzy, cross-platform or enrichment-based matching is not
 * admitted, and a username, a display name, a forward or a follow is never
 * evidence.
 *
 * Pure module: no database, no I/O.
 */
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import {
  isUuid,
  type FieldError,
  type Validated
} from "./crm-leads-validation";
import { parseRealInstant } from "../../_shared/calendar-date";
import type { ProfileEntityLinkMethod } from "../../_shared/ports/profile-entity-link-port";

/**
 * ADR-0148 section 6: the methods, and no others. The first two record an act of
 * the customer; the last two (Issue #2331) record an act of the signed-in person
 * in `recorded_by`, and prove nothing about who the contact is.
 */
export const CONTACT_LINK_METHODS = [
  "first_party_form",
  "reply_to_addressed_message",
  "lead_created_from_conversation",
  "staff_selected_existing_lead"
] as const;
export type ContactLinkMethod = (typeof CONTACT_LINK_METHODS)[number];

/** The methods that may justify a link to a canonical profile: the customer's own act only (ADR-0153 N2). */
export function isProfileLinkMethod(
  method: string
): method is ProfileEntityLinkMethod {
  return (
    method === "first_party_form" || method === "reply_to_addressed_message"
  );
}

/** Why a link was revoked. A closed code, never free text. */
export const CONTACT_LINK_REVOKE_REASONS = [
  "wrong_person",
  "customer_request",
  "no_longer_valid",
  "lead_anonymized"
] as const;
export type ContactLinkRevokeReason =
  (typeof CONTACT_LINK_REVOKE_REASONS)[number];

/** What a caller may state when revoking: `lead_anonymized` is written only by the erasure itself. */
export const CALLER_REVOKE_REASONS: readonly ContactLinkRevokeReason[] = [
  "wrong_person",
  "customer_request",
  "no_longer_valid"
];

const REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * Four minutes, one inside the database's five-minute CHECK
 * (`occurred_at <= recorded_at + interval '5 minutes'`): the validator answers
 * `400` for every instant the CHECK would refuse, even with a clock that runs
 * a little behind the database's, so the CHECK is never what a caller meets.
 */
const MAX_FUTURE_SKEW_MS = 4 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type RecordContactLinkInput = {
  leadId: string;
  channelAccountId: string;
  contactRef: string;
  method: ContactLinkMethod;
  provenanceRef: string;
  occurredAt: string;
};

const RECORD_KEYS = [
  "leadId",
  "channelAccountId",
  "contactRef",
  "method",
  "provenanceRef",
  "occurredAt"
];

/**
 * A method outside the closed list is refused here and again by the database.
 * Error text names the FIELD, never the value (an identifier must not be
 * echoed).
 */
export function validateRecordContactLink(
  raw: unknown,
  now: Date = new Date()
): Validated<RecordContactLinkInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Request body must be an object." }]
    };
  }

  const errors: FieldError[] = [];

  for (const key of Object.keys(raw)) {
    if (!RECORD_KEYS.includes(key)) {
      errors.push({ field: key, message: "Unknown field." });
    }
  }

  const uuidField = (name: "leadId" | "channelAccountId"): string => {
    const value = raw[name];

    if (!isUuid(value)) {
      errors.push({ field: name, message: `${name} must be a UUID.` });
      return "";
    }

    return value.toLowerCase();
  };
  const refField = (name: "contactRef" | "provenanceRef"): string => {
    const value = raw[name];

    if (typeof value !== "string" || !REF_PATTERN.test(value)) {
      errors.push({
        field: name,
        message: `${name} must be an opaque reference of 1-128 characters (letters, digits, . _ : -).`
      });
      return "";
    }

    return value;
  };

  const leadId = uuidField("leadId");
  const channelAccountId = uuidField("channelAccountId");
  const contactRef = refField("contactRef");
  const provenanceRef = refField("provenanceRef");
  const method = raw.method;

  if (
    typeof method !== "string" ||
    !CONTACT_LINK_METHODS.includes(method as ContactLinkMethod)
  ) {
    errors.push({
      field: "method",
      message: `method must be one of: ${CONTACT_LINK_METHODS.join(", ")}.`
    });
  }

  let occurredAt = "";

  if (typeof raw.occurredAt !== "string") {
    errors.push({ field: "occurredAt", message: "occurredAt is required." });
  } else {
    const parsed = parseRealInstant(raw.occurredAt);

    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS
    ) {
      errors.push({
        field: "occurredAt",
        message: "occurredAt must be a valid instant that is not in the future."
      });
    } else {
      occurredAt = parsed.toISOString();
    }
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          leadId,
          channelAccountId,
          contactRef,
          method: method as ContactLinkMethod,
          provenanceRef,
          occurredAt
        }
      };
}

export type RevokeContactLinkInput = { reason: ContactLinkRevokeReason };

export function validateRevokeContactLink(
  raw: unknown
): Validated<RevokeContactLinkInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Request body must be an object." }]
    };
  }

  const errors: FieldError[] = [];

  for (const key of Object.keys(raw)) {
    if (key !== "reason")
      errors.push({ field: key, message: "Unknown field." });
  }

  const reason = raw.reason;

  if (
    typeof reason !== "string" ||
    !CALLER_REVOKE_REASONS.includes(reason as ContactLinkRevokeReason)
  ) {
    errors.push({
      field: "reason",
      message: `reason must be one of: ${CALLER_REVOKE_REASONS.join(", ")}.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: { reason: reason as ContactLinkRevokeReason }
      };
}

/**
 * The keyset cursor over `(recorded_at, id)` is the SHARED one (Issue #158):
 * `createdAt` here carries `recorded_at` as full-precision microsecond TEXT,
 * never a JS `Date`, which would floor it to milliseconds and skip every row
 * sharing that millisecond past page one.
 */
export type ContactLinkCursor = KeysetCursor;

export const encodeContactLinkCursor = encodeKeysetCursor;

export function decodeContactLinkCursor(raw: string): ContactLinkCursor | null {
  return raw.length > 200 ? null : decodeKeysetCursor(raw);
}

export type ListContactLinksQuery = {
  leadId: string | null;
  status: "live" | "revoked" | "all";
  cursor: ContactLinkCursor | null;
  limit: number;
};

const LIST_KEYS = ["leadId", "status", "cursor", "limit"];

/** Out-of-range values are REJECTED, not clamped. */
export function validateListContactLinksQuery(
  params: URLSearchParams
): Validated<ListContactLinksQuery> {
  const errors: FieldError[] = [];

  for (const key of params.keys()) {
    if (!LIST_KEYS.includes(key)) {
      errors.push({ field: key, message: "Unknown query parameter." });
    }
  }

  const leadId = params.get("leadId");
  const status = params.get("status") ?? "live";
  const rawCursor = params.get("cursor");
  const rawLimit = params.get("limit");

  if (leadId !== null && !isUuid(leadId)) {
    errors.push({ field: "leadId", message: "leadId must be a UUID." });
  }

  if (!["live", "revoked", "all"].includes(status)) {
    errors.push({
      field: "status",
      message: "status must be one of: live, revoked, all."
    });
  }

  const cursor = rawCursor === null ? null : decodeContactLinkCursor(rawCursor);

  if (rawCursor !== null && !cursor) {
    errors.push({ field: "cursor", message: "cursor is invalid." });
  }

  const limit = rawLimit === null ? 25 : Number(rawLimit);

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    errors.push({ field: "limit", message: "limit must be 1-100." });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          leadId: leadId?.toLowerCase() ?? null,
          status: status as ListContactLinksQuery["status"],
          cursor,
          limit
        }
      };
}

/**
 * The only form of a contact reference that leaves the API (owner decision,
 * 1 December 2026): the whole value never does. A reference of more than eight
 * characters keeps its first four and last four around an ellipsis; a shorter
 * one is masked entirely, with a fixed mask that does not reveal its length.
 */
export function maskContactRef(ref: string | null): string | null {
  if (ref === null) return null;

  const chars = Array.from(ref);

  return chars.length > 8
    ? `${chars.slice(0, 4).join("")}…${chars.slice(-4).join("")}`
    : "****";
}

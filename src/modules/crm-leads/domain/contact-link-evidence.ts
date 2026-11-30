/**
 * `contact_link_evidence` (Issue #1500, owner decision K19.9; ADR-0148 section 6
 * and invariant I7): the pure part. The CLOSED method list, the closed revoke
 * reasons, the request validators and the keyset cursor.
 *
 * ## The method list is closed ON PURPOSE
 *
 * The list is also a CHECK constraint in `sql/464`. Adding a value is an
 * amendment of ADR-0148 section 6, never a code change on its own:
 * `tests/contact-link-evidence-contract.test.ts` pins the exact list and the
 * SQL CHECK, so a third method fails the build until the ADR is amended.
 * Probabilistic, fuzzy, cross-platform or enrichment-based matching is not
 * admitted, and a username, a display name, a forward or a follow is never
 * evidence.
 *
 * Pure module: no database, no I/O.
 */
import {
  isUuid,
  type FieldError,
  type Validated
} from "./crm-leads-validation";

/** ADR-0148 section 6: the deterministic methods, and no others. */
export const CONTACT_LINK_METHODS = [
  "first_party_form",
  "reply_to_addressed_message"
] as const;
export type ContactLinkMethod = (typeof CONTACT_LINK_METHODS)[number];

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
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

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
    const parsed = new Date(raw.occurredAt);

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

export type ContactLinkCursor = { recordedAt: string; id: string };

export function encodeContactLinkCursor(cursor: ContactLinkCursor): string {
  return Buffer.from(`${cursor.recordedAt}|${cursor.id}`, "utf8").toString(
    "base64url"
  );
}

export function decodeContactLinkCursor(raw: string): ContactLinkCursor | null {
  if (raw.length > 200) return null;

  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  const [recordedAt, id, extra] = decoded.split("|");

  if (extra !== undefined || !recordedAt || !isUuid(id)) return null;
  if (Number.isNaN(new Date(recordedAt).getTime())) return null;

  return { recordedAt, id: id.toLowerCase() };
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

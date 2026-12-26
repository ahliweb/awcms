/**
 * Validation of a reported END of a customer relationship (Issue #2338). Pure
 * module: no database, no I/O.
 *
 * The request is a closed shape and no error echoes a submitted value. `endedAt`
 * must be named: leaving it out is not the same as `null` (active again), and a
 * caller that forgot it must not clear an end by accident.
 */
import type { CrmLeadRelationshipEndRequest } from "../../_shared/ports/crm-lead-port";
import { CONSENT_REFERENCE_PATTERN } from "./consent-reference";
import { EARLIEST_BUSINESS_DATE } from "./crm-leads-constants";
import { MAX_FUTURE_SKEW_MS, isUuid } from "./crm-leads-validation";

const EARLIEST_INSTANT = new Date(`${EARLIEST_BUSINESS_DATE}T00:00:00Z`);

const REQUEST_KEYS: readonly string[] = [
  "conversionId",
  "endedAt",
  "changeRef",
  "occurredAt"
];

function isPastInstant(value: unknown, now: Date): value is Date {
  return (
    value instanceof Date &&
    !Number.isNaN(value.getTime()) &&
    value.getTime() >= EARLIEST_INSTANT.getTime() &&
    value.getTime() <= now.getTime() + MAX_FUTURE_SKEW_MS
  );
}

/** The request with a normalised id, or `null` when any part of it is malformed. */
export function parseRelationshipEndRequest(
  raw: unknown,
  now: Date = new Date()
): CrmLeadRelationshipEndRequest | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;

  if (Object.keys(record).some((key) => !REQUEST_KEYS.includes(key))) {
    return null;
  }

  const { conversionId, endedAt, changeRef, occurredAt } = record;

  if (
    !isUuid(conversionId) ||
    typeof changeRef !== "string" ||
    !CONSENT_REFERENCE_PATTERN.test(changeRef) ||
    !isPastInstant(occurredAt, now) ||
    !(endedAt === null || isPastInstant(endedAt, now))
  ) {
    return null;
  }

  return {
    conversionId: conversionId.toLowerCase(),
    endedAt,
    changeRef,
    occurredAt
  };
}

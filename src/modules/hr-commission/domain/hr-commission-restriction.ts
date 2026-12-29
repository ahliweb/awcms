/**
 * The words and the body of a commission step that waits for a person whose
 * processing is restricted (Issue #2462, ADR-0203). No I/O.
 */
import {
  RESTRICTION_LEGAL_GROUNDS,
  type RestrictionLegalGround
} from "../../_shared/ports/processing-restriction-port";
import type { Validated } from "./hr-commission-validation";

export const RESTRICTION_STEPS = ["post", "approve", "release", "pay"] as const;
export type RestrictionStep = (typeof RESTRICTION_STEPS)[number];

export const RESTRICTION_DECISIONS = ["proceed", "leave"] as const;
export type RestrictionDecision = (typeof RESTRICTION_DECISIONS)[number];

export const MIN_DECISION_REASON = 8;
export const MAX_DECISION_REASON = 2000;

const DECISION_FIELDS = ["decision", "legalGround", "reason"];

/** Counted in characters, as the database counts them. */
function isDecisionReason(text: string): boolean {
  const length = [...text].length;

  return (
    length >= MIN_DECISION_REASON &&
    length <= MAX_DECISION_REASON &&
    !text.includes("\u0000") &&
    text.isWellFormed()
  );
}

export function validateRestrictionDecision(raw: unknown): Validated<{
  decision: RestrictionDecision;
  legalGround: RestrictionLegalGround;
  reason: string;
}> {
  const errors: { field: string; message: string }[] = [];
  const isObject =
    typeof raw === "object" && raw !== null && !Array.isArray(raw);
  const body = (isObject ? raw : {}) as Record<string, unknown>;

  if (!isObject) {
    errors.push({
      field: "body",
      message: "Request body must be a JSON object."
    });
  }

  // Only the first one: a body can hold thousands of them.
  const unknown = Object.keys(body).find(
    (field) => !DECISION_FIELDS.includes(field)
  );

  if (unknown !== undefined) {
    errors.push({ field: unknown, message: "Unknown field." });
  }

  const decision = body.decision as RestrictionDecision;

  if (!RESTRICTION_DECISIONS.includes(decision)) {
    errors.push({
      field: "decision",
      message: `decision must be one of ${RESTRICTION_DECISIONS.join(", ")}.`
    });
  }

  const legalGround = body.legalGround as RestrictionLegalGround;

  if (!RESTRICTION_LEGAL_GROUNDS.includes(legalGround)) {
    errors.push({
      field: "legalGround",
      message: `legalGround must be one of ${RESTRICTION_LEGAL_GROUNDS.join(", ")}.`
    });
  }

  const reason = body.reason;

  if (typeof reason !== "string" || !isDecisionReason(reason.trim())) {
    errors.push({
      field: "reason",
      message: `reason must be a text of ${MIN_DECISION_REASON} to ${MAX_DECISION_REASON} characters.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: { decision, legalGround, reason: (reason as string).trim() }
      };
}

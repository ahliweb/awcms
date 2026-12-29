/**
 * The rules of a request to restrict the processing of one person's data
 * (Issue #2403, ADR-0203): what each step may contain, and the clock. No I/O.
 *
 * The steps themselves are enforced by the trigger of `sql/1233`.
 */
import { parseRealInstant } from "../../_shared/calendar-date";
import {
  RESTRICTION_LEGAL_GROUNDS,
  type RestrictionLegalGround
} from "../../_shared/ports/processing-restriction-port";
import { CONTINUABLE_PROCESSING } from "./processing-coverage";

export const RESTRICTION_STATUSES = [
  "requested",
  "applied",
  "refused",
  "closed",
  "lifted"
] as const;
export type RestrictionStatus = (typeof RESTRICTION_STATUSES)[number];

/** UU PDP Pasal 41(2), PP 33/2026 Pasal 99(2): the only grounds to refuse. */
export const REFUSAL_GROUNDS = RESTRICTION_LEGAL_GROUNDS;
export type RefusalGround = RestrictionLegalGround;

/**
 * Why one kind of processing goes on: a ground to refuse that part, or the
 * person did not ask to stop it (a request may be about a part only).
 */
export const CONTINUE_GROUNDS = [...REFUSAL_GROUNDS, "not_requested"] as const;
export type ContinueGround = (typeof CONTINUE_GROUNDS)[number];

export const CLOSE_CAUSES = ["withdrawn", "identity_not_verified"] as const;
export type CloseCause = (typeof CLOSE_CAUSES)[number];

export const LIFT_CAUSES = ["person_ended", "ground_ended"] as const;
export type LiftCause = (typeof LIFT_CAUSES)[number];

export const MIN_RESTRICTION_TEXT = 8;
export const MAX_RESTRICTION_TEXT = 2000;

/** 3 x 24 hours to decide after the receipt, and again to tell the person. */
export const RESTRICTION_CLOCK_HOURS = 72;

export type FieldError = { field: string; message: string };
export type Validated<T> =
  { valid: true; value: T } | { valid: false; errors: FieldError[] };

export type RecordRestrictionInput = {
  profileId: string;
  receivedAt: Date;
  note: string;
};

export type DecideRestrictionInput = {
  reason: string;
} & (
  | { decision: "apply"; continues: Record<string, ContinueGround> }
  | { decision: "refuse"; ground: RefusalGround }
  | { decision: "close"; cause: CloseCause }
);

export type LiftRestrictionInput = { cause: LiftCause; reason: string };
export type InformedInput = { informedAt: Date };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Reads the fields of one body and collects what is wrong with them. */
class BodyReader {
  readonly errors: FieldError[] = [];
  readonly #values: Record<string, unknown>;

  constructor(body: unknown, fields: readonly string[]) {
    const isObject =
      typeof body === "object" && body !== null && !Array.isArray(body);

    this.#values = isObject ? (body as Record<string, unknown>) : {};
    if (!isObject) this.fail("body", "Request body must be a JSON object.");

    // Only the first one: a body can hold thousands of them.
    const unknown = Object.keys(this.#values).find(
      (field) => !fields.includes(field)
    );

    if (unknown !== undefined) this.fail(unknown, "Unknown field.");
  }

  fail(field: string, message: string): void {
    this.errors.push({ field, message });
  }

  value(field: string): unknown {
    return Object.hasOwn(this.#values, field) ? this.#values[field] : undefined;
  }

  text(field: string): string {
    const value = this.value(field);
    const text = typeof value === "string" ? value.trim() : "";

    if (
      text.length < MIN_RESTRICTION_TEXT ||
      text.length > MAX_RESTRICTION_TEXT ||
      text.includes("\u0000")
    ) {
      this.fail(
        field,
        `${field} must be a text of ${MIN_RESTRICTION_TEXT} to ${MAX_RESTRICTION_TEXT} characters.`
      );
    }

    return text;
  }

  oneOf<T extends string>(field: string, allowed: readonly T[]): T {
    const value = this.value(field);

    if (!allowed.includes(value as T)) {
      this.fail(field, `${field} must be one of ${allowed.join(", ")}.`);
    }

    return value as T;
  }

  /** A field that does not belong to the chosen decision. */
  absent(field: string, decision: string): void {
    if (this.value(field) !== undefined) {
      this.fail(field, `${field} does not belong to "${decision}".`);
    }
  }

  pastInstant(field: string, now: Date): Date {
    const value = this.value(field);
    const instant =
      typeof value === "string" && INSTANT_PATTERN.test(value)
        ? parseRealInstant(value)
        : new Date(NaN);

    if (Number.isNaN(instant.getTime())) {
      this.fail(
        field,
        `${field} must be an ISO 8601 date and time with a zone.`
      );
    } else if (instant > now) {
      this.fail(field, `${field} must not be in the future.`);
    }

    return instant;
  }

  result<T>(value: T): Validated<T> {
    return this.errors.length > 0
      ? { valid: false, errors: this.errors }
      : { valid: true, value };
  }
}

export function validateRecordRestriction(
  body: unknown,
  now: Date
): Validated<RecordRestrictionInput> {
  const read = new BodyReader(body, ["profileId", "receivedAt", "note"]);
  const profileId = read.value("profileId");

  if (typeof profileId !== "string" || !UUID_PATTERN.test(profileId)) {
    read.fail("profileId", "profileId must be a UUID.");
  }

  return read.result({
    profileId: String(profileId).toLowerCase(),
    receivedAt: read.pastInstant("receivedAt", now),
    note: read.text("note")
  });
}

/** `[{ processing, ground }]` as `{ processing: ground }`. */
function readContinues(read: BodyReader): Record<string, ContinueGround> {
  const value = read.value("continues") ?? [];
  const continues: Record<string, ContinueGround> = {};

  if (!Array.isArray(value) || value.length > CONTINUABLE_PROCESSING.length) {
    read.fail(
      "continues",
      `continues must be a list of at most ${CONTINUABLE_PROCESSING.length} entries.`
    );
    return continues;
  }

  for (const entry of value) {
    const item = new BodyReader(entry, ["processing", "ground"]);
    const processing = item.oneOf("processing", CONTINUABLE_PROCESSING);
    const ground = item.oneOf("ground", CONTINUE_GROUNDS);

    if (Object.hasOwn(continues, processing)) {
      item.fail("processing", `${processing} is named twice.`);
    }
    if (item.errors.length > 0) {
      read.fail(
        "continues",
        item.errors.map((error) => error.message).join(" ")
      );
      return continues;
    }

    continues[processing] = ground;
  }

  // Everything goes on: that is a refusal, and has to be recorded as one.
  if (Object.keys(continues).length === CONTINUABLE_PROCESSING.length) {
    read.fail("continues", "continues must leave some processing restricted.");
  }

  return continues;
}

export function validateDecideRestriction(
  body: unknown
): Validated<DecideRestrictionInput> {
  const read = new BodyReader(body, [
    "decision",
    "reason",
    "continues",
    "ground",
    "cause"
  ]);
  const decision = read.oneOf("decision", ["apply", "refuse", "close"]);

  // Without a decision nothing can be said about the other fields.
  if (read.errors.length > 0) return { valid: false, errors: read.errors };

  const reason = read.text("reason");

  if (decision !== "apply") read.absent("continues", decision);
  if (decision !== "refuse") read.absent("ground", decision);
  if (decision !== "close") read.absent("cause", decision);

  if (decision === "refuse") {
    const ground = read.oneOf("ground", REFUSAL_GROUNDS);
    return read.result({ decision, reason, ground });
  }
  if (decision === "close") {
    const cause = read.oneOf("cause", CLOSE_CAUSES);
    return read.result({ decision, reason, cause });
  }

  const continues = readContinues(read);
  return read.result({ decision, reason, continues });
}

export function validateLiftRestriction(
  body: unknown
): Validated<LiftRestrictionInput> {
  const read = new BodyReader(body, ["cause", "reason"]);

  return read.result({
    cause: read.oneOf("cause", LIFT_CAUSES),
    reason: read.text("reason")
  });
}

export function validateInformed(
  body: unknown,
  now: Date
): Validated<InformedInput> {
  const read = new BodyReader(body, ["informedAt"]);

  return read.result({ informedAt: read.pastInstant("informedAt", now) });
}

export type RestrictionClock = {
  decideBy: Date;
  /** Null while there is nothing to tell, or for a request that was closed. */
  informBy: Date | null;
  /** A step is waiting and its time is over. */
  overdue: boolean;
  /** A step was, or is, too late. Stays true. */
  late: boolean;
};

const CLOCK_MS = RESTRICTION_CLOCK_HOURS * 60 * 60 * 1000;

/**
 * The two terms of 72 hours. The second one counts for an answer the person has
 * to hear: applied or refused. A closed request was withdrawn, or nobody could
 * be verified.
 */
export function restrictionClock(
  row: {
    status: RestrictionStatus;
    receivedAt: Date;
    decidedAt: Date | null;
    informedAt: Date | null;
  },
  now: Date
): RestrictionClock {
  const decideBy = new Date(row.receivedAt.getTime() + CLOCK_MS);
  const decidedLate = (row.decidedAt ?? now) > decideBy;
  const informBy =
    row.decidedAt && row.status !== "closed"
      ? new Date(row.decidedAt.getTime() + CLOCK_MS)
      : null;
  const informedLate = informBy !== null && (row.informedAt ?? now) > informBy;

  return {
    decideBy,
    informBy,
    overdue:
      (row.decidedAt === null && decidedLate) ||
      (row.informedAt === null && informedLate),
    late: decidedLate || informedLate
  };
}

/**
 * What a request to restrict processing may contain, and its clock (Issue #2403,
 * ADR-0203).
 */
import { describe, expect, test } from "bun:test";

import { CONTINUABLE_PROCESSING } from "../src/modules/data-lifecycle/domain/processing-coverage";
import {
  restrictionClock,
  validateDecideRestriction,
  validateInformed,
  validateLiftRestriction,
  validateRecordRestriction,
  type RestrictionStatus,
  type Validated
} from "../src/modules/data-lifecycle/domain/processing-restriction";

const NOW = new Date("2026-12-28T10:00:00.000Z");
const PROFILE = "a2403000-0000-4000-8000-00000000000a";
const REASON = "The person asked for it.";

function fieldsOf(result: Validated<unknown>): string[] {
  return result.valid ? [] : result.errors.map((error) => error.field);
}

describe("recording a request", () => {
  const body = {
    profileId: PROFILE,
    receivedAt: "2026-12-27T09:30:00+07:00",
    note: REASON
  };

  test("a complete request", () => {
    expect(validateRecordRestriction(body, NOW)).toEqual({
      valid: true,
      value: {
        profileId: PROFILE,
        receivedAt: new Date("2026-12-27T02:30:00.000Z"),
        note: REASON
      }
    });
  });

  test.each([
    ["profileId", "not-a-uuid"],
    ["profileId", 7],
    ["receivedAt", undefined],
    ["receivedAt", 1766800000],
    ["receivedAt", "2026-12-27"],
    ["receivedAt", "2026-12-27T09:30:00"],
    ["receivedAt", "2026-02-30T09:30:00Z"],
    ["receivedAt", "2026-12-28T10:00:01Z"],
    ["note", "short"],
    ["note", "x".repeat(2001)],
    ["note", "with a \u0000 inside"],
    ["note", ["The person asked for it."]],
    ["status", "applied"]
  ])("%s = %p is refused", (field, value) => {
    expect(
      fieldsOf(validateRecordRestriction({ ...body, [field]: value }, NOW))
    ).toEqual([field]);
  });

  test.each([[null], [[]], ["text"]])("a body of %p is refused", (value) => {
    expect(fieldsOf(validateRecordRestriction(value, NOW))).toContain("body");
  });
});

describe("deciding", () => {
  test("the three decisions", () => {
    expect(
      validateDecideRestriction({ decision: "apply", reason: REASON })
    ).toEqual({
      valid: true,
      value: { decision: "apply", reason: REASON, continues: {} }
    });
    expect(
      validateDecideRestriction({
        decision: "apply",
        reason: REASON,
        continues: [{ processing: "payroll_run", ground: "law_forbids" }]
      })
    ).toMatchObject({ value: { continues: { payroll_run: "law_forbids" } } });
    expect(
      validateDecideRestriction({
        decision: "refuse",
        reason: REASON,
        ground: "written_agreement"
      }).valid
    ).toBe(true);
    expect(
      validateDecideRestriction({
        decision: "close",
        reason: REASON,
        cause: "withdrawn"
      }).valid
    ).toBe(true);
  });

  const apply = { decision: "apply", reason: REASON };
  const goesOn = (processing: string, ground = "law_forbids") => ({
    processing,
    ground
  });

  test.each([
    ["decision", {}],
    ["decision", { decision: "lift", reason: REASON }],
    ["reason", { decision: "apply" }],
    ["ground", { ...apply, ground: "law_forbids" }],
    ["cause", { ...apply, cause: "withdrawn" }],
    ["ground", { decision: "refuse", reason: REASON }],
    ["ground", { decision: "refuse", reason: REASON, ground: "not_requested" }],
    ["cause", { decision: "close", reason: REASON, cause: "other" }],
    [
      "continues",
      { decision: "close", reason: REASON, cause: "withdrawn", continues: [] }
    ],
    ["continues", { ...apply, continues: { payroll_run: "law_forbids" } }],
    ["continues", { ...apply, continues: [goesOn("payroll_run", "because")] }],
    ["continues", { ...apply, continues: [goesOn("location_verdict_purge")] }],
    ["continues", { ...apply, continues: [goesOn("security")] }],
    ["continues", { ...apply, continues: [goesOn("__proto__")] }],
    [
      "continues",
      { ...apply, continues: [goesOn("messages"), goesOn("messages")] }
    ],
    [
      "continues",
      { ...apply, continues: [{ ...goesOn("messages"), note: "x" }] }
    ],
    [
      "continues",
      { ...apply, continues: CONTINUABLE_PROCESSING.map((p) => goesOn(p)) }
    ],
    ["status", { ...apply, status: "applied" }]
  ])("%s is refused in %j", (field, body) => {
    expect(fieldsOf(validateDecideRestriction(body))).toEqual([field]);
  });
});

describe("telling and lifting", () => {
  test("the person was told in the past", () => {
    expect(
      validateInformed({ informedAt: "2026-12-28T09:00:00Z" }, NOW).valid
    ).toBe(true);
    expect(
      fieldsOf(validateInformed({ informedAt: "2026-12-28T11:00:00Z" }, NOW))
    ).toEqual(["informedAt"]);
    expect(fieldsOf(validateInformed({}, NOW))).toEqual(["informedAt"]);
    expect(
      fieldsOf(
        validateInformed({ informedAt: "2026-12-28T09:00:00Z", by: "me" }, NOW)
      )
    ).toEqual(["by"]);
  });

  test("a lift says why", () => {
    expect(
      validateLiftRestriction({ cause: "person_ended", reason: REASON }).valid
    ).toBe(true);
    expect(
      fieldsOf(validateLiftRestriction({ cause: "expired", reason: REASON }))
    ).toEqual(["cause"]);
    expect(
      fieldsOf(validateLiftRestriction({ cause: "ground_ended" }))
    ).toEqual(["reason"]);
    expect(
      fieldsOf(
        validateLiftRestriction({
          cause: "ground_ended",
          reason: REASON,
          status: "lifted"
        })
      )
    ).toEqual(["status"]);
  });
});

describe("the clock", () => {
  const at = (hours: number) =>
    new Date(Date.parse("2026-12-20T00:00:00.000Z") + hours * 3_600_000);
  const clock = (
    status: RestrictionStatus,
    decided: number | null,
    informed: number | null,
    now: number
  ) => {
    const { overdue, late } = restrictionClock(
      {
        status,
        receivedAt: at(0),
        decidedAt: decided === null ? null : at(decided),
        informedAt: informed === null ? null : at(informed)
      },
      at(now)
    );

    return { overdue, late };
  };

  test("72 hours to decide", () => {
    expect(clock("requested", null, null, 71)).toEqual({
      overdue: false,
      late: false
    });
    expect(clock("requested", null, null, 72)).toEqual({
      overdue: false,
      late: false
    });
    expect(clock("requested", null, null, 73)).toEqual({
      overdue: true,
      late: true
    });
  });

  test("a decision that came too late stays late, and is no longer overdue", () => {
    expect(clock("applied", 73, 74, 500)).toEqual({
      overdue: false,
      late: true
    });
  });

  test("72 hours to tell the person, from the decision", () => {
    expect(clock("applied", 10, null, 82)).toEqual({
      overdue: false,
      late: false
    });
    expect(clock("refused", 10, null, 83)).toEqual({
      overdue: true,
      late: true
    });
    expect(clock("lifted", 10, null, 83).overdue).toBe(true);
    expect(clock("applied", 10, 83, 500)).toEqual({
      overdue: false,
      late: true
    });
  });

  test("nobody has to be told that a request was closed", () => {
    expect(clock("closed", 10, null, 500)).toEqual({
      overdue: false,
      late: false
    });
  });
});

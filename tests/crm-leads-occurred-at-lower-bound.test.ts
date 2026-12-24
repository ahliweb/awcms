/**
 * `occurredAt` lower bound on every validator that reads one.
 *
 * `Reader.instant` documents that without `options.earliest` an instant of
 * year 0 or a negative year parses fine in JavaScript and PostgreSQL then
 * refuses it as out of range — a 500 on a caller-supplied value. Only
 * `validateRecordMilestone` passed the bound; the other readers did not, so
 * `0000-01-01T00:00:00Z` reached the database through create, machine intake,
 * touch, move, conversion and reverse-conversion.
 *
 * These tests pin the bound on all of them. `readSource` is shared by
 * `validateCreateLead`, `validateMachineIntake` and `validateAddTouch`, so the
 * machine-credential intake path (Issue #1685) is covered here too.
 */
import { describe, expect, test } from "bun:test";

import { EARLIEST_BUSINESS_DATE } from "../src/modules/crm-leads/domain/crm-leads-constants";
import {
  validateAddTouch,
  validateConversion,
  validateCreateLead,
  validateMachineIntake,
  validateMoveLead,
  validateRecordMilestone,
  validateReverseConversion
} from "../src/modules/crm-leads/domain/crm-leads-validation";

const YEAR_ZERO = "0000-01-01T00:00:00Z";
const NEGATIVE_YEAR = "-000001-01-01T00:00:00Z";
const SANE = "2026-01-01T00:00:00Z";
const UUID = "123e4567-e89b-12d3-a456-426614174000";

/** The message `Reader.instant` builds from `EARLIEST_BUSINESS_DATE`. */
const REFUSAL = `occurredAt cannot be before ${EARLIEST_BUSINESS_DATE}.`;

/** The year 0 no longer gets as far as the bound: `parseRealInstant` (#2293). */
const NOT_A_TIME = "occurredAt must be an ISO-8601 instant with a zone.";

function occurredAtErrors(outcome: {
  valid: boolean;
  errors?: { field: string; message: string }[];
}): string[] {
  if (outcome.valid) return [];

  // A nested reader namespaces the field, so `readSource` reports
  // `source.occurredAt` while the top-level readers report `occurredAt`.
  return (outcome.errors ?? [])
    .filter(
      (entry) =>
        entry.field === "occurredAt" || entry.field.endsWith(".occurredAt")
    )
    .map((entry) => entry.message);
}

/** Each case is a payload builder taking the `occurredAt` value to embed. */
const CASES: {
  name: string;
  run: (occurredAt: string) => { valid: boolean; errors?: never[] };
}[] = [
  {
    name: "validateCreateLead (source.occurredAt)",
    run: (occurredAt) =>
      validateCreateLead({
        pipelineId: UUID,
        source: { kind: "form", externalEventId: "evt-1", occurredAt }
      }) as never
  },
  {
    name: "validateMachineIntake (source.occurredAt, Issue #1685)",
    run: (occurredAt) =>
      validateMachineIntake({
        pipelineId: UUID,
        source: { externalEventId: "evt-1", occurredAt }
      }) as never
  },
  {
    name: "validateAddTouch (source.occurredAt)",
    run: (occurredAt) =>
      validateAddTouch({
        source: { kind: "form", externalEventId: "evt-1", occurredAt }
      }) as never
  },
  {
    name: "validateMoveLead",
    run: (occurredAt) =>
      validateMoveLead({
        expectedVersion: 1,
        toStageKey: "won",
        occurredAt
      }) as never
  },
  {
    name: "validateConversion",
    run: (occurredAt) =>
      validateConversion({
        mode: "authority_confirmed",
        expectedVersion: 1,
        evidenceRef: "ref-1",
        occurredAt
      }) as never
  },
  {
    name: "validateReverseConversion",
    run: (occurredAt) =>
      validateReverseConversion({
        evidenceRef: "ref-1",
        reason: "mistaken",
        occurredAt
      }) as never
  },
  {
    name: "validateRecordMilestone (already bounded, guards the regression)",
    run: (occurredAt) =>
      validateRecordMilestone({
        milestoneTypeId: UUID,
        occurredAt,
        evidenceRef: "ref-1"
      }) as never
  }
];

describe("occurredAt is bounded below by EARLIEST_BUSINESS_DATE", () => {
  for (const { name, run } of CASES) {
    test(`${name} refuses year 0`, () => {
      expect(occurredAtErrors(run(YEAR_ZERO))).toEqual([NOT_A_TIME]);
    });

    test(`${name} refuses a negative year`, () => {
      expect(occurredAtErrors(run(NEGATIVE_YEAR))).toEqual([REFUSAL]);
    });

    test(`${name} still accepts a sane instant`, () => {
      expect(occurredAtErrors(run(SANE))).toEqual([]);
    });
  }
});

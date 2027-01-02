/**
 * The request bodies of the sync node administration (ADR-0200 slice 3): what
 * is accepted, and that everything else, unknown fields included, is refused.
 */
import { describe, expect, test } from "bun:test";

import { validateUpdateSyncNodeInput } from "../src/modules/sync-storage/domain/node-management";
import {
  validateCreateSyncNodeInput,
  validateIssueSyncNodeKeyInput,
  validateReasonInput
} from "../src/modules/sync-storage/domain/node-keys";

describe("sync node administration input", () => {
  test("a node code is printable ASCII without a space at either end", () => {
    for (const nodeCode of ["a", "store 1", "POS_01.b:c", "x".repeat(128)]) {
      expect(
        validateCreateSyncNodeInput({ nodeCode, nodeName: "n" }).valid
      ).toBe(true);
    }

    for (const nodeCode of [
      "",
      " a",
      "a ",
      "a\nb",
      "caf\u00e9",
      "x".repeat(129),
      7
    ]) {
      expect(
        validateCreateSyncNodeInput({ nodeCode, nodeName: "n" }).valid
      ).toBe(false);
      expect(validateUpdateSyncNodeInput({ nodeCode }).valid).toBe(false);
    }
  });

  test("the overlap is 0 to 30 days, 7 by default", () => {
    expect(validateIssueSyncNodeKeyInput({})).toEqual({
      valid: true,
      value: { overlapDays: 7 }
    });

    for (const overlapDays of [-1, 31, 1.5, "7", null]) {
      expect(validateIssueSyncNodeKeyInput({ overlapDays }).valid).toBe(false);
    }
  });

  test("unknown fields and non-objects are refused", () => {
    expect(validateIssueSyncNodeKeyInput({ key: "x" }).valid).toBe(false);
    expect(validateReasonInput({ reason: "r", by: "x" }).valid).toBe(false);
    expect(validateReasonInput([]).valid).toBe(false);
    expect(
      validateCreateSyncNodeInput({
        nodeCode: "a",
        nodeName: "n",
        authScheme: "shared"
      }).valid
    ).toBe(false);
  });

  test("a reason is 1 to 500 characters", () => {
    expect(validateReasonInput({ reason: "  " }).valid).toBe(false);
    expect(validateReasonInput({ reason: "x".repeat(501) }).valid).toBe(false);
    expect(validateReasonInput({ reason: " lost " })).toEqual({
      valid: true,
      value: { reason: "lost" }
    });
  });
});

/**
 * The lawful basis of a form source that shows a notice (Issue #2379, owner
 * decision of 27 December 2026): it is stated, never guessed.
 */
import { describe, expect, test } from "bun:test";

import {
  checkNoticeBasis,
  validateCreateSource,
  validateUpdateSource
} from "../src/modules/website-engagement/domain/source-validation";

const none = { noticeLawfulBasis: null, noticeLawfulBasisReference: null };
const interest = {
  noticeLawfulBasis: "legitimate_interest" as const,
  noticeLawfulBasisReference: "LIA-2026-04"
};
const create = (extra: Record<string, unknown>) =>
  validateCreateSource({
    code: "main",
    name: "Main",
    consentCopyVersion: "v1",
    ...extra
  });

describe("which basis a source ends up with", () => {
  test("a notice without a basis is refused, and nothing is filled in", () => {
    expect(checkNoticeBasis("notice", none, {})).toEqual({
      ok: false,
      code: "NOTICE_LAWFUL_BASIS_REQUIRED",
      field: "noticeLawfulBasis"
    });
  });

  test("each basis is accepted, a legitimate interest only with its reference", () => {
    for (const noticeLawfulBasis of [
      "pre_contract_request",
      "public_task"
    ] as const) {
      expect(checkNoticeBasis("notice", none, { noticeLawfulBasis })).toEqual({
        ok: true,
        value: { noticeLawfulBasis, noticeLawfulBasisReference: null }
      });
      // A reference belongs to the analysis of a legitimate interest.
      expect(
        checkNoticeBasis("notice", none, {
          noticeLawfulBasis,
          noticeLawfulBasisReference: "LIA-1"
        })
      ).toMatchObject({
        ok: false,
        code: "NOTICE_LAWFUL_BASIS_NOT_APPLICABLE",
        field: "noticeLawfulBasisReference"
      });
    }

    expect(
      checkNoticeBasis("notice", none, {
        noticeLawfulBasis: "legitimate_interest"
      })
    ).toEqual({
      ok: false,
      code: "NOTICE_LAWFUL_BASIS_REFERENCE_REQUIRED",
      field: "noticeLawfulBasisReference"
    });
    expect(checkNoticeBasis("notice", none, interest)).toEqual({
      ok: true,
      value: interest
    });
  });

  test("a change keeps what it does not name, and a reference never moves to another basis", () => {
    expect(checkNoticeBasis("notice", interest, {})).toEqual({
      ok: true,
      value: interest
    });
    expect(
      checkNoticeBasis("notice", interest, {
        noticeLawfulBasisReference: "LIA-2026-05"
      })
    ).toEqual({
      ok: true,
      value: { ...interest, noticeLawfulBasisReference: "LIA-2026-05" }
    });
    expect(
      checkNoticeBasis("notice", interest, { noticeLawfulBasis: "public_task" })
    ).toEqual({
      ok: true,
      value: {
        noticeLawfulBasis: "public_task",
        noticeLawfulBasisReference: null
      }
    });
  });

  test("a source that asks for consent has no notice basis: it is dropped, and naming one is refused", () => {
    expect(checkNoticeBasis("consent", interest, {})).toEqual({
      ok: true,
      value: none
    });

    for (const [patch, field] of [
      [{ noticeLawfulBasis: "public_task" }, "noticeLawfulBasis"],
      [{ noticeLawfulBasisReference: "LIA-1" }, "noticeLawfulBasisReference"]
    ] as const) {
      expect(checkNoticeBasis("consent", none, patch)).toEqual({
        ok: false,
        code: "NOTICE_LAWFUL_BASIS_NOT_APPLICABLE",
        field
      });
    }
  });
});

describe("what the API accepts for the two fields", () => {
  test("an unknown basis is refused on create and on change, without an echo of the value", () => {
    for (const value of [
      "consent",
      "contract",
      "Public_Task",
      " public_task",
      "",
      null,
      1,
      true,
      ["public_task"],
      { basis: "public_task" }
    ]) {
      for (const result of [
        create({ consentMode: "notice", noticeLawfulBasis: value }),
        validateUpdateSource({ noticeLawfulBasis: value })
      ]) {
        expect(result).toEqual({
          valid: false,
          errors: [
            {
              field: "noticeLawfulBasis",
              message: "noticeLawfulBasis is not recognised."
            }
          ]
        });
      }
    }
  });

  test("a reference is one short line of visible text", () => {
    for (const value of [
      "",
      "   ",
      "x".repeat(201),
      "line\nbreak",
      "tab\there",
      "zero\u200bwidth",
      "over\u202eride",
      "null\u0000",
      null,
      42,
      ["LIA-1"]
    ]) {
      for (const result of [
        create({ ...interest, noticeLawfulBasisReference: value }),
        validateUpdateSource({ noticeLawfulBasisReference: value })
      ]) {
        expect(result.valid).toBe(false);
        expect(!result.valid && result.errors.map((e) => e.field)).toEqual([
          "noticeLawfulBasisReference"
        ]);
      }
    }

    const kept = validateUpdateSource({
      noticeLawfulBasisReference: "  Analisis <b>2026</b> & 'LIA'  "
    });

    // Kept as written; a page encodes it when it shows it.
    expect(kept.valid && kept.value.noticeLawfulBasisReference).toBe(
      "Analisis <b>2026</b> & 'LIA'"
    );
    expect(
      validateUpdateSource({ noticeLawfulBasisReference: "x".repeat(200) })
        .valid
    ).toBe(true);
  });
});

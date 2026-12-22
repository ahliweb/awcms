/**
 * Issue #2212: what an operator reads at the end of
 * `bun run blog:portable-text:backfill`. A green exit must mean that the run
 * read every tenant to the end and refused no row.
 */
import { describe, expect, test } from "bun:test";

import { backfillOutcome } from "../scripts/blog-portable-text-backfill";

const CLEAN = {
  commit: true,
  converted: 3,
  partialTenants: 0,
  skippedInvalid: 0
};

describe("blog:portable-text:backfill outcome", () => {
  test("is a plain success when every row was converted", () => {
    expect(backfillOutcome(CLEAN)).toEqual({
      status: "success",
      detail: undefined
    });
  });

  test("asks for another run while a tenant still has rows", () => {
    const outcome = backfillOutcome({ ...CLEAN, partialTenants: 2 });

    expect(outcome.status).toBe("partial");
    expect(outcome.detail).toContain("2 tenant(s) still have rows to convert");
  });

  test("is not green when a row was refused, and does not ask for a re-run", () => {
    const outcome = backfillOutcome({ ...CLEAN, skippedInvalid: 4 });

    expect(outcome.status).toBe("partial");
    expect(outcome.detail).toContain("4 row(s) skipped");
    expect(outcome.detail).not.toContain("run again");
  });

  test("a dry run reports what it would convert and what it would refuse", () => {
    const outcome = backfillOutcome({
      ...CLEAN,
      commit: false,
      skippedInvalid: 1
    });

    expect(outcome.detail).toContain("3 row(s) WOULD be converted");
    expect(outcome.detail).toContain("1 row(s) skipped");
  });
});

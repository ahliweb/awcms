/**
 * `bun run idn-regions:import` (ADR-0046, Issue #768): a `--commit` run whose
 * dump fails validation leaves a `rejected` dataset row. The writer itself is
 * covered in `tests/integration/idn-admin-regions.integration.test.ts`; this
 * pins that the command calls it, which it did not until this test.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { main } from "../scripts/idn-regions-import";
import type { DatasetImportPlan } from "../src/modules/idn-admin-regions/application/dataset-import";

const plan = (errors: string[]) =>
  ({
    sourceFile: "wilayah.sql",
    sourceCommitSha: "c0ffee",
    sourceFileSha256: "00",
    decreeReference: "decree",
    datasetCode: "code",
    rowCount: 0,
    countsByType: {},
    errors
  }) as unknown as DatasetImportPlan;

const calls: string[] = [];
const deps = (errors: string[], record?: () => Promise<never>) => ({
  plan: async () => plan(errors),
  reject:
    record ??
    (async (rejected: DatasetImportPlan) => {
      calls.push(`reject:${rejected.errors.join()}`);

      return {
        datasetId: "id",
        datasetCode: rejected.datasetCode,
        status: "rejected" as const,
        inserted: true
      };
    }),
  commit: async () => {
    calls.push("commit");

    return {
      datasetId: "id",
      datasetCode: "code",
      rowCount: 1,
      status: "validated" as const
    };
  }
});

const silenced: { mockRestore(): void }[] = [];

beforeEach(() => {
  calls.length = 0;
  process.exitCode = 0;
  silenced.push(
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {})
  );
});

afterEach(() => {
  for (const spy of silenced.splice(0)) spy.mockRestore();
  process.exitCode = 0;
});

describe("idn-regions:import", () => {
  test("a rejected dump is recorded with --commit, and the run still fails", async () => {
    await main(["--commit"], deps(["bad row"]));

    expect(calls).toEqual(["reject:bad row"]);
    expect(process.exitCode).toBe(1);
  });

  test("a dry run of a rejected dump writes nothing", async () => {
    await main([], deps(["bad row"]));

    expect(calls).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  test("a valid dump is imported only with --commit", async () => {
    await main([], deps([]));
    expect(calls).toEqual([]);

    await main(["--commit"], deps([]));
    expect(calls).toEqual(["commit"]);
    expect(process.exitCode).toBe(0);
  });

  test("a rejection that cannot be recorded does not hide the failure", async () => {
    await main(
      ["--commit"],
      deps(["bad row"], async () => {
        throw new Error("no database");
      })
    );

    expect(process.exitCode).toBe(1);
  });
});

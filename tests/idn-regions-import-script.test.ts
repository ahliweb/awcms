/**
 * `bun run idn-regions:import` on a dump that fails validation (ADR-0046,
 * Issue #768), without a database. Recording the rejection and importing the
 * corrected dump run in `tests/integration/idn-admin-regions.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  runImportCommand,
  writeImportFixture
} from "./support/idn-regions-import-fixture";

// Nothing listens there.
const UNREACHABLE = "postgres://nobody@127.0.0.1:1/none";
const env = { DATABASE_URL: UNREACHABLE, WORKER_DATABASE_URL: UNREACHABLE };

let rootDir: string;

beforeEach(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "idn-regions-command-"));
});

afterEach(() => rm(rootDir, { recursive: true, force: true }));

describe("idn-regions:import", () => {
  test("a valid dump passes the dry run", async () => {
    await writeImportFixture(rootDir);

    const { exitCode, output } = runImportCommand(rootDir, [], env);

    expect(exitCode, output).toBe(0);
    expect(output).toContain("nothing written");
  });

  test("a dry run of a rejected dump lists the problem and needs no database", async () => {
    await writeImportFixture(rootDir, { manifestSha256: "wrong" });

    const { exitCode, output } = runImportCommand(rootDir, [], env);

    expect(exitCode).toBe(1);
    expect(output).toContain("Checksum mismatch");
    expect(output).not.toContain("ERR_POSTGRES");
    expect(output).not.toContain("recorded as rejected");
  });

  test("with --commit the rejection goes to the database, and a database failure hides nothing", async () => {
    await writeImportFixture(rootDir, { manifestSha256: "wrong" });

    const { exitCode, output } = runImportCommand(rootDir, ["--commit"], env);

    expect(exitCode).toBe(1);
    expect(output).toContain("Checksum mismatch");
    expect(output).toContain("idn-regions:import —");
    expect(output).not.toContain("recorded as rejected");
  });

  test("a region code with a shape no tier has is a listed problem", async () => {
    await writeImportFixture(rootDir, { villageCode: "11.01.01.2001.9" });

    const { exitCode, output } = runImportCommand(rootDir, [], env);

    expect(exitCode).toBe(1);
    expect(output).toContain("idn-regions:import FAILED");
    expect(output).toContain("11.01.01.2001.9");
    // The dump holds all four tiers, so nothing may be said against them.
    expect(output).toContain("1 problem(s)");
    expect(output).not.toContain("rows found");
  });
});

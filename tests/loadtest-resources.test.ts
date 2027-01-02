import { describe, expect, test } from "bun:test";

import { mergeResults, renderReport } from "../loadtest/lib/merge";
import {
  commandOutput,
  containerNames,
  parseCount,
  parseDockerCpu,
  parseResources,
  startResourceSampler,
  summarizeResources
} from "../loadtest/lib/resources";

const names = containerNames("lt-abcd");

describe("system-under-test sampling", () => {
  test("names the containers of the run's compose project", () => {
    expect(names).toEqual({
      app: "awcms-lt-lt-abcd-app-1",
      db: "awcms-lt-lt-abcd-db-1"
    });
  });

  test("reads per-container CPU from docker stats", () => {
    const out = `${names.db} 45.10%\n${names.app} 152.33%\nother 9%\n`;
    expect(parseDockerCpu(out, names)).toEqual({ app: 152.33, db: 45.1 });
  });

  test("a missing or unreadable figure is unknown, never zero", () => {
    expect(parseDockerCpu(`${names.app} --\n`, names)).toEqual({
      app: null,
      db: null
    });
    expect(parseCount("")).toBeNull();
    expect(parseCount("ERROR: boom")).toBeNull();
    expect(parseCount("41\n")).toBe(41);
  });

  test("summarizes only the known figures", () => {
    const u = summarizeResources([
      { appCpuPct: 100, dbCpuPct: null, dbConnections: 8 },
      { appCpuPct: 50, dbCpuPct: null, dbConnections: 41 },
      { appCpuPct: null, dbCpuPct: null, dbConnections: null }
    ]);
    expect(u).toEqual({
      samples: 2,
      appCpuAvgPct: 75,
      appCpuPeakPct: 100,
      dbCpuAvgPct: null,
      dbCpuPeakPct: null,
      dbConnectionsPeak: 41
    });
  });

  test("stop() before the load starts ends the wait and takes no sample", async () => {
    const sampler = startResourceSampler("lt-abcd", Date.now() + 60_000);
    expect((await sampler.stop()).samples).toBe(0);
  });

  test("rounds without any figure are not samples", async () => {
    const commands: string[][] = [];
    const sampler = startResourceSampler("lt-abcd", 0, 1, async (cmd) => {
      commands.push(cmd);
      return "";
    });
    await Bun.sleep(20);
    const usage = await sampler.stop();
    expect(commands.length).toBeGreaterThan(0);
    expect(usage.samples).toBe(0);
    expect(usage.appCpuPeakPct).toBeNull();
    expect(usage.dbConnectionsPeak).toBeNull();
  });

  test("rounds with a figure are counted and only client backends", async () => {
    let query = "";
    const sampler = startResourceSampler("lt-abcd", 0, 1, async (cmd) => {
      if (cmd[1] === "stats") return "";
      query = cmd.at(-1)!;
      return "7\n";
    });
    await Bun.sleep(20);
    const usage = await sampler.stop();
    expect(usage.samples).toBeGreaterThan(0);
    expect(usage.dbConnectionsPeak).toBe(7);
    expect(query).toContain("backend_type = 'client backend'");
  });

  test("a hung command is killed and reads as unknown", async () => {
    expect(await commandOutput(["sleep", "30"], 100)).toBe("");
  });

  test("a malformed resource record counts as absent", () => {
    const record = summarizeResources([
      { appCpuPct: 1, dbCpuPct: 2, dbConnections: 3 }
    ]);
    expect(parseResources(JSON.stringify(record))).toEqual(record);
    for (const text of ["", "{", "null", "[]", "{}", '{"samples":1}']) {
      expect(parseResources(text)).toBeNull();
    }
  });

  test("the merged report states the figures, or that there are none", () => {
    const result = {
      runId: "lt-abcd",
      generatorId: "g1",
      totalGenerators: 1,
      scenario: "admin-read",
      profile: "baseline",
      targetRpsAggregate: 10,
      summary: { metrics: {} }
    };
    expect(renderReport(mergeResults([result], [], 1))).toContain(
      "database connections not collected"
    );
    const merged = mergeResults([result], [], 1, undefined, {
      samples: 2,
      appCpuAvgPct: 75.4,
      appCpuPeakPct: 100,
      dbCpuAvgPct: null,
      dbCpuPeakPct: null,
      dbConnectionsPeak: 41
    });
    expect(renderReport(merged)).toContain(
      "app CPU avg 75% / peak 100%, database CPU avg unknown / peak unknown, database connections peak 41"
    );
  });
});

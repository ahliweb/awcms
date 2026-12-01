import { describe, expect, test } from "bun:test";

import { compareReports, renderComparison } from "../loadtest/lib/compare";
import {
  mergeResults,
  type GeneratorResult,
  type MergedReport,
  type Saturation
} from "../loadtest/lib/merge";

function gen(id: string, p95: number, reqs = 1000): GeneratorResult {
  return {
    runId: "run-1234",
    generatorId: id,
    totalGenerators: 3,
    scenario: "public-page",
    profile: "baseline",
    targetRpsAggregate: 300,
    summary: {
      state: { testRunDurationMs: 10_000 },
      metrics: {
        http_reqs: { values: { count: reqs } },
        iterations: { values: { count: reqs } },
        dropped_iterations: { values: { count: 0 } },
        http_req_duration: {
          values: {
            med: 50,
            "p(90)": 150,
            "p(95)": p95,
            "p(99)": 400,
            max: 900
          },
          thresholds: { "p(95)<500": { ok: true } }
        },
        awcms_server_error_rate: { values: { passes: 0, fails: reqs } }
      }
    }
  };
}

const sat = (id: string, cpu = 30): Saturation => ({
  generatorId: id,
  host: "h",
  samples: 10,
  cpuAvgPct: cpu / 2,
  cpuPeakPct: cpu,
  netPeakMbps: 100,
  linkMbps: 1000
});

function report(p95: number, reqs = 1000, cpu = 30): MergedReport {
  return mergeResults(
    [gen("g1", p95, reqs), gen("g2", p95, reqs), gen("g3", p95, reqs)],
    [sat("g1", cpu), sat("g2", cpu), sat("g3", cpu)],
    3
  );
}

describe("compareReports", () => {
  test("identical runs are comparable and every verdict is same", () => {
    const c = compareReports(report(200), report(200));
    expect(c.comparable).toBe(true);
    expect(c.deltas.every((d) => d.verdict === "same")).toBe(true);
  });

  test("slower latency is worse, higher rps is better, small noise is same", () => {
    const c = compareReports(report(200, 1000), report(300, 1200));
    const by = (m: string) => c.deltas.find((d) => d.metric === m);
    expect(by("latency p(95) worst ms")?.verdict).toBe("worse");
    expect(by("meanRps")?.verdict).toBe("better");
    const noise = compareReports(report(200, 1000), report(205, 1010));
    expect(noise.deltas.every((d) => d.verdict === "same")).toBe(true);
  });

  test("a before of zero yields a null percentage, never NaN/Infinity", () => {
    const b = report(200);
    b.serverErrorRate = 0;
    const a = report(200);
    a.serverErrorRate = 0.02;
    const d = compareReports(b, a).deltas.find(
      (x) => x.metric === "serverErrorRate"
    );
    expect(d?.deltaPct).toBeNull();
    expect(d?.verdict).toBe("worse");
  });

  test("different scenario/profile/target/generators or a rejected run is flagged not comparable", () => {
    const base = report(200);
    const other = { ...report(200), scenario: "admin-read" };
    expect(compareReports(base, other).comparable).toBe(false);
    const rejected = report(200, 1000, 95);
    expect(rejected.accepted).toBe(false);
    const c = compareReports(base, rejected);
    expect(c.comparable).toBe(false);
    expect(c.caveats.join(" ")).toMatch(/AFTER run was not accepted/);
    expect(renderComparison(c)).toMatch(/NOT directly comparable/);
  });
});

/**
 * Pure comparison of two merged load-test reports (Issue #1283).
 *
 * A "before" and an "after" `merged.json` become one table of deltas, so two
 * runs can be compared without eyeballing two reports. Comparing is only
 * MEANINGFUL when both runs measured the same thing; the result carries the
 * reasons it is not (`comparable`/`caveats`) rather than hiding them. A run
 * that was not accepted (a generator was the limit) is never a baseline, so a
 * comparison involving one is flagged, not silently trusted.
 */
import type { MergedReport } from "./merge";

export type MetricDelta = {
  metric: string;
  before: number;
  after: number;
  delta: number;
  /** (after - before) / before in percent; null when `before` is 0. */
  deltaPct: number | null;
  /** Direction that counts as better for this metric. */
  better: "higher" | "lower";
  verdict: "better" | "worse" | "same";
};

export type Comparison = {
  comparable: boolean;
  caveats: string[];
  deltas: MetricDelta[];
};

/** Relative change below this is reported as "same" (run-to-run noise). */
export const NOISE_BAND_PCT = 5;

function delta(
  metric: string,
  before: number,
  after: number,
  better: "higher" | "lower"
): MetricDelta {
  const d = after - before;
  const pct = before === 0 ? null : (d / before) * 100;
  const material = pct === null ? d !== 0 : Math.abs(pct) >= NOISE_BAND_PCT;
  const improved = better === "higher" ? d > 0 : d < 0;

  return {
    metric,
    before,
    after,
    delta: d,
    deltaPct: pct,
    better,
    verdict: !material ? "same" : improved ? "better" : "worse"
  };
}

export function compareReports(
  before: MergedReport,
  after: MergedReport
): Comparison {
  const caveats: string[] = [];

  if (before.scenario !== after.scenario) {
    caveats.push(`scenario differs (${before.scenario} vs ${after.scenario})`);
  }
  if (before.profile !== after.profile) {
    caveats.push(`profile differs (${before.profile} vs ${after.profile})`);
  }
  if (before.targetRpsAggregate !== after.targetRpsAggregate) {
    caveats.push(
      `target rate differs (${before.targetRpsAggregate} vs ${after.targetRpsAggregate})`
    );
  }
  if (before.generators !== after.generators) {
    caveats.push(
      `generator count differs (${before.generators} vs ${after.generators})`
    );
  }
  if (!before.accepted) {
    caveats.push("the BEFORE run was not accepted (not a baseline)");
  }
  if (!after.accepted) {
    caveats.push("the AFTER run was not accepted (not a baseline)");
  }

  const deltas: MetricDelta[] = [
    delta("meanRps", before.meanRps, after.meanRps, "higher"),
    delta(
      "serverErrorRate",
      before.serverErrorRate,
      after.serverErrorRate,
      "lower"
    ),
    delta("droppedRatio", before.droppedRatio, after.droppedRatio, "lower")
  ];

  for (const key of ["med", "p(90)", "p(95)", "p(99)"]) {
    const b = before.latencyMs[key]?.worstGenerator;
    const a = after.latencyMs[key]?.worstGenerator;

    if (typeof b === "number" && typeof a === "number") {
      deltas.push(delta(`latency ${key} worst ms`, b, a, "lower"));
    }
  }

  return { comparable: caveats.length === 0, caveats, deltas };
}

export function renderComparison(c: Comparison): string {
  const lines = [
    c.comparable
      ? "Comparable runs."
      : `NOT directly comparable: ${c.caveats.join("; ")}.`,
    "",
    "| metric | before | after | delta | delta % | verdict |",
    "| --- | --- | --- | --- | --- | --- |"
  ];

  for (const d of c.deltas) {
    lines.push(
      `| ${d.metric} | ${d.before} | ${d.after} | ${d.delta.toFixed(3)} | ${
        d.deltaPct === null ? "n/a" : d.deltaPct.toFixed(1)
      } | ${d.verdict} |`
    );
  }

  return lines.join("\n");
}

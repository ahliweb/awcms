/**
 * `recordDecision: false` in `lead-scope.ts` belongs to ONE place (Issue #1820,
 * review LOW-5): the candidate probes of a LIST (`coveredPipelineIds`). A
 * single-lead decision (`confinedMayReach`, the refusals) must keep logging its
 * allow as well as its deny.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

const source = stripComments(
  readFileSync("src/modules/crm-leads/application/lead-scope.ts", "utf8")
);
const start = source.indexOf("export async function coveredPipelineIds");
const end = source.indexOf("\nexport async function scopedStageCounts");
const covered = source.slice(start, end);
const rest = source.slice(0, start) + source.slice(end);

describe("lead-scope.ts: who may pass recordDecision: false", () => {
  test("coveredPipelineIds passes it to every probe it makes", () => {
    expect(covered.match(/scopeCovered\(/g)).toHaveLength(2);
    expect(covered.match(/recordDecision:\s*false/g)).toHaveLength(2);
  });

  test("no other caller of scopeCovered or decide asks for it", () => {
    for (const call of rest.matchAll(
      /(?<!function )scopeCovered\(([\s\S]*?)\);/g
    )) {
      expect(call[1]).not.toContain("recordDecision");
    }

    // The only other mentions are the plumbing: `decide` forwarding the option
    // and `scopeCovered` choosing a memo key and passing it on.
    expect(rest.match(/recordDecision/g)!.length).toBeLessThanOrEqual(6);
    expect(rest).not.toMatch(/decide\([^)]*recordDecision:\s*false/);
  });
});

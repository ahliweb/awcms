/**
 * Issue #1837: a `security:readiness` behavioural probe that cannot run is a
 * named failure in strict mode (`APP_ENV=production`), not a quiet pass.
 *
 * Three layers, none needing a database (the behaviour of the real probes on a
 * non-superuser login is `tests/integration/security-readiness-probe-skips.
 * integration.test.ts`):
 *
 *  1. the register and `checkBehaviouralProbesRan` (strict = critical and named,
 *     elsewhere = warning and named, nothing skipped = pass);
 *  2. a STATIC gate: every place that decides "this connection cannot probe" in
 *     `scripts/security-readiness.ts` and `scripts/lib/` must pass through
 *     `skipProbe`. A bare `return { ran: false }` / `return null` is exactly the
 *     silent skip this issue removes, so adding one turns this red;
 *  3. `printReport` lists the skipped probes on every run, empty or not.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import {
  isStrictReadiness,
  listSkippedProbes,
  resetSkippedProbes,
  skipProbe
} from "../scripts/lib/readiness-probe-skips";
import {
  checkBehaviouralProbesRan,
  printReport
} from "../scripts/security-readiness";

beforeEach(() => resetSkippedProbes());
afterEach(() => resetSkippedProbes());

describe("the skip register", () => {
  test("skipProbe records the probe by name and hands the result back untouched", () => {
    const result = { ran: false } as const;

    expect(skipProbe("probeX", result)).toBe(result);
    expect(skipProbe("probeY", null)).toBeNull();
    expect(listSkippedProbes()).toEqual(["probeX", "probeY"]);
  });

  test("the same probe skipped twice is listed once; a reset empties the register", () => {
    skipProbe("probeX", null);
    skipProbe("probeX", null);
    expect(listSkippedProbes()).toEqual(["probeX"]);

    resetSkippedProbes();
    expect(listSkippedProbes()).toEqual([]);
  });

  test("strict mode is APP_ENV=production and nothing else", () => {
    expect(isStrictReadiness({ APP_ENV: "production" })).toBe(true);
    expect(isStrictReadiness({ APP_ENV: "development" })).toBe(false);
    expect(isStrictReadiness({ APP_ENV: "test" })).toBe(false);
    expect(isStrictReadiness({})).toBe(false);
  });
});

describe("checkBehaviouralProbesRan", () => {
  test("nothing skipped passes in both modes", () => {
    for (const APP_ENV of ["production", "development"]) {
      const result = checkBehaviouralProbesRan({ APP_ENV });

      expect(result.status).toBe("pass");
    }
  });

  test("production: a skipped probe is a CRITICAL failure that names it", () => {
    skipProbe("probeCrmLeadRetention", { ran: false });
    skipProbe("probeWorkerSecretVisibility", null);

    const result = checkBehaviouralProbesRan({ APP_ENV: "production" });

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
    expect(result.evidence).toContain("probeCrmLeadRetention");
    expect(result.evidence).toContain("probeWorkerSecretVisibility");
    expect(result.evidence).toContain("blocks go-live");
  });

  test("outside production: the same skip is a WARNING failure that still names it", () => {
    skipProbe("probeCrmLeadRetention", { ran: false });

    for (const env of [{ APP_ENV: "development" }, {}]) {
      const result = checkBehaviouralProbesRan(env);

      expect(result.status).toBe("fail");
      expect(result.severity).toBe("warning");
      expect(result.evidence).toContain("probeCrmLeadRetention");
    }
  });

  test("a critical failure blocks the report (printReport returns false)", () => {
    skipProbe("probeCrmLeadRetention", { ran: false });

    const log = spyOn(console, "log").mockImplementation(() => {});

    try {
      expect(
        printReport([checkBehaviouralProbesRan({ APP_ENV: "production" })])
      ).toBe(false);
      expect(
        printReport([checkBehaviouralProbesRan({ APP_ENV: "development" })])
      ).toBe(true);
    } finally {
      log.mockRestore();
    }
  });
});

describe("printReport lists the skipped probes on every run", () => {
  function printed(): string {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });

    try {
      printReport([]);
    } finally {
      log.mockRestore();
    }

    return lines.join("\n");
  }

  test("none skipped: an explicit 'none' line, not silence", () => {
    expect(printed()).toContain("Behavioural probes skipped: none.");
  });

  test("some skipped: the count and every name", () => {
    skipProbe("probeB", null);
    skipProbe("probeA", null);

    expect(printed()).toContain(
      "Behavioural probes skipped (2): probeA, probeB."
    );
  });
});

describe("no silent skip survives in the readiness sources (static gate)", () => {
  const files = [
    "scripts/security-readiness.ts",
    ...readdirSync("scripts/lib")
      .filter((name) => name.endsWith(".ts"))
      .map((name) => `scripts/lib/${name}`)
  ];

  /** Comments are prose: they may say `ran: false`. Code may not, bare. */
  function code(path: string): string[] {
    return readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .split("\n")
      .map((line) => line.replace(/^\s*\/\/.*$/, ""));
  }

  /**
   * The ONE probe whose first exit is "nothing to probe" (the role is not
   * provisioned), which is not a skip; its second exit, a role that exists but
   * cannot be probed, is `skipProbe`d.
   */
  const NOT_APPLICABLE = [
    "scripts/lib/email-test-recipients-readiness.ts: if (!can[0]?.present) return { ran: false, findings: [] };"
  ];

  test("every `ran: false` literal in code is the argument of skipProbe", () => {
    const bare: string[] = [];

    for (const path of files) {
      const lines = code(path);

      lines.forEach((line, index) => {
        if (!/\bran:\s*false\b/.test(line)) return;

        const window = lines
          .slice(Math.max(0, index - 3), index + 1)
          .join("\n");

        if (/skipProbe\(/.test(window)) return;
        if (NOT_APPLICABLE.includes(`${path}: ${line.trim()}`)) return;

        bare.push(`${path}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(bare).toEqual([]);
  });

  test("every `can` / `present` early exit of a probe is a skipProbe", () => {
    const bare: string[] = [];
    let seen = 0;

    for (const path of files) {
      const lines = code(path);

      lines.forEach((line, index) => {
        if (!/if \(!can\[0\]\??\.(can|present|super)\b/.test(line)) return;

        seen += 1;

        const window = lines.slice(index, index + 3).join("\n");

        if (/skipProbe\(/.test(window)) return;
        if (NOT_APPLICABLE.includes(`${path}: ${line.trim()}`)) return;

        bare.push(`${path}:${index + 1}: ${line.trim()}`);
      });
    }

    // The sweep must be looking at something: the early exits as of #1837.
    expect(seen).toBeGreaterThanOrEqual(20);
    expect(bare).toEqual([]);
  });
});

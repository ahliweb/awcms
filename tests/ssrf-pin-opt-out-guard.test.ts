/**
 * Issue #2048 — address pinning is the default for `ssrfSafeFetch`, so turning
 * it off is a reviewed decision with a written reason.
 *
 * Two rules over `src/**` and `scripts/**`:
 *   1. `pinResolvedAddress` is only ever given a literal `true` or `false`. A
 *      variable or expression could switch the pin off at run time without any
 *      reason being visible at the call site.
 *   2. Each `pinResolvedAddress: false` has a comment directly above it (within
 *      the three lines before) that contains `Opt-out reason:` followed by a
 *      real sentence.
 *
 * The scan itself is exercised on synthetic sources first, so the rules cannot
 * go quiet by a regex mistake.
 */
import { describe, expect, test } from "bun:test";

const REASON_MARKER = /opt-out reason:\s*(\S.*)$/i;
const MIN_REASON_LENGTH = 20;
const LOOK_BACK_LINES = 3;

type Finding = { line: number; problem: string };

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();

  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("/*")
  );
}

/** Findings for one source text. Lines that are themselves comments are not code. */
function scanForPinOptOuts(source: string): Finding[] {
  const lines = source.split("\n");
  const findings: Finding[] = [];

  lines.forEach((line, index) => {
    if (isCommentLine(line)) return;

    const match = /\bpinResolvedAddress\s*:\s*([^,}\n]+)/.exec(line);

    if (!match) return;

    const value = match[1]!.trim();

    if (value === "true") return;

    if (value !== "false") {
      findings.push({
        line: index + 1,
        problem: `pinResolvedAddress must be a literal true or false, got "${value}"`
      });
      return;
    }

    const above = lines
      .slice(Math.max(0, index - LOOK_BACK_LINES), index)
      .filter(isCommentLine);
    const reason = above
      .map((comment) => REASON_MARKER.exec(comment.trim())?.[1]?.trim())
      .find((text) => text !== undefined);

    if (reason === undefined || reason.length < MIN_REASON_LENGTH) {
      findings.push({
        line: index + 1,
        problem:
          "pinResolvedAddress: false needs an `Opt-out reason: <why>` comment directly above it"
      });
    }
  });

  return findings;
}

describe("scanForPinOptOuts (the rule itself)", () => {
  test("accepts the default, an explicit true, and a reasoned opt-out", () => {
    expect(
      scanForPinOptOuts("await ssrfSafeFetch(url, { timeoutMs: 1 });")
    ).toEqual([]);
    expect(scanForPinOptOuts("  pinResolvedAddress: true,")).toEqual([]);
    expect(
      scanForPinOptOuts(
        [
          "// Opt-out reason: the peer is reached through a UNIX-socket proxy that needs the name.",
          "pinResolvedAddress: false,"
        ].join("\n")
      )
    ).toEqual([]);
    expect(
      scanForPinOptOuts(
        [
          "/**",
          " * Opt-out reason: the vendor rotates certificates per IP and verifies by name only.",
          " */",
          "pinResolvedAddress: false"
        ].join("\n")
      )
    ).toEqual([]);
  });

  test("rejects a bare opt-out, a too-short reason, and a reason that is too far above", () => {
    expect(scanForPinOptOuts("pinResolvedAddress: false,")).toHaveLength(1);
    expect(
      scanForPinOptOuts("// Opt-out reason: tbd\npinResolvedAddress: false,")
    ).toHaveLength(1);
    expect(
      scanForPinOptOuts(
        [
          "// Opt-out reason: a perfectly good and long enough explanation.",
          "const a = 1;",
          "const b = 2;",
          "const c = 3;",
          "pinResolvedAddress: false,"
        ].join("\n")
      )
    ).toHaveLength(1);
    expect(
      scanForPinOptOuts("// some other comment\npinResolvedAddress: false,")
    ).toHaveLength(1);
  });

  test("rejects a value that is not a literal", () => {
    expect(
      scanForPinOptOuts("pinResolvedAddress: process.env.X === '1',")
    ).toHaveLength(1);
    expect(scanForPinOptOuts("pinResolvedAddress: shouldPin")).toHaveLength(1);
  });

  test("ignores mentions inside comments", () => {
    expect(
      scanForPinOptOuts(
        " * pass `pinResolvedAddress: false` only with a reason"
      )
    ).toEqual([]);
  });
});

describe("every pinResolvedAddress in src/ and scripts/", () => {
  test("is a literal, and every opt-out carries a written reason", async () => {
    const problems: string[] = [];
    let scanned = 0;

    for (const pattern of ["src/**/*.{ts,astro}", "scripts/**/*.{ts,mjs}"]) {
      for await (const file of new Bun.Glob(pattern).scan({ cwd: "." })) {
        scanned += 1;
        const source = await Bun.file(file).text();

        if (!source.includes("pinResolvedAddress")) continue;

        for (const finding of scanForPinOptOuts(source)) {
          problems.push(`${file}:${finding.line}: ${finding.problem}`);
        }
      }
    }

    expect(scanned).toBeGreaterThan(100);
    expect(problems).toEqual([]);
  });
});

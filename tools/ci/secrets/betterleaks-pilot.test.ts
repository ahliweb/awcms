import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  argvBetterleaks,
  BETTERLEAKS_PIN,
  BETTERLEAKS_VERSION,
  formatRingkasan,
  parseArgs,
  readReport,
  ringkaskan,
  sha256Hex
} from "./betterleaks-pilot.ts";

describe("betterleaks-pilot", () => {
  test("ringkaskan menghitung per aturan dan tidak membawa nilai rahasia", () => {
    const r = ringkaskan([
      {
        RuleID: "a",
        File: "x.ts",
        StartLine: 3,
        Secret: "RAHASIA-JANGAN-BOCOR",
        Email: "u@e"
      },
      { RuleID: "a", File: "y.ts", StartLine: 4 },
      { RuleID: "b", File: "z.ts", StartLine: 5 }
    ]);
    expect(r.jumlah).toBe(3);
    expect(r.perAturan).toEqual([
      ["a", 2],
      ["b", 1]
    ]);
    const md = formatRingkasan(r, "a..b");
    expect(md).toContain("x.ts:3 (a)");
    expect(md).not.toContain("RAHASIA-JANGAN-BOCOR");
    expect(md).not.toContain("u@e");
  });

  test("laporan kosong atau bukan array menghasilkan nol temuan", () => {
    expect(ringkaskan([]).jumlah).toBe(0);
    expect(ringkaskan(null).jumlah).toBe(0);
  });

  test("argv mematikan verifikasi aktif, menyamarkan nilai, dan tidak memuat konfigurasi repo", () => {
    const a = argvBetterleaks("/b", ".", "x..y", "/l.json");
    expect(a).toContain("--validation=false");
    expect(a).toContain("--redact");
    expect(a).not.toContain("--validation");
    expect(a).not.toContain("--unsafe-auto-load-config");
    expect(a).not.toContain("--analyze");
  });

  test("pin: rilis stabil, SHA256 heksadesimal 64", () => {
    expect(BETTERLEAKS_VERSION).toBe("v1.10.1");
    for (const p of Object.values(BETTERLEAKS_PIN)) {
      expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(p.binerSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(sha256Hex(new TextEncoder().encode(""))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });

  test("parseArgs", () => {
    expect(parseArgs(["--rentang", "a..b"])).toEqual({
      rentang: "a..b",
      repo: ".",
      ringkasan: undefined
    });
    expect(() => parseArgs([])).toThrow();
    expect(() => parseArgs(["--x"])).toThrow();
  });
});

describe("keamanan.yml — pilot Betterleaks tidak menjadi gerbang", () => {
  const wf = readFileSync(
    join(import.meta.dir, "../../../.github/workflows/keamanan.yml"),
    "utf8"
  );
  const bagian = wf.slice(wf.indexOf("  pilot-betterleaks:"));

  test("job pilot ada dengan nama sendiri; nama check wajib tidak berubah", () => {
    expect(bagian).toContain("name: keamanan / pilot-betterleaks");
    expect(wf).toContain("name: keamanan / sast-rahasia-dependensi");
    expect(wf.indexOf("keamanan / sast-rahasia-dependensi")).toBeLessThan(
      wf.indexOf("keamanan / pilot-betterleaks")
    );
  });

  test("job pilot tidak memakai verifikasi aktif, unduhan bergerak, atau token", () => {
    expect(bagian).not.toMatch(/--validation(?!=false)/);
    expect(bagian).not.toMatch(/latest|go install|curl [^\n]*\| *sh/);
    expect(bagian).not.toContain("secrets.");
    expect(bagian).toContain("persist-credentials: false");
  });
});

describe("readReport", () => {
  test("a missing report fails, whatever the exit code", () => {
    expect(() => readReport(0, null)).toThrow("no report");
    expect(() => readReport(1, null)).toThrow("no report");
  });

  test("exit 1 with an empty report fails", () => {
    for (const text of ["", " \n", "[]", "null", "{}"]) {
      expect(() => readReport(1, text)).toThrow("empty report");
    }
  });

  test("a clean run and a run with findings are read", () => {
    expect(readReport(0, "[]")).toEqual([]);
    expect(readReport(0, "")).toEqual([]);
    expect(readReport(1, '[{"RuleID":"a"}]')).toEqual([{ RuleID: "a" }]);
  });
});

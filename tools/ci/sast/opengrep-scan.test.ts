import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  assertNoAdditions,
  buildFindings,
  createBaseline,
  diffBaseline,
  fatalEngineErrors,
  fingerprintOf,
  normalizeLine,
  normalizePath,
  normalizeRuleId,
  parseArgs,
  parseBaseline,
  tidyBaseline,
  type Baseline,
  type RawResult,
  isRuleFile,
  RULES_DIRS
} from "./opengrep-scan.ts";

const raw = (
  over: Partial<RawResult> & { line?: number; sev?: string } = {}
): RawResult => ({
  check_id: over.check_id ?? "a.b.tools.ci.sast.rules.javascript.x.regra",
  path: over.path ?? "src/a.ts",
  start: { line: over.line ?? 1, col: 1 },
  end: { line: over.line ?? 1, col: 10 },
  extra: { severity: over.sev ?? "ERROR", message: "pesan\nbaris dua" }
});

const src = (lines: string[]) => (_p: string, s: number, e: number) =>
  lines.slice(s - 1, e).join("\n");

describe("normalisasi", () => {
  test("whitespace dirapatkan", () => {
    expect(normalizeLine("  eval(  x )\t;\n ")).toBe("eval( x ) ;");
  });
  test("path", () => {
    expect(normalizePath("./src\\a.ts")).toBe("src/a.ts");
  });
  test("id aturan dibuang awalan direktori", () => {
    expect(
      normalizeRuleId("tmp.x.tools.ci.sast.rules.javascript.lang.eval")
    ).toBe("javascript.lang.eval");
    expect(normalizeRuleId("home.u.rules.typescript.aws.cdk.regra")).toBe(
      "typescript.aws.cdk.regra"
    );
    expect(normalizeRuleId("tools.ci.sast.rules.lokal.larang-eval")).toBe(
      "lokal.larang-eval"
    );
  });
});

describe("fingerprint", () => {
  test("stabil terhadap pergeseran nomor baris dan indentasi", () => {
    const a = buildFindings([raw({ line: 2 })], src(["x", "  eval(a)"]));
    const b = buildFindings(
      [raw({ line: 5 })],
      src(["", "", "", "", "      eval(a)"])
    );
    expect(a[0]!.fingerprint).toBe(b[0]!.fingerprint);
    expect(a[0]!.line).toBe(2);
    expect(b[0]!.line).toBe(5);
  });
  test("berubah bila teks, aturan, atau path berubah", () => {
    const base = fingerprintOf("r", "p", "eval(a)", 0);
    expect(fingerprintOf("r", "p", "eval(b)", 0)).not.toBe(base);
    expect(fingerprintOf("r2", "p", "eval(a)", 0)).not.toBe(base);
    expect(fingerprintOf("r", "p2", "eval(a)", 0)).not.toBe(base);
  });
  test("duplikat dalam satu berkas dibedakan lewat indeks kemunculan", () => {
    const f = buildFindings(
      [raw({ line: 1 }), raw({ line: 3 })],
      src(["eval(a)", "z", "eval(a)"])
    );
    expect(f[0]!.fingerprint).not.toBe(f[1]!.fingerprint);
  });
  test("urutan masukan tidak memengaruhi hasil", () => {
    const lines = ["eval(a)", "z", "eval(a)"];
    const f1 = buildFindings([raw({ line: 1 }), raw({ line: 3 })], src(lines));
    const f2 = buildFindings([raw({ line: 3 }), raw({ line: 1 })], src(lines));
    expect(f2.map((x) => x.fingerprint)).toEqual(f1.map((x) => x.fingerprint));
  });
  test("severity tak dikenal dianggap ERROR (gagal tertutup)", () => {
    expect(
      buildFindings([raw({ sev: "CRITICAL" })], src(["x"]))[0]!.severity
    ).toBe("ERROR");
  });
  test("pesan hanya baris pertama", () => {
    expect(buildFindings([raw()], src(["x"]))[0]!.message).toBe("pesan");
  });
});

const finding = (sev: string, text: string, path = "src/a.ts") =>
  buildFindings([raw({ sev, path })], src([text]))[0]!;

describe("diff baseline", () => {
  test("ERROR baru gagal, tercakup tidak, WARNING/INFO diabaikan gerbang", () => {
    const lama = finding("ERROR", "eval(lama)");
    const baru = finding("ERROR", "eval(baru)");
    const warn = finding("WARNING", "foo()");
    const b = createBaseline([lama], "2026-11-27");
    const d = diffBaseline([lama, baru, warn], b);
    expect(d.baru.map((f) => f.fingerprint)).toEqual([baru.fingerprint]);
    expect(d.tercakup).toHaveLength(1);
    expect(d.basi).toHaveLength(0);
  });
  test("entri basi terdeteksi", () => {
    const lama = finding("ERROR", "eval(lama)");
    const b = createBaseline([lama], "2026-11-27");
    expect(diffBaseline([], b).basi).toHaveLength(1);
  });
  test("createBaseline hanya ERROR dengan alasan adopsi", () => {
    const b = createBaseline(
      [finding("ERROR", "e(1)"), finding("WARNING", "w(1)")],
      "2026-11-27"
    );
    expect(b.entri).toHaveLength(1);
    expect(b.entri[0]!.alasan).toBe("temuan lama saat adopsi 2026-11-27");
  });
});

describe("larangan menambah dan rapikan", () => {
  const e1 = finding("ERROR", "e(1)");
  const e2 = finding("ERROR", "e(2)");
  const lama: Baseline = createBaseline([e1, e2], "2026-11-27");

  test("assertNoAdditions menolak entri baru", () => {
    const tambah: Baseline = {
      versi: 1,
      entri: [
        ...lama.entri,
        { rule: "r", path: "p", fingerprint: "zzz", alasan: "x" }
      ]
    };
    expect(() => assertNoAdditions(lama, tambah)).toThrow(
      /TIDAK BOLEH bertambah/
    );
    expect(() => assertNoAdditions(lama, lama)).not.toThrow();
  });
  test("tidy membuang basi, mempertahankan alasan hasil edit tangan", () => {
    const edit: Baseline = {
      versi: 1,
      entri: lama.entri.map((e) =>
        e.fingerprint === e1.fingerprint
          ? { ...e, alasan: "diterima: input terkontrol" }
          : e
      )
    };
    const { baseline, dibuang } = tidyBaseline(edit, [e1]);
    expect(dibuang.map((e) => e.fingerprint)).toEqual([e2.fingerprint]);
    expect(baseline.entri).toHaveLength(1);
    expect(baseline.entri[0]!.alasan).toBe("diterima: input terkontrol");
  });
  test("tidy tidak menambah walau ada ERROR baru", () => {
    const e3 = finding("ERROR", "e(3)");
    const { baseline } = tidyBaseline(lama, [e1, e2, e3]);
    expect(baseline.entri.map((e) => e.fingerprint).sort()).toEqual(
      [e1.fingerprint, e2.fingerprint].sort()
    );
  });
});

describe("parseBaseline", () => {
  test("menolak entri tanpa alasan", () => {
    expect(() =>
      parseBaseline({
        versi: 1,
        entri: [{ rule: "r", path: "p", fingerprint: "f", alasan: " " }]
      })
    ).toThrow(/alasan/);
  });
  test("menolak versi salah dan fingerprint ganda", () => {
    expect(() => parseBaseline({ versi: 2, entri: [] })).toThrow();
    const e = { rule: "r", path: "p", fingerprint: "f", alasan: "a" };
    expect(() => parseBaseline({ versi: 1, entri: [e, e] })).toThrow(/ganda/);
  });
  test("menerima baseline sah", () => {
    expect(parseBaseline({ versi: 1, entri: [] }).entri).toEqual([]);
  });
});

describe("parseArgs", () => {
  test("bawaan scan dengan baseline di root", () => {
    const o = parseArgs([], "/r");
    expect(o.command).toBe("scan");
    expect(o.baseline).toBe("/r/tools/ci/sast/baseline.json");
    expect(o.aturan).toBe("/r/tools/ci/sast/rules");
  });
  test("opsi bernilai, exclude berulang, bentuk = dan spasi", () => {
    const o = parseArgs(
      [
        "baseline",
        "--buat",
        "--root",
        "/x",
        "--baseline=b.json",
        "--exclude",
        "a",
        "--exclude=b"
      ],
      "/c"
    );
    expect(o.command).toBe("baseline");
    expect(o.buat).toBe(true);
    expect(o.root).toBe("/x");
    expect(o.baseline).toBe("/c/b.json");
    expect(o.exclude).toEqual(["a", "b"]);
  });
  test("opsi tak dikenal dan nilai hilang ditolak", () => {
    expect(() => parseArgs(["--aneh"])).toThrow();
    expect(() => parseArgs(["--root"])).toThrow();
  });
});

describe("galat mesin", () => {
  test("hanya galat aturan yang fatal", () => {
    expect(
      fatalEngineErrors([{ type: "PartialParsing" }, { type: "Lexical error" }])
    ).toHaveLength(0);
    expect(
      fatalEngineErrors([{ type: "InvalidRuleSchemaError" }])
    ).toHaveLength(1);
  });
});

describe("jobsFromEnv", () => {
  test("bawaan 5, ikut CI_LOKAL_CPUS bila valid", async () => {
    const { jobsFromEnv } = await import("./opengrep-scan.ts");
    expect(jobsFromEnv({})).toBe(5);
    expect(jobsFromEnv({ CI_LOKAL_CPUS: "3" })).toBe(3);
    expect(jobsFromEnv({ CI_LOKAL_CPUS: "x" })).toBe(5);
    expect(jobsFromEnv({ CI_LOKAL_CPUS: "0" })).toBe(5);
  });
});

describe("aturan workflow GitHub Actions", () => {
  test("yaml/github-actions termasuk direktori aturan tersalin", () => {
    expect([...RULES_DIRS]).toEqual([
      "javascript",
      "typescript",
      "yaml/github-actions"
    ]);
  });

  test("fixture uji aturan YAML bukan berkas aturan", () => {
    expect(isRuleFile("run-shell-injection.yaml")).toBe(true);
    expect(isRuleFile("third-party-action-not-pinned-to-commit-sha.yml")).toBe(
      true
    );
    expect(isRuleFile("run-shell-injection.test.yaml")).toBe(false);
    expect(isRuleFile("curl-eval.fixed.yaml")).toBe(false);
    expect(isRuleFile("README.md")).toBe(false);
  });

  test("id aturan yaml dinormalisasi seperti aturan lain", () => {
    expect(
      normalizeRuleId(
        "tmp.x.tools.ci.sast.rules.yaml.github-actions.security.run-shell-injection"
      )
    ).toBe("yaml.github-actions.security.run-shell-injection");
    expect(
      normalizeRuleId("home.u.rules.yaml.github-actions.security.curl-eval")
    ).toBe("yaml.github-actions.security.curl-eval");
  });
});

// ---------------------------------------------------------------- verifikasi tanda tangan OpenGrep (aturan 17)

describe("tanda tangan OpenGrep", () => {
  test("spek cosign memakai identitas workflow rolling-release persis dan penerbit GitHub Actions", async () => {
    const {
      spekOpengrep,
      OPENGREP_ASSETS,
      OPENGREP_IDENTITAS,
      OPENGREP_PENERBIT,
      OPENGREP_VERSION
    } = await import("./opengrep-scan");
    const { periksaSpek } = await import("../l1/verifikasi-tanda-tangan");
    expect(OPENGREP_IDENTITAS).toBe(
      "https://github.com/opengrep/opengrep/.github/workflows/rolling-release.yml@refs/heads/main"
    );
    expect(OPENGREP_PENERBIT).toBe(
      "https://token.actions.githubusercontent.com"
    );
    for (const pin of Object.values(OPENGREP_ASSETS)) {
      expect(pin.sigSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pin.certSha256).toMatch(/^[0-9a-f]{64}$/);
      const s = spekOpengrep(pin);
      expect(periksaSpek(s)).toEqual([]);
      expect(s.sig.url).toBe(
        `https://github.com/opengrep/opengrep/releases/download/${OPENGREP_VERSION}/${pin.asset}.sig`
      );
      expect(s.cert.url).toBe(
        `https://github.com/opengrep/opengrep/releases/download/${OPENGREP_VERSION}/${pin.asset}.cert`
      );
    }
  });

  test("tanda tangan ditolak: binary tidak masuk cache dan unduhan sementara dibuang", async () => {
    const { ensureOpengrep, OPENGREP_ASSETS } = await import("./opengrep-scan");
    const { mkdtempSync, existsSync, rmSync, readdirSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { arch } = await import("node:os");
    if (arch() !== "x64" && arch() !== "arm64") return;
    const pin = OPENGREP_ASSETS[arch()]!;
    // Unduhan palsu lolos sha256 hanya bila sha cocok; di sini sha256 pasti tidak cocok sehingga ditolak lebih awal.
    const dir = mkdtempSync(join(tmpdir(), "og-uji-"));
    try {
      await expect(
        ensureOpengrep(dir, {
          unduh: async () => new TextEncoder().encode("palsu")
        })
      ).rejects.toThrow(/Checksum OpenGrep tidak cocok/);
      expect(existsSync(join(dir, "opengrep"))).toBe(false);
      expect(existsSync(join(dir, "opengrep.part"))).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
      expect(pin.asset).toMatch(/^opengrep_linux_/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OpenGrep: cache hit memverifikasi tanda tangan", () => {
  const enc = (t: string): Uint8Array => new TextEncoder().encode(t);
  const hash = (t: string): string =>
    new Bun.CryptoHasher("sha256").update(t).digest("hex");
  const BINER = "#!/bin/sh\necho opengrep\n";
  const pinUji = {
    asset: "opengrep_uji",
    sha256: hash(BINER),
    sigSha256: hash("sig"),
    certSha256: hash("cert")
  };
  const cosign = { exe: "/x/cosign", versi: "v3.1.4", sha256: "c".repeat(64) };
  const unduh = async (url: string): Promise<Uint8Array> =>
    url.endsWith(".sig")
      ? enc("sig")
      : url.endsWith(".cert")
        ? enc("cert")
        : enc("lain");
  const sementara: string[] = [];
  async function cache(opsi: { catatan?: string } = {}): Promise<string> {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const d = mkdtempSync(join(tmpdir(), "og-cache-"));
    sementara.push(d);
    writeFileSync(join(d, "opengrep"), BINER);
    if (opsi.catatan !== undefined)
      writeFileSync(join(d, "verifikasi.json"), opsi.catatan);
    return d;
  }
  function jalankanPalsu(hasil: { kode: number; stdout: string }) {
    const panggilan: string[][] = [];
    return {
      panggilan,
      jalankan: async (argv: string[]) => (
        panggilan.push(argv),
        { kode: hasil.kode, stdout: hasil.stdout, stderr: "" }
      )
    };
  }
  afterAll(() => {
    for (const d of sementara) rmSync(d, { recursive: true, force: true });
  });
  async function catatanSah(
    sha: string,
    ubah: Record<string, unknown> = {}
  ): Promise<string> {
    const { spekOpengrep } = await import("./opengrep-scan");
    return JSON.stringify({
      binerSha256: sha,
      versi: "v2.1.0",
      diverifikasi: "2026-01-01T00:00:00Z",
      hasil: {
        jenis: "cosign-blob-cert",
        mode: "online-rekor-tuf",
        identitas: spekOpengrep(pinUji).identitas,
        pemverifikasi: {
          alat: "cosign",
          versi: "v3.1.4",
          sha256: "c".repeat(64)
        },
        rincian: ["x"],
        ...ubah
      }
    });
  }

  test("cache hit tanpa catatan: verifikasi cosign dijalankan atas biner di cache lalu dicatat", async () => {
    const { ensureOpengrep } = await import("./opengrep-scan");
    const { readFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = await cache();
    const f = jalankanPalsu({ kode: 0, stdout: "Verified OK\n" });
    const exe = await ensureOpengrep(dir, {
      pin: pinUji,
      cosign,
      unduh,
      jalankan: f.jalankan
    });
    expect(exe).toBe(join(dir, "opengrep"));
    expect(f.panggilan.length).toBe(1);
    expect(f.panggilan[0]).toContain("verify-blob");
    expect(f.panggilan[0]).toContain(join(dir, "opengrep"));
    expect(
      JSON.parse(readFileSync(join(dir, "verifikasi.json"), "utf8")).binerSha256
    ).toBe(pinUji.sha256);
    expect(existsSync(`${exe}.part`)).toBe(false);
    // pemakaian berikutnya: catatan cocok, tanpa verifikasi
    const g = jalankanPalsu({ kode: 0, stdout: "Verified OK\n" });
    await ensureOpengrep(dir, {
      pin: pinUji,
      cosign,
      unduh,
      jalankan: g.jalankan
    });
    expect(g.panggilan.length).toBe(0);
  });

  test("verifikasi gagal: Error, biner tidak dipakai, cache tidak dihapus, catatan tidak ditulis", async () => {
    const { ensureOpengrep } = await import("./opengrep-scan");
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = await cache();
    const f = jalankanPalsu({
      kode: 1,
      stdout: "Error: none of the expected identities matched"
    });
    await expect(
      ensureOpengrep(dir, { pin: pinUji, cosign, unduh, jalankan: f.jalankan })
    ).rejects.toThrow(/GAGAL/);
    expect(f.panggilan.length).toBe(1);
    expect(existsSync(join(dir, "opengrep"))).toBe(true);
    expect(existsSync(join(dir, "verifikasi.json"))).toBe(false);
  });

  test("catatan cocok: tidak memicu verifikasi", async () => {
    const { ensureOpengrep } = await import("./opengrep-scan");
    const dir = await cache({ catatan: await catatanSah(pinUji.sha256) });
    const f = jalankanPalsu({ kode: 1, stdout: "tidak boleh dipanggil" });
    await ensureOpengrep(dir, {
      pin: pinUji,
      cosign,
      unduh,
      jalankan: f.jalankan
    });
    expect(f.panggilan.length).toBe(0);
  });

  test("catatan untuk sha256 lain, rusak, atau beridentitas lain: memicu verifikasi", async () => {
    const { ensureOpengrep } = await import("./opengrep-scan");
    const isi = [
      await catatanSah("a".repeat(64)),
      "{rusak",
      await catatanSah(pinUji.sha256, {
        identitas:
          "https://github.com/penyerang/x/.github/workflows/a.yml@refs/heads/main"
      })
    ];
    for (const catatan of isi) {
      const dir = await cache({ catatan });
      const f = jalankanPalsu({ kode: 0, stdout: "Verified OK\n" });
      await ensureOpengrep(dir, {
        pin: pinUji,
        cosign,
        unduh,
        jalankan: f.jalankan
      });
      expect(f.panggilan.length).toBe(1);
    }
  });

  test("sha256 biner di cache salah: ditolak dan jalur unduhan (bukan dipakai begitu saja)", async () => {
    const { ensureOpengrep } = await import("./opengrep-scan");
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = await cache();
    writeFileSync(join(dir, "opengrep"), "diganti");
    const f = jalankanPalsu({ kode: 0, stdout: "Verified OK\n" });
    await expect(
      ensureOpengrep(dir, {
        pin: pinUji,
        cosign,
        unduh: async () => enc("palsu"),
        jalankan: f.jalankan
      })
    ).rejects.toThrow(/Checksum OpenGrep tidak cocok/);
    expect(f.panggilan.length).toBe(0);
  });
});

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GENERATED_BUNDLES } from "../../../scripts/lib/generated-bundles";
import {
  assertNoAdditions,
  bundleExcludes,
  dikecualikanPola,
  masalahCakupanBundle,
  buildFindings,
  createBaseline,
  diffBaseline,
  fatalEngineErrors,
  fingerprintOf,
  normalizeLine,
  normalizePath,
  normalizeRuleId,
  main,
  normalkanAkhirBaris,
  masalahJumlahManifest,
  parseArgs,
  parseBaseline,
  tidyBaseline,
  type Baseline,
  type EngineError,
  type RawResult,
  isRuleFile,
  bangkitkanManifest,
  masalahSumber,
  MANIFEST_PATH,
  muatManifest,
  parseManifest,
  renderManifest,
  verifikasiAturanUpstream,
  type ManifestAturan,
  RULES_COMMIT,
  RULES_DIRS,
  RULES_UPSTREAM_FILES,
  RULES_UPSTREAM_JSTS,
  RULES_UPSTREAM_GHA,
  punyaWorkflowGithub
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
  const dalam = { root: "/repo", aturan: "/repo/tools/ci/sast/rules" };

  test("hanya galat aturan yang fatal", () => {
    expect(
      fatalEngineErrors([{ type: "PartialParsing" }, { type: "Lexical error" }])
    ).toHaveLength(0);
    expect(
      fatalEngineErrors([{ type: "InvalidRuleSchemaError" }])
    ).toHaveLength(1);
  });

  test("galat pemuatan aturan atau pola menggagalkan (bentuk teramati dari OpenGrep v2.1.0)", () => {
    const bentuk: EngineError[] = [
      {
        type: "Rule parse error",
        level: "error",
        rule_id: "r.x",
        message: "Invalid pattern for JavaScript"
      },
      { type: "Pattern parse error", level: "error", message: "x" },
      {
        type: "InvalidRuleSchemaError",
        level: "error",
        rule_id: "r.y",
        path: "r/bad.yaml"
      },
      { type: "Invalid YAML", level: "error", path: "r/bad.yaml" },
      { type: ["PatternParseError", ["javascript"]], level: "error" }
    ];
    for (const e of bentuk)
      expect(fatalEngineErrors([e], dalam)).toHaveLength(1);
  });

  test("galat parse berkas sumber tetap catatan", () => {
    const sumber: EngineError[] = [
      { type: "Syntax error", level: "warn", path: "src/a.ts", message: "x" },
      { type: "Lexical error", level: "warn", path: "src/a.js" },
      { type: "Other syntax error", level: "warn", path: "src/a.py" },
      {
        type: ["PartialParsing", [{ path: "src/a.ts" }]],
        level: "warn",
        path: "src/a.ts"
      },
      {
        type: "Internal matching error",
        level: "warn",
        rule_id: "r.x",
        path: "src/a.ts"
      }
    ];
    expect(fatalEngineErrors(sumber, dalam)).toHaveLength(0);
  });

  test("galat dengan path di direktori aturan fatal walau jenisnya tak dikenal", () => {
    expect(
      fatalEngineErrors(
        [
          {
            type: "Aneh",
            level: "warn",
            path: "tools/ci/sast/rules/lokal/x.yaml"
          }
        ],
        dalam
      )
    ).toHaveLength(1);
    expect(
      fatalEngineErrors(
        [
          {
            type: "Aneh",
            level: "warn",
            path: "/repo/tools/ci/sast/rules/javascript/x.yaml"
          }
        ],
        dalam
      )
    ).toHaveLength(1);
    // direktori bersaudara bernama mirip bukan direktori aturan
    expect(
      fatalEngineErrors(
        [
          {
            type: "Syntax error",
            level: "warn",
            path: "tools/ci/sast/rules-lain/x.js"
          }
        ],
        dalam
      )
    ).toHaveLength(0);
  });

  test("level error dengan rule_id tanpa path (tingkat aturan) fatal; tanpa rule_id tidak", () => {
    expect(
      fatalEngineErrors(
        [{ type: "Aneh", level: "error", rule_id: "r.x" }],
        dalam
      )
    ).toHaveLength(1);
    expect(
      fatalEngineErrors([{ type: "Aneh", level: "error" }], dalam)
    ).toHaveLength(0);
  });
});

describe("manifest aturan upstream: verifikasi isi (gagal tertutup)", () => {
  const dir: string[] = [];
  afterAll(() => {
    for (const d of dir) rmSync(d, { recursive: true, force: true });
  });
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  /** Manifest sintetis kecil (tanpa jaringan): 2 JS, 1 TS, 2 GHA, dan LICENSE. */
  const ISI: Record<string, string> = {
    "javascript/a/satu.yaml": "rules: [a]\n",
    "javascript/b/dua.yml": "rules: [b]\n",
    "typescript/c/tiga.yaml": "rules: [c]\n",
    "yaml/github-actions/g1.yaml": "rules: [g1]\n",
    "yaml/github-actions/g2.yaml": "rules: [g2]\n"
  };
  const manifest: ManifestAturan = {
    versi: 1,
    commit: RULES_COMMIT,
    license: sha("lisensi\n"),
    berkas: Object.entries(ISI).map(([path, isi]) => ({
      path,
      sha256: sha(isi)
    }))
  };

  /** Salinan sintetis sesuai manifest; `ubah` dijalankan setelahnya untuk merusaknya. */
  function salinan(
    opsi: {
      tanpaGha?: boolean;
      lokal?: boolean;
      ubah?: (d: string) => void;
    } = {}
  ): string {
    const d = mkdtempSync(join(tmpdir(), "og-manifest-"));
    dir.push(d);
    for (const [p, isi] of Object.entries(ISI)) {
      if (opsi.tanpaGha && p.startsWith("yaml/")) continue;
      mkdirSync(dirname(join(d, p)), { recursive: true });
      writeFileSync(join(d, p), isi);
    }
    writeFileSync(join(d, "LICENSE"), "lisensi\n");
    writeFileSync(join(d, "SUMBER.md"), `- Commit: \`${RULES_COMMIT}\`\n`);
    if (opsi.lokal) {
      mkdirSync(join(d, "lokal"), { recursive: true });
      writeFileSync(join(d, "lokal", "larang-eval.yaml"), "rules: [x]\n");
    }
    opsi.ubah?.(d);
    return d;
  }

  test("salinan yang cocok lolos, dengan atau tanpa workflow", () => {
    expect(verifikasiAturanUpstream(salinan(), manifest)).toEqual([]);
    expect(
      verifikasiAturanUpstream(salinan(), manifest, { punyaWorkflow: false })
    ).toEqual([]);
    expect(
      verifikasiAturanUpstream(salinan(), manifest, { punyaWorkflow: true })
    ).toEqual([]);
  });

  test("satu berkas diubah isinya ditolak dan disebut pathnya", () => {
    const d = salinan({
      ubah: (x) =>
        writeFileSync(join(x, "javascript/a/satu.yaml"), "rules: []\n")
    });
    const m = verifikasiAturanUpstream(d, manifest);
    expect(m).toHaveLength(1);
    expect(m[0]).toContain("berubah: javascript/a/satu.yaml");
    expect(m[0]).toContain("berubah 1");
  });

  test("perubahan satu byte pun terdeteksi (aturan dilemahkan diam-diam)", () => {
    const d = salinan({
      ubah: (x) =>
        writeFileSync(join(x, "typescript/c/tiga.yaml"), "rules: [c]\n\n")
    });
    expect(verifikasiAturanUpstream(d, manifest).join(" ")).toContain(
      "berubah: typescript/c/tiga.yaml"
    );
  });

  test("satu berkas hilang ditolak", () => {
    const d = salinan({ ubah: (x) => rmSync(join(x, "javascript/b/dua.yml")) });
    const m = verifikasiAturanUpstream(d, manifest);
    expect(m).toHaveLength(1);
    expect(m[0]).toContain("hilang: javascript/b/dua.yml");
  });

  test("berkas asing di direktori upstream ditolak, di semua direktori wajib", () => {
    const d = salinan({
      ubah: (x) => {
        writeFileSync(join(x, "javascript/asing.yaml"), "rules: [evil]\n");
        mkdirSync(join(x, "typescript/baru"), { recursive: true });
        writeFileSync(join(x, "typescript/baru/lain.yml"), "rules: [evil]\n");
        writeFileSync(
          join(x, "yaml/github-actions/palsu.yaml"),
          "rules: [evil]\n"
        );
      }
    });
    const m = verifikasiAturanUpstream(d, manifest).join(" ");
    expect(m).toContain("asing 3");
    expect(m).toContain("asing: javascript/asing.yaml");
    expect(m).toContain("asing: typescript/baru/lain.yml");
    expect(m).toContain("asing: yaml/github-actions/palsu.yaml");
  });

  test("fixture uji atau berkas non-aturan di direktori upstream juga asing (tidak disalin sinkron)", () => {
    const d = salinan({
      ubah: (x) => writeFileSync(join(x, "javascript/a/satu.test.yaml"), "x\n")
    });
    expect(verifikasiAturanUpstream(d, manifest).join(" ")).toContain(
      "asing: javascript/a/satu.test.yaml"
    );
  });

  test("symlink di direktori upstream ditolak, baik sebagai pengganti berkas manifest maupun tambahan", () => {
    const luar = mkdtempSync(join(tmpdir(), "og-luar-"));
    dir.push(luar);
    writeFileSync(join(luar, "isi.yaml"), ISI["javascript/a/satu.yaml"]!);
    const pengganti = salinan({
      ubah: (x) => {
        rmSync(join(x, "javascript/a/satu.yaml"));
        symlinkSync(join(luar, "isi.yaml"), join(x, "javascript/a/satu.yaml"));
      }
    });
    expect(verifikasiAturanUpstream(pengganti, manifest).join(" ")).toContain(
      "berubah: javascript/a/satu.yaml"
    );
    const tambahan = salinan({
      ubah: (x) =>
        symlinkSync(join(luar, "isi.yaml"), join(x, "javascript/tautan.yaml"))
    });
    expect(verifikasiAturanUpstream(tambahan, manifest).join(" ")).toContain(
      "asing: javascript/tautan.yaml"
    );
  });

  test("berkas di lokal/ diabaikan", () => {
    expect(
      verifikasiAturanUpstream(salinan({ lokal: true }), manifest)
    ).toEqual([]);
    const d = salinan({
      lokal: true,
      ubah: (x) => {
        writeFileSync(join(x, "lokal", "lain.yaml"), "rules: [y]\n");
        writeFileSync(join(x, "lokal", "larang-eval.yaml"), "rules: []\n");
      }
    });
    expect(verifikasiAturanUpstream(d, manifest)).toEqual([]);
  });

  test("LICENSE berubah atau hilang ditolak", () => {
    expect(
      verifikasiAturanUpstream(
        salinan({
          ubah: (x) => writeFileSync(join(x, "LICENSE"), "lisensi lain\n")
        }),
        manifest
      ).join(" ")
    ).toContain("LICENSE berubah");
    expect(
      verifikasiAturanUpstream(
        salinan({ ubah: (x) => rmSync(join(x, "LICENSE")) }),
        manifest
      ).join(" ")
    ).toContain("LICENSE tidak ada");
  });

  test("repo tanpa workflow dan tanpa yaml/github-actions lolos", () => {
    const d = salinan({ tanpaGha: true });
    expect(
      verifikasiAturanUpstream(d, manifest, { punyaWorkflow: false })
    ).toEqual([]);
  });

  test("repo dengan workflow tanpa direktori yaml/github-actions ditolak (hilang)", () => {
    const d = salinan({ tanpaGha: true });
    const m = verifikasiAturanUpstream(d, manifest, { punyaWorkflow: true });
    expect(m.join(" ")).toContain("hilang: yaml/github-actions/g1.yaml");
    expect(m.join(" ")).toContain("hilang 2");
    // bawaan konservatif: dianggap punya workflow
    expect(verifikasiAturanUpstream(d, manifest).length).toBeGreaterThan(0);
  });

  test("direktori yaml/github-actions ada tetapi tidak utuh ditolak walau tanpa workflow", () => {
    const d = salinan({
      ubah: (x) => rmSync(join(x, "yaml/github-actions/g2.yaml"))
    });
    expect(
      verifikasiAturanUpstream(d, manifest, { punyaWorkflow: false }).join(" ")
    ).toContain("hilang: yaml/github-actions/g2.yaml");
  });

  test("hanya aturan lokal tidak pernah cukup; direktori tidak ada ditolak", () => {
    const d = mkdtempSync(join(tmpdir(), "og-manifest-"));
    dir.push(d);
    mkdirSync(join(d, "lokal"), { recursive: true });
    writeFileSync(join(d, "lokal", "larang-eval.yaml"), "rules: []\n");
    const m = verifikasiAturanUpstream(d, manifest, {
      punyaWorkflow: false
    }).join(" ");
    expect(m).toContain("LICENSE tidak ada");
    expect(m).toContain("hilang 3");
    expect(
      verifikasiAturanUpstream(join(tmpdir(), "og-tidak-ada-xyz"), manifest)
        .length
    ).toBeGreaterThan(0);
  });

  test("pesan memuat paling banyak 10 contoh plus jumlah total", () => {
    const d = salinan({
      ubah: (x) => {
        for (let i = 0; i < 25; i++)
          writeFileSync(join(x, "javascript", `asing${i}.yaml`), "x\n");
      }
    });
    const m = verifikasiAturanUpstream(d, manifest);
    expect(m).toHaveLength(1);
    expect(m[0]).toContain("25 berkas aturan upstream tidak sesuai manifest");
    expect(m[0]!.match(/asing: /g)).toHaveLength(10);
    expect(m[0]).toContain("dan 15 lainnya");
  });

  test("SUMBER.md hilang atau commit tidak cocok ditolak", () => {
    expect(masalahSumber(salinan())).toEqual([]);
    expect(
      masalahSumber(
        salinan({ ubah: (x) => rmSync(join(x, "SUMBER.md")) })
      ).join(" ")
    ).toContain("SUMBER.md tidak ada");
    expect(
      masalahSumber(
        salinan({
          ubah: (x) =>
            writeFileSync(join(x, "SUMBER.md"), "- Commit: `0000000`\n")
        })
      ).join(" ")
    ).toContain("tidak menyebut commit terpin");
  });

  test("bangkitkanManifest dan renderManifest menghasilkan manifest yang lolos verifikasi dirinya sendiri", () => {
    const d = salinan({
      ubah: (x) => {
        writeFileSync(join(x, "javascript/a/satu.test.yaml"), "fixture\n");
        writeFileSync(join(x, "javascript/a/satu.fixed.yaml"), "fixture\n");
      }
    });
    const m = bangkitkanManifest(d, RULES_COMMIT);
    expect(m.berkas.map((e) => e.path)).toEqual(Object.keys(ISI).sort());
    expect(m.license).toBe(manifest.license);
    expect(JSON.parse(renderManifest(m))).toEqual(m);
    // fixture bukan aturan: tidak masuk manifest, jadi dianggap asing bila ada di salinan
    expect(verifikasiAturanUpstream(d, m).join(" ")).toContain(
      "asing: javascript/a/satu.test.yaml"
    );
  });

  /** Manifest sintetis utuh (203 JS/TS + 9 GHA) beserta isi berkasnya. */
  function penuh(jsts = RULES_UPSTREAM_JSTS, gha = RULES_UPSTREAM_GHA) {
    const isi: Record<string, string> = {};
    for (let i = 0; i < jsts; i++)
      isi[`${i % 2 ? "typescript" : "javascript"}/g${i % 7}/r${i}.yaml`] =
        `rules: [r${i}]\n`;
    for (let i = 0; i < gha; i++)
      isi[`yaml/github-actions/w${i}.yaml`] = `rules: [w${i}]\n`;
    const m = {
      versi: 1,
      commit: RULES_COMMIT,
      license: sha("l"),
      berkas: Object.entries(isi).map(([path, t]) => ({ path, sha256: sha(t) }))
    };
    return { isi, m };
  }
  function tulisSalinan(isi: Record<string, string>): string {
    const d = mkdtempSync(join(tmpdir(), "og-manifest-"));
    dir.push(d);
    for (const [p, t] of Object.entries(isi)) {
      mkdirSync(dirname(join(d, p)), { recursive: true });
      writeFileSync(join(d, p), t);
    }
    writeFileSync(join(d, "LICENSE"), "l");
    writeFileSync(join(d, "SUMBER.md"), `- Commit: \`${RULES_COMMIT}\`\n`);
    return d;
  }

  test("parseManifest menolak bentuk rusak, path berbahaya, dan entri ganda", () => {
    const { m: sah } = penuh();
    expect(parseManifest(sah).berkas).toHaveLength(RULES_UPSTREAM_FILES);
    expect(() => parseManifest(null)).toThrow();
    expect(() => parseManifest({ ...sah, versi: 2 })).toThrow();
    expect(() => parseManifest({ ...sah, commit: "abc" })).toThrow();
    expect(() => parseManifest({ ...sah, license: "x" })).toThrow();
    const ganti = (e: { path: string; sha256: string }) => ({
      ...sah,
      berkas: [e, ...sah.berkas.slice(1)]
    });
    expect(() =>
      parseManifest(ganti({ path: "javascript/x.yaml", sha256: "x" }))
    ).toThrow(/tidak sah/);
    expect(() =>
      parseManifest(ganti({ path: "../x.yaml", sha256: sha("x") }))
    ).toThrow(/path tidak sah/);
    expect(() =>
      parseManifest(
        ganti({ path: "javascript/../../x.yaml", sha256: sha("x") })
      )
    ).toThrow(/path tidak sah/);
    expect(() =>
      parseManifest(ganti({ path: "/javascript/x.yaml", sha256: sha("x") }))
    ).toThrow(/path tidak sah/);
    expect(() =>
      parseManifest(ganti({ path: "lokal/x.yaml", sha256: sha("x") }))
    ).toThrow(/path tidak sah/);
    expect(() =>
      parseManifest({ ...sah, berkas: [...sah.berkas, sah.berkas[0]] })
    ).toThrow(/path ganda/);
  });

  test("parseManifest menolak manifest parsial: 202 JS/TS atau 8 GHA", () => {
    expect(() => parseManifest(penuh(RULES_UPSTREAM_JSTS - 1).m)).toThrow(
      /jumlah entri tidak utuh/
    );
    expect(() =>
      parseManifest(penuh(RULES_UPSTREAM_JSTS, RULES_UPSTREAM_GHA - 1).m)
    ).toThrow(/jumlah entri tidak utuh/);
    expect(() => parseManifest(penuh(RULES_UPSTREAM_JSTS + 1).m)).toThrow(
      /jumlah entri tidak utuh/
    );
    expect(() => parseManifest(penuh(RULES_UPSTREAM_JSTS, 0).m)).toThrow(
      /jumlah entri tidak utuh/
    );
    expect(masalahJumlahManifest(penuh().m.berkas)).toBeNull();
  });

  test("muatManifest menolak berkas hilang, commit beda, dan manifest parsial", () => {
    const d = mkdtempSync(join(tmpdir(), "og-manifest-"));
    dir.push(d);
    const { m } = penuh();
    expect(() => muatManifest(join(d, "tidak-ada.json"))).toThrow(/tidak ada/);
    const lain = join(d, "lain.json");
    writeFileSync(lain, JSON.stringify({ ...m, commit: "0".repeat(40) }));
    expect(() => muatManifest(lain)).toThrow(/naikkan keduanya bersama/);
    const parsial = join(d, "parsial.json");
    writeFileSync(parsial, JSON.stringify(penuh(RULES_UPSTREAM_JSTS - 1).m));
    expect(() => muatManifest(parsial)).toThrow(/jumlah entri tidak utuh/);
    const sah = join(d, "sah.json");
    writeFileSync(sah, JSON.stringify(m));
    expect(muatManifest(sah).commit).toBe(RULES_COMMIT);
  });

  test("--manifest parsial dan salinan subset yang sama ditolak dengan kode 2 sebelum mesin jalan", async () => {
    const { isi, m } = penuh(RULES_UPSTREAM_JSTS - 1);
    const salin = tulisSalinan(isi);
    const mf = join(salin, "parsial.manifest.json");
    writeFileSync(mf, JSON.stringify(m));
    // salinan subset itu sendiri lolos terhadap manifest parsial (itulah celahnya) ...
    expect(verifikasiAturanUpstream(salin, m as ManifestAturan)).toEqual([]);
    // ... tetapi jalur nyata menolaknya
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        await main(["--root", salin, "--aturan", salin, "--manifest", mf])
      ).toBe(2);
      expect(err.mock.calls.flat().join(" ")).toContain(
        "jumlah entri tidak utuh"
      );
    } finally {
      err.mockRestore();
    }
  });

  test("normalkanAkhirBaris: CRLF menjadi LF, \\r tunggal tetap, berkas LF tidak berubah", () => {
    const b = (t: string) => Buffer.from(t, "latin1");
    expect(normalkanAkhirBaris(b("a\r\nb\r\n")).toString("latin1")).toBe(
      "a\nb\n"
    );
    expect(normalkanAkhirBaris(b("a\rb\n")).toString("latin1")).toBe("a\rb\n");
    expect(normalkanAkhirBaris(b("a\r\r\nb")).toString("latin1")).toBe(
      "a\r\nb"
    );
    expect(normalkanAkhirBaris(b("a\nb\n")).toString("latin1")).toBe("a\nb\n");
    expect(normalkanAkhirBaris(b("")).length).toBe(0);
  });

  test("salinan berakhir baris CRLF lolos terhadap manifest LF; perubahan isi dan \\r tunggal tetap ditolak", () => {
    const crlf = salinan({
      ubah: (x) => {
        for (const [p, t] of Object.entries(ISI))
          writeFileSync(join(x, p), t.replace(/\n/g, "\r\n"));
        writeFileSync(join(x, "LICENSE"), "lisensi\r\n");
      }
    });
    expect(verifikasiAturanUpstream(crlf, manifest)).toEqual([]);
    const isiLain = salinan({
      ubah: (x) =>
        writeFileSync(join(x, "javascript/a/satu.yaml"), "rules: [z]\r\n")
    });
    expect(verifikasiAturanUpstream(isiLain, manifest).join(" ")).toContain(
      "berubah: javascript/a/satu.yaml"
    );
    const cr = salinan({
      ubah: (x) =>
        writeFileSync(join(x, "javascript/a/satu.yaml"), "rules: [a]\r")
    });
    expect(verifikasiAturanUpstream(cr, manifest).join(" ")).toContain(
      "berubah: javascript/a/satu.yaml"
    );
    // bangkitkan dari checkout CRLF menghasilkan hash yang sama dengan checkout LF
    const m = bangkitkanManifest(crlf, RULES_COMMIT);
    expect(m.berkas).toEqual(
      manifest.berkas.map((e) => e).sort((a, b) => (a.path < b.path ? -1 : 1))
    );
    expect(m.license).toBe(manifest.license);
  });

  test("manifest template sungguhan: 212 entri (203 JS/TS + 9 GHA), commit sama dengan RULES_COMMIT", () => {
    const m = muatManifest();
    expect(m.commit).toBe(RULES_COMMIT);
    expect(m.berkas).toHaveLength(RULES_UPSTREAM_FILES);
    expect(
      m.berkas.filter((e) => /^(javascript|typescript)\//.test(e.path))
    ).toHaveLength(RULES_UPSTREAM_JSTS);
    expect(
      m.berkas.filter((e) => e.path.startsWith("yaml/github-actions/"))
    ).toHaveLength(RULES_UPSTREAM_GHA);
    expect(RULES_UPSTREAM_JSTS + RULES_UPSTREAM_GHA).toBe(RULES_UPSTREAM_FILES);
    expect(m.berkas.every((e) => isRuleFile(e.path.split("/").pop()!))).toBe(
      true
    );
    expect(m.berkas.map((e) => e.path)).toEqual(
      [...m.berkas.map((e) => e.path)].sort()
    );
  });

  test("manifest sungguhan mencakup berkas .yml di typescript/aws-cdk (5 berkas)", () => {
    expect(
      muatManifest().berkas.filter(
        (e) =>
          e.path.startsWith("typescript/aws-cdk/") && e.path.endsWith(".yml")
      )
    ).toHaveLength(5);
  });
});

describe("parseArgs: manifest", () => {
  test("subperintah manifest, --tulis, dan --manifest", () => {
    const o = parseArgs(["manifest", "--tulis", "--manifest", "m.json"], "/c");
    expect(o.command).toBe("manifest");
    expect(o.tulis).toBe(true);
    expect(o.manifest).toBe("/c/m.json");
    const b = parseArgs([], "/c");
    expect(b.tulis).toBe(false);
    expect(b.manifest).toBe(MANIFEST_PATH);
  });
});

describe("deteksi workflow GitHub Actions", () => {
  const dir: string[] = [];
  afterAll(() => {
    for (const d of dir) rmSync(d, { recursive: true, force: true });
  });

  test("deteksi workflow GitHub Actions", () => {
    const r = mkdtempSync(join(tmpdir(), "og-root-"));
    dir.push(r);
    expect(punyaWorkflowGithub(r)).toBe(false);
    mkdirSync(join(r, ".github", "workflows"), { recursive: true });
    expect(punyaWorkflowGithub(r)).toBe(false);
    writeFileSync(join(r, ".github", "workflows", "README.md"), "x\n");
    expect(punyaWorkflowGithub(r)).toBe(false);
    writeFileSync(
      join(r, ".github", "workflows", "keamanan.yml"),
      "on: push\n"
    );
    expect(punyaWorkflowGithub(r)).toBe(true);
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

// ---------------------------------------------------------------- bundle ter-build (Issue #1853)

describe("pengecualian bundle ter-build (Issue #1853)", () => {
  const SRC = "src/lib/ui/x.ts";
  const OUT = "public/js/x.js";
  const reg = [{ source: SRC, output: OUT, buildScript: "build:x" }];
  const BANNER = `/* GENERATED — do not edit.\n * Source: ${SRC}\n */\nvar a=1;`;

  function fixture(opsi: {
    banner?: string;
    sumber?: boolean;
    keluaran?: boolean;
    scripts?: Record<string, string>;
  }): string {
    const root = mkdtempSync(join(tmpdir(), "bundle-excl-"));
    dirsToClean.push(root);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        scripts: opsi.scripts ?? {
          "build:x": "bun x",
          "build:x:check": "bun x --check",
          check: "bun run lint && bun run build:x:check && bun run test"
        }
      })
    );
    if (opsi.sumber !== false) {
      mkdirSync(join(root, dirname(SRC)), { recursive: true });
      writeFileSync(join(root, SRC), "export const a = 1;\n");
    }
    if (opsi.keluaran !== false) {
      mkdirSync(join(root, dirname(OUT)), { recursive: true });
      writeFileSync(join(root, OUT), opsi.banner ?? BANNER);
    }
    return root;
  }
  const dirsToClean: string[] = [];
  afterAll(() => {
    for (const d of dirsToClean) rmSync(d, { recursive: true, force: true });
  });

  test("registry nyata: eksplisit per berkas, tanpa masalah di repo ini", async () => {
    const r = bundleExcludes(join(import.meta.dir, "../../.."));
    expect(r.masalah).toEqual([]);
    expect(r.excludes).toEqual(["public/js/blog-preview-overlay.js"]);
    expect(GENERATED_BUNDLES.length).toBeGreaterThan(0);
  });

  test("bundle sah: hanya keluaran yang dikecualikan", () => {
    const r = bundleExcludes(fixture({}), [], reg);
    expect(r.masalah).toEqual([]);
    expect(r.excludes).toEqual([OUT]);
  });

  test("MUTASI: pelebaran ke berkas non-bundle (tanpa spanduk) memerah", () => {
    const r = bundleExcludes(
      fixture({ banner: "export const handWritten = 1;\n" }),
      [],
      reg
    );
    expect(r.masalah.join()).toContain("bukan bundle ter-build terdaftar");
  });

  test("MUTASI: spanduk menyebut sumber LAIN memerah", () => {
    const r = bundleExcludes(
      fixture({ banner: "/* GENERATED\n * Source: src/other.ts */" }),
      [],
      reg
    );
    expect(r.masalah.join()).toContain("bukan bundle ter-build terdaftar");
  });

  test("MUTASI: glob atau direktori di registry memerah", () => {
    for (const output of [
      "public/js/*.js",
      "public/js/",
      "public/js",
      "../x.js",
      "/etc/x.js"
    ]) {
      const r = bundleExcludes(
        fixture({}),
        [],
        [{ source: SRC, output, buildScript: "b" }]
      );
      expect(r.masalah.length).toBeGreaterThan(0);
      expect(r.excludes).toEqual([]);
    }
  });

  test("MUTASI: sumber tidak ada memerah", () => {
    const r = bundleExcludes(fixture({ sumber: false }), [], reg);
    expect(r.masalah.join()).toContain("tidak ada");
    expect(r.excludes).toEqual([]);
  });

  test("MUTASI: sumber ikut dikecualikan (--exclude, DEFAULT, bundle lain) memerah", () => {
    const root = fixture({});
    for (const tambahan of ["src/lib/ui", "x.ts", "src", "src/lib/ui/x.ts"]) {
      expect(bundleExcludes(root, [tambahan], reg).masalah.join()).toContain(
        "tidak ikut dipindai"
      );
    }
    const dalamDefault = [
      { source: "dist/x.ts", output: OUT, buildScript: "b" }
    ];
    expect(
      bundleExcludes(
        (() => {
          const r = fixture({
            banner: "/* GENERATED\n * Source: dist/x.ts */"
          });
          mkdirSync(join(r, "dist"), { recursive: true });
          writeFileSync(join(r, "dist/x.ts"), "");
          return r;
        })(),
        [],
        dalamDefault
      ).masalah.join()
    ).toContain("tidak ikut dipindai");
    const rantai = [
      { source: SRC, output: OUT, buildScript: "b" },
      { source: OUT, output: "public/js/y.js", buildScript: "b" }
    ];
    const rr = fixture({});
    writeFileSync(
      join(rr, "public/js/y.js"),
      `/* GENERATED\n * Source: ${OUT} */`
    );
    expect(bundleExcludes(rr, [], rantai).masalah.join()).toContain(
      "adalah keluaran terdaftar"
    );
  });

  test("MUTASI: spanduk palsu + buildScript tak ada di package.json memerah", () => {
    const r = bundleExcludes(
      fixture({ scripts: { check: "bun run lint" } }),
      [],
      [{ source: SRC, output: OUT, buildScript: "nope:does-not-exist" }]
    );
    expect(r.masalah.join()).toContain(
      'skrip package.json "nope:does-not-exist" tidak ada'
    );
    expect(r.masalah.join()).toContain('"nope:does-not-exist:check" tidak ada');
  });

  test("MUTASI: :check ada tetapi tidak di rantai check memerah", () => {
    const r = bundleExcludes(
      fixture({
        scripts: {
          "build:x": "a",
          "build:x:check": "b",
          check: "bun run lint && bun run build:x:check-other"
        }
      }),
      [],
      reg
    );
    expect(r.masalah.join()).toContain("tidak ada di rantai");
    const r2 = bundleExcludes(
      fixture({
        scripts: { "build:x": "a", "build:x:check": "b", check: "bun run lint" }
      }),
      [],
      reg
    );
    expect(r2.masalah.join()).toContain("tidak ada di rantai");
  });

  test("MUTASI: tanpa package.json memerah", () => {
    const root = fixture({});
    rmSync(join(root, "package.json"));
    expect(bundleExcludes(root, [], reg).masalah.join()).toContain(
      "package.json tidak terbaca"
    );
  });

  test("MUTASI: keluaran tanpa direktori (--exclude mengambang) memerah", () => {
    const r = bundleExcludes(
      fixture({}),
      [],
      [{ source: SRC, output: "sw.js", buildScript: "build:x" }]
    );
    expect(r.masalah.join()).toContain('memuat direktori ("/")');
    expect(r.excludes).toEqual([]);
  });

  test("root tanpa kedua berkas: dilewati", () => {
    const r = bundleExcludes(
      mkdtempSync(join(tmpdir(), "bundle-kosong-")),
      [],
      reg
    );
    expect(r).toEqual({ excludes: [], masalah: [], bundles: [] });
  });

  test("bukti mesin: sumber terpindai dan keluaran tidak", () => {
    expect(masalahCakupanBundle([SRC, "a.ts"], reg)).toEqual([]);
    expect(masalahCakupanBundle(["a.ts"], reg).join()).toContain(
      "tidak terpindai"
    );
    expect(masalahCakupanBundle([SRC, OUT], reg).join()).toContain(
      "masih terpindai"
    );
  });

  test("dikecualikanPola: segmen, glob, awalan path", () => {
    expect(dikecualikanPola("a/node_modules/b.ts", ["node_modules"])).toBe(
      "node_modules"
    );
    expect(dikecualikanPola("public/a.min.js", ["*.min.js"])).toBe("*.min.js");
    expect(dikecualikanPola("src/a.ts", ["src/a.ts"])).toBe("src/a.ts");
    expect(dikecualikanPola("src/ab.ts", ["src/a"])).toBeUndefined();
    expect(dikecualikanPola("src/a.ts", ["dist"])).toBeUndefined();
  });
});

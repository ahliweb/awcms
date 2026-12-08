import { describe, expect, test } from "bun:test";
import {
  adalahPemblokir,
  bandingkanBaseline,
  beriFingerprint,
  buatBaseline,
  cocokPola,
  deteksiEkosistem,
  dikecualikan,
  EXCLUDE_BAWAAN,
  hitungPerTingkat,
  parseActionlint,
  parseArgs,
  parseBaseline,
  parseHadolint,
  parseKonfigurasi,
  parseShellcheck,
  parseZizmor,
  pastikanTanpaTambahan,
  rapikanBaseline,
  parseBandit,
  parsePhpstan,
  shebangShell,
  type TemuanMentah
} from "./jalankan-l1";

// Fixture sintetis kecil: bentuk keluaran JSON tiap alat (diamati pada versi terpin).
const ZIZMOR = JSON.stringify([
  {
    ident: "template-injection",
    desc: "code injection via template expansion",
    ignored: false,
    determinations: { severity: "High" },
    locations: [
      {
        symbolic: {
          key: { Local: { verbatim_path: ".github/workflows/a.yml" } },
          kind: "Hidden"
        },
        concrete: {
          location: { start_point: { row: 3, column: 1 } },
          feature: "run: |"
        }
      },
      {
        symbolic: {
          key: { Local: { verbatim_path: ".github/workflows/a.yml" } },
          kind: "Primary"
        },
        concrete: {
          location: { start_point: { row: 9, column: 6 } },
          feature: "run: echo ${{ github.head_ref }}"
        }
      }
    ]
  },
  {
    ident: "artipacked",
    desc: "credential persistence",
    ignored: false,
    determinations: { severity: "Medium" },
    locations: [
      {
        symbolic: {
          key: { Local: { verbatim_path: ".github/workflows/a.yml" } },
          kind: "Primary"
        },
        concrete: {
          location: { start_point: { row: 4, column: 8 } },
          feature: "uses: actions/checkout@abc"
        }
      }
    ]
  },
  {
    ident: "ditekan",
    desc: "ditekan komentar",
    ignored: true,
    determinations: { severity: "High" },
    locations: []
  }
]);
const ACTIONLINT = JSON.stringify([
  {
    message: 'property "x" is not defined\nsecond line',
    filepath: ".github/workflows/a.yml",
    line: 12,
    column: 9,
    kind: "expression"
  }
]);
const HADOLINT = JSON.stringify([
  {
    code: "DL3006",
    file: "Dockerfile",
    level: "warning",
    line: 1,
    column: 1,
    message: "Always tag the version of an image explicitly"
  },
  {
    code: "DL3000",
    file: "./Dockerfile",
    level: "error",
    line: 4,
    column: 1,
    message: "Use absolute WORKDIR."
  }
]);
const SHELLCHECK = JSON.stringify({
  comments: [
    {
      file: "ops/a.sh",
      line: 3,
      endLine: 3,
      column: 1,
      endColumn: 2,
      level: "error",
      code: 1072,
      message: "Unexpected token",
      fix: null
    },
    {
      file: "ops/a.sh",
      line: 5,
      endLine: 5,
      column: 1,
      endColumn: 2,
      level: "info",
      code: 2086,
      message: "Double quote to prevent globbing",
      fix: null
    }
  ]
});

describe("deteksi ekosistem dari daftar path", () => {
  const berkas = [
    "bun.lock",
    "apps/web/package-lock.json",
    "pom.xml",
    "requirements-dev.txt",
    ".github/workflows/ci.yml",
    ".github/workflows/rilis.yaml",
    ".github/workflows/catatan.md",
    ".github/workflows/sub/dalam.yml",
    "Dockerfile",
    "Dockerfile.production",
    "docker/app.Dockerfile",
    "docs/Dockerfile-catatan.md",
    "ops/jalan.sh",
    "ops/lama.bash",
    "bin/tanpa-ekstensi",
    "bin/bukan-shell",
    "LICENSE",
    "src/app.py",
    "src/Index.php",
    "node_modules/x/package-lock.json",
    "vendor/lib/ops.sh",
    "dist/bundel.py"
  ];
  const shebang = (p: string): string | undefined =>
    (
      ({
        "bin/tanpa-ekstensi": "#!/usr/bin/env bash",
        "bin/bukan-shell": "#!/usr/bin/env python3"
      }) as Record<string, string>
    )[p];
  const d = deteksiEkosistem(berkas, EXCLUDE_BAWAAN, shebang);

  test("lockfile OSV tanpa pom.xml dan tanpa path yang dikecualikan", () => {
    expect(d.lockfile).toEqual([
      "apps/web/package-lock.json",
      "bun.lock",
      "requirements-dev.txt"
    ]);
  });
  test("workflow hanya yml/yaml tepat di .github/workflows", () => {
    expect(d.workflow).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/rilis.yaml"
    ]);
  });
  test("Dockerfile, Dockerfile.*, dan *.Dockerfile", () => {
    expect(d.dockerfile).toEqual([
      "Dockerfile",
      "Dockerfile.production",
      "docker/app.Dockerfile"
    ]);
  });
  test("shell dari ekstensi dan dari shebang berkas tanpa ekstensi; vendor dan Dockerfile tidak ikut", () => {
    expect(d.shell).toEqual([
      "bin/tanpa-ekstensi",
      "ops/jalan.sh",
      "ops/lama.bash"
    ]);
  });
  test("Python dan PHP dideteksi, dist dikecualikan", () => {
    expect(d.python).toEqual(["src/app.py"]);
    expect(d.php).toEqual(["src/Index.php"]);
  });
  test("tanpa berkas satu pun ekosistem kosong", () => {
    const k = deteksiEkosistem([], EXCLUDE_BAWAAN);
    expect(Object.values(k).every((x) => x.length === 0)).toBe(true);
  });
  test("shebang sh dan bash dikenali, python tidak", () => {
    expect(shebangShell("#!/bin/sh")).toBe(true);
    expect(shebangShell("#!/usr/bin/env -S bash -e")).toBe(true);
    expect(shebangShell("#!/bin/bash -eu")).toBe(true);
    expect(shebangShell("#!/usr/bin/env python3")).toBe(false);
    expect(shebangShell("#!/bin/fish")).toBe(false);
  });
});

describe("pola pengecualian path", () => {
  test("nama segmen, awalan path, dan glob", () => {
    expect(cocokPola("a/node_modules/b/c.js", "node_modules")).toBe(true);
    expect(cocokPola("a/nodes/c.js", "node_modules")).toBe(false);
    expect(cocokPola("apps/cms/x.sh", "apps/cms")).toBe(true);
    expect(cocokPola("apps/cmsx/x.sh", "apps/cms")).toBe(false);
    expect(cocokPola("a/b/lib.min.js", "*.min.js")).toBe(true);
    expect(cocokPola("a/b/c/d.sh", "a/**/d.sh")).toBe(true);
    expect(cocokPola("a/b/d.sh", "a/*/d.sh")).toBe(true);
    expect(cocokPola("a/b/c/d.sh", "a/*/d.sh")).toBe(false);
    expect(dikecualikan("x/y.sh", ["z", "x"])).toBe(true);
  });
});

describe("parser keluaran alat", () => {
  test("zizmor: severity huruf kecil, lokasi Primary, baris berbasis 1, temuan ignored dibuang", () => {
    const t = parseZizmor(ZIZMOR);
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({
      alat: "zizmor",
      aturan: "template-injection",
      path: ".github/workflows/a.yml",
      line: 10,
      tingkat: "high"
    });
    expect(t[1]).toMatchObject({
      aturan: "artipacked",
      tingkat: "medium",
      line: 5
    });
  });
  test("actionlint: kind jadi aturan, pesan satu baris, semua tingkat error", () => {
    const t = parseActionlint(ACTIONLINT);
    expect(t).toEqual([
      {
        alat: "actionlint",
        aturan: "expression",
        path: ".github/workflows/a.yml",
        line: 12,
        col: 9,
        tingkat: "error",
        pesan: 'property "x" is not defined'
      }
    ]);
  });
  test("hadolint: kode, level, path dinormalkan", () => {
    const t = parseHadolint(HADOLINT);
    expect(t.map((x) => [x.aturan, x.tingkat, x.path])).toEqual([
      ["DL3006", "warning", "Dockerfile"],
      ["DL3000", "error", "Dockerfile"]
    ]);
  });
  test("shellcheck json1: kode jadi SCnnnn", () => {
    const t = parseShellcheck(SHELLCHECK);
    expect(t.map((x) => [x.aturan, x.tingkat])).toEqual([
      ["SC1072", "error"],
      ["SC2086", "info"]
    ]);
  });
  test("keluaran rusak atau bukan bentuk yang diharapkan melempar (gagal tertutup)", () => {
    expect(() => parseZizmor("bukan json")).toThrow();
    expect(() => parseActionlint("")).toThrow();
    expect(() => parseHadolint("{}")).toThrow();
    expect(() => parseShellcheck("[]")).toThrow();
  });
});

describe("pemblokir bawaan", () => {
  test("actionlint semua; zizmor high; hadolint error; shellcheck error", () => {
    expect(adalahPemblokir("actionlint", "error")).toBe(true);
    expect(adalahPemblokir("zizmor", "high")).toBe(true);
    expect(adalahPemblokir("zizmor", "medium")).toBe(false);
    expect(adalahPemblokir("hadolint", "error")).toBe(true);
    expect(adalahPemblokir("hadolint", "warning")).toBe(false);
    expect(adalahPemblokir("shellcheck", "error")).toBe(true);
    expect(adalahPemblokir("shellcheck", "info")).toBe(false);
    expect(adalahPemblokir("alat-lain", "error")).toBe(false);
  });
  test("hitung per tingkat", () => {
    expect(
      hitungPerTingkat([
        { tingkat: "error" },
        { tingkat: "info" },
        { tingkat: "error" }
      ])
    ).toEqual({ error: 2, info: 1 });
  });
});

describe("fingerprint dan baseline", () => {
  const sumber = (baris: string[]) => (path: string, line: number) =>
    path === "ops/a.sh" ? (baris[line - 1] ?? "") : "";
  const mentah = (line: number): TemuanMentah[] => [
    {
      alat: "shellcheck",
      aturan: "SC1072",
      path: "ops/a.sh",
      line,
      col: 1,
      tingkat: "error",
      pesan: "x"
    }
  ];

  test("stabil terhadap pergeseran baris dan perubahan whitespace, berubah bila teks berubah", () => {
    const a = beriFingerprint(
      mentah(2),
      sumber(["#!/bin/sh", "if [ x ]; then fi"])
    );
    const b = beriFingerprint(
      mentah(5),
      sumber(["", "", "", "#!/bin/sh", "   if   [ x ];  then fi"])
    );
    const c = beriFingerprint(
      mentah(2),
      sumber(["#!/bin/sh", "if [ y ]; then fi"])
    );
    expect(a[0]!.fingerprint).toBe(b[0]!.fingerprint);
    expect(a[0]!.fingerprint).not.toBe(c[0]!.fingerprint);
  });
  test("teks yang sama berulang mendapat indeks kemunculan berbeda", () => {
    const m: TemuanMentah[] = [...mentah(2), ...mentah(3)];
    const t = beriFingerprint(m, () => "rm -rf $x");
    expect(new Set(t.map((x) => x.fingerprint)).size).toBe(2);
  });
  test("teks bawaan alat (zizmor feature) dipakai tanpa membaca sumber", () => {
    const t = beriFingerprint(
      [
        {
          alat: "zizmor",
          aturan: "r",
          path: "p",
          line: 1,
          col: 1,
          tingkat: "high",
          pesan: "",
          teks: "uses: a@b"
        }
      ],
      () => {
        throw new Error("tidak boleh membaca sumber");
      }
    );
    expect(t[0]!.pemblokir).toBe(true);
  });

  const temuan = beriFingerprint(
    [
      ...mentah(2),
      {
        alat: "shellcheck",
        aturan: "SC2086",
        path: "ops/a.sh",
        line: 3,
        col: 1,
        tingkat: "info",
        pesan: "y"
      },
      {
        alat: "actionlint",
        aturan: "expression",
        path: ".github/workflows/a.yml",
        line: 1,
        col: 1,
        tingkat: "error",
        pesan: "z"
      }
    ],
    (p, l) => `${p}:${l}`
  );

  test("hanya pemblokir yang dibandingkan; di luar baseline = baru", () => {
    const kosong = bandingkanBaseline(temuan, { versi: 1, entri: [] });
    expect(kosong.baru).toHaveLength(2);
    const b = buatBaseline(temuan, "2026-12-01");
    expect(b.entri).toHaveLength(2);
    expect(
      b.entri.every((e) => e.alasan === "temuan lama saat adopsi 2026-12-01")
    ).toBe(true);
    const d = bandingkanBaseline(temuan, b);
    expect(d.baru).toHaveLength(0);
    expect(d.tercakup).toHaveLength(2);
    expect(d.basi).toHaveLength(0);
  });
  test("temuan baru di luar baseline memblokir; entri yang tak lagi muncul jadi basi", () => {
    const b = buatBaseline(temuan, "2026-12-01");
    const sebagian = temuan.filter((t) => t.alat !== "actionlint");
    const d = bandingkanBaseline(sebagian, b);
    expect(d.basi).toHaveLength(1);
    const tambah = beriFingerprint(
      [
        ...mentah(2),
        {
          alat: "shellcheck",
          aturan: "SC9999",
          path: "ops/b.sh",
          line: 1,
          col: 1,
          tingkat: "error",
          pesan: ""
        }
      ],
      (p, l) => `${p}:${l}`
    );
    expect(bandingkanBaseline(tambah, b).baru).toHaveLength(1);
  });
  test("rapikan hanya membuang entri basi dan tidak pernah menambah", () => {
    const b = buatBaseline(temuan, "2026-12-01");
    const { baseline, dibuang } = rapikanBaseline(
      b,
      temuan.filter((t) => t.alat === "actionlint")
    );
    expect(dibuang).toHaveLength(1);
    expect(baseline.entri).toHaveLength(1);
    // Temuan pemblokir baru yang muncul tidak ikut masuk.
    const lebih = rapikanBaseline(b, [
      ...temuan,
      ...beriFingerprint(
        [
          {
            alat: "hadolint",
            aturan: "DL1",
            path: "Dockerfile",
            line: 1,
            col: 1,
            tingkat: "error",
            pesan: ""
          }
        ],
        () => "FROM x"
      )
    ]);
    expect(lebih.baseline.entri).toHaveLength(b.entri.length);
    expect(() =>
      pastikanTanpaTambahan(b, {
        versi: 1,
        entri: [...b.entri, { ...b.entri[0]!, fingerprint: "baru" }]
      })
    ).toThrow(/TIDAK BOLEH bertambah/);
  });
  test("entri tanpa alasan, ganda, atau bentuk rusak ditolak", () => {
    const e = {
      alat: "shellcheck",
      aturan: "SC1",
      path: "p",
      fingerprint: "f",
      alasan: "ok"
    };
    expect(parseBaseline({ versi: 1, entri: [e] }).entri).toHaveLength(1);
    expect(() =>
      parseBaseline({ versi: 1, entri: [{ ...e, alasan: "" }] })
    ).toThrow(/alasan/);
    expect(() =>
      parseBaseline({ versi: 1, entri: [{ ...e, alasan: "   " }] })
    ).toThrow(/alasan/);
    expect(() => parseBaseline({ versi: 1, entri: [e, e] })).toThrow(/ganda/);
    expect(() => parseBaseline({ versi: 2, entri: [] })).toThrow();
    expect(() => parseBaseline(null)).toThrow();
  });
});

describe("konfigurasi repo dan argumen", () => {
  test("konfigurasi sah dan bawaan", () => {
    expect(parseKonfigurasi({ versi: 1 })).toEqual({
      exclude: [],
      actionlintShellcheck: false,
      perintah: {}
    });
    const k = parseKonfigurasi({
      versi: 1,
      exclude: ["apps/cms"],
      actionlintShellcheck: true,
      perintah: {
        bandit: ["bandit", "-r", "src"],
        phpstan: ["vendor/bin/phpstan", "analyse"]
      }
    });
    expect(k.exclude).toEqual(["apps/cms"]);
    expect(k.perintah.bandit).toEqual(["bandit", "-r", "src"]);
  });
  test("kolom tak dikenal, perintah kosong, atau alat tak dikenal ditolak", () => {
    expect(() => parseKonfigurasi({ versi: 1, lain: 1 })).toThrow(
      /tak dikenal/
    );
    expect(() =>
      parseKonfigurasi({ versi: 1, perintah: { bandit: [] } })
    ).toThrow(/kosong/);
    expect(() =>
      parseKonfigurasi({ versi: 1, perintah: { eslint: ["x"] } })
    ).toThrow(/tidak dikenal/);
    expect(() => parseKonfigurasi({ versi: 1, exclude: [""] })).toThrow();
    expect(() => parseKonfigurasi({ versi: 2 })).toThrow();
  });
  test("argumen: bawaan relatif terhadap --root, exclude berulang, opsi tak dikenal ditolak", () => {
    const o = parseArgs(
      [
        "scan",
        "--root",
        "/r",
        "--exclude",
        "a",
        "--exclude",
        "b",
        "--keluaran",
        "/k",
        "--lapor",
        "--maks-umur-hari",
        "7"
      ],
      "/cwd"
    );
    expect(o.root).toBe("/r");
    expect(o.baseline).toBe("/r/tools/ci/l1/baseline-l1.json");
    expect(o.konfigurasi).toBe("/r/tools/ci/l1/l1.config.json");
    expect(o.pengecualian).toBe("/r/tools/ci/l1/pengecualian.json");
    expect(o.exclude).toEqual(["a", "b"]);
    expect(o.lapor).toBe(true);
    expect(o.maksUmurHari).toBe(7);
    expect(parseArgs([], "/cwd").perintah).toBe("scan");
    expect(parseArgs(["baseline", "--buat"], "/cwd")).toMatchObject({
      perintah: "baseline",
      buat: true
    });
    expect(() => parseArgs(["--tak-dikenal"])).toThrow();
    expect(() => parseArgs(["--root"])).toThrow();
    expect(() => parseArgs(["--maks-umur-hari", "x"])).toThrow();
  });
});

// ---------------------------------------------------------------- Bandit dan PHPStan terpin

describe("parseBandit dan pemblokir", () => {
  const keluaran = (results: unknown[], errors: unknown[] = []) =>
    JSON.stringify({ errors, results, metrics: {} });
  test("tingkat dikodekan severity/confidence; hanya HIGH dengan confidence MEDIUM ke atas memblokir", () => {
    const m = parseBandit(
      keluaran([
        {
          filename: "./a.py",
          line_number: 3,
          issue_severity: "HIGH",
          issue_confidence: "HIGH",
          test_id: "B602",
          issue_text: "shell=True"
        },
        {
          filename: "b.py",
          line_number: 4,
          issue_severity: "HIGH",
          issue_confidence: "MEDIUM",
          test_id: "B324",
          issue_text: "md5"
        },
        {
          filename: "c.py",
          line_number: 5,
          issue_severity: "HIGH",
          issue_confidence: "LOW",
          test_id: "B999",
          issue_text: "ragu"
        },
        {
          filename: "d.py",
          line_number: 6,
          issue_severity: "MEDIUM",
          issue_confidence: "HIGH",
          test_id: "B301",
          issue_text: "pickle"
        },
        {
          filename: "e.py",
          line_number: 7,
          issue_severity: "LOW",
          issue_confidence: "HIGH",
          test_id: "B404",
          issue_text: "import"
        }
      ])
    );
    expect(m.map((x) => x.tingkat)).toEqual([
      "high/high",
      "high/medium",
      "high/low",
      "medium/high",
      "low/high"
    ]);
    expect(m[0]!.path).toBe("a.py");
    expect(m.map((x) => adalahPemblokir("bandit", x.tingkat))).toEqual([
      true,
      true,
      false,
      false,
      false
    ]);
  });
  test("berkas gagal diurai membuat run gagal tertutup", () => {
    expect(() =>
      parseBandit(keluaran([], [{ filename: "x.py", reason: "syntax error" }]))
    ).toThrow(/gagal memeriksa 1 berkas/);
  });
  test("keluaran bukan JSON atau tanpa results/errors ditolak", () => {
    expect(() => parseBandit("bukan json")).toThrow(/bukan JSON/);
    expect(() => parseBandit("{}")).toThrow(/results/);
  });
});

describe("parsePhpstan dan pemblokir", () => {
  test("path absolut dijadikan relatif, semua error memblokir, galat umum jadi temuan", () => {
    const teks = JSON.stringify({
      totals: { errors: 1, file_errors: 2 },
      files: {
        "/repo/app/A.php": {
          errors: 2,
          messages: [
            {
              message: "Call to undefined method X::y().",
              line: 10,
              identifier: "method.notFound"
            },
            { message: "Tanpa baris", line: null }
          ]
        }
      },
      errors: ["Ignored error pattern #x# was not matched in reported errors."]
    });
    const m = parsePhpstan(teks, "/repo");
    expect(m.map((x) => x.path)).toEqual([
      "app/A.php",
      "app/A.php",
      "(phpstan)"
    ]);
    expect(m[0]).toMatchObject({
      aturan: "method.notFound",
      line: 10,
      tingkat: "error"
    });
    expect(m[1]).toMatchObject({
      aturan: "phpstan",
      line: 0,
      teks: "Tanpa baris"
    });
    expect(m.every((x) => adalahPemblokir("phpstan", x.tingkat))).toBe(true);
  });
  test("JSON rusak atau tanpa files ditolak (galat alat, bukan lolos diam-diam)", () => {
    expect(() => parsePhpstan("bukan json", "/r")).toThrow(/bukan JSON/);
    expect(() => parsePhpstan("{}", "/r")).toThrow(/files/);
    expect(() => parsePhpstan(JSON.stringify({ files: [] }), "/r")).toThrow(
      /files/
    );
  });
  test("larik files kosong ({}) berarti tanpa temuan", () => {
    expect(
      parsePhpstan(JSON.stringify({ files: {}, errors: [] }), "/r")
    ).toEqual([]);
  });
});

describe("deteksi PHP", () => {
  test("templat Blade tidak dihitung sebagai PHP", () => {
    const d = deteksiEkosistem(
      ["app/A.php", "resources/views/x.blade.php"],
      EXCLUDE_BAWAAN
    );
    expect(d.php).toEqual(["app/A.php"]);
  });
});

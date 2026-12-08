/**
 * opengrep-scan.ts — leg SAST "bebas" (OpenGrep + aturan tersalin, tanpa registry).
 *
 * Standar lintas-portofolio internal DL-098. Subperintah:
 *   scan            (bawaan) jalankan OpenGrep, bandingkan dengan baseline, gerbang ERROR baru.
 *   baseline --buat     buat baseline (hanya bila belum ada) dari semua temuan ERROR saat ini.
 *   baseline --rapikan  buang entri basi dari baseline; tidak pernah menambah.
 *   sinkron-aturan  sinkron ulang salinan opengrep-rules pada commit terpin; hasilnya diverifikasi terhadap manifest.
  manifest        (pemelihara, bukan jalur CI) cek manifest hash aturan terpin terhadap upstream; --tulis membangkitkannya ulang.
 *
 * Exit: 0 lolos, 1 ada ERROR baru, 2 galat alat (gagal tertutup).
 * Runtime: Bun saja.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { arch, homedir, platform, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GENERATED_BUNDLES,
  type GeneratedBundle
} from "../../../scripts/lib/generated-bundles";
import {
  bacaCatatanVerifikasi,
  pasangAlat,
  tulisCatatanVerifikasi,
  verifikasiBinerCache,
  type Pengunduh
} from "../l1/pasang-alat-l1";
import {
  verifikasiArtefak,
  type HasilVerifikasi,
  type JalankanAnak,
  type PemverifikasiBiner,
  type SpekCosignBlobCert
} from "../l1/verifikasi-tanda-tangan";

// ---------------------------------------------------------------- pin (ubah sengaja, lihat README)

/** Naikkan hanya lewat prosedur README: unduh, cek digest release, uji, perbarui pin. */
export const OPENGREP_VERSION = "v2.1.0";
export const OPENGREP_ASSETS: Readonly<
  Record<
    string,
    { asset: string; sha256: string; sigSha256: string; certSha256: string }
  >
> = {
  x64: {
    asset: "opengrep_linux_x86",
    sha256: "d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974",
    sigSha256:
      "762eb7481a63cee1b545ac960892e34ee7e09295d8234dff9a290df161c2acda",
    certSha256:
      "79521096561c52bb71c911fc0ed3533a9cea3a98f2ca2cc4c5c15f9708611b56"
  },
  arm64: {
    asset: "opengrep_linux_aarch64",
    sha256: "3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092",
    sigSha256:
      "7d7188d32fcc16a2631477ab0ebe3f2e82e3b4c22143e26f2e1dd1fbd9786169",
    certSha256:
      "dc796cc000eb47e71c7e7408e8602fab9b46e0a01a79579d52dd58fc5ed23c11"
  }
};
/**
 * Identitas penandatangan OpenGrep (aturan 17, dicocokkan PERSIS): workflow rolling-release di cabang main milik opengrep,
 * penerbit OIDC GitHub Actions. Teramati dari sertifikat `.cert` rilis v2.1.0 (laporan riset §11a).
 */
export const OPENGREP_IDENTITAS =
  "https://github.com/opengrep/opengrep/.github/workflows/rolling-release.yml@refs/heads/main";
export const OPENGREP_PENERBIT = "https://token.actions.githubusercontent.com";

/** Spek verifikasi cosign untuk aset OpenGrep terpin. */
export function spekOpengrep(pin: {
  asset: string;
  sigSha256: string;
  certSha256: string;
}): SpekCosignBlobCert {
  const dasar = `https://github.com/opengrep/opengrep/releases/download/${OPENGREP_VERSION}/${pin.asset}`;
  return {
    jenis: "cosign-blob-cert",
    sig: { url: `${dasar}.sig`, sha256: pin.sigSha256 },
    cert: { url: `${dasar}.cert`, sha256: pin.certSha256 },
    identitas: OPENGREP_IDENTITAS,
    penerbit: OPENGREP_PENERBIT
  };
}
export const RULES_REPO = "https://github.com/opengrep/opengrep-rules.git";
export const RULES_COMMIT = "f1d2b562b414783763fd02a6ed2736eaed622efa";
/** `yaml/github-actions` menggantikan cakupan analisis workflow (keputusan pemilik 2026-11-27). */
export const RULES_DIRS = [
  "javascript",
  "typescript",
  "yaml/github-actions"
] as const;
/**
 * Jumlah berkas aturan upstream pada `RULES_COMMIT` (diukur dengan `sinkron-aturan` pada commit terpin):
 * 203 di `javascript/` + `typescript/` dan 9 di `yaml/github-actions/`. Standar (checklist "Aturan yang disalin persis
 * 212 berkas ... repo tanpa workflow boleh 203") mewajibkan 203 JS/TS selalu, dan 9 aturan workflow bila repo memuat
 * workflow GitHub Actions. Angka ini hanya dokumentasi dan pagar uji: yang menegakkan adalah manifest hash
 * (`rules.manifest.json`, lihat `verifikasiAturanUpstream`). Naikkan HANYA bersama `RULES_COMMIT` dan manifest
 * (README "Menaikkan commit aturan").
 */
export const RULES_UPSTREAM_JSTS = 203;
export const RULES_UPSTREAM_GHA = 9;
export const RULES_UPSTREAM_FILES = RULES_UPSTREAM_JSTS + RULES_UPSTREAM_GHA;

/** Repo memuat workflow GitHub Actions (`.github/workflows/*.yml|yaml`) di `root`. */
export function punyaWorkflowGithub(root: string): boolean {
  const d = join(root, ".github", "workflows");
  if (!existsSync(d)) return false;
  return readdirSync(d).some((n) => /\.ya?ml$/.test(n));
}

/** Di opengrep-rules, `*.test.yaml` dan `*.fixed.yaml` adalah fixture uji aturan YAML, bukan aturan. */
export function isRuleFile(name: string): boolean {
  return /\.ya?ml$/.test(name) && !/\.(test|fixed)\.ya?ml$/.test(name);
}

export const SAST_DIR = "tools/ci/sast";
export const RULES_REL = `${SAST_DIR}/rules`;
export const BASELINE_REL = `${SAST_DIR}/baseline.json`;

export const DEFAULT_EXCLUDES: readonly string[] = [
  "node_modules",
  "dist",
  "build",
  ".astro",
  "coverage",
  "graphify-out",
  "playwright-report",
  "test-results",
  "blob-report",
  "*.min.js",
  RULES_REL
];

// ---------------------------------------------------------------- logika murni

export type Severity = "ERROR" | "WARNING" | "INFO";

/** Bentuk minimal satu hasil dari `--json` OpenGrep. */
export interface RawResult {
  check_id: string;
  path: string;
  start: { line: number; col?: number };
  end: { line: number; col?: number };
  extra: {
    message?: string;
    severity?: string;
    lines?: string;
    fingerprint?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface Finding {
  rule: string;
  path: string;
  severity: Severity;
  line: number;
  endLine: number;
  message: string;
  fingerprint: string;
}

export interface BaselineEntry {
  rule: string;
  path: string;
  fingerprint: string;
  alasan: string;
  /** Info saja, bukan kunci. */
  baris?: number;
}

export interface Baseline {
  versi: 1;
  entri: BaselineEntry[];
}

/** Rapatkan whitespace sehingga pergeseran indentasi/format tidak mengubah sidik jari. */
export function normalizeLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/**
 * Id aturan dari mesin berawalan path direktori aturan (titik-titik). Buang awalan itu
 * supaya sidik jari sama di mana pun aturan diletakkan.
 */
export function normalizeRuleId(id: string): string {
  const marker = "tools.ci.sast.rules.";
  const i = id.lastIndexOf(marker);
  if (i >= 0) return id.slice(i + marker.length);
  const m = /(?:^|\.)((?:javascript|typescript|yaml|lokal)\..+)$/.exec(id);
  return m ? m[1]! : id;
}

export function fingerprintOf(
  rule: string,
  path: string,
  lineText: string,
  occurrence: number
): string {
  return createHash("sha256")
    .update(`${rule}\n${path}\n${normalizeLine(lineText)}\n${occurrence}`)
    .digest("hex");
}

function toSeverity(s: string | undefined): Severity {
  const u = (s ?? "").toUpperCase();
  if (u === "ERROR" || u === "WARNING" || u === "INFO") return u;
  // Severity tak dikenal diperlakukan sebagai ERROR: gagal tertutup.
  return "ERROR";
}

/**
 * Ubah hasil mentah menjadi temuan ber-sidik-jari. `readSource(path, start, end)` mengembalikan
 * teks baris sumber (start..end, 1-based). Indeks kemunculan diberikan per (aturan, path, teks)
 * menurut urutan baris/kolom, sehingga duplikat tetap berbeda dan stabil.
 */
export function buildFindings(
  results: readonly RawResult[],
  readSource: (path: string, start: number, end: number) => string
): Finding[] {
  const sorted = results
    .map((r) => ({
      r,
      path: normalizePath(r.path),
      rule: normalizeRuleId(r.check_id)
    }))
    .sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        a.r.start.line - b.r.start.line ||
        (a.r.start.col ?? 0) - (b.r.start.col ?? 0) ||
        a.rule.localeCompare(b.rule)
    );
  const seen = new Map<string, number>();
  return sorted.map(({ r, path, rule }) => {
    const text = normalizeLine(readSource(path, r.start.line, r.end.line));
    const key = `${rule}\n${path}\n${text}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return {
      rule,
      path,
      severity: toSeverity(r.extra.severity),
      line: r.start.line,
      endLine: r.end.line,
      message: (r.extra.message ?? "").split("\n")[0] ?? "",
      fingerprint: fingerprintOf(rule, path, text, n)
    };
  });
}

export function sortEntries(
  entries: readonly BaselineEntry[]
): BaselineEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.rule.localeCompare(b.rule) ||
      a.fingerprint.localeCompare(b.fingerprint)
  );
}

/** Validasi bentuk baseline; lempar bila rusak (gagal tertutup). */
export function parseBaseline(raw: unknown): Baseline {
  const o = raw as { versi?: unknown; entri?: unknown } | null;
  if (!o || o.versi !== 1 || !Array.isArray(o.entri))
    throw new Error("Baseline rusak: butuh {versi:1, entri:[...]}");
  const seen = new Set<string>();
  for (const e of o.entri as BaselineEntry[]) {
    for (const k of ["rule", "path", "fingerprint", "alasan"] as const) {
      if (typeof e?.[k] !== "string" || (e[k] as string).trim() === "") {
        throw new Error(
          `Entri baseline tanpa bidang "${k}" (alasan wajib): ${JSON.stringify(e)}`
        );
      }
    }
    if (seen.has(e.fingerprint))
      throw new Error(`Entri baseline ganda: ${e.fingerprint}`);
    seen.add(e.fingerprint);
  }
  return { versi: 1, entri: o.entri as BaselineEntry[] };
}

export interface DiffResult {
  /** ERROR yang tidak ada di baseline: menggagalkan gerbang. */
  baru: Finding[];
  /** ERROR yang tercakup baseline. */
  tercakup: Finding[];
  /** Entri baseline yang tidak ditemukan lagi. */
  basi: BaselineEntry[];
}

export function diffBaseline(
  findings: readonly Finding[],
  baseline: Baseline
): DiffResult {
  const errors = findings.filter((f) => f.severity === "ERROR");
  const known = new Set(baseline.entri.map((e) => e.fingerprint));
  const present = new Set(errors.map((f) => f.fingerprint));
  return {
    baru: errors.filter((f) => !known.has(f.fingerprint)),
    tercakup: errors.filter((f) => known.has(f.fingerprint)),
    basi: baseline.entri.filter((e) => !present.has(e.fingerprint))
  };
}

export function createBaseline(
  findings: readonly Finding[],
  tanggal: string
): Baseline {
  const entri = findings
    .filter((f) => f.severity === "ERROR")
    .map((f) => ({
      rule: f.rule,
      path: f.path,
      fingerprint: f.fingerprint,
      alasan: `temuan lama saat adopsi ${tanggal}`,
      baris: f.line
    }));
  return { versi: 1, entri: sortEntries(entri) };
}

/** Lempar bila `baru` memuat sidik jari yang tidak ada di `lama`: baseline hanya boleh menyusut. */
export function assertNoAdditions(lama: Baseline, baru: Baseline): void {
  const known = new Set(lama.entri.map((e) => e.fingerprint));
  const tambahan = baru.entri.filter((e) => !known.has(e.fingerprint));
  if (tambahan.length > 0) {
    throw new Error(
      `Baseline TIDAK BOLEH bertambah lewat skrip (${tambahan.length} entri baru). Tambah dengan edit tangan + alasan.`
    );
  }
}

/** Buang entri basi; sisanya utuh (alasan dipertahankan). Tidak pernah menambah. */
export function tidyBaseline(
  lama: Baseline,
  findings: readonly Finding[]
): { baseline: Baseline; dibuang: BaselineEntry[] } {
  const present = new Set(
    findings.filter((f) => f.severity === "ERROR").map((f) => f.fingerprint)
  );
  const baseline: Baseline = {
    versi: 1,
    entri: sortEntries(lama.entri.filter((e) => present.has(e.fingerprint)))
  };
  assertNoAdditions(lama, baseline);
  return {
    baseline,
    dibuang: lama.entri.filter((e) => !present.has(e.fingerprint))
  };
}

export function countBySeverity(
  findings: readonly Finding[]
): Record<Severity, number> {
  const c: Record<Severity, number> = { ERROR: 0, WARNING: 0, INFO: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

// ---------------------------------------------------------------- bundle ter-build (Issue #1853)

/** Kecocokan pola `--exclude` yang disederhanakan (nama/segmen, glob `*`, atau awalan path), cukup untuk menilai SUMBER. */
export function dikecualikanPola(
  path: string,
  pola: readonly string[]
): string | undefined {
  const p = normalizePath(path);
  const segmen = p.split("/");
  for (const raw of pola) {
    const q = normalizePath(raw).replace(/\/+$/, "");
    if (!q) continue;
    if (q.includes("/")) {
      if (p === q || p.startsWith(`${q}/`)) return raw;
      continue;
    }
    const isi = q
      .replace(/[.+^$(){}|\\]/g, "\\$&")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]");
    const re = new RegExp("^" + isi + "$");
    if (segmen.some((s) => re.test(s))) return raw;
  }
  return undefined;
}

const ADA_GLOB = /[*?[\]{}!]/;

/**
 * Daftar `--exclude` untuk bundle ter-build, DITURUNKAN dari registry (`scripts/lib/generated-bundles.ts`), plus daftar masalah.
 * Setiap pengecualian eksplisit per berkas (tanpa glob/direktori) dan hanya sah bila: keluarannya berkas nyata berspanduk
 * "GENERATED" yang menyebut SUMBER yang sama, dan sumbernya ada, bukan keluaran bundle lain, serta TIDAK ikut dikecualikan
 * (oleh DEFAULT_EXCLUDES, `--exclude`, atau pengecualian bundle). Ada masalah = gerbang gagal; bukan pengecualian diam-diam.
 * Entri yang kedua berkasnya tidak ada di `root` dilewati (root lain, mis. fixture uji).
 */
export function bundleExcludes(
  root: string,
  tambahan: readonly string[] = [],
  registry: readonly GeneratedBundle[] = GENERATED_BUNDLES
): { excludes: string[]; masalah: string[]; bundles: GeneratedBundle[] } {
  const masalah: string[] = [];
  const excludes: string[] = [];
  const bundles: GeneratedBundle[] = [];
  const outputs = new Set(registry.map((b) => normalizePath(b.output)));
  const seen = new Set<string>();
  for (const b of registry) {
    const out = normalizePath(b.output);
    const src = normalizePath(b.source);
    const nama = `bundle ${out}`;
    for (const [label, path] of [
      ["keluaran", out],
      ["sumber", src]
    ] as const) {
      if (
        !path ||
        isAbsolute(path) ||
        path.split("/").includes("..") ||
        ADA_GLOB.test(path) ||
        path.endsWith("/")
      )
        masalah.push(
          `${nama}: ${label} "${path}" harus path berkas eksplisit relatif (tanpa glob/direktori/..)`
        );
    }
    if (!out.includes("/"))
      masalah.push(
        `${nama}: keluaran harus memuat direktori ("/"); nama polos membuat --exclude mengambang ke semua direktori`
      );
    if (masalah.some((m) => m.startsWith(nama))) continue;
    const adaFile = (r: string) => {
      try {
        return statSync(join(root, r)).isFile();
      } catch {
        return false;
      }
    };
    const adaOut = adaFile(out);
    const adaSrc = adaFile(src);
    if (!adaOut && !adaSrc) continue;
    if (seen.has(out)) masalah.push(`${nama}: terdaftar ganda`);
    seen.add(out);
    if (!adaOut) {
      masalah.push(`${nama}: berkas keluaran tidak ada`);
      continue;
    }
    if (!adaSrc) {
      masalah.push(
        `${nama}: sumber ${src} tidak ada (sumber harus ikut dipindai)`
      );
      continue;
    }
    if (out === src || outputs.has(src))
      masalah.push(`${nama}: sumber ${src} adalah keluaran terdaftar`);
    const kepala = readFileSync(join(root, out), "utf8").slice(0, 1000);
    if (!/GENERATED/.test(kepala) || !kepala.includes(`Source: ${src}`))
      masalah.push(
        `${nama}: bukan bundle ter-build terdaftar (spanduk "GENERATED" dengan "Source: ${src}" tidak ada)`
      );
    const oleh = dikecualikanPola(src, [
      ...DEFAULT_EXCLUDES,
      ...tambahan,
      ...registry.map((x) => x.output)
    ]);
    if (oleh !== undefined)
      masalah.push(
        `${nama}: sumber ${src} tidak ikut dipindai (dikecualikan oleh "${oleh}")`
      );
    // Spanduk saja bisa dipalsukan tangan: entri sah hanya bila ada pemeriksaan kesetaraan byte
    // (`<buildScript>:check`) yang berjalan dalam rantai `check` (job wajib).
    masalah.push(...masalahPemeriksaanBuild(root, b, nama));
    excludes.push(out);
    bundles.push(b);
  }
  return { excludes, masalah, bundles };
}

/** Entri registry wajib punya skrip build, skrip `:check`, dan `:check` itu ada di rantai `check` di package.json. */
export function masalahPemeriksaanBuild(
  root: string,
  b: GeneratedBundle,
  nama: string
): string[] {
  let scripts: Record<string, unknown>;
  try {
    const pkg = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8")
    ) as {
      scripts?: Record<string, unknown>;
    };
    scripts = pkg.scripts ?? {};
  } catch {
    return [
      `${nama}: package.json tidak terbaca (skrip build tidak dapat diverifikasi)`
    ];
  }
  const m: string[] = [];
  const cek = `${b.buildScript}:check`;
  if (typeof scripts[b.buildScript] !== "string")
    m.push(`${nama}: skrip package.json "${b.buildScript}" tidak ada`);
  if (typeof scripts[cek] !== "string")
    m.push(`${nama}: skrip package.json "${cek}" tidak ada`);
  const rantai = typeof scripts.check === "string" ? scripts.check : "";
  const re = new RegExp(
    "(^|&&\\s*)bun run " +
      cek.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") +
      "(\\s*&&|$)"
  );
  if (!re.test(rantai))
    m.push(
      `${nama}: "bun run ${cek}" tidak ada di rantai "check" (pemeriksaan kesetaraan byte tidak berjalan di job wajib)`
    );
  return m;
}

/** Bukti dari keluaran mesin: tiap sumber bundle TERPINDAI dan tiap keluarannya TIDAK. Larik kosong = lolos. */
export function masalahCakupanBundle(
  scanned: readonly string[],
  bundles: readonly GeneratedBundle[]
): string[] {
  const set = new Set(scanned.map(normalizePath));
  const masalah: string[] = [];
  for (const b of bundles) {
    if (!set.has(normalizePath(b.source)))
      masalah.push(`sumber ${b.source} tidak terpindai oleh mesin`);
    if (set.has(normalizePath(b.output)))
      masalah.push(
        `keluaran ${b.output} masih terpindai (pengecualian tidak berlaku)`
      );
  }
  return masalah;
}

// ---------------------------------------------------------------- argumen

export interface Options {
  command: "scan" | "baseline" | "sinkron-aturan" | "manifest";
  root: string;
  baseline: string;
  aturan: string;
  /** Berkas manifest hash aturan upstream (bawaan: di samping skrip). */
  manifest: string;
  cache?: string;
  keluaran?: string;
  exclude: string[];
  buat: boolean;
  rapikan: boolean;
  /** Hanya `manifest`: tulis ulang manifest (bukan hanya cek). */
  tulis: boolean;
}

export function parseArgs(
  argv: readonly string[],
  cwd: string = process.cwd()
): Options {
  const args = [...argv];
  let command: Options["command"] = "scan";
  const first = args[0];
  if (
    first === "scan" ||
    first === "baseline" ||
    first === "sinkron-aturan" ||
    first === "manifest"
  ) {
    command = first;
    args.shift();
  }
  const o = {
    root: cwd,
    baseline: "",
    aturan: "",
    manifest: "",
    cache: undefined as string | undefined,
    keluaran: undefined as string | undefined,
    exclude: [] as string[],
    buat: false,
    rapikan: false,
    tulis: false
  };
  const takesValue = new Set([
    "--root",
    "--baseline",
    "--aturan",
    "--manifest",
    "--cache",
    "--keluaran",
    "--exclude"
  ]);
  for (let i = 0; i < args.length; i++) {
    let a = args[i]!;
    let val: string | undefined;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) {
      val = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    if (a === "--buat") o.buat = true;
    else if (a === "--tulis") o.tulis = true;
    else if (a === "--rapikan") o.rapikan = true;
    else if (takesValue.has(a)) {
      if (val === undefined) {
        val = args[++i];
        if (val === undefined) throw new Error(`Opsi ${a} butuh nilai`);
      }
      if (a === "--exclude") o.exclude.push(val);
      else (o as Record<string, unknown>)[a.slice(2)] = val;
    } else throw new Error(`Opsi tidak dikenal: ${a}`);
  }
  const root = resolve(cwd, o.root);
  return {
    command,
    root,
    baseline: o.baseline ? resolve(cwd, o.baseline) : join(root, BASELINE_REL),
    aturan: o.aturan ? resolve(cwd, o.aturan) : join(root, RULES_REL),
    manifest: o.manifest ? resolve(cwd, o.manifest) : MANIFEST_PATH,
    cache: o.cache ? resolve(cwd, o.cache) : undefined,
    keluaran: o.keluaran ? resolve(cwd, o.keluaran) : undefined,
    exclude: o.exclude,
    buat: o.buat,
    rapikan: o.rapikan,
    tulis: o.tulis
  };
}

// ---------------------------------------------------------------- binary

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

export function opengrepCacheDir(override?: string): string {
  if (override) return override;
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "opengrep", OPENGREP_VERSION);
}

async function unduhBerkas(url: string): Promise<Uint8Array> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10 * 60 * 1000),
    redirect: "follow"
  });
  if (!res.ok) throw new Error(`Unduh gagal: ${res.status} ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

export interface OpsiEnsure {
  unduh?: Pengunduh;
  jalankan?: JalankanAnak;
  /** Pemverifikasi cosign terpin; bawaan: dipasang dari pin L1 (butuh jaringan sekali). */
  cosign?: PemverifikasiBiner;
  /** Cache cosign (bukan cache OpenGrep). */
  cacheCosign?: string;
  /** Hanya untuk uji: ganti pin aset (sha256 biner, tanda tangan, sertifikat). Tidak terhubung ke CLI. */
  pin?: {
    asset: string;
    sha256: string;
    sigSha256: string;
    certSha256: string;
  };
}

/**
 * Pastikan binary terpin ada dan terverifikasi. Unduh ke `.part`, cek sha256, verifikasi tanda tangan cosign
 * (identitas persis; gagal = Error, binary tidak masuk cache), baru rename. Cache hit memeriksa ulang sha256; bila catatan
 * verifikasi di samping binary (terikat sha256, jenis, dan identitas spek) tidak ada, rusak, atau tidak cocok, verifikasi
 * tanda tangan penuh dijalankan atas binary di cache lalu dicatat. Gagal = Error (exit 2), binary tidak dipakai dan cache
 * tidak dihapus (aturan 17: WAJIB bila rilis menyediakan tanda tangan).
 */
export async function ensureOpengrep(
  cacheOverride?: string,
  opsi: OpsiEnsure = {}
): Promise<string> {
  const pin =
    opsi.pin ?? (platform() === "linux" ? OPENGREP_ASSETS[arch()] : undefined);
  if (!pin)
    throw new Error(
      `Tidak ada binary OpenGrep terpin untuk ${platform()}/${arch()} (hanya linux x64 dan arm64).`
    );
  const dir = opengrepCacheDir(cacheOverride);
  const exe = join(dir, "opengrep");
  const pemverifikasi = () =>
    opsi.cosign ??
    pasangAlat("cosign", {
      cache: opsi.cacheCosign,
      unduh: opsi.unduh,
      jalankan: opsi.jalankan
    });
  // Binary di cache dipercaya hanya setelah sha256 diverifikasi ulang dan tanda tangannya terbukti.
  if (existsSync(exe) && (await sha256File(exe)) === pin.sha256) {
    const spek = spekOpengrep(pin);
    const c = bacaCatatanVerifikasi(dir, pin.sha256, spek);
    if (c && !("tercatat" in c)) {
      console.log(
        `OpenGrep ${OPENGREP_VERSION}: sha256 cocok; tanda tangan terverifikasi saat pemasangan (${c.mode}, ${c.identitas})`
      );
      return exe;
    }
    console.log(
      `OpenGrep ${OPENGREP_VERSION}: sha256 cocok; ${c && "tercatat" in c ? c.alasan : "catatan verifikasi tidak ada"}; verifikasi tanda tangan penuh atas binary di cache`
    );
    const hasil = await verifikasiBinerCache({
      dir,
      exe,
      sha256: pin.sha256,
      versi: OPENGREP_VERSION,
      namaAset: pin.asset,
      spek,
      cosign: await pemverifikasi(),
      unduh: opsi.unduh ?? unduhBerkas,
      jalankan: opsi.jalankan
    });
    console.log(
      `OpenGrep ${OPENGREP_VERSION}: tanda tangan cosign binary di cache terverifikasi (${hasil.mode}); identitas ${hasil.identitas}; penerbit ${hasil.penerbit}; cosign ${hasil.pemverifikasi.versi}`
    );
    return exe;
  }

  mkdirSync(dir, { recursive: true });
  const part = `${exe}.part`;
  rmSync(part, { force: true });
  rmSync(exe, { force: true });
  const url = `https://github.com/opengrep/opengrep/releases/download/${OPENGREP_VERSION}/${pin.asset}`;
  if (opsi.unduh) {
    await Bun.write(part, await opsi.unduh(url));
  } else {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(20 * 60 * 1000)
    });
    if (!res.ok) throw new Error(`Unduh OpenGrep gagal: ${res.status} ${url}`);
    await Bun.write(part, res);
  }
  const actual = await sha256File(part);
  if (actual !== pin.sha256) {
    rmSync(part, { force: true });
    throw new Error(
      `Checksum OpenGrep tidak cocok: harap ${pin.sha256}, dapat ${actual}. Binary ditolak.`
    );
  }
  let hasil: HasilVerifikasi;
  try {
    const cosign = await pemverifikasi();
    hasil = await verifikasiArtefak(spekOpengrep(pin), {
      berkasArtefak: part,
      namaAset: pin.asset,
      cosign,
      unduh: opsi.unduh ?? unduhBerkas,
      jalankan: opsi.jalankan
    });
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  }
  console.log(
    `OpenGrep ${OPENGREP_VERSION}: tanda tangan cosign terverifikasi (${hasil.mode}); identitas ${hasil.identitas}; penerbit ${hasil.penerbit}; cosign ${hasil.pemverifikasi.versi}`
  );
  chmodSync(part, 0o755);
  renameSync(part, exe);
  tulisCatatanVerifikasi(dir, pin.sha256, OPENGREP_VERSION, hasil);
  return exe;
}

// ---------------------------------------------------------------- proses

/** Jumlah job mesin: CI_LOKAL_CPUS bila ada (wrapper ci-lokal), bawaan 5. */
export function jobsFromEnv(
  env: Record<string, string | undefined> = process.env
): number {
  const n = Number.parseInt(env.CI_LOKAL_CPUS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

let childProc: { kill: (sig?: number) => void } | undefined;

async function run(
  cmd: string[],
  cwd: string
): Promise<{ code: number; stdout: string; stderr: string }> {
  // OpenGrep v2.1.0 tidak punya --metrics; env ini menjaga tanpa telemetri bila ada di versi lain.
  const p = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, SEMGREP_SEND_METRICS: "off" }
  });
  childProc = p;
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited
  ]);
  return { code, stdout, stderr };
}

function countRuleFiles(dir: string): number {
  let n = 0;
  if (!existsSync(dir)) return 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) n += countRuleFiles(p);
    else if (isRuleFile(e.name)) n++;
  }
  return n;
}

// ---------------------------------------------------------------- manifest aturan upstream (integritas isi)

/** Satu berkas aturan upstream terpin: path relatif terhadap direktori aturan (pemisah `/`) dan sha256 isinya. */
export interface BerkasManifest {
  path: string;
  sha256: string;
}

/**
 * Manifest terpin aturan upstream pada `RULES_COMMIT`: satu entri per berkas aturan di `RULES_DIRS` ditambah sha256 `LICENSE`.
 * Dibangkitkan dari sinkron sungguhan (`manifest --tulis`), bukan diketik tangan; berubah hanya bersama `RULES_COMMIT`.
 */
export interface ManifestAturan {
  versi: 1;
  commit: string;
  license: string;
  berkas: BerkasManifest[];
}

/** Manifest yang dikirim bersama template, di samping skrip ini. */
export const MANIFEST_PATH = fileURLToPath(
  new URL("./rules.manifest.json", import.meta.url)
);
const SHA256_RE = /^[0-9a-f]{64}$/;

/** Validasi bentuk manifest (gagal tertutup bila rusak); path harus relatif, bersih, dan di bawah `RULES_DIRS`. */
export function parseManifest(raw: unknown): ManifestAturan {
  const o = raw as Partial<ManifestAturan> | null;
  if (
    !o ||
    o.versi !== 1 ||
    typeof o.commit !== "string" ||
    typeof o.license !== "string" ||
    !Array.isArray(o.berkas)
  ) {
    throw new Error(
      "Manifest aturan rusak: butuh {versi:1, commit, license, berkas:[...]}"
    );
  }
  if (!/^[0-9a-f]{40}$/.test(o.commit))
    throw new Error(
      `Manifest aturan: commit bukan SHA-1 40 heksadesimal: ${o.commit}`
    );
  if (!SHA256_RE.test(o.license))
    throw new Error("Manifest aturan: sha256 license tidak sah");
  const seen = new Set<string>();
  for (const e of o.berkas as BerkasManifest[]) {
    if (
      typeof e?.path !== "string" ||
      typeof e?.sha256 !== "string" ||
      !SHA256_RE.test(e.sha256)
    ) {
      throw new Error(`Manifest aturan: entri tidak sah ${JSON.stringify(e)}`);
    }
    const bersih =
      !e.path.includes("\\") &&
      e.path.split("/").every((x) => x !== "" && x !== "." && x !== "..");
    if (!bersih || !RULES_DIRS.some((d) => e.path.startsWith(`${d}/`)))
      throw new Error(`Manifest aturan: path tidak sah ${e.path}`);
    if (seen.has(e.path))
      throw new Error(`Manifest aturan: path ganda ${e.path}`);
    seen.add(e.path);
  }
  const berkas = o.berkas as BerkasManifest[];
  const jumlah = masalahJumlahManifest(berkas);
  if (jumlah) throw new Error(`Manifest aturan: ${jumlah}`);
  return { versi: 1, commit: o.commit, license: o.license, berkas };
}

/**
 * Manifest WAJIB utuh: tepat `RULES_UPSTREAM_JSTS` entri di `javascript/` + `typescript/` dan tepat `RULES_UPSTREAM_GHA`
 * di `yaml/github-actions/`. Manifest parsial (dan salinan aturan subset yang sama) tidak boleh lolos hanya karena cocok
 * dengan dirinya sendiri. Mengembalikan pesan masalah, atau `null` bila jumlahnya tepat.
 */
export function masalahJumlahManifest(
  berkas: readonly BerkasManifest[]
): string | null {
  const gha = berkas.filter((e) => e.path.startsWith(`${DIR_GHA}/`)).length;
  const jsts = berkas.filter(
    (e) => e.path.startsWith("javascript/") || e.path.startsWith("typescript/")
  ).length;
  if (jsts === RULES_UPSTREAM_JSTS && gha === RULES_UPSTREAM_GHA) return null;
  return `jumlah entri tidak utuh (javascript+typescript ${jsts}, wajib ${RULES_UPSTREAM_JSTS}; yaml/github-actions ${gha}, wajib ${RULES_UPSTREAM_GHA})`;
}

/** Baca manifest dari berkas lalu pastikan commit-nya sama dengan `RULES_COMMIT` (manifest dan pin naik bersama). */
export function muatManifest(path: string = MANIFEST_PATH): ManifestAturan {
  if (!existsSync(path)) throw new Error(`Manifest aturan tidak ada: ${path}`);
  const m = parseManifest(JSON.parse(readFileSync(path, "utf8")));
  if (m.commit !== RULES_COMMIT) {
    throw new Error(
      `Manifest aturan bercommit ${m.commit.slice(0, 12)}, pin RULES_COMMIT ${RULES_COMMIT.slice(0, 12)}: naikkan keduanya bersama ("manifest --tulis")`
    );
  }
  return m;
}

/**
 * Normalkan akhir baris sebelum hash: setiap CRLF menjadi LF (satu `\r` tunggal TIDAK diubah). Hash aturan tidak boleh
 * bergantung pada `core.autocrlf` atau atribut `eol` di checkout; berkas yang sudah LF hasilnya identik dengan byte aslinya,
 * dan perubahan isi selain akhir baris tetap mengubah hash.
 */
export function normalkanAkhirBaris(data: Uint8Array): Buffer {
  const keluar = Buffer.allocUnsafe(data.length);
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0d && data[i + 1] === 0x0a) continue;
    keluar[n++] = data[i];
  }
  return keluar.subarray(0, n);
}

/** sha256 isi berkas dengan akhir baris ternormalisasi (CRLF menjadi LF); lihat `normalkanAkhirBaris`. */
export function sha256Sync(path: string): string {
  return createHash("sha256")
    .update(normalkanAkhirBaris(readFileSync(path)))
    .digest("hex");
}

/** Semua entri non-direktori di bawah `dir`, sebagai path relatif terhadap `awal` ber-`/`, tanpa mengikuti symlink. */
function daftarEntri(
  dir: string,
  awal: string,
  acc: { rel: string; berkas: boolean }[] = []
): { rel: string; berkas: boolean }[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) daftarEntri(p, awal, acc);
    else
      acc.push({
        rel: relative(awal, p).split(sep).join("/"),
        berkas: e.isFile()
      });
  }
  return acc;
}

export const MAKS_CONTOH_MASALAH = 10;
const DIR_GHA = "yaml/github-actions";

/**
 * Verifikasi isi salinan aturan upstream terhadap `manifest` (gagal tertutup; mengembalikan daftar masalah, kosong = utuh):
 * - `LICENSE` harus ada dan sha256-nya cocok;
 * - setiap berkas manifest di direktori yang wajib harus ada, berupa berkas biasa (bukan symlink), dengan sha256 cocok;
 * - berkas lain apa pun di direktori upstream yang wajib dan tidak ada di manifest ditolak ("asing"): aturan asing tidak
 *   boleh menyamar sebagai aturan terpin (symlink dihitung asing);
 * - `javascript/` dan `typescript/` selalu wajib; `yaml/github-actions/` wajib bila `punyaWorkflow` atau direktorinya ada
 *   (repo tanpa workflow boleh tanpa direktori itu, sesuai standar; entri manifest-nya dilewati).
 * Aturan milik repo di `lokal/` dan berkas di luar direktori upstream tidak diperiksa di sini.
 * Pesan menyebut paling banyak `MAKS_CONTOH_MASALAH` path contoh beserta jumlah totalnya.
 */
export function verifikasiAturanUpstream(
  dir: string,
  manifest: ManifestAturan,
  opsi: { punyaWorkflow?: boolean } = {}
): string[] {
  const masalah: string[] = [];
  const licensePath = join(dir, "LICENSE");
  if (!existsSync(licensePath)) masalah.push("LICENSE tidak ada");
  else if (sha256Sync(licensePath) !== manifest.license)
    masalah.push("LICENSE berubah (sha256 tidak cocok manifest)");

  const ghaWajib =
    (opsi.punyaWorkflow ?? true) ||
    existsSync(join(dir, "yaml", "github-actions"));
  const dirWajib = RULES_DIRS.filter((d) => d !== DIR_GHA || ghaWajib);

  const hilang: string[] = [];
  const berubah: string[] = [];
  const diManifest = new Set<string>();
  for (const e of manifest.berkas) {
    if (e.path.startsWith(`${DIR_GHA}/`) && !ghaWajib) continue;
    diManifest.add(e.path);
    const p = join(dir, ...e.path.split("/"));
    let st;
    try {
      st = lstatSync(p);
    } catch {
      hilang.push(e.path);
      continue;
    }
    if (!st.isFile() || sha256Sync(p) !== e.sha256) berubah.push(e.path);
  }
  const asing: string[] = [];
  for (const d of dirWajib) {
    const akar = join(dir, ...d.split("/"));
    if (!existsSync(akar)) continue;
    for (const e of daftarEntri(akar, dir))
      if (!e.berkas || !diManifest.has(e.rel)) asing.push(e.rel);
  }
  asing.sort();

  const total = hilang.length + berubah.length + asing.length;
  if (total > 0) {
    const contoh = [
      ...hilang.map((x) => `hilang: ${x}`),
      ...berubah.map((x) => `berubah: ${x}`),
      ...asing.map((x) => `asing: ${x}`)
    ];
    const baris = [
      `${total} berkas aturan upstream tidak sesuai manifest (hilang ${hilang.length}, berubah ${berubah.length}, asing ${asing.length})`,
      ...contoh.slice(0, MAKS_CONTOH_MASALAH)
    ];
    if (total > MAKS_CONTOH_MASALAH)
      baris.push(`dan ${total - MAKS_CONTOH_MASALAH} lainnya`);
    masalah.push(baris.join("; "));
  }
  return masalah;
}

/** `SUMBER.md` harus ada dan menyebut `RULES_COMMIT` (catatan asal; bukan bukti integritas, itu tugas manifest). */
export function masalahSumber(dir: string): string[] {
  const sumber = join(dir, "SUMBER.md");
  if (!existsSync(sumber)) return ["SUMBER.md tidak ada"];
  if (!readFileSync(sumber, "utf8").includes(RULES_COMMIT))
    return [
      `SUMBER.md tidak menyebut commit terpin ${RULES_COMMIT.slice(0, 12)}`
    ];
  return [];
}

/** Bangkitkan manifest dari direktori berisi salinan aturan upstream (hanya berkas aturan di `RULES_DIRS`, plus `LICENSE`). */
export function bangkitkanManifest(
  dir: string,
  commit: string
): ManifestAturan {
  const berkas: BerkasManifest[] = [];
  for (const d of RULES_DIRS) {
    const akar = join(dir, ...d.split("/"));
    if (!existsSync(akar) || !statSync(akar).isDirectory())
      throw new Error(`Direktori ${d}/ tidak ada di ${dir}`);
    for (const f of listRuleYaml(akar))
      berkas.push({
        path: relative(dir, f).split(sep).join("/"),
        sha256: sha256Sync(f)
      });
  }
  berkas.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const licensePath = join(dir, "LICENSE");
  if (!existsSync(licensePath))
    throw new Error("LICENSE upstream tidak ditemukan");
  return { versi: 1, commit, license: sha256Sync(licensePath), berkas };
}

export function renderManifest(m: ManifestAturan): string {
  const baris = m.berkas.map(
    (e) => `    { "path": ${JSON.stringify(e.path)}, "sha256": "${e.sha256}" }`
  );
  return `{\n  "versi": 1,\n  "commit": "${m.commit}",\n  "license": "${m.license}",\n  "berkas": [\n${baris.join(",\n")}\n  ]\n}\n`;
}

interface ScanOutcome {
  findings: Finding[];
  engineErrors: EngineError[];
  scanned: number;
  ruleFiles: number;
  ms: number;
  sarifPath?: string;
}

function baselineOrEmpty(path: string): Baseline | null {
  if (!existsSync(path)) return null;
  return parseBaseline(JSON.parse(readFileSync(path, "utf8")));
}

/** Jalankan mesin di `tmp` (artefak antara dihapus pemanggil dalam finally). */
async function runEngine(
  opts: Options,
  tmp: string,
  wantSarif: boolean
): Promise<ScanOutcome> {
  const manifest = muatManifest(opts.manifest);
  const masalah = [
    ...verifikasiAturanUpstream(opts.aturan, manifest, {
      punyaWorkflow: punyaWorkflowGithub(opts.root)
    }),
    ...masalahSumber(opts.aturan)
  ];
  if (masalah.length > 0) {
    throw new Error(
      `Aturan upstream terpin tidak utuh di ${opts.aturan}: ${masalah.join("; ")}. ` +
        `Jalankan "bun tools/ci/sast/opengrep-scan.ts sinkron-aturan", lalu commit hasilnya (aturan lokal saja tidak cukup; ` +
        `aturan upstream tidak boleh diubah, dihapus, atau ditambah di luar lokal/).`
    );
  }
  const ruleFiles = countRuleFiles(opts.aturan);
  const bundel = bundleExcludes(opts.root, opts.exclude);
  if (bundel.masalah.length > 0)
    throw new Error(
      `Pengecualian bundle ter-build tidak sah (Issue #1853): ${bundel.masalah.join("; ")}`
    );
  const exe = await ensureOpengrep(opts.cache);
  const jsonOut = join(tmp, "opengrep.json");
  const sarifOut = join(tmp, "opengrep.sarif");

  const help = await run([exe, "scan", "--help"], opts.root);
  const sarifOk = wantSarif && /--sarif-output/.test(help.stdout + help.stderr);

  const config = isAbsolute(opts.aturan)
    ? opts.aturan
    : relative(opts.root, opts.aturan);
  const args = [
    "scan",
    `--config=${config}`,
    `--jobs=${jobsFromEnv()}`,
    "--disable-version-check",
    "--x-ignore-semgrepignore-files",
    "--json",
    `--json-output=${jsonOut}`,
    ...(sarifOk ? [`--sarif-output=${sarifOut}`] : []),
    "--quiet",
    ...[...DEFAULT_EXCLUDES, ...opts.exclude, ...bundel.excludes].map(
      (p) => `--exclude=${p}`
    ),
    "."
  ];
  const t0 = Date.now();
  const r = await run([exe, ...args], opts.root);
  const ms = Date.now() - t0;
  if (r.code !== 0)
    throw new Error(`OpenGrep exit ${r.code}: ${r.stderr.slice(-2000)}`);
  if (!existsSync(jsonOut))
    throw new Error("OpenGrep tidak menulis keluaran JSON");
  const doc = JSON.parse(readFileSync(jsonOut, "utf8")) as {
    results?: RawResult[];
    errors?: EngineError[];
    paths?: { scanned?: string[] };
  };
  if (!Array.isArray(doc.results))
    throw new Error("Keluaran JSON OpenGrep tanpa `results`");
  if (bundel.bundles.length > 0) {
    const bukti = masalahCakupanBundle(
      doc.paths?.scanned ?? [],
      bundel.bundles
    );
    if (bukti.length > 0)
      throw new Error(
        `Cakupan bundle ter-build tidak terbukti (Issue #1853): ${bukti.join("; ")}`
      );
  }
  // Berlaku untuk semua subperintah yang memindai (scan dan baseline): aturan yang gagal dimuat tidak boleh lolos diam-diam.
  const fatal = fatalEngineErrors(doc.errors ?? [], {
    root: opts.root,
    aturan: opts.aturan
  });
  if (fatal.length > 0)
    throw new Error(
      `Galat pemuatan aturan atau pola (aturan tidak ikut memindai): ${JSON.stringify(fatal.slice(0, 3))}`
    );

  const cache = new Map<string, string[]>();
  const readSource = (path: string, start: number, end: number): string => {
    let lines = cache.get(path);
    if (!lines) {
      lines = readFileSync(join(opts.root, path), "utf8").split(/\r?\n/);
      cache.set(path, lines);
    }
    return lines.slice(start - 1, end).join("\n");
  };
  return {
    findings: buildFindings(doc.results, readSource),
    engineErrors: doc.errors ?? [],
    scanned: doc.paths?.scanned?.length ?? 0,
    ruleFiles,
    ms,
    sarifPath: sarifOk ? sarifOut : undefined
  };
}

/** Satu entri `errors[]` keluaran JSON OpenGrep. `type` bisa string atau larik (mis. `["PartialParsing", [...]]`). */
export interface EngineError {
  type?: unknown;
  level?: string;
  message?: string;
  rule_id?: string;
  path?: string;
}

/** Nama jenis galat sebagai string: larik memakai elemen pertama, nilai lain jadi "". */
function jenisGalat(e: EngineError): string {
  const t = Array.isArray(e.type) ? e.type[0] : e.type;
  return typeof t === "string" ? t : "";
}

/**
 * Galat mesin yang fatal: aturan atau pola gagal dimuat, sehingga aturan itu diam-diam tidak ikut memindai.
 * Galat parse BERKAS SUMBER (Syntax error, Lexical error, PartialParsing, dst.) hanya dicatat.
 *
 * Dasar keputusan (teramati dari OpenGrep v2.1.0, bukan regex teks semata). Tiga bentuk galat aturan yang teramati:
 *   - `{type:"Rule parse error", level:"error", rule_id:"...", tanpa path}`: pola/aturan tak terurai (bahkan "Pattern parse
 *     error" pada pola rusak muncul sebagai "Rule parse error"); jenis ini mengandung kata "parse error", sehingga filter
 *     lama yang membuang `Parse ?Error` menelannya.
 *   - `{type:"InvalidRuleSchemaError", rule_id, path:<berkas aturan>}` dan `{type:"Invalid YAML", path:<berkas aturan>}`.
 * Maka galat fatal bila SALAH SATU: (1) jenisnya keluarga aturan/pola/skema/konfigurasi/YAML; (2) `path`-nya ada di direktori
 * aturan (berkas aturan bukan target pindai; targetnya selalu dikecualikan); (3) level `error` dengan `rule_id` tetapi tanpa
 * `path` (galat tingkat aturan, tidak terikat berkas target). Galat parse sumber selalu membawa `path` berkas target dan tanpa
 * `rule_id`. Sebagai pertahanan berlapis, `runEngine` juga menolak kode keluar mesin bukan 0 (aturan rusak teramati
 * memberi kode 2, 4, atau 7).
 */
export function fatalEngineErrors(
  errors: readonly EngineError[],
  dalam?: { root: string; aturan: string }
) {
  const dirAturan = dalam ? resolve(dalam.aturan) + sep : undefined;
  return errors.filter((e) => {
    if (/rule|pattern|schema|config|yaml/i.test(jenisGalat(e))) return true;
    if (
      e.path !== undefined &&
      dirAturan &&
      (resolve(dalam!.root, e.path) + sep).startsWith(dirAturan)
    )
      return true;
    return (
      e.level === "error" && e.rule_id !== undefined && e.path === undefined
    );
  });
}

async function withTmp<T>(fn: (tmp: string) => Promise<T>): Promise<T> {
  const tmp = mkdtempSync(join(tmpdir(), "opengrep-scan-"));
  // Dihentikan oleh batas waktu (ci-lokal mengirim SIGTERM): hapus artefak antara, hentikan mesin.
  const onSignal = (sig: NodeJS.Signals) => {
    childProc?.kill();
    rmSync(tmp, { recursive: true, force: true });
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    return await fn(tmp);
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    rmSync(tmp, { recursive: true, force: true });
  }
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatFinding(f: Finding): string {
  return `  [${f.severity}] ${f.path}:${f.line}  ${f.rule}\n      ${f.message}`;
}

// ---------------------------------------------------------------- subperintah

async function cmdScan(opts: Options): Promise<number> {
  const baseline = baselineOrEmpty(opts.baseline) ?? {
    versi: 1 as const,
    entri: []
  };
  const baselineAda = existsSync(opts.baseline);
  const keluaran = opts.keluaran;
  return withTmp(async (tmp) => {
    const out = await runEngine(opts, tmp, keluaran !== undefined);
    const diff = diffBaseline(out.findings, baseline);
    const jumlah = countBySeverity(out.findings);
    const lolos = diff.baru.length === 0;
    const ringkasan = {
      versi: 1,
      mesin: `opengrep ${OPENGREP_VERSION}`,
      aturanCommit: RULES_COMMIT,
      berkasAturan: out.ruleFiles,
      berkasDipindai: out.scanned,
      waktuMs: out.ms,
      jumlah,
      baseline: {
        ada: baselineAda,
        entri: baseline.entri.length,
        tercakup: diff.tercakup.length,
        basi: diff.basi.length
      },
      errorBaru: diff.baru,
      basi: diff.basi,
      galatParse: out.engineErrors.length,
      lolos
    };
    if (keluaran) {
      mkdirSync(keluaran, { recursive: true });
      writeFileSync(
        join(keluaran, "ringkasan.json"),
        JSON.stringify({ ...ringkasan, temuan: out.findings }, null, 2) + "\n"
      );
      if (out.sarifPath && existsSync(out.sarifPath))
        cpSync(out.sarifPath, join(keluaran, "opengrep.sarif"));
    }
    console.log(
      `OpenGrep ${OPENGREP_VERSION}: ${out.ruleFiles} berkas aturan, ${out.scanned} berkas dipindai, ${out.ms} ms; ` +
        `ERROR=${jumlah.ERROR} WARNING=${jumlah.WARNING} INFO=${jumlah.INFO}; ` +
        `baseline ${baselineAda ? `${baseline.entri.length} entri (${diff.tercakup.length} tercakup, ${diff.basi.length} basi)` : "tidak ada"}`
    );
    if (diff.basi.length > 0)
      console.log(
        `Catatan: ${diff.basi.length} entri baseline basi; jalankan "baseline --rapikan".`
      );
    if (out.engineErrors.length > 0)
      console.log(
        `Catatan: ${out.engineErrors.length} galat parse berkas sumber (dilaporkan, tidak menggagalkan).`
      );
    if (!lolos) {
      console.log(
        `GAGAL: ${diff.baru.length} temuan ERROR baru di luar baseline:`
      );
      for (const f of diff.baru) console.log(formatFinding(f));
      console.log(
        "Perbaiki, atau (tinjauan manusia di PR) tambah entri baseline dengan edit tangan + alasan, atau `// nosemgrep: <rule-id>` beralasan."
      );
      return 1;
    }
    console.log("LOLOS: tidak ada ERROR baru.");
    return 0;
  });
}

async function cmdBaseline(opts: Options): Promise<number> {
  if (opts.buat === opts.rapikan)
    throw new Error("baseline: pilih tepat satu dari --buat atau --rapikan");
  if (opts.buat) {
    if (existsSync(opts.baseline))
      throw new Error(
        `Baseline sudah ada: ${opts.baseline}. Skrip tidak menambah entri; edit tangan.`
      );
    return withTmp(async (tmp) => {
      const out = await runEngine(opts, tmp, false);
      const b = createBaseline(out.findings, today());
      mkdirSync(dirname(opts.baseline), { recursive: true });
      writeFileSync(opts.baseline, JSON.stringify(b, null, 2) + "\n");
      console.log(
        `Baseline dibuat: ${b.entri.length} entri ERROR -> ${opts.baseline}`
      );
      return 0;
    });
  }
  const lama = baselineOrEmpty(opts.baseline);
  if (!lama) throw new Error(`Baseline tidak ada: ${opts.baseline}`);
  return withTmp(async (tmp) => {
    const out = await runEngine(opts, tmp, false);
    const { baseline, dibuang } = tidyBaseline(lama, out.findings);
    writeFileSync(opts.baseline, JSON.stringify(baseline, null, 2) + "\n");
    console.log(
      `Baseline dirapikan: ${dibuang.length} entri basi dibuang, ${baseline.entri.length} tersisa.`
    );
    return 0;
  });
}

function listRuleYaml(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listRuleYaml(p, acc);
    else if (isRuleFile(e.name)) acc.push(p);
  }
  return acc;
}

export function renderSumber(
  commitDate: string,
  jumlah: number,
  tanggalSinkron: string
): string {
  return `# Sumber aturan SAST

Salinan aturan, bukan tulisan repo ini. Jangan edit tangan; sinkron ulang dengan skrip.

- Repo: ${RULES_REPO.replace(/\.git$/, "")} (diarsipkan upstream)
- Commit: \`${RULES_COMMIT}\`
- Tanggal commit: ${commitDate}
- Disalin pada: ${tanggalSinkron}
- Cakupan: semua berkas aturan \`.yaml\` dan \`.yml\` di ${RULES_DIRS.map((d) => `\`${d}/\``).join(", ")} (${jumlah} berkas; fixture uji \`*.test.yaml\` dan \`*.fixed.yaml\` tidak disalin), ditambah \`LICENSE\` upstream utuh.
- Lisensi: Commons Clause + LGPL 2.1 (lihat \`LICENSE\`). Syarat Commons Clause menahan hak MENJUAL perangkat lunak; memakai aturan di CI internal tidak dibatasi.
- Tidak dipakai: aturan Semgrep Registry (\`p/...\`) dan repo semgrep/semgrep-rules.
- Aturan milik repo ada di \`lokal/\` dan tidak disentuh sinkron.

## Sinkron ulang

\`\`\`bash
bun tools/ci/sast/opengrep-scan.ts sinkron-aturan
\`\`\`

Skrip meng-clone sparse ke direktori sementara, checkout commit terpin di atas, memverifikasi \`git rev-parse HEAD\`, menyalin berkas ke staging dan memverifikasi sha256 tiap berkas terhadap \`tools/ci/sast/rules.manifest.json\` (berbeda = ditolak, direktori aturan tidak diubah), lalu menyalin dan menulis ulang berkas ini. Untuk pindah commit, ubah \`RULES_COMMIT\` di \`opengrep-scan.ts\` bersama manifest (\`manifest --tulis\`) lewat PR, sinkron, lalu perbarui baseline dengan tinjauan manusia.
`;
}

/** Clone sparse `RULES_REPO` ke `tmp/rules`, checkout `RULES_COMMIT` terpin dan verifikasi `HEAD`. */
async function ambilUpstream(
  tmp: string
): Promise<{ clone: string; commitDate: string }> {
  const git = async (cwd: string, ...a: string[]) => {
    const r = await run(["git", ...a], cwd);
    if (r.code !== 0)
      throw new Error(`git ${a.join(" ")} gagal: ${r.stderr.slice(-1000)}`);
    return r.stdout.trim();
  };
  const clone = join(tmp, "rules");
  mkdirSync(clone);
  await git(clone, "init", "-q");
  await git(clone, "remote", "add", "origin", RULES_REPO);
  await git(clone, "sparse-checkout", "set", ...RULES_DIRS);
  await git(
    clone,
    "fetch",
    "-q",
    "--depth",
    "1",
    "--filter=blob:none",
    "origin",
    RULES_COMMIT
  );
  await git(clone, "checkout", "-q", "--detach", "FETCH_HEAD");
  const head = await git(clone, "rev-parse", "HEAD");
  if (head !== RULES_COMMIT)
    throw new Error(`Commit tidak cocok pin: ${head} != ${RULES_COMMIT}`);
  return {
    clone,
    commitDate: await git(clone, "show", "-s", "--format=%cI", "HEAD")
  };
}

/** Salin berkas aturan (bukan fixture) dari `clone` dan `LICENSE` ke `tujuan`; mengembalikan jumlah berkas aturan. */
function salinAturanUpstream(clone: string, tujuan: string): number {
  let jumlah = 0;
  for (const d of RULES_DIRS) {
    const src = join(clone, d);
    if (!existsSync(src) || !statSync(src).isDirectory())
      throw new Error(`Direktori ${d}/ tidak ada di commit terpin`);
    for (const f of listRuleYaml(src)) {
      const to = join(tujuan, relative(clone, f));
      mkdirSync(dirname(to), { recursive: true });
      cpSync(f, to);
      jumlah++;
    }
  }
  const licenseSrc = join(clone, "LICENSE");
  if (!existsSync(licenseSrc))
    throw new Error("LICENSE upstream tidak ditemukan di commit terpin");
  cpSync(licenseSrc, join(tujuan, "LICENSE"));
  return jumlah;
}

async function cmdSinkron(opts: Options): Promise<number> {
  const manifest = muatManifest(opts.manifest);
  return withTmp(async (tmp) => {
    const { clone, commitDate } = await ambilUpstream(tmp);
    // Salin ke staging dulu dan verifikasi terhadap manifest SEBELUM menyentuh direktori aturan repo.
    const stage = join(tmp, "stage");
    mkdirSync(stage);
    const jumlah = salinAturanUpstream(clone, stage);
    const masalah = verifikasiAturanUpstream(stage, manifest, {
      punyaWorkflow: true
    });
    if (masalah.length > 0) {
      throw new Error(
        `Hasil sinkron berbeda dari manifest terpin (${opts.manifest}): ${masalah.join("; ")}. ` +
          `Direktori aturan tidak diubah. Tinjau diff upstream, lalu naikkan manifest bersama RULES_COMMIT ("manifest --tulis") lewat PR.`
      );
    }
    const dest = opts.aturan;
    for (const d of RULES_DIRS)
      rmSync(join(dest, d), { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    for (const d of RULES_DIRS)
      cpSync(join(stage, d), join(dest, d), { recursive: true });
    cpSync(join(stage, "LICENSE"), join(dest, "LICENSE"));
    writeFileSync(
      join(dest, "SUMBER.md"),
      renderSumber(commitDate, jumlah, today())
    );
    console.log(
      `Sinkron aturan: ${jumlah} berkas + LICENSE + SUMBER.md -> ${dest} (commit ${RULES_COMMIT.slice(0, 12)}); terverifikasi terhadap manifest`
    );
    return 0;
  });
}

/**
 * Pemelihara (bukan jalur CI): bangkitkan manifest dari upstream pada `RULES_COMMIT`. Tanpa `--tulis` hanya membandingkan
 * dengan manifest yang ada (kode 2 bila berbeda); dengan `--tulis` menulis ulang berkas manifest.
 */
async function cmdManifest(opts: Options): Promise<number> {
  return withTmp(async (tmp) => {
    const { clone } = await ambilUpstream(tmp);
    const stage = join(tmp, "stage");
    mkdirSync(stage);
    salinAturanUpstream(clone, stage);
    const baru = bangkitkanManifest(stage, RULES_COMMIT);
    const jumlah = masalahJumlahManifest(baru.berkas);
    if (jumlah)
      throw new Error(
        `Hasil sinkron upstream pada RULES_COMMIT tidak dapat dijadikan manifest: ${jumlah}`
      );
    const teks = renderManifest(baru);
    const ringkas = `${baru.berkas.length} berkas aturan + LICENSE (commit ${RULES_COMMIT.slice(0, 12)})`;
    if (opts.tulis) {
      writeFileSync(opts.manifest, teks);
      console.log(`Manifest ditulis: ${ringkas} -> ${opts.manifest}`);
      return 0;
    }
    if (
      !existsSync(opts.manifest) ||
      readFileSync(opts.manifest, "utf8") !== teks
    ) {
      throw new Error(
        `Manifest ${opts.manifest} berbeda dari upstream pada RULES_COMMIT (${ringkas}); tinjau, lalu jalankan "manifest --tulis".`
      );
    }
    console.log(`Manifest sesuai upstream: ${ringkas}`);
    return 0;
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const opts = parseArgs(argv);
    if (opts.command === "sinkron-aturan") return await cmdSinkron(opts);
    if (opts.command === "manifest") return await cmdManifest(opts);
    if (opts.command === "baseline") return await cmdBaseline(opts);
    return await cmdScan(opts);
  } catch (e) {
    console.error(`GALAT ALAT: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}

#!/usr/bin/env bun
/**
 * Runner lapis L1 leg keamanan CI (standar lintas-portofolio internal DL-122, aturan 13, 14, 17, 21).
 *
 *   bun tools/ci/l1/jalankan-l1.ts scan [opsi]              (bawaan) deteksi ekosistem, jalankan pemeriksa L1, gerbang
 *   bun tools/ci/l1/jalankan-l1.ts baseline --buat [opsi]   buat baseline linter (hanya bila belum ada)
 *   bun tools/ci/l1/jalankan-l1.ts baseline --rapikan       buang entri basi; tidak pernah menambah
 *
 * Ekosistem dideteksi HANYA dari `git ls-files` repo target:
 *   lockfile yang didukung OSV-Scanner      -> OSV-Scanner `scan source --offline` + gerbang `pengecualian.ts`
 *   .github/workflows/*.yml|yaml            -> zizmor (`--offline`) dan actionlint
 *   Dockerfile*, *.Dockerfile               -> hadolint
 *   *.sh, *.bash, shebang sh/bash           -> ShellCheck
 *   *.py (Bandit) dan *.php (PHPStan)       -> WAJIB: Bandit dan PHPStan terpin (`pasang-bandit-phpstan.ts`), atau pengganti
 *                                              `perintah.bandit`/`perintah.phpstan` di `l1.config.json` (bukti lebih lemah, tidak dipin)
 *
 * `scan` TIDAK PERNAH mengunduh. Biner dari cache pemasang (`pasang-alat-l1.ts pasang semua`), hash dihitung ulang
 * sebelum dipakai. Basis data OSV dari `osv-basis-data.ts ambil`.
 *
 * Kode keluar: 0 lolos, 1 gerbang gagal (pemblokir baru di luar baseline, atau gerbang OSV gagal), 2 galat alat
 * (biner tidak ada atau tidak cocok, berkas rusak, keluaran alat tak terbaca, perintah repo gagal): gagal tertutup.
 * Artefak antara dihapus dalam `finally` dan saat SIGTERM (wrapper `ci-lokal`). Runtime: Bun saja.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve
} from "node:path";
import {
  bacaSnapshot,
  ekosistemDariBerkas,
  ekosistemDariDaftar,
  umurHari,
  type Snapshot
} from "./osv-basis-data";
import {
  bacaCatatanVerifikasi,
  bacaPin,
  cacheDir,
  kunciPlatform,
  sha256File,
  type BerkasPin,
  type HasilPasang
} from "./pasang-alat-l1";
import {
  argvBandit,
  argvPhpstan,
  cariBandit,
  cariPhpstan,
  type BanditSiap,
  type PhpstanSiap
} from "./pasang-bandit-phpstan";
import {
  bacaPengecualian,
  nilaiGerbangOsv,
  tanggalHariIni
} from "./pengecualian";

// ---------------------------------------------------------------- keputusan template (ubah hanya lewat PR beralasan)

/**
 * Pemblokir bawaan (keputusan template; pemilik dapat mengubahnya di sini). Temuan lain hanya dilaporkan.
 * actionlint: semua temuan. zizmor: severity high. hadolint: level error. ShellCheck: level error.
 * Bandit: severity HIGH dengan confidence MEDIUM atau HIGH (tingkat dikodekan `severity/confidence`).
 * PHPStan: semua error pada level yang berlaku (konfigurasi repo, atau level bawaan template bila tanpa konfigurasi).
 */
export const PEMBLOKIR: Readonly<Record<string, (tingkat: string) => boolean>> =
  {
    actionlint: () => true,
    zizmor: (t) => t === "high",
    hadolint: (t) => t === "error",
    shellcheck: (t) => t === "error",
    bandit: (t) => t.startsWith("high/") && !t.endsWith("/low"),
    phpstan: () => true
  };

export const KONFIGURASI_REL = "tools/ci/l1/l1.config.json";
export const BASELINE_REL = "tools/ci/l1/baseline-l1.json";
export const PENGECUALIAN_REL = "tools/ci/l1/pengecualian.json";
export const EXCLUDE_BAWAAN: readonly string[] = [
  "node_modules",
  "dist",
  "build",
  "vendor"
];
const LINTER = ["zizmor", "actionlint", "hadolint", "shellcheck"] as const;
type NamaLinter = (typeof LINTER)[number];

// ---------------------------------------------------------------- deteksi ekosistem (murni)

/** Cocokkan path dengan satu pola pengecualian: nama segmen, awalan path, atau glob (`*`, `**`). */
export function cocokPola(path: string, pola: string): boolean {
  const p = pola
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  if (p === "") return false;
  if (p.includes("*")) {
    const re = new RegExp(
      "^" +
        p
          .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
          .replace(/\*\*/g, "\u0000")
          .replace(/\*/g, "[^/]*")
          .replace(/\u0000/g, ".*") +
        "$"
    );
    return re.test(p.includes("/") ? path : basename(path));
  }
  if (!p.includes("/")) return path.split("/").includes(p);
  return path === p || path.startsWith(`${p}/`);
}

export function dikecualikan(path: string, pola: readonly string[]): boolean {
  return pola.some((x) => cocokPola(path, x));
}

export interface Deteksi {
  lockfile: string[];
  workflow: string[];
  dockerfile: string[];
  shell: string[];
  python: string[];
  php: string[];
}

export const adalahWorkflow = (p: string): boolean =>
  /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
export const adalahDockerfile = (p: string): boolean =>
  /^Dockerfile(\..+)?$/.test(basename(p)) || /\.Dockerfile$/.test(basename(p));
export const adalahLockfile = (p: string): boolean =>
  basename(p) !== "pom.xml" && ekosistemDariBerkas(p) !== undefined;
export const shebangShell = (baris1: string): boolean =>
  /^#!\s*(?:\/usr\/bin\/env\s+(?:-\S+\s+)*)?(?:\S*\/)?(?:ba)?sh(?:\s|$)/.test(
    baris1
  );

/**
 * Klasifikasikan daftar path (dari `git ls-files`). `shebang(path)` mengembalikan baris pertama berkas
 * tanpa ekstensi, atau undefined; hanya dipanggil untuk berkas tanpa ekstensi yang bukan Dockerfile.
 */
export function deteksiEkosistem(
  berkas: readonly string[],
  exclude: readonly string[],
  shebang: (path: string) => string | undefined = () => undefined
): Deteksi {
  const d: Deteksi = {
    lockfile: [],
    workflow: [],
    dockerfile: [],
    shell: [],
    python: [],
    php: []
  };
  for (const p of [...berkas].sort()) {
    if (dikecualikan(p, exclude)) continue;
    const nama = basename(p);
    if (adalahWorkflow(p)) d.workflow.push(p);
    if (adalahDockerfile(p)) d.dockerfile.push(p);
    if (adalahLockfile(p)) d.lockfile.push(p);
    if (/\.(sh|bash)$/.test(nama)) d.shell.push(p);
    else if (!nama.includes(".") && !adalahDockerfile(p)) {
      const b = shebang(p);
      if (b !== undefined && shebangShell(b)) d.shell.push(p);
    }
    if (/\.py$/.test(nama)) d.python.push(p);
    // Templat Blade (`*.blade.php`) bukan PHP murni: PHPStan tidak bisa menguraikannya.
    if (/\.php$/.test(nama) && !/\.blade\.php$/.test(nama)) d.php.push(p);
  }
  return d;
}

// ---------------------------------------------------------------- konfigurasi repo

export interface Konfigurasi {
  exclude: string[];
  /** actionlint memanggil ShellCheck terpin untuk skrip `run:` (bawaan mati; semua temuan actionlint memblokir). */
  actionlintShellcheck: boolean;
  /** Perintah repo PENGGANTI Bandit atau PHPStan terpin. Exit 0 lolos, 1 temuan, lainnya galat. Bukti lebih lemah: tidak dipin template. */
  perintah: { bandit?: string[]; phpstan?: string[] };
}

export function parseKonfigurasi(raw: unknown): Konfigurasi {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || o.versi !== 1)
    throw new Error('l1.config.json harus berbentuk { "versi": 1, ... }');
  for (const k of Object.keys(o))
    if (!["versi", "exclude", "actionlintShellcheck", "perintah"].includes(k))
      throw new Error(`l1.config.json: kolom tak dikenal ${k}`);
  const strs = (v: unknown, nama: string): string[] => {
    if (
      !Array.isArray(v) ||
      v.some((x) => typeof x !== "string" || x.trim() === "")
    )
      throw new Error(`l1.config.json: ${nama} harus daftar string tak kosong`);
    return v as string[];
  };
  const hasil: Konfigurasi = {
    exclude: [],
    actionlintShellcheck: false,
    perintah: {}
  };
  if (o.exclude !== undefined) hasil.exclude = strs(o.exclude, "exclude");
  if (o.actionlintShellcheck !== undefined) {
    if (typeof o.actionlintShellcheck !== "boolean")
      throw new Error("l1.config.json: actionlintShellcheck harus boolean");
    hasil.actionlintShellcheck = o.actionlintShellcheck;
  }
  if (o.perintah !== undefined) {
    const p = o.perintah as Record<string, unknown>;
    if (!p || typeof p !== "object" || Array.isArray(p))
      throw new Error("l1.config.json: perintah harus objek");
    for (const k of Object.keys(p)) {
      if (k !== "bandit" && k !== "phpstan")
        throw new Error(
          `l1.config.json: perintah.${k} tidak dikenal (bandit atau phpstan)`
        );
      const argv = strs(p[k], `perintah.${k}`);
      if (argv.length === 0)
        throw new Error(`l1.config.json: perintah.${k} kosong`);
      hasil.perintah[k] = argv;
    }
  }
  return hasil;
}

// ---------------------------------------------------------------- temuan linter dan parser (murni)

export interface TemuanMentah {
  alat: string;
  aturan: string;
  path: string;
  line: number;
  col: number;
  /** Tingkat asli alat, huruf kecil. */
  tingkat: string;
  pesan: string;
  /** Teks pengenal sidik jari bila alat menyediakannya; bila kosong dibaca dari baris sumber. */
  teks?: string;
}

export interface Temuan extends Omit<TemuanMentah, "teks" | "col"> {
  fingerprint: string;
  pemblokir: boolean;
}

const normPath = (p: string): string =>
  p.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
export const normalizeLine = (t: string): string =>
  t.replace(/\s+/g, " ").trim();
const satuBaris = (s: unknown): string => String(s ?? "").split("\n")[0] ?? "";

function jsonArray(teks: string, alat: string): unknown[] {
  let v: unknown;
  try {
    v = JSON.parse(teks);
  } catch (e) {
    throw new Error(
      `Keluaran ${alat} bukan JSON yang sah: ${(e as Error).message}`
    );
  }
  if (!Array.isArray(v))
    throw new Error(`Keluaran ${alat} harus berupa larik JSON.`);
  return v;
}

export function parseActionlint(teks: string): TemuanMentah[] {
  return (
    jsonArray(teks, "actionlint") as Array<{
      message?: string;
      filepath?: string;
      line?: number;
      column?: number;
      kind?: string;
    }>
  ).map((e) => ({
    alat: "actionlint",
    aturan: e.kind || "actionlint",
    path: normPath(e.filepath ?? "?"),
    line: e.line ?? 0,
    col: e.column ?? 0,
    tingkat: "error",
    pesan: satuBaris(e.message)
  }));
}

interface LokasiZizmor {
  symbolic?: { key?: { Local?: { verbatim_path?: string } }; kind?: string };
  concrete?: {
    location?: { start_point?: { row?: number; column?: number } };
    feature?: string;
  };
}
export function parseZizmor(teks: string): TemuanMentah[] {
  const out: TemuanMentah[] = [];
  for (const f of jsonArray(teks, "zizmor") as Array<{
    ident?: string;
    desc?: string;
    ignored?: boolean;
    determinations?: { severity?: string };
    locations?: LokasiZizmor[];
  }>) {
    if (f.ignored) continue;
    const lok =
      (f.locations ?? []).find((l) => l.symbolic?.kind === "Primary") ??
      (f.locations ?? [])[0];
    const row = lok?.concrete?.location?.start_point?.row;
    out.push({
      alat: "zizmor",
      aturan: f.ident || "zizmor",
      path: normPath(lok?.symbolic?.key?.Local?.verbatim_path ?? "?"),
      // `row` zizmor berbasis 0.
      line: typeof row === "number" ? row + 1 : 0,
      col: (lok?.concrete?.location?.start_point?.column ?? 0) + 1,
      tingkat: (f.determinations?.severity ?? "unknown").toLowerCase(),
      pesan: satuBaris(f.desc),
      teks: lok?.concrete?.feature
    });
  }
  return out;
}

export function parseHadolint(teks: string): TemuanMentah[] {
  return (
    jsonArray(teks, "hadolint") as Array<{
      code?: string;
      file?: string;
      level?: string;
      line?: number;
      column?: number;
      message?: string;
    }>
  ).map((e) => ({
    alat: "hadolint",
    aturan: e.code || "hadolint",
    path: normPath(e.file ?? "?"),
    line: e.line ?? 0,
    col: e.column ?? 0,
    tingkat: (e.level ?? "unknown").toLowerCase(),
    pesan: satuBaris(e.message)
  }));
}

export function parseShellcheck(teks: string): TemuanMentah[] {
  let v: { comments?: unknown };
  try {
    v = JSON.parse(teks);
  } catch (e) {
    throw new Error(
      `Keluaran shellcheck bukan JSON yang sah: ${(e as Error).message}`
    );
  }
  if (!v || !Array.isArray(v.comments))
    throw new Error("Keluaran shellcheck json1 harus memuat larik comments.");
  return (
    v.comments as Array<{
      file?: string;
      line?: number;
      column?: number;
      level?: string;
      code?: number;
      message?: string;
    }>
  ).map((e) => ({
    alat: "shellcheck",
    aturan: `SC${e.code ?? "?"}`,
    path: normPath(e.file ?? "?"),
    line: e.line ?? 0,
    col: e.column ?? 0,
    tingkat: (e.level ?? "unknown").toLowerCase(),
    pesan: satuBaris(e.message)
  }));
}

/** Bandit `-f json`. `errors` (berkas gagal diurai) membuat run gagal tertutup: kecualikan path-nya atau perbaiki. */
export function parseBandit(teks: string): TemuanMentah[] {
  let v: { results?: unknown; errors?: unknown };
  try {
    v = JSON.parse(teks);
  } catch (e) {
    throw new Error(
      `Keluaran bandit bukan JSON yang sah: ${(e as Error).message}`
    );
  }
  if (!v || !Array.isArray(v.results) || !Array.isArray(v.errors))
    throw new Error("Keluaran bandit harus memuat larik results dan errors.");
  if (v.errors.length > 0) {
    const contoh = (v.errors as Array<{ filename?: string; reason?: string }>)
      .slice(0, 3)
      .map((e) => `${e.filename ?? "?"}: ${e.reason ?? "?"}`)
      .join(" | ");
    throw new Error(
      `Bandit gagal memeriksa ${v.errors.length} berkas (${contoh}). Perbaiki atau kecualikan path itu dengan "exclude".`
    );
  }
  return (
    v.results as Array<{
      filename?: string;
      line_number?: number;
      issue_severity?: string;
      issue_confidence?: string;
      test_id?: string;
      issue_text?: string;
    }>
  ).map((e) => ({
    alat: "bandit",
    aturan: e.test_id || "bandit",
    path: normPath(e.filename ?? "?"),
    line: e.line_number ?? 0,
    col: 0,
    tingkat: `${(e.issue_severity ?? "unknown").toLowerCase()}/${(e.issue_confidence ?? "unknown").toLowerCase()}`,
    pesan: satuBaris(e.issue_text)
  }));
}

/**
 * PHPStan `--error-format=json`. `files` berkunci path (absolut), dijadikan relatif terhadap `root`. Kunci `errors` di
 * tingkat atas (galat umum, mis. pola ignore yang tidak terpakai) menjadi temuan berpath "(phpstan)".
 */
export function parsePhpstan(teks: string, root: string): TemuanMentah[] {
  let v: { files?: unknown; errors?: unknown };
  try {
    v = JSON.parse(teks);
  } catch (e) {
    throw new Error(
      `Keluaran phpstan bukan JSON yang sah: ${(e as Error).message}`
    );
  }
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.files !== "object" ||
    v.files === null ||
    Array.isArray(v.files)
  )
    throw new Error("Keluaran phpstan harus memuat objek files.");
  const awalan = root.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  const rel = (p: string): string => {
    const n = normPath(p);
    return n.startsWith(awalan) ? n.slice(awalan.length) : n;
  };
  const out: TemuanMentah[] = [];
  for (const [path, f] of Object.entries(
    v.files as Record<
      string,
      {
        messages?: Array<{
          message?: string;
          line?: number | null;
          identifier?: string;
        }>;
      }
    >
  )) {
    for (const m of f?.messages ?? []) {
      out.push({
        alat: "phpstan",
        aturan: m.identifier || "phpstan",
        path: rel(path),
        line: m.line ?? 0,
        col: 0,
        tingkat: "error",
        pesan: satuBaris(m.message),
        // Tanpa nomor baris, sidik jari dari pesan (bukan dari baris sumber kosong).
        teks: m.line ? undefined : satuBaris(m.message)
      });
    }
  }
  if (v.errors !== undefined && !Array.isArray(v.errors))
    throw new Error("Keluaran phpstan: errors harus larik.");
  for (const e of (v.errors ?? []) as unknown[]) {
    out.push({
      alat: "phpstan",
      aturan: "galat-umum",
      path: "(phpstan)",
      line: 0,
      col: 0,
      tingkat: "error",
      pesan: satuBaris(e),
      teks: satuBaris(e)
    });
  }
  return out;
}

export function fingerprintOf(
  alat: string,
  aturan: string,
  path: string,
  teks: string,
  kemunculan: number
): string {
  return createHash("sha256")
    .update(
      `${alat}\n${aturan}\n${path}\n${normalizeLine(teks)}\n${kemunculan}`
    )
    .digest("hex");
}

export function adalahPemblokir(alat: string, tingkat: string): boolean {
  const f = PEMBLOKIR[alat];
  return f ? f(tingkat) : false;
}

/**
 * Beri sidik jari yang stabil terhadap pergeseran baris: sha256 dari alat, aturan, path, teks baris temuan yang
 * dirapatkan whitespace-nya, dan indeks kemunculan per (alat, aturan, path, teks). `bacaBaris(path, line)` membaca sumber.
 */
export function beriFingerprint(
  mentah: readonly TemuanMentah[],
  bacaBaris: (path: string, line: number) => string
): Temuan[] {
  const urut = [...mentah].sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.line - b.line ||
      a.col - b.col ||
      a.alat.localeCompare(b.alat) ||
      a.aturan.localeCompare(b.aturan)
  );
  const seen = new Map<string, number>();
  return urut.map((m) => {
    const teks = normalizeLine(m.teks ?? bacaBaris(m.path, m.line));
    const kunci = `${m.alat}\n${m.aturan}\n${m.path}\n${teks}`;
    const n = seen.get(kunci) ?? 0;
    seen.set(kunci, n + 1);
    return {
      alat: m.alat,
      aturan: m.aturan,
      path: m.path,
      line: m.line,
      tingkat: m.tingkat,
      pesan: m.pesan,
      fingerprint: fingerprintOf(m.alat, m.aturan, m.path, teks, n),
      pemblokir: adalahPemblokir(m.alat, m.tingkat)
    };
  });
}

export function hitungPerTingkat(
  temuan: readonly { tingkat: string }[]
): Record<string, number> {
  const c: Record<string, number> = {};
  for (const t of temuan) c[t.tingkat] = (c[t.tingkat] ?? 0) + 1;
  return c;
}

// ---------------------------------------------------------------- baseline linter (hanya menyusut)

export interface EntriBaseline {
  alat: string;
  aturan: string;
  path: string;
  fingerprint: string;
  alasan: string;
  /** Info saja, bukan kunci. */
  baris?: number;
}
export interface BaselineL1 {
  versi: 1;
  entri: EntriBaseline[];
}

export function parseBaseline(raw: unknown): BaselineL1 {
  const o = raw as { versi?: unknown; entri?: unknown } | null;
  if (!o || o.versi !== 1 || !Array.isArray(o.entri))
    throw new Error("Baseline L1 rusak: butuh {versi:1, entri:[...]}");
  const seen = new Set<string>();
  for (const e of o.entri as EntriBaseline[]) {
    for (const k of [
      "alat",
      "aturan",
      "path",
      "fingerprint",
      "alasan"
    ] as const) {
      if (typeof e?.[k] !== "string" || (e[k] as string).trim() === "") {
        throw new Error(
          `Entri baseline L1 tanpa bidang "${k}" (alasan wajib): ${JSON.stringify(e)}`
        );
      }
    }
    if (seen.has(e.fingerprint))
      throw new Error(`Entri baseline L1 ganda: ${e.fingerprint}`);
    seen.add(e.fingerprint);
  }
  return { versi: 1, entri: o.entri as EntriBaseline[] };
}

export function urutkanEntri(e: readonly EntriBaseline[]): EntriBaseline[] {
  return [...e].sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.alat.localeCompare(b.alat) ||
      a.aturan.localeCompare(b.aturan) ||
      a.fingerprint.localeCompare(b.fingerprint)
  );
}

export interface DiffBaseline {
  baru: Temuan[];
  tercakup: Temuan[];
  basi: EntriBaseline[];
}

/** Hanya temuan pemblokir yang dibandingkan dengan baseline. */
export function bandingkanBaseline(
  temuan: readonly Temuan[],
  baseline: BaselineL1
): DiffBaseline {
  const blok = temuan.filter((t) => t.pemblokir);
  const dikenal = new Set(baseline.entri.map((e) => e.fingerprint));
  const ada = new Set(blok.map((t) => t.fingerprint));
  return {
    baru: blok.filter((t) => !dikenal.has(t.fingerprint)),
    tercakup: blok.filter((t) => dikenal.has(t.fingerprint)),
    basi: baseline.entri.filter((e) => !ada.has(e.fingerprint))
  };
}

export function buatBaseline(
  temuan: readonly Temuan[],
  tanggal: string
): BaselineL1 {
  return {
    versi: 1,
    entri: urutkanEntri(
      temuan
        .filter((t) => t.pemblokir)
        .map((t) => ({
          alat: t.alat,
          aturan: t.aturan,
          path: t.path,
          fingerprint: t.fingerprint,
          alasan: `temuan lama saat adopsi ${tanggal}`,
          baris: t.line
        }))
    )
  };
}

export function pastikanTanpaTambahan(
  lama: BaselineL1,
  baru: BaselineL1
): void {
  const dikenal = new Set(lama.entri.map((e) => e.fingerprint));
  const tambahan = baru.entri.filter((e) => !dikenal.has(e.fingerprint));
  if (tambahan.length > 0)
    throw new Error(
      `Baseline L1 TIDAK BOLEH bertambah lewat skrip (${tambahan.length} entri baru). Tambah dengan edit tangan + alasan.`
    );
}

export function rapikanBaseline(
  lama: BaselineL1,
  temuan: readonly Temuan[]
): { baseline: BaselineL1; dibuang: EntriBaseline[] } {
  const ada = new Set(
    temuan.filter((t) => t.pemblokir).map((t) => t.fingerprint)
  );
  const baseline: BaselineL1 = {
    versi: 1,
    entri: urutkanEntri(lama.entri.filter((e) => ada.has(e.fingerprint)))
  };
  pastikanTanpaTambahan(lama, baseline);
  return {
    baseline,
    dibuang: lama.entri.filter((e) => !ada.has(e.fingerprint))
  };
}

// ---------------------------------------------------------------- proses anak

const anak = new Set<ReturnType<typeof Bun.spawn>>();

interface HasilProses {
  kode: number;
  stdout: string;
  stderr: string;
  ms: number;
}

async function jalankan(
  argv: string[],
  cwd: string,
  env?: Record<string, string>
): Promise<HasilProses> {
  const t0 = performance.now();
  const p = Bun.spawn(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env }
  });
  anak.add(p);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text()
    ]);
    const kode = await p.exited;
    return { kode, stdout, stderr, ms: Math.round(performance.now() - t0) };
  } finally {
    anak.delete(p);
  }
}

async function dalamTmp<T>(fn: (tmp: string) => Promise<T>): Promise<T> {
  const tmp = mkdtempSync(join(tmpdir(), "jalankan-l1-"));
  // Dihentikan batas waktu (ci-lokal mengirim SIGTERM): hentikan alat, hapus artefak antara.
  const onSignal = (sig: NodeJS.Signals) => {
    for (const p of anak) p.kill();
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

// ---------------------------------------------------------------- argumen

export interface Opsi {
  perintah: "scan" | "baseline";
  root: string;
  baseline: string;
  konfigurasi: string;
  pengecualian: string;
  osvDb: string;
  cache?: string;
  keluaran?: string;
  exclude: string[];
  maksUmurHari?: number;
  buat: boolean;
  rapikan: boolean;
  lapor: boolean;
}

export function parseArgs(
  argv: readonly string[],
  cwd: string = process.cwd()
): Opsi {
  const o = {
    root: cwd,
    baseline: "",
    konfigurasi: "",
    pengecualian: "",
    osvDb: "",
    cache: undefined as string | undefined,
    keluaran: undefined as string | undefined,
    exclude: [] as string[],
    maks: undefined as number | undefined,
    buat: false,
    rapikan: false,
    lapor: false
  };
  let perintah: "scan" | "baseline" = "scan";
  const args = [...argv];
  if (args[0] === "scan" || args[0] === "baseline")
    perintah = args.shift() as "scan" | "baseline";
  const nilai = (i: number, nama: string): string => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--"))
      throw new Error(`${nama} butuh nilai`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--root":
        o.root = resolve(nilai(i++, a));
        break;
      case "--baseline":
        o.baseline = resolve(nilai(i++, a));
        break;
      case "--konfigurasi":
        o.konfigurasi = resolve(nilai(i++, a));
        break;
      case "--pengecualian":
        o.pengecualian = resolve(nilai(i++, a));
        break;
      case "--osv-db":
        o.osvDb = resolve(nilai(i++, a));
        break;
      case "--cache":
        o.cache = resolve(nilai(i++, a));
        break;
      case "--keluaran":
        o.keluaran = resolve(nilai(i++, a));
        break;
      case "--exclude":
        o.exclude.push(nilai(i++, a));
        break;
      case "--maks-umur-hari": {
        const n = Number.parseInt(nilai(i++, a), 10);
        if (!Number.isFinite(n) || n < 0)
          throw new Error("--maks-umur-hari harus bilangan bulat >= 0");
        o.maks = n;
        break;
      }
      case "--buat":
        o.buat = true;
        break;
      case "--rapikan":
        o.rapikan = true;
        break;
      case "--lapor":
        o.lapor = true;
        break;
      default:
        throw new Error(`Argumen tak dikenal: ${a}`);
    }
  }
  const root = resolve(o.root);
  const xdg =
    process.env.XDG_CACHE_HOME || join(process.env.HOME ?? "", ".cache");
  return {
    perintah,
    root,
    baseline: o.baseline || join(root, BASELINE_REL),
    konfigurasi: o.konfigurasi || join(root, KONFIGURASI_REL),
    pengecualian: o.pengecualian || join(root, PENGECUALIAN_REL),
    osvDb:
      o.osvDb ||
      process.env.OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY ||
      join(xdg, "ci-keamanan", "osv-db"),
    cache: o.cache,
    keluaran: o.keluaran,
    exclude: o.exclude,
    maksUmurHari: o.maks,
    buat: o.buat,
    rapikan: o.rapikan,
    lapor: o.lapor
  };
}

// ---------------------------------------------------------------- berkas repo

async function daftarBerkas(root: string): Promise<string[]> {
  const r = await jalankan(["git", "ls-files", "-z"], root);
  if (r.kode !== 0)
    throw new Error(
      `git ls-files gagal di ${root}: ${r.stderr.trim().slice(-300)}`
    );
  return r.stdout.split("\0").filter(Boolean).map(normPath);
}

/** Hanya berkas biasa (bukan symlink, submodule, atau yang hilang dari working tree). */
function berkasBiasa(root: string, p: string): boolean {
  try {
    return lstatSync(join(root, p)).isFile();
  } catch {
    return false;
  }
}

function barisPertama(root: string, p: string): string | undefined {
  try {
    const fd = openSync(join(root, p), "r");
    try {
      const buf = Buffer.alloc(128);
      const n = readSync(fd, buf, 0, 128, 0);
      return buf.subarray(0, n).toString("utf8").split("\n")[0];
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function pembacaBaris(root: string): (path: string, line: number) => string {
  const cache = new Map<string, string[]>();
  return (path, line) => {
    const abs = resolve(root, path);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) return "";
    let baris = cache.get(abs);
    if (!baris) {
      try {
        baris = readFileSync(abs, "utf8").split("\n");
      } catch {
        baris = [];
      }
      cache.set(abs, baris);
    }
    return baris[line - 1] ?? "";
  };
}

function bacaJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: bukan JSON yang sah (${(e as Error).message})`);
  }
}

// ---------------------------------------------------------------- biner

interface Biner {
  exe: string;
  versi: string;
  sha256: string;
  /** Hasil verifikasi tanda tangan tercatat saat pemasangan (hanya untuk alat yang pinnya memuat spek verifikasi). */
  verifikasi?: HasilPasang["verifikasi"];
}

/** Cari biner di cache pemasang; hash dihitung ulang. Tidak pernah mengunduh. */
async function cariBiner(
  nama: string,
  pin: BerkasPin,
  cache: string | undefined
): Promise<Biner> {
  const alat = pin.alat[nama];
  const p = alat?.platform[kunciPlatform()];
  if (!alat || !p) throw new Error(`${nama}: tidak ada pin untuk platform ini`);
  const harap = p.ekstrak ? p.ekstrak.binerSha256 : (p.sha256 as string);
  const exe = join(cacheDir(nama, alat.versi, cache), nama);
  if (!existsSync(exe))
    throw new Error(
      `${nama} ${alat.versi} belum ada di cache (${exe}). Jalankan: bun tools/ci/l1/pasang-alat-l1.ts pasang semua`
    );
  const aktual = await sha256File(exe);
  if (aktual !== harap)
    throw new Error(
      `${nama}: sha256 biner di cache tidak cocok pin (harap ${harap}, dapat ${aktual}). Biner ditolak; hapus cache alat itu lalu pasang ulang.`
    );
  return {
    exe,
    versi: alat.versi,
    sha256: aktual,
    verifikasi: p.verifikasi
      ? bacaCatatanVerifikasi(
          cacheDir(nama, alat.versi, cache),
          aktual,
          p.verifikasi
        )
      : undefined
  };
}

// ---------------------------------------------------------------- ringkasan

/** Bandit dan PHPStan terpin yang dipakai run ini. */
interface EkosistemSiap {
  bandit?: BanditSiap;
  phpstan?: PhpstanSiap;
}

interface RingkasAlat {
  versi: string;
  /** sha256 biner; untuk Bandit: digest pohon site-packages terpasang. */
  sha256: string;
  /** Hasil verifikasi tanda tangan saat pemasangan (bila alat bertanda tangan) atau catatan lain yang relevan. */
  verifikasi?: unknown;
  catatan?: string;
  berkas: number;
  waktuMs: number;
  temuan: number;
  jumlahPerTingkat: Record<string, number>;
  pemblokir: number;
  pemblokirBaru: number;
}
interface RingkasPerintahRepo {
  perintah: string[];
  kodeKeluar: number;
  waktuMs: number;
  catatan: string;
}

const tanggalLokal = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function cetakTemuan(t: Temuan): string {
  return `  [BLOKIR] ${t.path}:${t.line}  ${t.alat}/${t.aturan} (${t.tingkat})\n      ${t.pesan}`;
}

// ---------------------------------------------------------------- inti

interface Konteks {
  opsi: Opsi;
  konfig: Konfigurasi;
  deteksi: Deteksi;
  pin: BerkasPin;
}

async function siapkan(opsi: Opsi): Promise<Konteks> {
  const konfig = existsSync(opsi.konfigurasi)
    ? parseKonfigurasi(bacaJson(opsi.konfigurasi))
    : { exclude: [], actionlintShellcheck: false, perintah: {} };
  const semua = (await daftarBerkas(opsi.root)).filter((p) =>
    berkasBiasa(opsi.root, p)
  );
  const exclude = [...EXCLUDE_BAWAAN, ...konfig.exclude, ...opsi.exclude];
  const deteksi = deteksiEkosistem(semua, exclude, (p) =>
    barisPertama(opsi.root, p)
  );
  return { opsi, konfig, deteksi, pin: bacaPin() };
}

/** Jalankan linter yang berlaku. Mengembalikan temuan berfingerprint dan ringkasan per alat. */
async function jalankanLinter(
  k: Konteks,
  biner: Partial<Record<NamaLinter, Biner>>,
  eko: EkosistemSiap = {}
): Promise<{ temuan: Temuan[]; alat: Record<string, RingkasAlat> }> {
  const { opsi, deteksi, konfig } = k;
  const mentahPerAlat: Record<
    string,
    { mentah: TemuanMentah[]; ms: number; berkas: number }
  > = {};
  const galatKeluaran = (nama: string, r: HasilProses, ok: number[]): void => {
    if (!ok.includes(r.kode))
      throw new Error(
        `${nama} gagal (kode ${r.kode}): ${(r.stderr || r.stdout).trim().split("\n").slice(-5).join(" | ")}`
      );
  };
  if (biner.zizmor) {
    const r = await jalankan(
      [
        biner.zizmor.exe,
        "--offline",
        "--no-progress",
        "--no-exit-codes",
        "--format",
        "json-v1",
        ...deteksi.workflow
      ],
      opsi.root
    );
    galatKeluaran("zizmor", r, [0]);
    mentahPerAlat.zizmor = {
      mentah: parseZizmor(r.stdout),
      ms: r.ms,
      berkas: deteksi.workflow.length
    };
  }
  if (biner.actionlint) {
    const sc =
      konfig.actionlintShellcheck && biner.shellcheck
        ? biner.shellcheck.exe
        : "";
    const r = await jalankan(
      [
        biner.actionlint.exe,
        "-format",
        "{{json .}}",
        "-no-color",
        `-shellcheck=${sc}`,
        "-pyflakes=",
        ...deteksi.workflow
      ],
      opsi.root
    );
    galatKeluaran("actionlint", r, [0, 1]);
    mentahPerAlat.actionlint = {
      mentah: parseActionlint(r.stdout),
      ms: r.ms,
      berkas: deteksi.workflow.length
    };
  }
  if (biner.hadolint) {
    const r = await jalankan(
      [
        biner.hadolint.exe,
        "--format",
        "json",
        "--no-color",
        "--no-fail",
        ...deteksi.dockerfile
      ],
      opsi.root
    );
    galatKeluaran("hadolint", r, [0]);
    mentahPerAlat.hadolint = {
      mentah: parseHadolint(r.stdout),
      ms: r.ms,
      berkas: deteksi.dockerfile.length
    };
  }
  if (biner.shellcheck && deteksi.shell.length > 0) {
    const r = await jalankan(
      [biner.shellcheck.exe, "--format", "json1", ...deteksi.shell],
      opsi.root
    );
    galatKeluaran("shellcheck", r, [0, 1]);
    mentahPerAlat.shellcheck = {
      mentah: parseShellcheck(r.stdout),
      ms: r.ms,
      berkas: deteksi.shell.length
    };
  }
  const meta: Record<
    string,
    { versi: string; sha256: string; catatan?: string; verifikasi?: unknown }
  > = {};
  if (eko.bandit && deteksi.python.length > 0) {
    const b = eko.bandit;
    const r = await jalankan(argvBandit(b, deteksi.python), opsi.root);
    galatKeluaran("bandit", r, [0]);
    mentahPerAlat.bandit = {
      mentah: parseBandit(r.stdout),
      ms: r.ms,
      berkas: deteksi.python.length
    };
    meta.bandit = {
      versi: b.versi,
      sha256: b.treeSha256,
      catatan: `python ${b.python.versi}; pohon site-packages terpin (hash PyPI); pemblokir: severity HIGH dengan confidence MEDIUM atau HIGH`
    };
  }
  if (eko.phpstan && deteksi.php.length > 0) {
    const s = eko.phpstan;
    const a = argvPhpstan(s, opsi.root, deteksi.php);
    const r = await jalankan(a.argv, opsi.root);
    galatKeluaran("phpstan", r, [0, 1]);
    mentahPerAlat.phpstan = {
      mentah: parsePhpstan(r.stdout, opsi.root),
      ms: r.ms,
      berkas: deteksi.php.length
    };
    meta.phpstan = {
      versi: s.versi,
      sha256: s.sha256,
      verifikasi: s.verifikasi,
      catatan: a.konfigurasi
        ? `konfigurasi repo ${a.konfigurasi} (level dan paths dari konfigurasi; exclude l1.config.json tidak berlaku)`
        : `tanpa konfigurasi phpstan di repo: level bawaan template ${a.level}`
    };
  }
  const temuan = beriFingerprint(
    Object.values(mentahPerAlat).flatMap((x) => x.mentah),
    pembacaBaris(opsi.root)
  );
  const alat: Record<string, RingkasAlat> = {};
  for (const [nama, x] of Object.entries(mentahPerAlat)) {
    const milik = temuan.filter((t) => t.alat === nama);
    const b = (meta[nama] ?? (biner[nama as NamaLinter] as Biner)) as {
      versi: string;
      sha256: string;
      catatan?: string;
      verifikasi?: unknown;
    };
    alat[nama] = {
      versi: b.versi,
      sha256: b.sha256,
      ...(b.verifikasi !== undefined ? { verifikasi: b.verifikasi } : {}),
      ...(b.catatan ? { catatan: b.catatan } : {}),
      berkas: x.berkas,
      waktuMs: x.ms,
      temuan: milik.length,
      jumlahPerTingkat: hitungPerTingkat(milik),
      pemblokir: milik.filter((t) => t.pemblokir).length,
      pemblokirBaru: 0
    };
  }
  return { temuan, alat };
}

/** Alat linter yang dibutuhkan hasil deteksi. */
function linterDibutuhkan(d: Deteksi, konfig: Konfigurasi): NamaLinter[] {
  const n: NamaLinter[] = [];
  if (d.workflow.length > 0) n.push("zizmor", "actionlint");
  if (d.dockerfile.length > 0) n.push("hadolint");
  if (
    d.shell.length > 0 ||
    (d.workflow.length > 0 && konfig.actionlintShellcheck)
  )
    n.push("shellcheck");
  return n;
}

async function cariSemuaBiner(
  nama: readonly NamaLinter[],
  k: Konteks
): Promise<Partial<Record<NamaLinter, Biner>>> {
  const out: Partial<Record<NamaLinter, Biner>> = {};
  const galat: string[] = [];
  for (const n of nama) {
    try {
      out[n] = await cariBiner(n, k.pin, k.opsi.cache);
    } catch (e) {
      galat.push((e as Error).message);
    }
  }
  if (galat.length > 0) throw new Error(galat.join("\n"));
  return out;
}

/** Bandit dan PHPStan terpin untuk ekosistem yang terdeteksi, kecuali repo menyediakan perintah pengganti. Tidak pernah mengunduh. */
async function cariEkosistem(
  k: Konteks
): Promise<{ eko: EkosistemSiap; galat: string[] }> {
  const eko: EkosistemSiap = {};
  const galat: string[] = [];
  if (k.deteksi.python.length > 0 && !k.konfig.perintah.bandit) {
    try {
      eko.bandit = await cariBandit({ pin: k.pin, cache: k.opsi.cache });
    } catch (e) {
      galat.push(
        `Ada ${k.deteksi.python.length} berkas Python. ${(e as Error).message} Atau isi "perintah.bandit" di ${KONFIGURASI_REL}, atau kecualikan path-nya dengan "exclude".`
      );
    }
  }
  if (k.deteksi.php.length > 0 && !k.konfig.perintah.phpstan) {
    try {
      eko.phpstan = await cariPhpstan({ pin: k.pin, cache: k.opsi.cache });
    } catch (e) {
      galat.push(
        `Ada ${k.deteksi.php.length} berkas PHP. ${(e as Error).message} Atau isi "perintah.phpstan" di ${KONFIGURASI_REL}, atau kecualikan path-nya dengan "exclude".`
      );
    }
  }
  return { eko, galat };
}

function periksaBasisDataOsv(k: Konteks): Snapshot {
  const eko = ekosistemDariDaftar(k.deteksi.lockfile);
  const hilang = eko.filter(
    (e) => !existsSync(join(k.opsi.osvDb, "osv-scalibr", e, "all.zip"))
  );
  const petunjuk = `Ambil dulu: bun tools/ci/l1/osv-basis-data.ts ambil --ke ${k.opsi.osvDb} --ekosistem ${eko.join(",")}`;
  if (hilang.length > 0)
    throw new Error(
      `Basis data OSV untuk ${hilang.join(", ")} tidak ada di ${k.opsi.osvDb}. ${petunjuk}`
    );
  let snap: Snapshot;
  try {
    snap = bacaSnapshot(k.opsi.osvDb);
  } catch (e) {
    throw new Error(
      `snapshot.json basis data OSV tidak terbaca di ${k.opsi.osvDb} (${(e as Error).message}). ${petunjuk}`
    );
  }
  const ada = new Set(snap.entri.map((e) => e.ekosistem));
  const kurang = eko.filter((e) => !ada.has(e));
  if (kurang.length > 0)
    throw new Error(
      `snapshot.json tidak mencatat ekosistem ${kurang.join(", ")}. ${petunjuk}`
    );
  if (
    k.opsi.maksUmurHari !== undefined &&
    umurHari(snap) > k.opsi.maksUmurHari
  ) {
    throw new Error(
      `Snapshot basis data OSV berumur ${umurHari(snap)} hari (batas ${k.opsi.maksUmurHari}). ${petunjuk}`
    );
  }
  return snap;
}

async function cmdScan(opsi: Opsi): Promise<number> {
  const k = await siapkan(opsi);
  const { deteksi, konfig } = k;
  // Prasyarat dikumpulkan dulu supaya semua galat terlihat sekaligus (gagal tertutup, tanpa unduhan).
  const galat: string[] = [];
  let biner: Partial<Record<NamaLinter, Biner>> = {};
  try {
    biner = await cariSemuaBiner(linterDibutuhkan(deteksi, konfig), k);
  } catch (e) {
    galat.push((e as Error).message);
  }
  let osvBiner: Biner | undefined;
  let snapshot: Snapshot | undefined;
  if (deteksi.lockfile.length > 0) {
    try {
      osvBiner = await cariBiner("osv-scanner", k.pin, opsi.cache);
    } catch (e) {
      galat.push((e as Error).message);
    }
    try {
      snapshot = periksaBasisDataOsv(k);
    } catch (e) {
      galat.push((e as Error).message);
    }
  }
  const { eko, galat: galatEko } = await cariEkosistem(k);
  galat.push(...galatEko);
  const pengecualian =
    deteksi.lockfile.length > 0
      ? bacaPengecualian(opsi.pengecualian, tanggalHariIni())
      : { galat: [], aktif: [], kedaluwarsa: [] };
  for (const g of pengecualian.galat) galat.push(`pengecualian: ${g}`);
  let baseline: BaselineL1 | undefined;
  if (existsSync(opsi.baseline)) {
    try {
      baseline = parseBaseline(bacaJson(opsi.baseline));
    } catch (e) {
      galat.push((e as Error).message);
    }
  }
  if (galat.length > 0) {
    console.error("GALAT ALAT (gagal tertutup):");
    for (const g of galat) console.error(`  - ${g}`);
    return 2;
  }

  return dalamTmp(async (tmp) => {
    const t0 = performance.now();
    const { temuan, alat } = await jalankanLinter(k, biner, eko);
    const diff = bandingkanBaseline(
      temuan,
      baseline ?? { versi: 1, entri: [] }
    );
    for (const t of diff.baru) alat[t.alat]!.pemblokirBaru++;

    // OSV-Scanner + gerbang.
    let osv: Record<string, unknown> | undefined;
    let osvMemblokir = 0;
    if (osvBiner && snapshot) {
      const berkasOut = join(tmp, "osv.json");
      const argv = [
        osvBiner.exe,
        "scan",
        "source",
        "--offline",
        "--no-resolve",
        "--format",
        "json",
        "--output-file",
        berkasOut,
        ...deteksi.lockfile.flatMap((f) => ["-L", f])
      ];
      const r = await jalankan(argv, opsi.root, {
        OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: opsi.osvDb
      });
      // Kode 1 = ada temuan; keputusan gerbang diambil dari hasil JSON, bukan dari kode keluar.
      if ((r.kode !== 0 && r.kode !== 1) || !existsSync(berkasOut)) {
        throw new Error(
          `osv-scanner gagal (kode ${r.kode}): ${(r.stderr || r.stdout).trim().split("\n").slice(-5).join(" | ")}`
        );
      }
      const g = nilaiGerbangOsv(
        bacaJson(berkasOut) as Parameters<typeof nilaiGerbangOsv>[0],
        pengecualian.aktif,
        pengecualian.kedaluwarsa
      );
      osvMemblokir = g.memblokir.length;
      osv = {
        versi: osvBiner.versi,
        sha256: osvBiner.sha256,
        verifikasi: osvBiner.verifikasi ?? null,
        waktuMs: r.ms,
        berkas: deteksi.lockfile,
        snapshot: { tanggal: snapshot.tanggalSnapshot, entri: snapshot.entri },
        temuan: g.temuan.length,
        jumlahPerTingkat: hitungPerTingkat(g.temuan),
        memblokir: g.memblokir.length,
        dikecualikan: g.dikecualikan.length,
        tanpaTingkat: g.tanpaTingkat.length,
        pengecualianKedaluwarsa: g.pengecualianKedaluwarsa.length,
        daftarMemblokir: g.memblokir.map((t) => ({
          paket: t.paket,
          versi: t.versi,
          tingkat: t.tingkat,
          ids: t.ids
        }))
      };
      console.log(
        `osv-scanner ${osvBiner.versi}: ${deteksi.lockfile.length} lockfile, ${r.ms} ms; snapshot ${snapshot.tanggalSnapshot}; temuan=${g.temuan.length} memblokir=${g.memblokir.length} dikecualikan=${g.dikecualikan.length} tanpa-tingkat=${g.tanpaTingkat.length} pengecualian-kedaluwarsa=${g.pengecualianKedaluwarsa.length}`
      );
      for (const t of g.memblokir)
        console.log(
          `  [BLOKIR] ${t.tingkat}  ${t.paket}@${t.versi}  ${t.ids.join(",")}`
        );
      for (const t of g.tanpaTingkat)
        console.log(
          `  [PERIKSA] tanpa tingkat  ${t.paket}@${t.versi}  ${t.ids.join(",")}`
        );
      for (const e of g.pengecualianKedaluwarsa)
        console.log(`  [KEDALUWARSA] ${e.id}  ${e.kedaluwarsa}`);
    }

    // Perintah repo (Bandit, PHPStan).
    const perintahRepo: Record<string, RingkasPerintahRepo> = {};
    let perintahGagal = 0;
    for (const [nama, argv, ada] of [
      ["bandit", konfig.perintah.bandit, deteksi.python.length > 0],
      ["phpstan", konfig.perintah.phpstan, deteksi.php.length > 0]
    ] as const) {
      if (!ada || !argv) continue;
      const r = await jalankan(argv, opsi.root);
      if (r.kode !== 0 && r.kode !== 1)
        throw new Error(
          `perintah repo ${nama} gagal (kode ${r.kode}): ${(r.stderr || r.stdout).trim().split("\n").slice(-5).join(" | ")}`
        );
      if (r.kode === 1) perintahGagal++;
      perintahRepo[nama] = {
        perintah: argv,
        kodeKeluar: r.kode,
        waktuMs: r.ms,
        catatan: "perintah milik repo, tidak dipin oleh template"
      };
      console.log(
        `${nama} (perintah repo, tidak dipin): ${r.ms} ms; kode ${r.kode}`
      );
      if (r.kode === 1)
        console.log(
          (r.stdout + r.stderr).trim().split("\n").slice(-40).join("\n")
        );
    }

    for (const [nama, a] of Object.entries(alat)) {
      const tingkat =
        Object.entries(a.jumlahPerTingkat)
          .map(([t, n]) => `${t}=${n}`)
          .join(" ") || "-";
      console.log(
        `${nama} ${a.versi}: ${a.berkas} berkas, ${a.waktuMs} ms; temuan=${a.temuan} (${tingkat}); pemblokir=${a.pemblokir}, baru=${a.pemblokirBaru}`
      );
    }
    if (baseline)
      console.log(
        `baseline L1: ${baseline.entri.length} entri (${diff.tercakup.length} tercakup, ${diff.basi.length} basi)`
      );
    else console.log("baseline L1: tidak ada");
    if (diff.basi.length > 0)
      console.log(
        `Catatan: ${diff.basi.length} entri baseline basi; jalankan "baseline --rapikan".`
      );

    const gagal = diff.baru.length > 0 || osvMemblokir > 0 || perintahGagal > 0;
    const ringkasan = {
      versi: 1,
      tanggal: new Date().toISOString(),
      mode: opsi.lapor ? "lapor" : "gerbang",
      ekosistem: {
        lockfile: deteksi.lockfile,
        workflow: deteksi.workflow.length,
        dockerfile: deteksi.dockerfile.length,
        shell: deteksi.shell.length,
        python: deteksi.python.length,
        php: deteksi.php.length
      },
      alat,
      osv: osv ?? null,
      perintahRepo,
      baseline: {
        ada: baseline !== undefined,
        entri: baseline?.entri.length ?? 0,
        tercakup: diff.tercakup.length,
        basi: diff.basi.length
      },
      pemblokirBaru: diff.baru,
      waktuTotalMs: Math.round(performance.now() - t0),
      lolos: !gagal
    };
    if (opsi.keluaran) {
      mkdirSync(opsi.keluaran, { recursive: true });
      writeFileSync(
        join(opsi.keluaran, "ringkasan-l1.json"),
        JSON.stringify({ ...ringkasan, temuan }, null, 2) + "\n"
      );
    }
    if (diff.baru.length > 0) {
      console.log(
        `GAGAL: ${diff.baru.length} temuan pemblokir baru di luar baseline:`
      );
      for (const t of diff.baru) console.log(cetakTemuan(t));
      console.log(
        "Perbaiki, atau (tinjauan manusia di PR) tambah entri baseline dengan edit tangan + alasan."
      );
    }
    if (gagal && opsi.lapor) {
      console.log(
        "MODE LAPOR: gerbang gagal tetapi kode keluar 0. Mode ini hanya untuk triase adopsi, bukan untuk CI."
      );
      return 0;
    }
    console.log(gagal ? "GAGAL: gerbang L1." : "LOLOS: gerbang L1.");
    return gagal ? 1 : 0;
  });
}

async function cmdBaseline(opsi: Opsi): Promise<number> {
  if (opsi.buat === opsi.rapikan)
    throw new Error("baseline: pilih tepat satu dari --buat atau --rapikan");
  const lama = existsSync(opsi.baseline)
    ? parseBaseline(bacaJson(opsi.baseline))
    : undefined;
  if (opsi.buat && lama)
    throw new Error(
      `Baseline sudah ada: ${opsi.baseline}. Skrip tidak menambah entri; edit tangan.`
    );
  if (opsi.rapikan && !lama)
    throw new Error(`Baseline tidak ada: ${opsi.baseline}`);
  const k = await siapkan(opsi);
  const biner = await cariSemuaBiner(linterDibutuhkan(k.deteksi, k.konfig), k);
  const { eko, galat: galatEko } = await cariEkosistem(k);
  if (galatEko.length > 0) throw new Error(galatEko.join("\n"));
  const { temuan } = await jalankanLinter(k, biner, eko);
  if (opsi.buat) {
    const b = buatBaseline(temuan, tanggalLokal());
    mkdirSync(dirname(opsi.baseline), { recursive: true });
    writeFileSync(opsi.baseline, JSON.stringify(b, null, 2) + "\n");
    console.log(
      `Baseline L1 dibuat: ${b.entri.length} entri pemblokir -> ${opsi.baseline}`
    );
    return 0;
  }
  const { baseline, dibuang } = rapikanBaseline(lama as BaselineL1, temuan);
  writeFileSync(opsi.baseline, JSON.stringify(baseline, null, 2) + "\n");
  console.log(
    `Baseline L1 dirapikan: ${dibuang.length} entri basi dibuang, ${baseline.entri.length} tersisa.`
  );
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const opsi = parseArgs(argv);
    return opsi.perintah === "baseline"
      ? await cmdBaseline(opsi)
      : await cmdScan(opsi);
  } catch (e) {
    console.error(`GALAT ALAT: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

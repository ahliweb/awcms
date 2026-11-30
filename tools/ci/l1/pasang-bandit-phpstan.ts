#!/usr/bin/env bun
/**
 * Pasang Bandit (Python) dan PHPStan (PHP) terpin untuk lapis L1 (standar lintas-portofolio internal DL-122, aturan 13 dan 17).
 *
 *   bun tools/ci/l1/pasang-bandit-phpstan.ts pasang <bandit|phpstan|semua> [--cache <dir>] [--pin <berkas>]
 *
 * Bandit: paket PyPI dengan seluruh dependensi transitif dan hash SHA256 (`pip --require-hashes --no-deps --only-binary=:all:`),
 *   dipasang terisolasi ke direktori `--target` di cache (tanpa venv, tanpa sudo, tanpa menyentuh Python sistem). Berkas requirements
 *   dicocokkan dengan sha256 pin lebih dulu. Digest pohon hasil pasang dicatat dan dihitung ulang setiap dipakai.
 * PHPStan: `phpstan.phar` rilis resmi, sha256 pin, tanda tangan `.asc` diverifikasi dengan gpg memakai kunci publik terpin (berkas
 *   di samping pin, sha256 dan sidik jari dipin; keyring sementara, dihapus dalam `finally`). Yang diterima hanya VALIDSIG dengan
 *   sidik jari kunci utama sama persis dengan pin. Menjalankannya butuh `php` di PATH; template TIDAK memasang PHP.
 * Kegagalan apa pun = kode keluar 2 (gagal tertutup). `scan` runner TIDAK PERNAH memasang; ia hanya memakai hasil pemasangan ini.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  bacaPin,
  cacheDir,
  PIN_BAWAAN,
  sha256Bytes,
  sha256File,
  unduhNyata,
  type BerkasPin,
  type Pengunduh,
  type PinPaketPython,
  type PinPhar
} from "./pasang-alat-l1";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const FPR_HEX = /^[0-9A-F]{40}$/;
const BERKAS_CATATAN = "terpasang.json";

/** Tingkat PHPStan bawaan template bila repo tidak punya konfigurasi phpstan (keputusan template, dicatat di ringkasan bukti). */
export const PHPSTAN_LEVEL_BAWAAN = 0;

export interface HasilAnak {
  kode: number;
  stdout: string;
  stderr: string;
}
export type JalankanAnak = (
  argv: string[],
  env: Record<string, string>
) => Promise<HasilAnak>;

const jalankanNyata: JalankanAnak = async (argv, env) => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text()
  ]);
  return { kode: await p.exited, stdout, stderr };
};

const ekor = (r: HasilAnak): string =>
  (r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ");

/** Digest pohon: sha256 atas (path relatif, sha256 isi) terurut. Stabil untuk isi yang sama. */
export function digestPohon(akar: string): string {
  const entri: string[] = [];
  const jelajah = (dir: string, rel: string): void => {
    for (const n of readdirSync(dir).sort()) {
      const abs = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = statSync(abs);
      if (st.isDirectory()) jelajah(abs, r);
      else if (st.isFile())
        entri.push(
          `${r}\0${createHash("sha256").update(readFileSync(abs)).digest("hex")}`
        );
    }
  };
  jelajah(akar, "");
  return createHash("sha256").update(entri.join("\n")).digest("hex");
}

export interface Python {
  exe: string;
  versi: string;
}

/** Cari python3 di PATH dan pastikan versi >= min (mis. "3.10"). */
export async function cariPython(
  min: string,
  jalankan: JalankanAnak = jalankanNyata,
  exe: string | null = Bun.which("python3")
): Promise<Python> {
  if (!exe)
    throw new Error(
      "python3 tidak ada di PATH; Bandit butuh Python >= " +
        min +
        ". Pasang Python (bukan tugas template) atau kecualikan berkas Python dengan `exclude`."
    );
  const r = await jalankan(
    [exe, "-I", "-c", "import sys;print('%d.%d'%sys.version_info[:2])"],
    { PATH: process.env.PATH ?? "" }
  );
  const versi = r.stdout.trim();
  if (r.kode !== 0 || !/^\d+\.\d+$/.test(versi))
    throw new Error(`python3 tidak bisa dijalankan: ${ekor(r)}`);
  const [a, b] = versi.split(".").map(Number) as [number, number];
  const [ma, mb] = min.split(".").map(Number) as [number, number];
  if (a < ma || (a === ma && b < mb))
    throw new Error(`python3 ${versi} terlalu lama; Bandit butuh >= ${min}`);
  return { exe, versi };
}

/** Lingkungan pip: tanpa PIP_* milik mesin (indeks tambahan, konfigurasi). Hash tetap dipaksa `--require-hashes`. */
export function lingkunganPip(
  dasar: Record<string, string | undefined>,
  home: string
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of [
    "PATH",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "LANG",
    "LC_ALL"
  ]) {
    if (dasar[k] !== undefined) env[k] = dasar[k] as string;
  }
  env.HOME = home;
  env.PIP_CONFIG_FILE = "/dev/null";
  env.PIP_DISABLE_PIP_VERSION_CHECK = "1";
  env.PIP_NO_INPUT = "1";
  return env;
}

export function periksaPinBandit(p: PinPaketPython | undefined): string[] {
  if (!p) return ["bandit: tidak ada pin"];
  const g: string[] = [];
  if (p.status !== "terverifikasi")
    g.push(`bandit: status ${p.status ?? "kosong"}`);
  if (!SHA256_HEX.test(p.requirements?.sha256 ?? ""))
    g.push("bandit: sha256 requirements tidak valid");
  if (!p.requirements?.berkas || /[\\/]/.test(p.requirements.berkas))
    g.push("bandit: nama berkas requirements tidak valid");
  if (!/^\d+\.\d+\.\d+$/.test(p.versi ?? ""))
    g.push("bandit: versi tidak valid");
  return g;
}

export function periksaPinPhpstan(p: PinPhar | undefined): string[] {
  if (!p) return ["phpstan: tidak ada pin"];
  const g: string[] = [];
  const unduh =
    /^https:\/\/github\.com\/phpstan\/phpstan\/releases\/download\/[^/\s]+\/[^/\s]+$/;
  if (p.status !== "terverifikasi")
    g.push(`phpstan: status ${p.status ?? "kosong"}`);
  if (
    !unduh.test(p.asset?.url ?? "") ||
    !SHA256_HEX.test(p.asset?.sha256 ?? "")
  )
    g.push("phpstan: asset tidak valid");
  if (
    !unduh.test(p.tandaTangan?.url ?? "") ||
    !SHA256_HEX.test(p.tandaTangan?.sha256 ?? "")
  )
    g.push("phpstan: tanda tangan tidak valid");
  if (
    !p.kunci ||
    !SHA256_HEX.test(p.kunci.sha256 ?? "") ||
    !FPR_HEX.test(p.kunci.sidikJari ?? "") ||
    /[\\/]/.test(p.kunci.berkas ?? "/")
  )
    g.push(
      "phpstan: kunci tidak valid (butuh berkas, sha256, sidik jari 40 hex huruf besar)"
    );
  return g;
}

export interface BanditSiap {
  versi: string;
  python: Python;
  /** Direktori site-packages terisolasi. */
  site: string;
  treeSha256: string;
  requirementsSha256: string;
}

function direktoriBandit(versi: string, py: Python, cache?: string): string {
  return cacheDir("bandit", `${versi}-py${py.versi}`, cache);
}

export interface OpsiPasangEko {
  pin?: BerkasPin;
  cache?: string;
  pinPath?: string;
  unduh?: Pengunduh;
  jalankan?: JalankanAnak;
  python?: Python;
  env?: Record<string, string | undefined>;
}

/** Pasang Bandit terpin. Dipakai ulang bila digest pohon di cache cocok catatan; selain itu dipasang ulang dari nol. */
export async function pasangBandit(
  opsi: OpsiPasangEko = {}
): Promise<BanditSiap> {
  const pin = opsi.pin ?? bacaPin(opsi.pinPath);
  const p = pin.paketPython?.bandit;
  const galat = periksaPinBandit(p);
  if (galat.length > 0 || !p) throw new Error(galat.join("; "));
  const jalankan = opsi.jalankan ?? jalankanNyata;
  const reqPath = join(
    dirname(opsi.pinPath ?? PIN_BAWAAN),
    p.requirements.berkas
  );
  const reqBytes = readFileSync(reqPath);
  const reqSha = sha256Bytes(reqBytes);
  if (reqSha !== p.requirements.sha256)
    throw new Error(
      `requirements Bandit tidak cocok pin (harap ${p.requirements.sha256}, dapat ${reqSha}). Ditolak.`
    );
  if (!/--hash=sha256:/.test(reqBytes.toString("utf8")))
    throw new Error("requirements Bandit tanpa hash");
  const py = opsi.python ?? (await cariPython(p.pythonMin, jalankan));
  const dir = direktoriBandit(p.versi, py, opsi.cache);
  const site = join(dir, "site");
  const sudah = bacaTerpasangBandit(dir, site, reqSha);
  if (sudah)
    return {
      versi: p.versi,
      python: py,
      site,
      treeSha256: sudah,
      requirementsSha256: reqSha
    };

  mkdirSync(dir, { recursive: true });
  const kerja = mkdtempSync(join(tmpdir(), "ci-keamanan-bandit-"));
  try {
    // Staging di cache yang sama dengan tujuan (rename atomik; tmpfs ke disk akan EXDEV).
    const part = join(dir, "site.part");
    rmSync(part, { recursive: true, force: true });
    const env = lingkunganPip(opsi.env ?? process.env, join(kerja, "home"));
    mkdirSync(env.HOME as string);
    const r = await jalankan(
      [
        py.exe,
        "-I",
        "-m",
        "pip",
        "install",
        "--require-hashes",
        "--no-deps",
        "--only-binary=:all:",
        "--no-cache-dir",
        "--disable-pip-version-check",
        "--no-compile",
        "--target",
        part,
        "-r",
        reqPath
      ],
      env
    );
    if (r.kode !== 0)
      throw new Error(`pip install Bandit gagal (kode ${r.kode}): ${ekor(r)}`);
    if (!existsSync(join(part, "bandit")))
      throw new Error(
        "pip selesai tetapi paket bandit tidak ada di direktori target"
      );
    const tree = digestPohon(part);
    rmSync(site, { recursive: true, force: true });
    renameSync(part, site);
    writeFileSync(
      join(dir, BERKAS_CATATAN),
      JSON.stringify(
        {
          versi: p.versi,
          python: py.versi,
          requirementsSha256: reqSha,
          treeSha256: tree,
          paket: p.paket,
          dipasang: new Date().toISOString()
        },
        null,
        2
      ) + "\n"
    );
    return {
      versi: p.versi,
      python: py,
      site,
      treeSha256: tree,
      requirementsSha256: reqSha
    };
  } finally {
    rmSync(kerja, { recursive: true, force: true });
    rmSync(join(dir, "site.part"), { recursive: true, force: true });
  }
}

function bacaTerpasangBandit(
  dir: string,
  site: string,
  reqSha: string
): string | undefined {
  try {
    const c = JSON.parse(readFileSync(join(dir, BERKAS_CATATAN), "utf8")) as {
      requirementsSha256?: string;
      treeSha256?: string;
    };
    if (c.requirementsSha256 !== reqSha || !c.treeSha256 || !existsSync(site))
      return undefined;
    return digestPohon(site) === c.treeSha256 ? c.treeSha256 : undefined;
  } catch {
    return undefined;
  }
}

/** Cari Bandit terpasang tanpa mengunduh. Digest pohon dihitung ulang; tidak cocok = galat. */
export async function cariBandit(
  opsi: OpsiPasangEko = {}
): Promise<BanditSiap> {
  const pin = opsi.pin ?? bacaPin(opsi.pinPath);
  const p = pin.paketPython?.bandit;
  const galat = periksaPinBandit(p);
  if (galat.length > 0 || !p) throw new Error(galat.join("; "));
  const reqSha = p.requirements.sha256;
  const py = opsi.python ?? (await cariPython(p.pythonMin, opsi.jalankan));
  const dir = direktoriBandit(p.versi, py, opsi.cache);
  const site = join(dir, "site");
  if (!existsSync(join(dir, BERKAS_CATATAN)))
    throw new Error(
      `Bandit ${p.versi} belum terpasang di cache (${dir}). Jalankan: bun tools/ci/l1/pasang-bandit-phpstan.ts pasang bandit`
    );
  const tree = bacaTerpasangBandit(dir, site, reqSha);
  if (!tree)
    throw new Error(
      `Bandit di cache (${dir}) tidak cocok catatan pemasangan atau pin (digest pohon berbeda). Hapus direktori itu lalu pasang ulang.`
    );
  return {
    versi: p.versi,
    python: py,
    site,
    treeSha256: tree,
    requirementsSha256: reqSha
  };
}

/** Kode Python penjalan Bandit: mode terisolasi (-I): cwd dan PYTHON* tidak masuk sys.path, jadi berkas repo tidak bisa menimpa impor. */
export const KODE_JALAN_BANDIT =
  "import sys,runpy\nsys.path.insert(0,sys.argv[1])\nsys.argv=['bandit']+sys.argv[2:]\nrunpy.run_module('bandit',run_name='__main__',alter_sys=True)";

/** argv Bandit untuk daftar berkas (relatif ke root repo). `--exit-zero`: keputusan gerbang diambil dari JSON, bukan kode keluar. */
export function argvBandit(b: BanditSiap, berkas: readonly string[]): string[] {
  return [
    b.python.exe,
    "-I",
    "-B",
    "-c",
    KODE_JALAN_BANDIT,
    b.site,
    "-f",
    "json",
    "--exit-zero",
    "-q",
    ...berkas
  ];
}

// ---------------------------------------------------------------- PHPStan

export interface PhpstanSiap {
  versi: string;
  phar: string;
  sha256: string;
  php: string;
  /** Hasil verifikasi GPG yang tercatat saat pemasangan (terikat sha256 phar). */
  verifikasi:
    { sidikJari: string; mode: string } | { tercatat: false; alasan: string };
}

export interface HasilGpg {
  ok: boolean;
  alasan: string;
}

/** Nilai keluaran `gpg --status-fd`: terima hanya VALIDSIG dengan sidik jari kunci utama sama persis dan tanpa status galat. */
export function nilaiStatusGpg(
  statusFd: string,
  kode: number,
  sidikJariPin: string
): HasilGpg {
  const baris = statusFd.split("\n").filter((b) => b.startsWith("[GNUPG:] "));
  const kata = (b: string): string[] => b.slice(9).trim().split(/\s+/);
  const buruk = baris
    .map(kata)
    .find((k) =>
      [
        "BADSIG",
        "ERRSIG",
        "EXPSIG",
        "EXPKEYSIG",
        "REVKEYSIG",
        "NO_PUBKEY",
        "BADARMOR",
        "NODATA"
      ].includes(k[0] as string)
    );
  if (buruk) return { ok: false, alasan: `gpg melaporkan ${buruk[0]}` };
  const valid = baris.map(kata).filter((k) => k[0] === "VALIDSIG");
  if (valid.length !== 1)
    return {
      ok: false,
      alasan: `diharapkan tepat satu VALIDSIG, dapat ${valid.length}`
    };
  const v = valid[0] as string[];
  const utama = (v[v.length - 1] ?? "").toUpperCase();
  if (utama !== sidikJariPin)
    return {
      ok: false,
      alasan: `sidik jari kunci utama ${utama} tidak sama dengan pin ${sidikJariPin}`
    };
  if (kode !== 0)
    return { ok: false, alasan: `gpg keluar dengan kode ${kode}` };
  return { ok: true, alasan: "VALIDSIG cocok sidik jari terpin" };
}

/** Pasang PHPStan terpin: unduh phar dan .asc, cek sha256, verifikasi GPG dengan keyring sementara, baru simpan ke cache. */
export async function pasangPhpstan(
  opsi: OpsiPasangEko = {}
): Promise<PhpstanSiap> {
  const pin = opsi.pin ?? bacaPin(opsi.pinPath);
  const p = pin.phar?.phpstan;
  const galat = periksaPinPhpstan(p);
  if (galat.length > 0 || !p) throw new Error(galat.join("; "));
  const jalankan = opsi.jalankan ?? jalankanNyata;
  const unduh = opsi.unduh ?? unduhNyata;
  const dir = cacheDir("phpstan", p.versi, opsi.cache);
  const phar = join(dir, "phpstan.phar");
  if (existsSync(phar) && (await sha256File(phar)) === p.asset.sha256)
    return bentukPhpstan(p, phar, dir);

  const kunciPath = join(dirname(opsi.pinPath ?? PIN_BAWAAN), p.kunci.berkas);
  const kunciBytes = readFileSync(kunciPath);
  const kunciSha = sha256Bytes(kunciBytes);
  if (kunciSha !== p.kunci.sha256)
    throw new Error(
      `kunci publik PHPStan tidak cocok pin (harap ${p.kunci.sha256}, dapat ${kunciSha}). Ditolak.`
    );
  const gpg = Bun.which("gpg");
  if (!gpg)
    throw new Error(
      "gpg tidak ada di PATH; verifikasi tanda tangan PHPStan butuh gpg."
    );

  mkdirSync(dir, { recursive: true });
  const kerja = mkdtempSync(join(tmpdir(), "ci-keamanan-phpstan-"));
  try {
    const dataPhar = await unduh(p.asset.url);
    const hashPhar = sha256Bytes(dataPhar);
    if (hashPhar !== p.asset.sha256)
      throw new Error(
        `Checksum phpstan.phar tidak cocok: harap ${p.asset.sha256}, dapat ${hashPhar}. Ditolak.`
      );
    const dataAsc = await unduh(p.tandaTangan.url);
    const hashAsc = sha256Bytes(dataAsc);
    if (hashAsc !== p.tandaTangan.sha256)
      throw new Error(
        `Checksum phpstan.phar.asc tidak cocok: harap ${p.tandaTangan.sha256}, dapat ${hashAsc}. Ditolak.`
      );
    const bPhar = join(kerja, "phpstan.phar");
    const bAsc = join(kerja, "phpstan.phar.asc");
    await Bun.write(bPhar, dataPhar);
    await Bun.write(bAsc, dataAsc);
    const gnupg = join(kerja, "gnupg");
    mkdirSync(gnupg, { mode: 0o700 });
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: kerja,
      GNUPGHOME: gnupg,
      LANG: "C"
    };
    const imp = await jalankan(
      [gpg, "--batch", "--no-tty", "--homedir", gnupg, "--import", kunciPath],
      env
    );
    if (imp.kode !== 0)
      throw new Error(`gpg --import kunci PHPStan gagal: ${ekor(imp)}`);
    const ver = await jalankan(
      [
        gpg,
        "--batch",
        "--no-tty",
        "--homedir",
        gnupg,
        "--status-fd",
        "1",
        "--verify",
        bAsc,
        bPhar
      ],
      env
    );
    const nilai = nilaiStatusGpg(ver.stdout, ver.kode, p.kunci.sidikJari);
    if (!nilai.ok)
      throw new Error(
        `Verifikasi tanda tangan GPG phpstan.phar GAGAL: ${nilai.alasan}`
      );
    rmSync(phar, { force: true });
    // Tulis ke cache lewat salinan (kerja bisa di tmpfs), lalu cek ulang sha256 sebelum dipakai.
    await Bun.write(`${phar}.part`, Bun.file(bPhar));
    if ((await sha256File(`${phar}.part`)) !== p.asset.sha256) {
      rmSync(`${phar}.part`, { force: true });
      throw new Error("Salinan phpstan.phar ke cache tidak cocok checksum.");
    }
    renameSync(`${phar}.part`, phar);
    writeFileSync(
      join(dir, BERKAS_CATATAN),
      JSON.stringify(
        {
          pharSha256: p.asset.sha256,
          sidikJari: p.kunci.sidikJari,
          mode: "gpg-detached-offline",
          diverifikasi: new Date().toISOString()
        },
        null,
        2
      ) + "\n"
    );
    return bentukPhpstan(p, phar, dir);
  } finally {
    rmSync(kerja, { recursive: true, force: true });
  }
}

function bentukPhpstan(p: PinPhar, phar: string, dir: string): PhpstanSiap {
  let verifikasi: PhpstanSiap["verifikasi"] = {
    tercatat: false,
    alasan: "catatan verifikasi tidak ada di cache"
  };
  try {
    const c = JSON.parse(readFileSync(join(dir, BERKAS_CATATAN), "utf8")) as {
      pharSha256?: string;
      sidikJari?: string;
      mode?: string;
    };
    verifikasi =
      c.pharSha256 === p.asset.sha256 && c.sidikJari
        ? { sidikJari: c.sidikJari, mode: c.mode ?? "?" }
        : { tercatat: false, alasan: "catatan verifikasi tidak cocok phar" };
  } catch {
    /* tetap tercatat:false */
  }
  return {
    versi: p.versi,
    phar,
    sha256: p.asset.sha256,
    php: Bun.which("php") ?? "",
    verifikasi
  };
}

/** Cari PHPStan terpasang tanpa mengunduh; sha256 phar dihitung ulang. Butuh `php` di PATH. */
export async function cariPhpstan(
  opsi: OpsiPasangEko = {}
): Promise<PhpstanSiap> {
  const pin = opsi.pin ?? bacaPin(opsi.pinPath);
  const p = pin.phar?.phpstan;
  const galat = periksaPinPhpstan(p);
  if (galat.length > 0 || !p) throw new Error(galat.join("; "));
  const dir = cacheDir("phpstan", p.versi, opsi.cache);
  const phar = join(dir, "phpstan.phar");
  if (!existsSync(phar))
    throw new Error(
      `PHPStan ${p.versi} belum terpasang di cache (${phar}). Jalankan: bun tools/ci/l1/pasang-bandit-phpstan.ts pasang phpstan`
    );
  const aktual = await sha256File(phar);
  if (aktual !== p.asset.sha256)
    throw new Error(
      `phpstan.phar di cache tidak cocok pin (harap ${p.asset.sha256}, dapat ${aktual}). Ditolak; hapus lalu pasang ulang.`
    );
  // PATH explicit: Bun.which otherwise may use the PATH captured at process start, not a later process.env change.
  const php = Bun.which("php", { PATH: process.env.PATH ?? "" });
  if (!php)
    throw new Error(
      "php tidak ada di PATH; PHPStan butuh PHP (template tidak memasang PHP). Pasang PHP di runner atau kecualikan berkas PHP dengan `exclude`."
    );
  return { ...bentukPhpstan(p, phar, dir), php };
}

const KONFIG_PHPSTAN = [
  "phpstan.neon",
  "phpstan.neon.dist",
  "phpstan.dist.neon"
] as const;

/** argv PHPStan. Dengan konfigurasi repo: `-c <berkas>` dan paths dari konfigurasi; tanpa: level template dan daftar berkas. */
export function argvPhpstan(
  s: PhpstanSiap,
  root: string,
  berkas: readonly string[],
  ada: (p: string) => boolean = (p) => existsSync(join(root, p))
): { argv: string[]; konfigurasi: string | null; level: number | null } {
  const cfg = KONFIG_PHPSTAN.find((n) => ada(n)) ?? null;
  const dasar = [
    s.php,
    s.phar,
    "analyse",
    "--error-format=json",
    "--no-progress",
    "--no-interaction",
    "--memory-limit=1G"
  ];
  if (cfg)
    return { argv: [...dasar, "-c", cfg], konfigurasi: cfg, level: null };
  return {
    argv: [...dasar, "--level", String(PHPSTAN_LEVEL_BAWAAN), ...berkas],
    konfigurasi: null,
    level: PHPSTAN_LEVEL_BAWAAN
  };
}

// ---------------------------------------------------------------- CLI

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd !== "pasang") {
      console.error(
        "Pemakaian: pasang-bandit-phpstan.ts pasang <bandit|phpstan|semua> [--cache <dir>] [--pin <berkas>]"
      );
      return 2;
    }
    const pinPath = argValue(rest, "--pin") ?? PIN_BAWAAN;
    const cache = argValue(rest, "--cache");
    const pin = bacaPin(pinPath);
    const nama = rest.filter(
      (a, i) =>
        !a.startsWith("--") &&
        rest[i - 1] !== "--cache" &&
        rest[i - 1] !== "--pin"
    );
    const target =
      nama.length === 0 || nama.includes("semua")
        ? ["bandit", "phpstan"]
        : nama;
    for (const n of target) {
      if (n === "bandit") {
        const b = await pasangBandit({ pin, cache, pinPath });
        console.log(
          `bandit\t${b.versi}\t${b.site}\tpython ${b.python.versi}\tpohon ${b.treeSha256}`
        );
      } else if (n === "phpstan") {
        const s = await pasangPhpstan({ pin, cache, pinPath });
        console.log(`phpstan\t${s.versi}\t${s.phar}\t${s.sha256}`);
        const v = s.verifikasi;
        console.error(
          "tercatat" in v
            ? `verifikasi\tphpstan\ttidak-tercatat\t${v.alasan}`
            : `verifikasi\tphpstan\tgpg-detached\t${v.mode}\t${v.sidikJari}`
        );
        if (!s.php)
          console.error(
            "peringatan: php tidak ada di PATH; PHPStan baru bisa dijalankan setelah PHP tersedia"
          );
      } else {
        throw new Error(`Alat tidak dikenal: ${n} (bandit atau phpstan)`);
      }
    }
    return 0;
  } catch (e) {
    console.error(`galat: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

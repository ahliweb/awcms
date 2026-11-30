#!/usr/bin/env bun
/**
 * Ambil basis data OSV terpisah dari pemindaian, bertanggal snapshot (DL-122, aturan 13 dan 21).
 *
 *   bun tools/ci/l1/osv-basis-data.ts ambil --ke <dir> [--ekosistem npm,PyPI] [--dari-lockfile <berkas...>]
 *   bun tools/ci/l1/osv-basis-data.ts periksa --ke <dir> --maks-umur-hari <n>
 *
 * Hasil: `<dir>/osv-scalibr/<Ekosistem>/all.zip` (tata letak OSV-Scanner v2.7.1: `<cache>/osv-scalibr/...`)
 * dan `<dir>/snapshot.json` (tanggal snapshot, Last-Modified, ukuran, sha256 per berkas).
 * Pemindaian memakai: OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=<dir> osv-scanner scan source --offline ...
 *
 * Sumber tidak menerbitkan checksum atau tanda tangan, jadi sha256 adalah bukti, bukan verifikasi asal.
 * Kode keluar: 0 sukses, 2 galat (gagal tertutup). Unduhan sementara dihapus dalam `finally` (DL-062).
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export const OSV_BASIS_URL =
  "https://osv-vulnerabilities.storage.googleapis.com";
const NAMA_EKOSISTEM = /^[A-Za-z0-9._-]+$/;

export interface EntriSnapshot {
  ekosistem: string;
  url: string;
  bytes: number;
  sha256: string;
  lastModified: string | null;
}
export interface Snapshot {
  tanggalSnapshot: string;
  diambilPada: string;
  entri: EntriSnapshot[];
}

/** Pemetaan nama berkas lockfile ke ekosistem OSV. Berkas yang tidak dikenal diabaikan. */
export function ekosistemDariBerkas(nama: string): string | undefined {
  const b = basename(nama);
  if (
    b === "bun.lock" ||
    b === "package-lock.json" ||
    b === "pnpm-lock.yaml" ||
    b === "yarn.lock"
  )
    return "npm";
  if (b === "composer.lock") return "Packagist";
  if (b === "uv.lock" || b === "poetry.lock" || /^requirements.*\.txt$/.test(b))
    return "PyPI";
  if (b === "pubspec.lock") return "Pub";
  if (b === "gradle.lockfile" || b === "pom.xml") return "Maven";
  if (b === "Cargo.lock") return "crates.io";
  if (b === "go.mod") return "Go";
  if (b === "Gemfile.lock") return "RubyGems";
  return undefined;
}

export function ekosistemDariDaftar(berkas: readonly string[]): string[] {
  return [
    ...new Set(berkas.map(ekosistemDariBerkas).filter((x): x is string => !!x))
  ].sort();
}

export function validasiEkosistem(daftar: readonly string[]): string[] {
  if (daftar.length === 0)
    throw new Error("Tidak ada ekosistem untuk diunduh.");
  for (const e of daftar)
    if (!NAMA_EKOSISTEM.test(e))
      throw new Error(`Nama ekosistem tidak sah: ${e}`);
  return [...new Set(daftar)];
}

export type Pengambil = (
  url: string
) => Promise<{ data: Uint8Array; lastModified: string | null }>;

const ambilNyata: Pengambil = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (!res.ok) throw new Error(`Unduh basis data gagal: ${res.status} ${url}`);
  return {
    data: new Uint8Array(await res.arrayBuffer()),
    lastModified: res.headers.get("last-modified")
  };
};

function adalahZip(data: Uint8Array): boolean {
  return data.length > 22 && data[0] === 0x50 && data[1] === 0x4b;
}

/** Ambil semua ekosistem; semua atau tidak sama sekali (snapshot hanya ditulis bila semuanya sukses). */
export async function ambilBasisData(
  ke: string,
  ekosistem: readonly string[],
  opsi: { ambil?: Pengambil; sekarang?: Date } = {}
): Promise<Snapshot> {
  const daftar = validasiEkosistem(ekosistem);
  const sekarang = opsi.sekarang ?? new Date();
  const kerja = mkdtempSync(join(tmpdir(), "ci-keamanan-osv-"));
  try {
    const entri: EntriSnapshot[] = [];
    for (const e of daftar) {
      const url = `${OSV_BASIS_URL}/${e}/all.zip`;
      const { data, lastModified } = await (opsi.ambil ?? ambilNyata)(url);
      if (!adalahZip(data))
        throw new Error(`Berkas ${e}/all.zip bukan zip yang sah.`);
      const sementara = join(kerja, `${e}.zip`);
      writeFileSync(sementara, data);
      entri.push({
        ekosistem: e,
        url,
        bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
        lastModified: lastModified ? new Date(lastModified).toISOString() : null
      });
    }
    for (const e of daftar) {
      const dir = join(ke, "osv-scalibr", e);
      mkdirSync(dir, { recursive: true });
      renameOrCopy(join(kerja, `${e}.zip`), join(dir, "all.zip"));
    }
    const snapshot: Snapshot = {
      tanggalSnapshot: sekarang.toISOString().slice(0, 10),
      diambilPada: sekarang.toISOString(),
      entri
    };
    writeFileSync(
      join(ke, "snapshot.json"),
      `${JSON.stringify(snapshot, null, 2)}\n`
    );
    return snapshot;
  } finally {
    rmSync(kerja, { recursive: true, force: true });
  }
}

function renameOrCopy(dari: string, ke: string): void {
  try {
    renameSync(dari, ke);
  } catch {
    // Beda sistem berkas: salin lewat tulis ke nama sementara lalu pindah.
    writeFileSync(`${ke}.part`, readFileSync(dari));
    renameSync(`${ke}.part`, ke);
  }
}

export function bacaSnapshot(dir: string): Snapshot {
  const s = JSON.parse(
    readFileSync(join(dir, "snapshot.json"), "utf8")
  ) as Snapshot;
  if (
    !s ||
    !/^\d{4}-\d{2}-\d{2}$/.test(s.tanggalSnapshot ?? "") ||
    !Array.isArray(s.entri)
  ) {
    throw new Error("snapshot.json rusak.");
  }
  return s;
}

/** Umur snapshot dalam hari bulat penuh. */
export function umurHari(s: Snapshot, sekarang: Date = new Date()): number {
  const t = Date.parse(`${s.tanggalSnapshot}T00:00:00Z`);
  return Math.floor((sekarang.getTime() - t) / 86_400_000);
}

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    const ke = argValue(rest, "--ke");
    if (!ke) throw new Error("--ke <dir> wajib.");
    if (cmd === "ambil") {
      const eksplisit = argValue(rest, "--ekosistem");
      const i = rest.indexOf("--dari-lockfile");
      const daftarLock =
        i >= 0 ? rest.slice(i + 1).filter((a) => !a.startsWith("--")) : [];
      const eko = eksplisit
        ? eksplisit
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
        : ekosistemDariDaftar(daftarLock);
      const s = await ambilBasisData(ke, eko);
      for (const e of s.entri)
        console.log(
          `${e.ekosistem}\t${e.bytes}\t${e.sha256}\t${e.lastModified ?? "-"}`
        );
      console.log(`snapshot\t${s.tanggalSnapshot}`);
      return 0;
    }
    if (cmd === "periksa") {
      const maks = Number.parseInt(
        argValue(rest, "--maks-umur-hari") ?? "",
        10
      );
      if (!Number.isFinite(maks) || maks < 0)
        throw new Error("--maks-umur-hari <n> wajib.");
      const s = bacaSnapshot(ke);
      const umur = umurHari(s);
      console.log(
        `snapshot ${s.tanggalSnapshot}, umur ${umur} hari, batas ${maks}`
      );
      return umur > maks ? 2 : 0;
    }
    console.error(
      "Pemakaian: osv-basis-data.ts ambil --ke <dir> [--ekosistem a,b | --dari-lockfile <berkas...>] | periksa --ke <dir> --maks-umur-hari <n>"
    );
    return 2;
  } catch (e) {
    console.error(`galat: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

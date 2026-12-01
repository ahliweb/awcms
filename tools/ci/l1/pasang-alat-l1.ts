#!/usr/bin/env bun
/**
 * Pasang alat L1 leg keamanan CI (standar lintas-portofolio internal DL-122, aturan 17).
 *
 *   bun tools/ci/l1/pasang-alat-l1.ts daftar
 *   bun tools/ci/l1/pasang-alat-l1.ts pasang <alat...|semua> [--cache <dir>] [--pin <berkas>]
 *   bun tools/ci/l1/pasang-alat-l1.ts verifikasi <alat...|semua>   unduh ulang dan jalankan verifikasi tanda tangan
 *
 * Unduh biner dari rilis resmi, verifikasi SHA256 sebelum dieksekusi, lalu (bila pin memuat spek) verifikasi tanda
 * tangan atau provenance dengan cosign atau slsa-verifier terpin; gagal keras bila tidak cocok (kode keluar 2).
 * Cache hit tanpa catatan verifikasi yang cocok (sha256, jenis, identitas) memverifikasi biner di cache (ekstrak: arsip diunduh ulang).
 * Tanpa `curl | sh`. Artefak sementara dihapus dalam `finally` (DL-062).
 * Stdout `pasang`: satu baris per alat, `<alat>\t<versi>\t<path biner>\t<sha256 biner>`.
 * Stderr: satu baris `verifikasi\t<alat>\t<jenis>\t<mode>\t<identitas>\t<pemverifikasi>\t<rincian>` per alat bertanda tangan.
 * `semua` tidak mencakup alat pilot (Betterleaks); sebut namanya untuk memasangnya.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { arch, homedir, platform, tmpdir } from "node:os";
import { isAbsolute, join, normalize, dirname } from "node:path";
import {
  identitasSpek,
  periksaSpek,
  verifikasiArtefak,
  type HasilVerifikasi,
  type JalankanAnak,
  type PemverifikasiBiner,
  type PengunduhBerkas,
  type SpekVerifikasi,
  type TrustedRootPin
} from "./verifikasi-tanda-tangan";

export type StatusPin = "terverifikasi" | "belum-terverifikasi";
export interface PinEkstrak {
  format: "tar.gz";
  anggota: string;
  binerSha256: string;
}
export interface PinPlatform {
  asset: string;
  url: string;
  sha256: string | null;
  ekstrak: PinEkstrak | null;
  sumberChecksum: string;
  status: StatusPin;
  /** Verifikasi tanda tangan atau provenance (aturan 17 WAJIB bila rilis menyediakannya). Gagal = exit 2. */
  verifikasi?: SpekVerifikasi;
}
export interface PinAlat {
  versi: string;
  rilis: string;
  lisensi: string;
  sumberRilis: string;
  platform: Record<string, PinPlatform>;
  provenance?: string;
  catatanVersi?: string;
  /** Alat pilot: tidak ikut `pasang semua`; hanya dipasang bila disebut namanya. */
  pilot?: boolean;
}
export interface BerkasPin {
  diperiksa: string;
  /** Trusted root sigstore terpin untuk verifikasi bundle offline (berkas di samping pin). */
  sigstore?: {
    trustedRoot: { berkas: string; sha256: string; sumber: string };
  };
  alat: Record<string, PinAlat>;
  basisDataOsv: { sumber: string; integritas: string; ekosistem: string[] };
  /** Bandit (PyPI, hash terpin) dan PHPStan (phar bertanda tangan GPG): dipasang oleh `pasang-bandit-phpstan.ts`. */
  paketPython?: Record<string, PinPaketPython>;
  phar?: Record<string, PinPhar>;
}
export interface PinPaketPython {
  versi: string;
  rilis: string;
  lisensi: string;
  sumberRilis: string;
  pythonMin: string;
  requirements: { berkas: string; sha256: string };
  paket: string[];
  sumberChecksum: string;
  provenance?: string;
  status: StatusPin;
}
export interface PinPhar {
  versi: string;
  rilis: string;
  lisensi: string;
  sumberRilis: string;
  asset: { url: string; sha256: string };
  tandaTangan: { url: string; sha256: string };
  kunci: {
    berkas: string;
    sha256: string;
    sidikJari: string;
    uid: string;
    sumber: string;
  };
  sumberChecksum: string;
  catatanVersi?: string;
  status: StatusPin;
}

export const PIN_BAWAAN = join(import.meta.dir, "alat-l1.pin.json");
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Nama biner di cache per alat. */
const NAMA_BINER: Readonly<Record<string, string>> = {
  "osv-scanner": "osv-scanner",
  zizmor: "zizmor",
  actionlint: "actionlint",
  hadolint: "hadolint",
  shellcheck: "shellcheck",
  cosign: "cosign",
  "slsa-verifier": "slsa-verifier",
  betterleaks: "betterleaks"
};

export function bacaPin(path: string = PIN_BAWAAN): BerkasPin {
  const pin = JSON.parse(readFileSync(path, "utf8")) as BerkasPin;
  if (!pin || typeof pin !== "object" || !pin.alat)
    throw new Error(`Berkas pin rusak: ${path}`);
  return pin;
}

/** Kunci platform pin: `linux-x64` atau `linux-arm64`. Platform lain tidak didukung (gagal keras). */
export function kunciPlatform(
  os: string = platform(),
  cpu: string = arch()
): string {
  if (os !== "linux")
    throw new Error(`Platform ${os} tidak didukung (hanya linux).`);
  if (cpu === "x64") return "linux-x64";
  if (cpu === "arm64") return "linux-arm64";
  throw new Error(`Arsitektur ${cpu} tidak didukung.`);
}

/** Validasi satu entri pin. Mengembalikan daftar galat; kosong berarti boleh dipasang. */
export function periksaPin(nama: string, p: PinPlatform | undefined): string[] {
  if (!p) return [`${nama}: tidak ada pin untuk platform ini`];
  const g: string[] = [];
  if (p.status !== "terverifikasi")
    g.push(`${nama}: status ${p.status ?? "kosong"}, belum terverifikasi`);
  if (typeof p.sha256 !== "string" || !SHA256_HEX.test(p.sha256))
    g.push(`${nama}: sha256 aset tidak valid atau kosong`);
  if (
    !/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+$/.test(
      p.url ?? ""
    )
  ) {
    g.push(`${nama}: url bukan unduhan rilis resmi GitHub`);
  }
  if (p.ekstrak) {
    if (!SHA256_HEX.test(p.ekstrak.binerSha256 ?? ""))
      g.push(`${nama}: binerSha256 tidak valid`);
    const m = normalize(p.ekstrak.anggota ?? "");
    if (!p.ekstrak.anggota || isAbsolute(m) || m.split("/").includes(".."))
      g.push(`${nama}: anggota arsip tidak aman`);
  }
  if (p.verifikasi)
    for (const x of periksaSpek(p.verifikasi)) g.push(`${nama}: ${x}`);
  return g;
}

export function sha256Bytes(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  const stream = Bun.file(path).stream();
  for await (const chunk of stream) h.update(chunk);
  return h.digest("hex");
}

export function cacheDir(
  alat: string,
  versi: string,
  override?: string
): string {
  const base =
    override ??
    join(
      process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
      "ci-keamanan"
    );
  return join(base, alat, versi);
}

export type Pengunduh = (url: string) => Promise<Uint8Array>;

/** Unduh dengan tiga percobaan (galat jaringan atau status bukan 2xx). Keaslian tidak bergantung pada ini: sha256 dicek pemanggil. */
export const unduhNyata: Pengunduh = async (url) => {
  let terakhir = "";
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10 * 60 * 1000),
        redirect: "follow"
      });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      terakhir = `${res.status} ${url}`;
    } catch (e) {
      terakhir = `${(e as Error).message} ${url}`;
    }
    await Bun.sleep(1500 * (i + 1));
  }
  throw new Error(`Unduh gagal: ${terakhir}`);
};

async function ekstrakAnggota(
  arsip: string,
  anggota: string,
  tujuan: string
): Promise<string> {
  const proc = Bun.spawn(
    ["tar", "-xzf", arsip, "-C", tujuan, "--no-same-owner", "--", anggota],
    {
      stdout: "ignore",
      stderr: "pipe"
    }
  );
  const err = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0)
    throw new Error(`Ekstrak ${anggota} gagal: ${err.trim()}`);
  const hasil = join(tujuan, anggota);
  if (!existsSync(hasil))
    throw new Error(`Anggota arsip tidak ada setelah ekstrak: ${anggota}`);
  return hasil;
}

export interface HasilPasang {
  exe: string;
  versi: string;
  sha256: string;
  /** Hasil verifikasi tanda tangan: dari run ini, atau dari catatan pemasangan di cache yang terikat ke sha256 biner. */
  verifikasi?: HasilVerifikasi | { tercatat: false; alasan: string };
}
export interface OpsiPasang {
  pin?: BerkasPin;
  cache?: string;
  unduh?: Pengunduh;
  kunci?: string;
  /** Abaikan cache: unduh ulang dan jalankan verifikasi (perintah `verifikasi`). */
  paksa?: boolean;
  jalankan?: JalankanAnak;
  /** Path berkas pin, untuk menemukan trusted root di sampingnya. Bawaan: PIN_BAWAAN. */
  pinPath?: string;
}

const BERKAS_CATATAN = "verifikasi.json";

/**
 * Baca catatan verifikasi pemasangan; hanya dipercaya sebagai bukti bila terikat ke sha256 biner yang cocok pin.
 * Bila `spek` diberikan, catatan juga harus berjenis dan beridentitas sama dengan spek pin sekarang dan berbentuk utuh;
 * selain itu hasilnya `tercatat: false` (pemanggil WAJIB memverifikasi ulang, lihat `verifikasiBinerCache`).
 */
export function bacaCatatanVerifikasi(
  dir: string,
  sha256Biner: string,
  spek?: SpekVerifikasi
): HasilPasang["verifikasi"] {
  try {
    const c = JSON.parse(readFileSync(join(dir, BERKAS_CATATAN), "utf8")) as {
      binerSha256?: string;
      hasil?: HasilVerifikasi;
    };
    if (c.binerSha256 !== sha256Biner || !c.hasil)
      return {
        tercatat: false,
        alasan: "catatan verifikasi tidak cocok biner"
      };
    if (spek) {
      const h = c.hasil;
      const utuh =
        typeof h.mode === "string" &&
        typeof h.pemverifikasi?.alat === "string" &&
        typeof h.pemverifikasi?.versi === "string" &&
        Array.isArray(h.rincian);
      if (!utuh) return { tercatat: false, alasan: "catatan verifikasi rusak" };
      if (h.jenis !== spek.jenis || h.identitas !== identitasSpek(spek))
        return {
          tercatat: false,
          alasan:
            "catatan verifikasi tidak cocok spek pin (jenis atau identitas)"
        };
    }
    return c.hasil;
  } catch {
    return { tercatat: false, alasan: "catatan verifikasi tidak ada di cache" };
  }
}

export function tulisCatatanVerifikasi(
  dir: string,
  sha256Biner: string,
  versi: string,
  hasil: HasilVerifikasi
): void {
  writeFileSync(
    join(dir, BERKAS_CATATAN),
    JSON.stringify(
      {
        binerSha256: sha256Biner,
        versi,
        diverifikasi: new Date().toISOString(),
        hasil
      },
      null,
      2
    ) + "\n"
  );
}

export interface OpsiVerifikasiBinerCache {
  /** Direktori cache biner (tempat `verifikasi.json` ditulis). */
  dir: string;
  /** Biner di cache yang sha256-nya SUDAH dicocokkan dengan pin (dan sama dengan artefak yang ditandatangani). */
  exe: string;
  sha256: string;
  versi: string;
  namaAset: string;
  spek: SpekVerifikasi;
  /** Pemverifikasi terpin yang dibutuhkan jenis spek ini (sudah lolos cek sha256 pemasang). */
  cosign?: PemverifikasiBiner;
  slsa?: PemverifikasiBiner;
  trustedRoot?: TrustedRootPin;
  unduh: PengunduhBerkas;
  jalankan?: JalankanAnak;
}

/**
 * Cache hit tanpa catatan verifikasi yang cocok: jalankan verifikasi PENUH atas biner di cache dengan pemverifikasi terpin
 * dan spek yang sama dengan jalur unduhan, lalu tulis catatannya. Gagal = Error (exit 2 di pemanggil); biner TIDAK
 * dipakai dan cache TIDAK diubah atau dihapus (hanya dilaporkan).
 */
export async function verifikasiBinerCache(
  o: OpsiVerifikasiBinerCache
): Promise<HasilVerifikasi> {
  const hasil = await verifikasiArtefak(o.spek, {
    berkasArtefak: o.exe,
    namaAset: o.namaAset,
    cosign: o.cosign,
    slsa: o.slsa,
    trustedRoot: o.trustedRoot,
    unduh: o.unduh,
    jalankan: o.jalankan
  });
  tulisCatatanVerifikasi(o.dir, o.sha256, o.versi, hasil);
  return hasil;
}

/** Trusted root terpin: berkas di samping pin; sha256 dicek oleh verifikasiArtefak. */
export function trustedRootDariPin(
  pin: BerkasPin,
  pinPath: string = PIN_BAWAAN
): TrustedRootPin | undefined {
  const t = pin.sigstore?.trustedRoot;
  if (!t) return undefined;
  if (
    !SHA256_HEX.test(t.sha256) ||
    t.berkas.includes("/") ||
    t.berkas.includes("..")
  )
    throw new Error("pin.sigstore.trustedRoot tidak valid");
  return { path: join(dirname(pinPath), t.berkas), sha256: t.sha256 };
}

/**
 * Pastikan biner terpin ada dan terverifikasi. Biner di cache dipercaya hanya setelah hash dihitung ulang.
 * Urutan: unduh ke direktori sementara, cek sha256 aset, VERIFIKASI TANDA TANGAN/PROVENANCE (bila pin memuat spek),
 * ekstrak, cek sha256 biner, baru pindah ke cache. Verifikasi gagal = Error (exit 2 di CLI), biner tidak masuk cache.
 */
export async function pasangAlat(
  nama: string,
  opsi: OpsiPasang = {}
): Promise<HasilPasang> {
  const pin = opsi.pin ?? bacaPin();
  const alat = pin.alat[nama];
  if (!alat) throw new Error(`Alat tidak dikenal: ${nama}`);
  const kunci = opsi.kunci ?? kunciPlatform();
  const p = alat.platform[kunci];
  const galat = periksaPin(nama, p);
  if (galat.length > 0) throw new Error(galat.join("; "));
  const biner = NAMA_BINER[nama] ?? nama;
  const dir = cacheDir(nama, alat.versi, opsi.cache);
  const exe = join(dir, biner);
  const harap = p.ekstrak ? p.ekstrak.binerSha256 : (p.sha256 as string);
  // Pemverifikasi adalah biner terpin lain (tanpa spek verifikasi sendiri; kepercayaannya dari sha256 terpin, lihat README).
  const perlu = (n: string): Promise<PemverifikasiBiner> =>
    pasangAlat(n, { ...opsi, paksa: false });
  if (!opsi.paksa && existsSync(exe) && (await sha256File(exe)) === harap) {
    if (!p.verifikasi) return { exe, versi: alat.versi, sha256: harap };
    const c = bacaCatatanVerifikasi(dir, harap, p.verifikasi);
    if (!("tercatat" in c))
      return { exe, versi: alat.versi, sha256: harap, verifikasi: c };
    // Cache hit tanpa catatan yang cocok (cache lama dari sebelum ada verifikasi, atau catatan rusak): aturan 17 tetap WAJIB.
    if (!p.ekstrak) {
      console.error(
        `verifikasi\t${nama}\tcache-tanpa-catatan\t${c.alasan}; verifikasi penuh atas biner di cache`
      );
      const unduh = opsi.unduh ?? unduhNyata;
      const hasil = await verifikasiBinerCache({
        dir,
        exe,
        sha256: harap,
        versi: alat.versi,
        namaAset: p.asset,
        spek: p.verifikasi,
        cosign:
          p.verifikasi.jenis === "slsa-provenance"
            ? undefined
            : await perlu("cosign"),
        slsa:
          p.verifikasi.jenis === "slsa-provenance"
            ? await perlu("slsa-verifier")
            : undefined,
        trustedRoot: trustedRootDariPin(pin, opsi.pinPath),
        unduh,
        jalankan: opsi.jalankan
      });
      return { exe, versi: alat.versi, sha256: harap, verifikasi: hasil };
    }
    // Biner hasil ekstrak: artefak yang ditandatangani adalah arsipnya, yang tidak ada di cache. Lanjut ke jalur unduhan
    // (unduh, verifikasi, ekstrak); biner lama di cache baru diganti setelah semuanya lolos, dan tidak dihapus bila gagal.
    console.error(
      `verifikasi\t${nama}\tcache-tanpa-catatan\t${c.alasan}; biner hasil ekstrak, arsip diunduh ulang dan diverifikasi`
    );
  }

  mkdirSync(dir, { recursive: true });
  const kerja = mkdtempSync(join(tmpdir(), `ci-keamanan-${nama}-`));
  try {
    const unduh = opsi.unduh ?? unduhNyata;
    const data = await unduh(p.url);
    const aktual = sha256Bytes(data);
    if (aktual !== p.sha256) {
      throw new Error(
        `Checksum ${nama} tidak cocok: harap ${p.sha256}, dapat ${aktual}. Biner ditolak.`
      );
    }
    const berkasAset = join(kerja, "aset");
    await Bun.write(berkasAset, data);
    let hasilVerifikasi: HasilVerifikasi | undefined;
    if (p.verifikasi) {
      const cosign =
        p.verifikasi.jenis === "slsa-provenance"
          ? undefined
          : await perlu("cosign");
      const slsa =
        p.verifikasi.jenis === "slsa-provenance"
          ? await perlu("slsa-verifier")
          : undefined;
      hasilVerifikasi = await verifikasiArtefak(p.verifikasi, {
        berkasArtefak: berkasAset,
        namaAset: p.asset,
        cosign,
        slsa,
        trustedRoot: trustedRootDariPin(pin, opsi.pinPath),
        unduh,
        jalankan: opsi.jalankan
      });
    }
    let kandidat = berkasAset;
    if (p.ekstrak) {
      const out = join(kerja, "ekstrak");
      mkdirSync(out);
      kandidat = await ekstrakAnggota(berkasAset, p.ekstrak.anggota, out);
      const hashBiner = await sha256File(kandidat);
      if (hashBiner !== p.ekstrak.binerSha256) {
        throw new Error(
          `Checksum biner ${nama} hasil ekstrak tidak cocok: harap ${p.ekstrak.binerSha256}, dapat ${hashBiner}.`
        );
      }
    }
    chmodSync(kandidat, 0o755);
    rmSync(exe, { force: true });
    mkdirSync(dirname(exe), { recursive: true });
    try {
      renameSync(kandidat, exe);
    } catch {
      // Beda sistem berkas (tmpfs ke disk): salin lewat tulis lalu verifikasi ulang.
      await Bun.write(`${exe}.part`, Bun.file(kandidat));
      chmodSync(`${exe}.part`, 0o755);
      if ((await sha256File(`${exe}.part`)) !== harap) {
        rmSync(`${exe}.part`, { force: true });
        throw new Error(`Salinan biner ${nama} ke cache tidak cocok checksum.`);
      }
      renameSync(`${exe}.part`, exe);
    }
    if (hasilVerifikasi) {
      tulisCatatanVerifikasi(dir, harap, alat.versi, hasilVerifikasi);
    } else {
      rmSync(join(dir, BERKAS_CATATAN), { force: true });
    }
    return {
      exe,
      versi: alat.versi,
      sha256: harap,
      verifikasi: hasilVerifikasi
    };
  } finally {
    rmSync(kerja, { recursive: true, force: true });
  }
}

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function cetakVerifikasi(n: string, v: HasilPasang["verifikasi"]): void {
  if (!v) return;
  if ("tercatat" in v)
    console.error(`verifikasi\t${n}\ttidak-tercatat\t${v.alasan}`);
  else
    console.error(
      `verifikasi\t${n}\t${v.jenis}\t${v.mode}\t${v.identitas}\t${v.pemverifikasi.alat} ${v.pemverifikasi.versi}\t${v.rincian.join("; ")}`
    );
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    const pinPath = argValue(rest, "--pin") ?? PIN_BAWAAN;
    const pin = bacaPin(pinPath);
    if (cmd === "daftar") {
      for (const [nama, a] of Object.entries(pin.alat)) {
        const kunci = Object.keys(a.platform).join(",");
        const st = Object.values(a.platform)
          .map((x) => x.status)
          .join(",");
        const ver = Object.values(a.platform).some((x) => x.verifikasi)
          ? "tanda-tangan"
          : "-";
        console.log(
          `${nama}\t${a.versi}\t${kunci}\t${st}\t${ver}${a.pilot ? "\tpilot" : ""}`
        );
      }
      return 0;
    }
    if (cmd === "pasang" || cmd === "verifikasi") {
      const cache = argValue(rest, "--cache");
      const nama = rest.filter(
        (a, i) =>
          !a.startsWith("--") &&
          rest[i - 1] !== "--cache" &&
          rest[i - 1] !== "--pin"
      );
      // `semua` = semua alat yang bukan pilot. Alat pilot hanya bila disebut namanya.
      const semuaBiasa = Object.entries(pin.alat)
        .filter(([, a]) => !a.pilot)
        .map(([n]) => n);
      const target =
        nama.length === 0 || nama.includes("semua") ? semuaBiasa : nama;
      for (const n of target) {
        const r = await pasangAlat(n, {
          pin,
          cache,
          pinPath,
          paksa: cmd === "verifikasi"
        });
        console.log(`${n}\t${r.versi}\t${r.exe}\t${r.sha256}`);
        cetakVerifikasi(n, r.verifikasi);
      }
      return 0;
    }
    console.error(
      "Pemakaian: pasang-alat-l1.ts daftar | pasang <alat...|semua> | verifikasi <alat...|semua> [--cache <dir>] [--pin <berkas>]"
    );
    return 2;
  } catch (e) {
    console.error(`galat: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

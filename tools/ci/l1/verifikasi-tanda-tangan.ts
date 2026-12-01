/**
 * Verifikasi tanda tangan dan provenance artefak rilis alat (standar lintas-portofolio internal DL-122, aturan 17).
 *
 * Tiga jenis, semuanya dengan identitas penandatangan dicocokkan PERSIS (bukan regex) dan gagal tertutup:
 *
 *   cosign-blob-cert          `.sig` + `.cert` per aset (OpenGrep). Format lama: verifikasi butuh JARINGAN
 *                             (TUF CDN untuk kunci Rekor dan Fulcio, lalu Rekor untuk bukti tlog). Tlog TIDAK dimatikan.
 *   cosign-bundle-checksums   bundle sigstore atas `checksums.txt` (Betterleaks), diverifikasi OFFLINE dengan trusted root
 *                             terpin (`--bundle` + `--trusted-root`; bukti tlog ada di dalam bundle). Lalu sha256 arsip
 *                             dicocokkan dengan `checksums.txt` yang sudah terverifikasi.
 *   slsa-provenance           `multiple.intoto.jsonl` (OSV-Scanner) lewat `slsa-verifier verify-artifact`. Butuh JARINGAN
 *                             (TUF CDN) untuk akar kepercayaan Fulcio.
 *
 * Pemverifikasi (cosign, slsa-verifier) adalah biner terpin yang sha256-nya sudah dicek pemasang. Semua berkas yang diunduh
 * dicocokkan dengan sha256 terpin sebelum dipakai. Cache TUF dan HOME diarahkan ke direktori sementara (dihapus dalam `finally`).
 * Lingkungan anak dibersihkan dari COSIGN_* dan SIGSTORE_* supaya konfigurasi mesin tidak mengubah hasil.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface UnduhPin {
  url: string;
  sha256: string;
}
export interface SpekCosignBlobCert {
  jenis: "cosign-blob-cert";
  sig: UnduhPin;
  cert: UnduhPin;
  identitas: string;
  penerbit: string;
}
export interface SpekCosignBundleChecksums {
  jenis: "cosign-bundle-checksums";
  /** `checksums.txt` yang ditandatangani; `anggota` = nama aset di dalamnya (kolom kedua). */
  checksums: UnduhPin;
  bundle: UnduhPin;
  anggota: string;
  identitas: string;
  penerbit: string;
}
export interface SpekSlsaProvenance {
  jenis: "slsa-provenance";
  provenance: UnduhPin;
  sourceUri: string;
  sourceTag: string;
  builderId: string;
}
export type SpekVerifikasi =
  SpekCosignBlobCert | SpekCosignBundleChecksums | SpekSlsaProvenance;

export interface PemverifikasiBiner {
  exe: string;
  versi: string;
  sha256: string;
}
export interface TrustedRootPin {
  /** Path berkas trusted root yang akan dipakai. */
  path: string;
  /** sha256 terpin; dicek ulang setiap verifikasi. */
  sha256: string;
}
export interface HasilVerifikasi {
  jenis: SpekVerifikasi["jenis"];
  /** `online-rekor-tuf`, `offline-bundle-trusted-root`, atau `online-tuf-slsa`. */
  mode: string;
  identitas: string;
  penerbit?: string;
  pemverifikasi: { alat: string; versi: string; sha256: string };
  rincian: string[];
}

export interface HasilAnak {
  kode: number;
  stdout: string;
  stderr: string;
}
export type JalankanAnak = (
  argv: string[],
  env: Record<string, string>
) => Promise<HasilAnak>;
export type PengunduhBerkas = (url: string) => Promise<Uint8Array>;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const URL_RILIS =
  /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/releases\/download\/[^/\s]+\/[^/\s]+$/;
const IDENTITAS =
  /^https:\/\/github\.com\/[^\s*?()[\]{}|\\^$+]+@refs\/(?:heads|tags)\/[^\s*?()[\]{}|\\^$+]+$/;
const PENERBIT_GITHUB = "https://token.actions.githubusercontent.com";

/** Identitas penandatangan yang dilaporkan `verifikasiArtefak` untuk spek ini; dipakai juga untuk mencocokkan catatan di cache. */
export function identitasSpek(s: SpekVerifikasi): string {
  return s.jenis === "slsa-provenance"
    ? `${s.sourceUri}@${s.sourceTag} via ${s.builderId}`
    : s.identitas;
}

export function sha256Data(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function periksaUnduh(
  nama: string,
  u: UnduhPin | undefined,
  g: string[]
): void {
  if (!u || typeof u !== "object") {
    g.push(`${nama}: kosong`);
    return;
  }
  if (!URL_RILIS.test(u.url ?? ""))
    g.push(`${nama}: url bukan unduhan rilis resmi GitHub`);
  if (!SHA256_HEX.test(u.sha256 ?? "")) g.push(`${nama}: sha256 tidak valid`);
}

/** Validasi spek verifikasi pin. Kosong = sah. Identitas harus persis (tanpa metakarakter regex) dan penerbit GitHub Actions. */
export function periksaSpek(s: SpekVerifikasi | undefined): string[] {
  const g: string[] = [];
  if (!s || typeof s !== "object") return ["verifikasi: spek kosong"];
  switch (s.jenis) {
    case "cosign-blob-cert":
      periksaUnduh("verifikasi.sig", s.sig, g);
      periksaUnduh("verifikasi.cert", s.cert, g);
      if (!IDENTITAS.test(s.identitas ?? ""))
        g.push(
          "verifikasi.identitas: harus URI workflow GitHub persis dengan ref (tanpa regex)"
        );
      if (s.penerbit !== PENERBIT_GITHUB)
        g.push(`verifikasi.penerbit: harus ${PENERBIT_GITHUB}`);
      break;
    case "cosign-bundle-checksums":
      periksaUnduh("verifikasi.checksums", s.checksums, g);
      periksaUnduh("verifikasi.bundle", s.bundle, g);
      if (!s.anggota || /[\s/]/.test(s.anggota))
        g.push("verifikasi.anggota: nama aset tidak valid");
      if (!IDENTITAS.test(s.identitas ?? ""))
        g.push(
          "verifikasi.identitas: harus URI workflow GitHub persis dengan ref (tanpa regex)"
        );
      if (s.penerbit !== PENERBIT_GITHUB)
        g.push(`verifikasi.penerbit: harus ${PENERBIT_GITHUB}`);
      break;
    case "slsa-provenance":
      periksaUnduh("verifikasi.provenance", s.provenance, g);
      if (!/^github\.com\/[^/\s]+\/[^/\s]+$/.test(s.sourceUri ?? ""))
        g.push("verifikasi.sourceUri: harus github.com/<pemilik>/<repo>");
      if (!/^v?\d+\.\d+\.\d+$/.test(s.sourceTag ?? ""))
        g.push("verifikasi.sourceTag: harus tag rilis semver persis");
      if (
        !/^https:\/\/github\.com\/[^\s]+@refs\/tags\/v\d+\.\d+\.\d+$/.test(
          s.builderId ?? ""
        )
      )
        g.push("verifikasi.builderId: harus ID builder persis dengan tag");
      break;
    default:
      g.push(
        `verifikasi.jenis tidak dikenal: ${(s as { jenis?: string }).jenis}`
      );
  }
  return g;
}

/** Lingkungan anak: bersih dari COSIGN_*, SIGSTORE_*, dan HOME/TUF_ROOT milik mesin. Proxy dan sertifikat CA diteruskan. */
export function lingkunganVerifikasi(
  dasar: Record<string, string | undefined>,
  home: string
): Record<string, string> {
  const teruskan = [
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
  ];
  const env: Record<string, string> = {};
  for (const k of teruskan)
    if (dasar[k] !== undefined) env[k] = dasar[k] as string;
  env.HOME = home;
  env.TUF_ROOT = join(home, "tuf");
  return env;
}

const jalankanNyata: JalankanAnak = async (argv, env) => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text()
  ]);
  return { kode: await p.exited, stdout, stderr };
};

async function ambilDanCek(
  unduh: PengunduhBerkas,
  nama: string,
  u: UnduhPin,
  tujuan: string
): Promise<void> {
  const data = await unduh(u.url);
  const aktual = sha256Data(data);
  if (aktual !== u.sha256)
    throw new Error(
      `${nama}: sha256 tidak cocok pin (harap ${u.sha256}, dapat ${aktual}). Ditolak.`
    );
  await Bun.write(tujuan, data);
}

/** Kutipan galat anak yang aman dicetak: baris terakhir saja. */
const ekor = (r: HasilAnak): string =>
  (r.stderr || r.stdout)
    .trim()
    .split("\n")
    .filter((b) => !/^Flag .* has been deprecated/.test(b))
    .slice(-3)
    .join(" | ");

export interface KonteksVerifikasi {
  /** Berkas artefak yang SUDAH lolos cek sha256 pin; nama aset persis seperti di rilis. */
  berkasArtefak: string;
  namaAset: string;
  cosign?: PemverifikasiBiner;
  slsa?: PemverifikasiBiner;
  trustedRoot?: TrustedRootPin;
  unduh: PengunduhBerkas;
  jalankan?: JalankanAnak;
  /** Lingkungan dasar (bawaan process.env), untuk uji. */
  env?: Record<string, string | undefined>;
}

/**
 * Jalankan verifikasi sesuai spek. Melempar Error bila apa pun tidak cocok (pemanggil menerjemahkannya ke exit 2).
 */
export async function verifikasiArtefak(
  spek: SpekVerifikasi,
  k: KonteksVerifikasi
): Promise<HasilVerifikasi> {
  const galat = periksaSpek(spek);
  if (galat.length > 0)
    throw new Error(`Spek verifikasi tidak sah: ${galat.join("; ")}`);
  const jalankan = k.jalankan ?? jalankanNyata;
  const kerja = mkdtempSync(join(tmpdir(), "ci-keamanan-verif-"));
  const home = join(kerja, "home");
  mkdirSync(home);
  const env = lingkunganVerifikasi(k.env ?? process.env, home);
  try {
    switch (spek.jenis) {
      case "cosign-blob-cert": {
        if (!k.cosign)
          throw new Error(
            "cosign terpin dibutuhkan untuk verifikasi tanda tangan tetapi tidak tersedia"
          );
        const sig = join(kerja, "aset.sig");
        const cert = join(kerja, "aset.cert");
        await ambilDanCek(k.unduh, "tanda tangan (.sig)", spek.sig, sig);
        await ambilDanCek(k.unduh, "sertifikat (.cert)", spek.cert, cert);
        const r = await jalankan(
          [
            k.cosign.exe,
            "verify-blob",
            "--certificate",
            cert,
            "--signature",
            sig,
            "--certificate-identity",
            spek.identitas,
            "--certificate-oidc-issuer",
            spek.penerbit,
            k.berkasArtefak
          ],
          env
        );
        if (r.kode !== 0 || !/Verified OK/.test(r.stdout + r.stderr))
          throw new Error(
            `Verifikasi tanda tangan cosign ${k.namaAset} GAGAL (kode ${r.kode}): ${ekor(r)}`
          );
        return {
          jenis: spek.jenis,
          mode: "online-rekor-tuf",
          identitas: spek.identitas,
          penerbit: spek.penerbit,
          pemverifikasi: {
            alat: "cosign",
            versi: k.cosign.versi,
            sha256: k.cosign.sha256
          },
          rincian: [
            "cosign verify-blob --certificate/--signature: Verified OK",
            "tlog Rekor diperiksa (tidak dimatikan); kunci via TUF"
          ]
        };
      }
      case "cosign-bundle-checksums": {
        if (!k.cosign)
          throw new Error(
            "cosign terpin dibutuhkan untuk verifikasi tanda tangan tetapi tidak tersedia"
          );
        if (!k.trustedRoot)
          throw new Error(
            "trusted root sigstore terpin dibutuhkan untuk verifikasi bundle"
          );
        const akar = readFileSync(k.trustedRoot.path);
        const hashAkar = sha256Data(akar);
        if (hashAkar !== k.trustedRoot.sha256)
          throw new Error(
            `trusted root sigstore tidak cocok pin (harap ${k.trustedRoot.sha256}, dapat ${hashAkar})`
          );
        const sums = join(kerja, "checksums.txt");
        const bundle = join(kerja, "checksums.txt.sigstore.json");
        await ambilDanCek(k.unduh, "checksums.txt", spek.checksums, sums);
        await ambilDanCek(k.unduh, "bundle sigstore", spek.bundle, bundle);
        const r = await jalankan(
          [
            k.cosign.exe,
            "verify-blob",
            "--bundle",
            bundle,
            "--trusted-root",
            k.trustedRoot.path,
            "--certificate-identity",
            spek.identitas,
            "--certificate-oidc-issuer",
            spek.penerbit,
            sums
          ],
          env
        );
        if (r.kode !== 0 || !/Verified OK/.test(r.stdout + r.stderr))
          throw new Error(
            `Verifikasi bundle cosign checksums.txt GAGAL (kode ${r.kode}): ${ekor(r)}`
          );
        // Hanya sekarang isi checksums.txt boleh dipercaya.
        const baris = readFileSync(sums, "utf8")
          .split("\n")
          .map((b) => b.trim().split(/\s+/))
          .filter((c) => c.length === 2 && c[1] === spek.anggota);
        if (baris.length !== 1)
          throw new Error(
            `checksums.txt terverifikasi tidak memuat tepat satu entri untuk ${spek.anggota}`
          );
        const harap = (baris[0] as string[])[0] as string;
        const aktual = sha256Data(readFileSync(k.berkasArtefak));
        if (!SHA256_HEX.test(harap) || harap !== aktual)
          throw new Error(
            `sha256 ${spek.anggota} tidak cocok checksums.txt terverifikasi (harap ${harap}, dapat ${aktual})`
          );
        return {
          jenis: spek.jenis,
          mode: "offline-bundle-trusted-root",
          identitas: spek.identitas,
          penerbit: spek.penerbit,
          pemverifikasi: {
            alat: "cosign",
            versi: k.cosign.versi,
            sha256: k.cosign.sha256
          },
          rincian: [
            "cosign verify-blob --bundle --trusted-root: Verified OK (tanpa jaringan; bukti tlog dari bundle)",
            `sha256 ${spek.anggota} cocok checksums.txt terverifikasi`
          ]
        };
      }
      case "slsa-provenance": {
        if (!k.slsa)
          throw new Error(
            "slsa-verifier terpin dibutuhkan untuk verifikasi provenance tetapi tidak tersedia"
          );
        const prov = join(kerja, "provenance.intoto.jsonl");
        await ambilDanCek(k.unduh, "provenance in-toto", spek.provenance, prov);
        const r = await jalankan(
          [
            k.slsa.exe,
            "verify-artifact",
            k.berkasArtefak,
            "--provenance-path",
            prov,
            "--source-uri",
            spek.sourceUri,
            "--source-tag",
            spek.sourceTag,
            "--builder-id",
            spek.builderId
          ],
          env
        );
        if (
          r.kode !== 0 ||
          !/PASSED: SLSA verification passed/.test(r.stdout + r.stderr)
        )
          throw new Error(
            `Verifikasi provenance SLSA ${k.namaAset} GAGAL (kode ${r.kode}): ${ekor(r)}`
          );
        return {
          jenis: spek.jenis,
          mode: "online-tuf-slsa",
          identitas: identitasSpek(spek),
          pemverifikasi: {
            alat: "slsa-verifier",
            versi: k.slsa.versi,
            sha256: k.slsa.sha256
          },
          rincian: [
            "slsa-verifier verify-artifact: PASSED",
            "akar kepercayaan Fulcio via TUF"
          ]
        };
      }
    }
  } finally {
    rmSync(kerja, { recursive: true, force: true });
  }
}

/**
 * betterleaks-pilot.ts — pilot Betterleaks, INFORMASIONAL, paralel dengan gitleaks.
 *
 * Standar lintas-portofolio internal DL-122 (aturan 19, keputusan pemilik 2026-11-30): gitleaks tetap
 * gerbang; Betterleaks hanya dipilot dan TIDAK PERNAH memblokir merge. Hasilnya dipakai pemilik untuk
 * memutuskan migrasi.
 *
 *   bun tools/ci/secrets/betterleaks-pilot.ts --rentang "<base>..<head>" [--repo .] [--ringkasan <berkas.md>]
 *
 * Jaminan:
 *   - biner diunduh dari rilis resmi, SHA256 arsip DAN biner diverifikasi sebelum dieksekusi (gagal keras,
 *     kode keluar 2, bila tidak cocok); tanpa `go install`, tanpa `latest`.
 *   - verifikasi aktif DIMATIKAN eksplisit (`--validation=false`): tidak ada permintaan ke penyedia
 *     rahasia, tidak ada kredensial yang dikirim keluar.
 *   - `--redact` 100%: nilai rahasia tidak pernah tercetak, dan ringkasan hanya memuat jumlah per aturan
 *     dan lokasi berkas:baris, tanpa nilai, penulis, atau surel.
 *   - konfigurasi repo TIDAK dimuat otomatis (tanpa `--unsafe-auto-load-config`).
 *
 * Exit: 0 pemindaian selesai (ada temuan atau tidak; temuan hanya dilaporkan), 2 galat alat atau integritas.
 * Runtime: Bun saja.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync
} from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------- pin (ubah sengaja)

/** Rilis stabil (bukan pra-rilis), terbit 2026-11-12, lisensi MIT. */
export const BETTERLEAKS_VERSION = "v1.10.1";
export const BETTERLEAKS_PIN: Readonly<
  Record<string, { asset: string; sha256: string; binerSha256: string }>
> = {
  x64: {
    asset: "betterleaks_1.10.1_linux_x64.tar.gz",
    // checksums.txt resmi rilis v1.10.1, dicocokkan dengan digest metadata aset dan unduhan sendiri.
    sha256: "c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e",
    binerSha256:
      "506082605cad984abd6ecf979a5f00fd6d701bc3ab2104a6029b1d068b3e320c"
  }
};
export const RELEASE_URL = `https://github.com/betterleaks/betterleaks/releases/download/${BETTERLEAKS_VERSION}`;

// ---------------------------------------------------------------- logika murni

export interface RawLeak {
  RuleID?: string;
  File?: string;
  StartLine?: number;
}

export interface Ringkasan {
  jumlah: number;
  perAturan: Array<[string, number]>;
  lokasi: string[];
}

/** Hanya field non-sensitif yang dibaca; Secret, Match, Author, Email sengaja diabaikan. */
export function ringkaskan(laporan: unknown, batasLokasi = 25): Ringkasan {
  const daftar: RawLeak[] = Array.isArray(laporan)
    ? (laporan as RawLeak[])
    : [];
  const hitung = new Map<string, number>();
  const lokasi: string[] = [];
  for (const t of daftar) {
    const aturan = String(t.RuleID ?? "tanpa-aturan");
    hitung.set(aturan, (hitung.get(aturan) ?? 0) + 1);
    if (lokasi.length < batasLokasi)
      lokasi.push(
        `${String(t.File ?? "?")}:${Number(t.StartLine ?? 0)} (${aturan})`
      );
  }
  const perAturan = [...hitung.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  );
  return { jumlah: daftar.length, perAturan, lokasi };
}

export function formatRingkasan(r: Ringkasan, rentang: string): string {
  const baris = [
    "## Pilot Betterleaks (informasional, tidak memblokir merge)",
    "",
    `- Versi: \`${BETTERLEAKS_VERSION}\` (terpin, SHA256 diverifikasi sebelum eksekusi); verifikasi aktif dimatikan; nilai rahasia disamarkan.`,
    `- Rentang commit: \`${rentang}\``,
    `- Temuan: **${r.jumlah}** (gitleaks di job \`keamanan\` tetap satu-satunya gerbang).`
  ];
  if (r.jumlah > 0) {
    baris.push("", "| Aturan | Jumlah |", "| --- | ---: |");
    for (const [a, n] of r.perAturan) baris.push(`| \`${a}\` | ${n} |`);
    baris.push("", `Lokasi (maksimal ${r.lokasi.length}, tanpa nilai):`, "");
    for (const l of r.lokasi) baris.push(`- \`${l}\``);
  }
  return baris.join("\n") + "\n";
}

/** Argumen CLI Betterleaks. `--validation=false` eksplisit; tidak ada flag auto-load konfigurasi. */
export function argvBetterleaks(
  biner: string,
  repo: string,
  rentang: string,
  laporan: string
): string[] {
  return [
    biner,
    "git",
    "--no-banner",
    "--no-color",
    "--redact",
    "--validation=false",
    "--report-format",
    "json",
    "--report-path",
    laporan,
    `--log-opts=${rentang}`,
    repo
  ];
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * The report of one scan. The scanner writes one on every run that scanned, and
 * exit 1 means findings, so a missing report, or an empty one after exit 1, is a
 * failed scan and not a clean one.
 */
export function readReport(exitCode: number, text: string | null): unknown {
  if (text === null) {
    throw new Error(`Betterleaks exited ${exitCode} with no report`);
  }

  const report: unknown = JSON.parse(text.trim() || "[]");

  if (exitCode === 1 && !(Array.isArray(report) && report.length > 0)) {
    throw new Error("Betterleaks exited 1 with an empty report");
  }

  return report;
}

// ---------------------------------------------------------------- efek samping

export function parseArgs(argv: string[]): {
  rentang: string;
  repo: string;
  ringkasan?: string;
} {
  const out: { rentang?: string; repo: string; ringkasan?: string } = {
    repo: "."
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const nilai = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Argumen ${a} butuh nilai`);
      return v;
    };
    if (a === "--rentang") out.rentang = nilai();
    else if (a === "--repo") out.repo = nilai();
    else if (a === "--ringkasan") out.ringkasan = nilai();
    else throw new Error(`Argumen tidak dikenal: ${a}`);
  }
  if (!out.rentang)
    throw new Error("--rentang wajib (opsi `git log`, mis. base..head)");
  return { rentang: out.rentang, repo: out.repo, ringkasan: out.ringkasan };
}

async function jalankan(argv: string[]): Promise<number> {
  const p = Bun.spawn(argv, { stdout: "inherit", stderr: "inherit" });
  return await p.exited;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (platform() !== "linux")
    throw new Error(`Platform ${platform()} tidak didukung (hanya linux).`);
  const pin = BETTERLEAKS_PIN[arch()];
  if (!pin) throw new Error(`Arsitektur ${arch()} tidak ada di pin`);
  const tmp = mkdtempSync(join(tmpdir(), "betterleaks-"));
  try {
    const res = await fetch(`${RELEASE_URL}/${pin.asset}`);
    if (!res.ok) throw new Error(`Unduh gagal: HTTP ${res.status}`);
    const arsip = new Uint8Array(await res.arrayBuffer());
    const got = sha256Hex(arsip);
    if (got !== pin.sha256)
      throw new Error(`SHA256 arsip tidak cocok: ${got} != ${pin.sha256}`);
    await Bun.write(join(tmp, "b.tgz"), arsip);
    if (
      (await jalankan([
        "tar",
        "-xzf",
        join(tmp, "b.tgz"),
        "-C",
        tmp,
        "betterleaks"
      ])) !== 0
    ) {
      throw new Error("Ekstrak gagal");
    }
    const biner = join(tmp, "betterleaks");
    const gotBin = sha256Hex(readFileSync(biner));
    if (gotBin !== pin.binerSha256)
      throw new Error(
        `SHA256 biner tidak cocok: ${gotBin} != ${pin.binerSha256}`
      );
    chmodSync(biner, 0o755);

    const laporan = join(tmp, "laporan.json");
    const rc = await jalankan(
      argvBetterleaks(biner, args.repo, args.rentang, laporan)
    );
    // 0 = bersih, 1 = ada temuan (kode bawaan); lainnya = galat alat.
    if (rc !== 0 && rc !== 1)
      throw new Error(`Betterleaks keluar dengan kode ${rc}`);
    const isi = readReport(
      rc,
      existsSync(laporan) ? readFileSync(laporan, "utf8") : null
    );
    const r = ringkaskan(isi);
    const md = formatRingkasan(r, args.rentang);
    console.log(md);
    const sink = args.ringkasan ?? process.env["GITHUB_STEP_SUMMARY"];
    if (sink) appendFileSync(sink, md);
    if (r.jumlah > 0)
      console.log(
        `::warning title=Pilot Betterleaks::${r.jumlah} temuan informasional (tidak memblokir); lihat job summary`
      );
    return 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // laporan mentah ikut terhapus (DL-062)
  }
}

if (import.meta.main) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`betterleaks-pilot: ${(e as Error).message}`);
      process.exit(2);
    }
  );
}

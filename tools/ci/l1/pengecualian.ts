#!/usr/bin/env bun
/**
 * Pengecualian bertanggal dan gerbang temuan OSV-Scanner (DL-122, aturan 14 dan 20).
 *
 *   bun tools/ci/l1/pengecualian.ts validasi [--pengecualian <berkas>] [--tanggal YYYY-MM-DD]
 *   bun tools/ci/l1/pengecualian.ts gerbang --hasil <osv.json> [--pengecualian <berkas>] [--tanggal YYYY-MM-DD]
 *
 * Format berkas (`tools/ci/l1/pengecualian.json` di repo target; contoh: `pengecualian.contoh.json`):
 *   { "versi": 1, "pengecualian": [ { "id", "tingkat", "alasan", "pemilik", "dibuat", "kedaluwarsa" } ] }
 * Semua kolom WAJIB. `id` = id temuan (GHSA, CVE, PYSEC, OSV, atau id aturan linter). `tingkat` = kritis | tinggi | sedang
 * dan membatasi umur pengecualian pada tenggat remediasi (kritis 7, tinggi 30, sedang 90 hari sejak `dibuat`).
 * Pengecualian gugur pada tanggal `kedaluwarsa`. Berkas yang rusak atau tidak sah membuat run gagal tertutup (kode 2).
 * Agent TIDAK BOLEH menambah entri untuk meloloskan PR-nya sendiri; entri baru ditinjau manusia di PR.
 *
 * Kode keluar `gerbang`: 0 lolos, 1 ada kerentanan kritis/tinggi berperbaikan di luar pengecualian aktif, 2 galat.
 */
import { existsSync, readFileSync } from "node:fs";

export type Tingkat = "kritis" | "tinggi" | "sedang";
/** Tenggat remediasi sejak temuan diketahui (DL-122 aturan 20). */
export const TENGGAT_HARI: Readonly<Record<Tingkat, number>> = {
  kritis: 7,
  tinggi: 30,
  sedang: 90
};

export interface Pengecualian {
  id: string;
  tingkat: Tingkat;
  alasan: string;
  pemilik: string;
  dibuat: string;
  kedaluwarsa: string;
}

export interface HasilValidasi {
  galat: string[];
  aktif: Pengecualian[];
  kedaluwarsa: Pengecualian[];
}

const TANGGAL = /^\d{4}-\d{2}-\d{2}$/;

function hariDariTanggal(s: string): number | undefined {
  if (!TANGGAL.test(s)) return undefined;
  const t = Date.parse(`${s}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s)
    return undefined;
  return Math.round(t / 86_400_000);
}

export function tanggalHariIni(sekarang: Date = new Date()): string {
  return sekarang.toISOString().slice(0, 10);
}

/** Validasi isi berkas pengecualian. `hariIni` berformat YYYY-MM-DD (UTC). */
export function validasiPengecualian(
  data: unknown,
  hariIni: string
): HasilValidasi {
  const galat: string[] = [];
  const aktif: Pengecualian[] = [];
  const kedaluwarsa: Pengecualian[] = [];
  const sekarang = hariDariTanggal(hariIni);
  if (sekarang === undefined)
    throw new Error(`Tanggal acuan tidak sah: ${hariIni}`);
  const akar = data as { versi?: unknown; pengecualian?: unknown } | null;
  if (
    !akar ||
    typeof akar !== "object" ||
    akar.versi !== 1 ||
    !Array.isArray(akar.pengecualian)
  ) {
    return {
      galat: ['berkas harus berbentuk { "versi": 1, "pengecualian": [...] }'],
      aktif,
      kedaluwarsa
    };
  }
  const terlihat = new Set<string>();
  akar.pengecualian.forEach((raw, i) => {
    const e = raw as Record<string, unknown>;
    const label = `entri ${i + 1}${typeof e?.id === "string" ? ` (${e.id})` : ""}`;
    if (!e || typeof e !== "object") {
      galat.push(`${label}: bukan objek`);
      return;
    }
    const salah: string[] = [];
    for (const k of [
      "id",
      "tingkat",
      "alasan",
      "pemilik",
      "dibuat",
      "kedaluwarsa"
    ]) {
      if (typeof e[k] !== "string" || (e[k] as string).trim() === "")
        salah.push(`${label}: kolom ${k} wajib dan tidak boleh kosong`);
    }
    for (const k of Object.keys(e)) {
      if (
        ![
          "id",
          "tingkat",
          "alasan",
          "pemilik",
          "dibuat",
          "kedaluwarsa"
        ].includes(k)
      )
        salah.push(`${label}: kolom tak dikenal ${k}`);
    }
    if (salah.length > 0) {
      galat.push(...salah);
      return;
    }
    const x = e as unknown as Pengecualian;
    if (!(x.tingkat in TENGGAT_HARI))
      salah.push(`${label}: tingkat harus kritis, tinggi, atau sedang`);
    const d = hariDariTanggal(x.dibuat);
    const k = hariDariTanggal(x.kedaluwarsa);
    if (d === undefined)
      salah.push(`${label}: dibuat bukan tanggal ISO YYYY-MM-DD yang sah`);
    if (k === undefined)
      salah.push(`${label}: kedaluwarsa bukan tanggal ISO YYYY-MM-DD yang sah`);
    if (d !== undefined && d > sekarang)
      salah.push(`${label}: dibuat di masa depan`);
    if (d !== undefined && k !== undefined) {
      if (k <= d) salah.push(`${label}: kedaluwarsa harus setelah dibuat`);
      else if (x.tingkat in TENGGAT_HARI && k - d > TENGGAT_HARI[x.tingkat]) {
        salah.push(
          `${label}: umur ${k - d} hari melebihi tenggat remediasi tingkat ${x.tingkat} (${TENGGAT_HARI[x.tingkat]} hari)`
        );
      }
    }
    const kunciId = x.id.trim().toLowerCase();
    if (terlihat.has(kunciId)) salah.push(`${label}: id ganda`);
    terlihat.add(kunciId);
    if (salah.length > 0) {
      galat.push(...salah);
      return;
    }
    if (sekarang < (k as number)) aktif.push(x);
    else kedaluwarsa.push(x);
  });
  return { galat, aktif, kedaluwarsa };
}

// ---------------------------------------------------------------- gerbang OSV-Scanner

export type TingkatTemuan = Tingkat | "rendah" | "tidak-diketahui";

/** Klasifikasi dari skor CVSS (maks) atau label teks GHSA. */
export function tingkatDariSeverity(
  skor: string | undefined,
  label: string | undefined
): TingkatTemuan {
  const n = Number.parseFloat(skor ?? "");
  if (Number.isFinite(n)) {
    if (n >= 9) return "kritis";
    if (n >= 7) return "tinggi";
    if (n >= 4) return "sedang";
    return "rendah";
  }
  switch ((label ?? "").toUpperCase()) {
    case "CRITICAL":
      return "kritis";
    case "HIGH":
      return "tinggi";
    case "MODERATE":
    case "MEDIUM":
      return "sedang";
    case "LOW":
      return "rendah";
    default:
      return "tidak-diketahui";
  }
}

interface OsvVuln {
  id: string;
  aliases?: string[];
  database_specific?: { severity?: string };
  affected?: Array<{
    package?: { name?: string };
    ranges?: Array<{ events?: Array<{ fixed?: string }> }>;
  }>;
}
interface OsvJson {
  results?: Array<{
    packages?: Array<{
      package?: { name?: string; version?: string; ecosystem?: string };
      groups?: Array<{
        ids?: string[];
        aliases?: string[];
        max_severity?: string;
      }>;
      vulnerabilities?: OsvVuln[];
    }>;
  }>;
}

export interface Temuan {
  paket: string;
  versi: string;
  ids: string[];
  tingkat: TingkatTemuan;
  adaPerbaikan: boolean;
  dikecualikanOleh?: string;
}

export interface HasilGerbang {
  temuan: Temuan[];
  memblokir: Temuan[];
  dikecualikan: Temuan[];
  tanpaTingkat: Temuan[];
  pengecualianKedaluwarsa: Pengecualian[];
}

/** Hitung temuan dari keluaran JSON OSV-Scanner dan terapkan pengecualian aktif. */
export function nilaiGerbangOsv(
  osv: OsvJson,
  aktif: readonly Pengecualian[],
  kedaluwarsa: readonly Pengecualian[] = []
): HasilGerbang {
  const temuan: Temuan[] = [];
  for (const r of osv.results ?? []) {
    for (const p of r.packages ?? []) {
      const nama = p.package?.name ?? "?";
      const vulns = p.vulnerabilities ?? [];
      const grup =
        p.groups && p.groups.length > 0
          ? p.groups
          : vulns.map((v) => ({
              ids: [v.id],
              aliases: v.aliases ?? [],
              max_severity: undefined
            }));
      for (const g of grup) {
        const ids = g.ids ?? [];
        const anggota = vulns.filter((v) => ids.includes(v.id));
        const semuaId = [
          ...new Set([
            ...ids,
            ...(g.aliases ?? []),
            ...anggota.flatMap((v) => v.aliases ?? [])
          ])
        ];
        const label = anggota
          .map((v) => v.database_specific?.severity)
          .find((x) => !!x);
        const adaPerbaikan = anggota.some((v) =>
          (v.affected ?? []).some(
            (a) =>
              (!a.package?.name ||
                a.package.name.toLowerCase() === nama.toLowerCase()) &&
              (a.ranges ?? []).some((rg) =>
                (rg.events ?? []).some(
                  (ev) => typeof ev.fixed === "string" && ev.fixed !== ""
                )
              )
          )
        );
        const t: Temuan = {
          paket: nama,
          versi: p.package?.version ?? "?",
          ids: semuaId,
          tingkat: tingkatDariSeverity(g.max_severity, label),
          adaPerbaikan
        };
        const lawan = new Set(semuaId.map((x) => x.toLowerCase()));
        const cocok = aktif.find((e) => lawan.has(e.id.trim().toLowerCase()));
        if (cocok) t.dikecualikanOleh = cocok.id;
        temuan.push(t);
      }
    }
  }
  const berat = (t: Temuan) =>
    (t.tingkat === "kritis" || t.tingkat === "tinggi") && t.adaPerbaikan;
  return {
    temuan,
    memblokir: temuan.filter((t) => berat(t) && !t.dikecualikanOleh),
    dikecualikan: temuan.filter((t) => berat(t) && !!t.dikecualikanOleh),
    tanpaTingkat: temuan.filter((t) => t.tingkat === "tidak-diketahui"),
    pengecualianKedaluwarsa: [...kedaluwarsa]
  };
}

// ---------------------------------------------------------------- CLI

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function bacaPengecualian(
  berkas: string | undefined,
  hariIni: string
): HasilValidasi {
  if (!berkas || !existsSync(berkas))
    return { galat: [], aktif: [], kedaluwarsa: [] };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(berkas, "utf8"));
  } catch (e) {
    return {
      galat: [`${berkas}: bukan JSON yang sah (${(e as Error).message})`],
      aktif: [],
      kedaluwarsa: []
    };
  }
  return validasiPengecualian(data, hariIni);
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  try {
    const hariIni = argValue(rest, "--tanggal") ?? tanggalHariIni();
    const v = bacaPengecualian(argValue(rest, "--pengecualian"), hariIni);
    if (v.galat.length > 0) {
      for (const g of v.galat) console.error(`galat pengecualian: ${g}`);
      return 2;
    }
    if (cmd === "validasi") {
      console.log(
        `pengecualian: ${v.aktif.length} aktif, ${v.kedaluwarsa.length} kedaluwarsa (acuan ${hariIni})`
      );
      for (const e of v.kedaluwarsa)
        console.log(`kedaluwarsa\t${e.id}\t${e.kedaluwarsa}\t${e.pemilik}`);
      return 0;
    }
    if (cmd === "gerbang") {
      const hasil = argValue(rest, "--hasil");
      if (!hasil) throw new Error("--hasil <osv.json> wajib.");
      const osv = JSON.parse(readFileSync(hasil, "utf8")) as OsvJson;
      const g = nilaiGerbangOsv(osv, v.aktif, v.kedaluwarsa);
      console.log(
        `temuan: ${g.temuan.length}; memblokir: ${g.memblokir.length}; dikecualikan: ${g.dikecualikan.length}; tingkat tidak diketahui: ${g.tanpaTingkat.length}; pengecualian kedaluwarsa: ${g.pengecualianKedaluwarsa.length}`
      );
      for (const t of g.memblokir)
        console.log(
          `BLOKIR\t${t.tingkat}\t${t.paket}@${t.versi}\t${t.ids.join(",")}`
        );
      for (const t of g.tanpaTingkat)
        console.log(
          `PERIKSA\ttanpa-tingkat\t${t.paket}@${t.versi}\t${t.ids.join(",")}`
        );
      for (const e of g.pengecualianKedaluwarsa)
        console.log(`KEDALUWARSA\t${e.id}\t${e.kedaluwarsa}`);
      return g.memblokir.length > 0 ? 1 : 0;
    }
    console.error(
      "Pemakaian: pengecualian.ts validasi|gerbang [--hasil <osv.json>] [--pengecualian <berkas>] [--tanggal YYYY-MM-DD]"
    );
    return 2;
  } catch (e) {
    console.error(`galat: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

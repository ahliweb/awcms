import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ambilBasisData,
  bacaSnapshot,
  ekosistemDariDaftar,
  umurHari,
  validasiEkosistem
} from "./osv-basis-data";
import {
  bacaPin,
  kunciPlatform,
  pasangAlat,
  periksaPin,
  sha256Bytes,
  type BerkasPin
} from "./pasang-alat-l1";
import {
  nilaiGerbangOsv,
  tingkatDariSeverity,
  validasiPengecualian
} from "./pengecualian";

const sementara: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "l1-uji-"));
  sementara.push(d);
  return d;
}
afterEach(() => {
  while (sementara.length > 0)
    rmSync(sementara.pop() as string, { recursive: true, force: true });
});

// ---------------------------------------------------------------- pin

describe("berkas pin", () => {
  const pin = bacaPin();
  test("alat L1, pemverifikasi, dan pilot punya pin linux-x64 yang lolos pemeriksaan", () => {
    expect(Object.keys(pin.alat).sort()).toEqual([
      "actionlint",
      "betterleaks",
      "cosign",
      "hadolint",
      "osv-scanner",
      "shellcheck",
      "slsa-verifier",
      "zizmor"
    ]);
    for (const [nama, a] of Object.entries(pin.alat)) {
      expect(a.versi).toMatch(/^v\d+\.\d+\.\d+$/);
      expect(periksaPin(nama, a.platform["linux-x64"])).toEqual([]);
    }
  });
  test("url memuat versi yang sama dengan pin", () => {
    for (const a of Object.values(pin.alat)) {
      expect(a.platform["linux-x64"].url).toContain(`/${a.versi}/`);
    }
  });
  test("status belum-terverifikasi atau sha256 kosong ditolak", () => {
    const p = pin.alat.zizmor.platform["linux-x64"];
    expect(
      periksaPin("z", { ...p, status: "belum-terverifikasi" }).length
    ).toBeGreaterThan(0);
    expect(periksaPin("z", { ...p, sha256: null }).length).toBeGreaterThan(0);
    expect(periksaPin("z", { ...p, sha256: "abc" }).length).toBeGreaterThan(0);
    expect(
      periksaPin("z", { ...p, url: "https://contoh.test/x" }).length
    ).toBeGreaterThan(0);
    expect(periksaPin("z", undefined).length).toBeGreaterThan(0);
  });
  test("anggota arsip tidak aman ditolak", () => {
    const p = pin.alat.zizmor.platform["linux-x64"];
    const e = p.ekstrak!;
    expect(
      periksaPin("z", { ...p, ekstrak: { ...e, anggota: "../etc/passwd" } })
        .length
    ).toBeGreaterThan(0);
    expect(
      periksaPin("z", { ...p, ekstrak: { ...e, anggota: "/etc/passwd" } })
        .length
    ).toBeGreaterThan(0);
  });
  test("platform selain linux ditolak", () => {
    expect(kunciPlatform("linux", "x64")).toBe("linux-x64");
    expect(() => kunciPlatform("darwin", "arm64")).toThrow();
    expect(() => kunciPlatform("linux", "riscv64")).toThrow();
  });
});

// ---------------------------------------------------------------- pasang

function pinUji(
  sha: string,
  ekstrak: BerkasPin["alat"][string]["platform"][string]["ekstrak"],
  status: "terverifikasi" | "belum-terverifikasi" = "terverifikasi"
): BerkasPin {
  return {
    diperiksa: "2026-11-30",
    basisDataOsv: { sumber: "x", integritas: "x", ekosistem: [] },
    alat: {
      zizmor: {
        versi: "v9.9.9",
        rilis: "2026-01-01",
        lisensi: "MIT",
        sumberRilis: "https://github.com/x/y/releases/tag/v9.9.9",
        platform: {
          "linux-x64": {
            asset: "aset",
            url: "https://github.com/x/y/releases/download/v9.9.9/aset",
            sha256: sha,
            ekstrak,
            sumberChecksum: "uji",
            status
          }
        }
      }
    }
  };
}

describe("pasangAlat", () => {
  test("biner mentah: terpasang bila sha256 cocok, dan cache diverifikasi ulang", async () => {
    const cache = tmp();
    const data = new TextEncoder().encode("#!/bin/sh\necho ok\n");
    let unduhan = 0;
    const unduh = async () => {
      unduhan++;
      return data;
    };
    const pin = pinUji(sha256Bytes(data), null);
    const r = await pasangAlat("zizmor", {
      pin,
      cache,
      unduh,
      kunci: "linux-x64"
    });
    expect(r.sha256).toBe(sha256Bytes(data));
    expect(readFileSync(r.exe, "utf8")).toContain("echo ok");
    await pasangAlat("zizmor", { pin, cache, unduh, kunci: "linux-x64" });
    expect(unduhan).toBe(1);
    // cache dirusak: harus diunduh ulang, bukan dipercaya
    writeFileSync(r.exe, "rusak");
    await pasangAlat("zizmor", { pin, cache, unduh, kunci: "linux-x64" });
    expect(unduhan).toBe(2);
    expect(readFileSync(r.exe, "utf8")).toContain("echo ok");
  });

  test("checksum tidak cocok: gagal keras, tidak ada biner, tidak ada sisa sementara", async () => {
    const cache = tmp();
    const before = readdirSync(tmpdir()).filter((n) =>
      n.startsWith("ci-keamanan-zizmor-")
    );
    const pin = pinUji("0".repeat(64), null);
    await expect(
      pasangAlat("zizmor", {
        pin,
        cache,
        unduh: async () => new TextEncoder().encode("palsu"),
        kunci: "linux-x64"
      })
    ).rejects.toThrow(/tidak cocok/);
    expect(existsSync(join(cache, "zizmor", "v9.9.9", "zizmor"))).toBe(false);
    const after = readdirSync(tmpdir()).filter((n) =>
      n.startsWith("ci-keamanan-zizmor-")
    );
    expect(after).toEqual(before);
  });

  test("tidak mengunduh bila pin belum terverifikasi", async () => {
    let dipanggil = false;
    const pin = pinUji("a".repeat(64), null, "belum-terverifikasi");
    await expect(
      pasangAlat("zizmor", {
        pin,
        cache: tmp(),
        unduh: async () => {
          dipanggil = true;
          return new Uint8Array();
        },
        kunci: "linux-x64"
      })
    ).rejects.toThrow(/belum terverifikasi/);
    expect(dipanggil).toBe(false);
  });

  test("arsip tar.gz: ekstrak anggota dan verifikasi hash biner", async () => {
    const cache = tmp();
    const kerja = tmp();
    mkdirSync(join(kerja, "isi", "sub"), { recursive: true });
    writeFileSync(
      join(kerja, "isi", "sub", "alat"),
      "#!/bin/sh\necho dari-arsip\n"
    );
    const proc = Bun.spawnSync([
      "tar",
      "-czf",
      join(kerja, "a.tar.gz"),
      "-C",
      join(kerja, "isi"),
      "sub/alat"
    ]);
    expect(proc.exitCode).toBe(0);
    const arsip = new Uint8Array(readFileSync(join(kerja, "a.tar.gz")));
    const hashBiner = sha256Bytes(
      new TextEncoder().encode("#!/bin/sh\necho dari-arsip\n")
    );
    const pin = pinUji(sha256Bytes(arsip), {
      format: "tar.gz",
      anggota: "sub/alat",
      binerSha256: hashBiner
    });
    const r = await pasangAlat("zizmor", {
      pin,
      cache,
      unduh: async () => arsip,
      kunci: "linux-x64"
    });
    expect(r.sha256).toBe(hashBiner);
    expect(readFileSync(r.exe, "utf8")).toContain("dari-arsip");

    const buruk = pinUji(sha256Bytes(arsip), {
      format: "tar.gz",
      anggota: "sub/alat",
      binerSha256: "f".repeat(64)
    });
    await expect(
      pasangAlat("zizmor", {
        pin: buruk,
        cache: tmp(),
        unduh: async () => arsip,
        kunci: "linux-x64"
      })
    ).rejects.toThrow(/biner/);
  });
});

// ---------------------------------------------------------------- basis data OSV

describe("basis data OSV", () => {
  const zip = new Uint8Array([
    0x50,
    0x4b,
    0x03,
    0x04,
    ...new Array(40).fill(1)
  ]);
  test("ekosistem dari nama lockfile", () => {
    expect(
      ekosistemDariDaftar([
        "bun.lock",
        "a/composer.lock",
        "requirements-dev.txt",
        "uv.lock",
        "x.txt",
        "Cargo.lock"
      ])
    ).toEqual(["PyPI", "Packagist", "crates.io", "npm"].sort());
  });
  test("nama ekosistem tidak sah ditolak", () => {
    expect(() => validasiEkosistem(["../x"])).toThrow();
    expect(() => validasiEkosistem([])).toThrow();
    expect(validasiEkosistem(["npm", "npm"])).toEqual(["npm"]);
  });
  test("snapshot bertanggal ditulis bersama berkas basis data", async () => {
    const ke = tmp();
    const s = await ambilBasisData(ke, ["npm", "PyPI"], {
      ambil: async () => ({
        data: zip,
        lastModified: "Mon, 30 Nov 2026 15:19:12 GMT"
      }),
      sekarang: new Date("2026-11-30T10:00:00Z")
    });
    expect(s.tanggalSnapshot).toBe("2026-11-30");
    expect(existsSync(join(ke, "osv-scalibr", "npm", "all.zip"))).toBe(true);
    const baca = bacaSnapshot(ke);
    expect(baca.entri[0].sha256).toBe(sha256Bytes(zip));
    expect(baca.entri[0].lastModified).toBe("2026-11-30T15:19:12.000Z");
    expect(umurHari(baca, new Date("2026-12-04T00:00:00Z"))).toBe(4);
  });
  test("bukan zip: gagal tertutup, tidak ada snapshot", async () => {
    const ke = tmp();
    await expect(
      ambilBasisData(ke, ["npm"], {
        ambil: async () => ({
          data: new TextEncoder().encode("<html>galat</html>".repeat(5)),
          lastModified: null
        })
      })
    ).rejects.toThrow(/zip/);
    expect(existsSync(join(ke, "snapshot.json"))).toBe(false);
  });
});

// ---------------------------------------------------------------- pengecualian

const sah = (o: Record<string, unknown> = {}) => ({
  id: "GHSA-aaaa-bbbb-cccc",
  tingkat: "tinggi",
  alasan: "fungsi rentan tidak dipanggil",
  pemilik: "pemilik-a",
  dibuat: "2026-11-30",
  kedaluwarsa: "2026-12-15",
  ...o
});
const berkas = (...e: unknown[]) => ({ versi: 1, pengecualian: e });

describe("format pengecualian", () => {
  test("entri sah aktif sebelum tanggal kedaluwarsa", () => {
    const r = validasiPengecualian(berkas(sah()), "2026-12-14");
    expect(r.galat).toEqual([]);
    expect(r.aktif.length).toBe(1);
  });
  test("gugur pada tanggal kedaluwarsa itu sendiri", () => {
    const r = validasiPengecualian(berkas(sah()), "2026-12-15");
    expect(r.galat).toEqual([]);
    expect(r.aktif.length).toBe(0);
    expect(r.kedaluwarsa.length).toBe(1);
  });
  test("kolom wajib, tanggal, dan bentuk berkas", () => {
    for (const k of [
      "id",
      "tingkat",
      "alasan",
      "pemilik",
      "dibuat",
      "kedaluwarsa"
    ]) {
      expect(
        validasiPengecualian(berkas(sah({ [k]: "" })), "2026-12-01").galat
          .length
      ).toBeGreaterThan(0);
      const tanpa: Record<string, unknown> = sah();
      delete tanpa[k];
      expect(
        validasiPengecualian(berkas(tanpa), "2026-12-01").galat.length
      ).toBeGreaterThan(0);
    }
    expect(
      validasiPengecualian(berkas(sah({ alasan: "   " })), "2026-12-01").galat
        .length
    ).toBeGreaterThan(0);
    expect(
      validasiPengecualian(berkas(sah({ dibuat: "30-11-2026" })), "2026-12-01")
        .galat.length
    ).toBeGreaterThan(0);
    expect(
      validasiPengecualian(
        berkas(sah({ kedaluwarsa: "2026-02-30" })),
        "2026-12-01"
      ).galat.length
    ).toBeGreaterThan(0);
    expect(
      validasiPengecualian(berkas(sah({ ekstra: 1 })), "2026-12-01").galat
        .length
    ).toBeGreaterThan(0);
    expect(validasiPengecualian([], "2026-12-01").galat.length).toBeGreaterThan(
      0
    );
    expect(
      validasiPengecualian({ versi: 2, pengecualian: [] }, "2026-12-01").galat
        .length
    ).toBeGreaterThan(0);
  });
  test("umur dibatasi tenggat remediasi per tingkat", () => {
    expect(
      validasiPengecualian(
        berkas(sah({ tingkat: "kritis", kedaluwarsa: "2026-12-07" })),
        "2026-12-01"
      ).galat
    ).toEqual([]);
    expect(
      validasiPengecualian(
        berkas(sah({ tingkat: "kritis", kedaluwarsa: "2026-12-08" })),
        "2026-12-01"
      ).galat.length
    ).toBe(1);
    expect(
      validasiPengecualian(
        berkas(sah({ tingkat: "tinggi", kedaluwarsa: "2026-12-30" })),
        "2026-12-01"
      ).galat
    ).toEqual([]);
    expect(
      validasiPengecualian(
        berkas(sah({ tingkat: "tinggi", kedaluwarsa: "2026-12-31" })),
        "2026-12-01"
      ).galat.length
    ).toBe(1);
    expect(
      validasiPengecualian(
        berkas(sah({ tingkat: "sedang", kedaluwarsa: "2027-02-28" })),
        "2026-12-01"
      ).galat
    ).toEqual([]);
    expect(
      validasiPengecualian(
        berkas(sah({ tingkat: "sedang", kedaluwarsa: "2027-03-01" })),
        "2026-12-01"
      ).galat.length
    ).toBe(1);
    expect(
      validasiPengecualian(berkas(sah({ tingkat: "rendah" })), "2026-12-01")
        .galat.length
    ).toBeGreaterThan(0);
  });
  test("kedaluwarsa sebelum dibuat, dibuat di masa depan, dan id ganda", () => {
    expect(
      validasiPengecualian(
        berkas(sah({ kedaluwarsa: "2026-11-30" })),
        "2026-12-01"
      ).galat.length
    ).toBe(1);
    expect(
      validasiPengecualian(
        berkas(sah({ dibuat: "2026-12-05", kedaluwarsa: "2026-12-10" })),
        "2026-12-01"
      ).galat.length
    ).toBe(1);
    expect(
      validasiPengecualian(
        berkas(sah(), sah({ id: "ghsa-aaaa-bbbb-cccc" })),
        "2026-12-01"
      ).galat.length
    ).toBe(1);
  });
  test("berkas contoh di template lolos validasi", () => {
    const contoh = JSON.parse(
      readFileSync(join(import.meta.dir, "pengecualian.contoh.json"), "utf8")
    );
    expect(validasiPengecualian(contoh, "2026-12-01").galat).toEqual([]);
  });
});

describe("gerbang OSV-Scanner", () => {
  const vuln = (
    id: string,
    fixed: string | undefined,
    sev?: string,
    aliases: string[] = []
  ) => ({
    id,
    aliases,
    database_specific: sev ? { severity: sev } : undefined,
    affected: [
      {
        package: { name: "pkg" },
        ranges: [
          {
            events: fixed
              ? [{ introduced: "0" }, { fixed }]
              : [{ introduced: "0" }]
          }
        ]
      }
    ]
  });
  const osv = (grup: unknown[], vulns: unknown[]) => ({
    results: [
      {
        packages: [
          {
            package: { name: "pkg", version: "1.0.0", ecosystem: "npm" },
            groups: grup,
            vulnerabilities: vulns
          }
        ]
      }
    ]
  });

  test("klasifikasi severity", () => {
    expect(tingkatDariSeverity("9.8", undefined)).toBe("kritis");
    expect(tingkatDariSeverity("7.0", undefined)).toBe("tinggi");
    expect(tingkatDariSeverity("5", undefined)).toBe("sedang");
    expect(tingkatDariSeverity("2.1", undefined)).toBe("rendah");
    expect(tingkatDariSeverity("", "HIGH")).toBe("tinggi");
    expect(tingkatDariSeverity("", "MODERATE")).toBe("sedang");
    expect(tingkatDariSeverity(undefined, undefined)).toBe("tidak-diketahui");
  });

  test("kritis atau tinggi dengan perbaikan memblokir; tanpa perbaikan atau sedang tidak", () => {
    const hasil = nilaiGerbangOsv(
      osv(
        [
          { ids: ["GHSA-1"], aliases: ["CVE-1"], max_severity: "9.1" },
          { ids: ["GHSA-2"], aliases: [], max_severity: "8.0" },
          { ids: ["GHSA-3"], aliases: [], max_severity: "5.5" },
          { ids: ["GHSA-4"], aliases: [], max_severity: "" }
        ],
        [
          vuln("GHSA-1", "1.0.1"),
          vuln("GHSA-2", undefined),
          vuln("GHSA-3", "2.0.0"),
          vuln("GHSA-4", "2.0.0")
        ]
      ),
      []
    );
    expect(hasil.memblokir.map((t) => t.ids[0])).toEqual(["GHSA-1"]);
    expect(hasil.tanpaTingkat.map((t) => t.ids[0])).toEqual(["GHSA-4"]);
  });

  test("pengecualian aktif melepaskan blokir, termasuk lewat alias; yang kedaluwarsa tidak", () => {
    const data = osv(
      [{ ids: ["GHSA-1"], aliases: ["CVE-2026-0001"], max_severity: "9.1" }],
      [vuln("GHSA-1", "1.0.1", undefined, ["CVE-2026-0001"])]
    );
    const aktif = validasiPengecualian(
      berkas(sah({ id: "cve-2026-0001" })),
      "2026-12-01"
    );
    expect(aktif.aktif.length).toBe(1);
    const lolos = nilaiGerbangOsv(data, aktif.aktif, aktif.kedaluwarsa);
    expect(lolos.memblokir.length).toBe(0);
    expect(lolos.dikecualikan.length).toBe(1);
    const lewat = validasiPengecualian(
      berkas(sah({ id: "cve-2026-0001" })),
      "2026-12-20"
    );
    const tahan = nilaiGerbangOsv(data, lewat.aktif, lewat.kedaluwarsa);
    expect(tahan.memblokir.length).toBe(1);
    expect(tahan.pengecualianKedaluwarsa.length).toBe(1);
  });

  test("tanpa groups: tiap kerentanan dinilai sendiri", () => {
    const hasil = nilaiGerbangOsv(
      osv([], [vuln("GHSA-9", "3.0.0", "CRITICAL")]),
      []
    );
    expect(hasil.memblokir.length).toBe(1);
  });
});

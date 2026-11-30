import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bacaCatatanVerifikasi,
  bacaPin,
  pasangAlat,
  periksaPin,
  sha256Bytes,
  trustedRootDariPin,
  type BerkasPin
} from "./pasang-alat-l1";
import {
  lingkunganVerifikasi,
  periksaSpek,
  verifikasiArtefak,
  type HasilAnak,
  type JalankanAnak,
  type SpekCosignBlobCert,
  type SpekCosignBundleChecksums,
  type SpekSlsaProvenance
} from "./verifikasi-tanda-tangan";

const sementara: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "verif-uji-"));
  sementara.push(d);
  return d;
}
afterEach(() => {
  while (sementara.length > 0)
    rmSync(sementara.pop() as string, { recursive: true, force: true });
});

const enc = (t: string): Uint8Array => new TextEncoder().encode(t);
const H = (t: string): string => sha256Bytes(enc(t));
const URL = (n: string): string =>
  `https://github.com/o/r/releases/download/v1.0.0/${n}`;
const ID =
  "https://github.com/o/r/.github/workflows/rilis.yml@refs/tags/v1.0.0";
const PENERBIT = "https://token.actions.githubusercontent.com";
const cosign = { exe: "/x/cosign", versi: "v3.1.4", sha256: "c".repeat(64) };
const slsa = {
  exe: "/x/slsa-verifier",
  versi: "v2.7.1",
  sha256: "d".repeat(64)
};

const blob = (o: Partial<SpekCosignBlobCert> = {}): SpekCosignBlobCert => ({
  jenis: "cosign-blob-cert",
  sig: { url: URL("a.sig"), sha256: H("sig") },
  cert: { url: URL("a.cert"), sha256: H("cert") },
  identitas: ID,
  penerbit: PENERBIT,
  ...o
});
const bundleSpek = (
  o: Partial<SpekCosignBundleChecksums> = {}
): SpekCosignBundleChecksums => ({
  jenis: "cosign-bundle-checksums",
  checksums: { url: URL("checksums.txt"), sha256: H("sums") },
  bundle: { url: URL("checksums.txt.sigstore.json"), sha256: H("bundle") },
  anggota: "alat.tar.gz",
  identitas: ID,
  penerbit: PENERBIT,
  ...o
});
const slsaSpek = (o: Partial<SpekSlsaProvenance> = {}): SpekSlsaProvenance => ({
  jenis: "slsa-provenance",
  provenance: { url: URL("multiple.intoto.jsonl"), sha256: H("prov") },
  sourceUri: "github.com/o/r",
  sourceTag: "v1.0.0",
  builderId:
    "https://github.com/slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml@refs/tags/v2.1.0",
  ...o
});

/** Pengunduh palsu: isi menurut nama berkas di URL. */
const unduhDari =
  (isi: Record<string, string>) =>
  async (url: string): Promise<Uint8Array> => {
    const nama = url.split("/").pop() as string;
    if (!(nama in isi)) throw new Error(`tak ada ${nama}`);
    return enc(isi[nama] as string);
  };
const ISI = {
  "a.sig": "sig",
  "a.cert": "cert",
  "multiple.intoto.jsonl": "prov",
  "checksums.txt.sigstore.json": "bundle"
};

function perekam(
  hasil: Partial<HasilAnak> = { kode: 0, stdout: "Verified OK\n", stderr: "" }
): {
  jalankan: JalankanAnak;
  panggilan: Array<{ argv: string[]; env: Record<string, string> }>;
} {
  const panggilan: Array<{ argv: string[]; env: Record<string, string> }> = [];
  return {
    panggilan,
    jalankan: async (argv, env) => {
      panggilan.push({ argv, env });
      return { kode: 0, stdout: "", stderr: "", ...hasil };
    }
  };
}

describe("periksaSpek: identitas persis, penerbit GitHub, hash wajib", () => {
  test("spek sah lolos", () => {
    expect(periksaSpek(blob())).toEqual([]);
    expect(periksaSpek(bundleSpek())).toEqual([]);
    expect(periksaSpek(slsaSpek())).toEqual([]);
  });
  test("identitas berupa regex atau wildcard, atau bukan URI workflow dengan ref, ditolak", () => {
    for (const identitas of [
      "https://github.com/o/r/.*@refs/heads/main",
      "https://github.com/o/(a|b)/x.yml@refs/tags/v1",
      "keyless@x.id",
      "https://github.com/o/r/x.yml",
      ""
    ]) {
      expect(periksaSpek(blob({ identitas })).length).toBeGreaterThan(0);
    }
  });
  test("penerbit selain GitHub Actions ditolak", () => {
    expect(
      periksaSpek(blob({ penerbit: "https://accounts.google.com" })).length
    ).toBeGreaterThan(0);
  });
  test("url bukan rilis GitHub atau sha256 salah ditolak", () => {
    expect(
      periksaSpek(
        blob({ sig: { url: "https://contoh.test/a.sig", sha256: H("sig") } })
      ).length
    ).toBeGreaterThan(0);
    expect(
      periksaSpek(blob({ cert: { url: URL("a.cert"), sha256: "abc" } })).length
    ).toBeGreaterThan(0);
  });
  test("SLSA: tag dan builder harus persis", () => {
    expect(periksaSpek(slsaSpek({ sourceTag: "main" })).length).toBeGreaterThan(
      0
    );
    expect(
      periksaSpek(
        slsaSpek({
          builderId:
            "https://github.com/x/y/.github/workflows/z.yml@refs/heads/main"
        })
      ).length
    ).toBeGreaterThan(0);
    expect(
      periksaSpek(slsaSpek({ sourceUri: "https://github.com/o/r" })).length
    ).toBeGreaterThan(0);
  });
  test("jenis tidak dikenal atau kosong ditolak", () => {
    expect(periksaSpek(undefined).length).toBeGreaterThan(0);
    expect(periksaSpek({ jenis: "gpg" } as never).length).toBeGreaterThan(0);
  });
});

describe("lingkungan verifikasi", () => {
  test("COSIGN_*, SIGSTORE_*, dan HOME mesin tidak diteruskan; cache TUF diarahkan ke direktori sementara", () => {
    const env = lingkunganVerifikasi(
      {
        PATH: "/bin",
        HOME: "/home/x",
        COSIGN_REPOSITORY: "evil",
        SIGSTORE_REKOR_URL: "evil",
        TUF_ROOT: "/x",
        HTTPS_PROXY: "p"
      },
      "/tmp/h"
    );
    expect(env).toEqual({
      PATH: "/bin",
      HTTPS_PROXY: "p",
      HOME: "/tmp/h",
      TUF_ROOT: "/tmp/h/tuf"
    });
  });
});

describe("cosign-blob-cert (OpenGrep): argumen dan gagal tertutup", () => {
  test("memakai --certificate/--signature, identitas persis, penerbit, dan TIDAK mematikan tlog", async () => {
    const f = perekam();
    const art = join(tmp(), "alat");
    writeFileSync(art, "x");
    const h = await verifikasiArtefak(blob(), {
      berkasArtefak: art,
      namaAset: "alat",
      cosign,
      unduh: unduhDari(ISI),
      jalankan: f.jalankan
    });
    expect(h.mode).toBe("online-rekor-tuf");
    const { argv } = f.panggilan[0]!;
    expect(argv.slice(0, 2)).toEqual(["/x/cosign", "verify-blob"]);
    expect(argv).toContain("--certificate-identity");
    expect(argv[argv.indexOf("--certificate-identity") + 1]).toBe(ID);
    expect(argv[argv.indexOf("--certificate-oidc-issuer") + 1]).toBe(PENERBIT);
    expect(argv.join(" ")).not.toMatch(/insecure|regexp|ignore-tlog/);
    expect(argv[argv.length - 1]).toBe(art);
  });
  test("cosign keluar bukan 0: Error", async () => {
    const f = perekam({
      kode: 1,
      stderr: "Error: none of the expected identities matched"
    });
    await expect(
      verifikasiArtefak(blob(), {
        berkasArtefak: "/x",
        namaAset: "alat",
        cosign,
        unduh: unduhDari(ISI),
        jalankan: f.jalankan
      })
    ).rejects.toThrow(/GAGAL.*none of the expected identities/);
  });
  test("kode 0 tetapi tanpa 'Verified OK': tetap ditolak", async () => {
    const f = perekam({ kode: 0, stdout: "", stderr: "" });
    await expect(
      verifikasiArtefak(blob(), {
        berkasArtefak: "/x",
        namaAset: "alat",
        cosign,
        unduh: unduhDari(ISI),
        jalankan: f.jalankan
      })
    ).rejects.toThrow(/GAGAL/);
  });
  test("sha256 .sig atau .cert yang diunduh tidak cocok pin: ditolak sebelum cosign dipanggil", async () => {
    const f = perekam();
    await expect(
      verifikasiArtefak(blob(), {
        berkasArtefak: "/x",
        namaAset: "alat",
        cosign,
        unduh: unduhDari({ ...ISI, "a.sig": "dipalsukan" }),
        jalankan: f.jalankan
      })
    ).rejects.toThrow(/sha256 tidak cocok pin/);
    expect(f.panggilan.length).toBe(0);
  });
  test("tanpa cosign terpin: gagal tertutup", async () => {
    await expect(
      verifikasiArtefak(blob(), {
        berkasArtefak: "/x",
        namaAset: "alat",
        unduh: unduhDari(ISI)
      })
    ).rejects.toThrow(/cosign terpin/);
  });
  test("direktori sementara dibersihkan", async () => {
    const sebelum = readdirSync(tmpdir()).filter((n) =>
      n.startsWith("ci-keamanan-verif-")
    );
    const f = perekam({ kode: 1 });
    await verifikasiArtefak(blob(), {
      berkasArtefak: "/x",
      namaAset: "alat",
      cosign,
      unduh: unduhDari(ISI),
      jalankan: f.jalankan
    }).catch(() => {});
    expect(
      readdirSync(tmpdir()).filter((n) => n.startsWith("ci-keamanan-verif-"))
    ).toEqual(sebelum);
  });
});

describe("cosign-bundle-checksums (Betterleaks): offline dan terikat checksums.txt", () => {
  function siapkan(isiSums: string) {
    const d = tmp();
    const akar = join(d, "root.json");
    writeFileSync(akar, '{"mediaType":"x"}');
    const art = join(d, "alat.tar.gz");
    writeFileSync(art, "isi-arsip");
    const sums = isiSums.replace("HASH", sha256Bytes(enc("isi-arsip")));
    return {
      akar,
      art,
      unduh: unduhDari({ ...ISI, "checksums.txt": sums }),
      sumsSha: H(sums)
    };
  }
  test("pakai --bundle dan --trusted-root; sha256 arsip dicocokkan dengan checksums.txt terverifikasi", async () => {
    const s = siapkan("HASH  alat.tar.gz\n" + "e".repeat(64) + "  lain.zip\n");
    const f = perekam();
    const h = await verifikasiArtefak(
      bundleSpek({
        checksums: { url: URL("checksums.txt"), sha256: s.sumsSha }
      }),
      {
        berkasArtefak: s.art,
        namaAset: "alat.tar.gz",
        cosign,
        trustedRoot: {
          path: s.akar,
          sha256: sha256Bytes(readFileSync(s.akar))
        },
        unduh: s.unduh,
        jalankan: f.jalankan
      }
    );
    expect(h.mode).toBe("offline-bundle-trusted-root");
    const a = f.panggilan[0]!.argv;
    expect(a).toContain("--bundle");
    expect(a[a.indexOf("--trusted-root") + 1]).toBe(s.akar);
    expect(a.join(" ")).not.toMatch(/insecure|ignore-tlog|--offline/);
  });
  test("checksums.txt terverifikasi tetapi hash arsip berbeda: ditolak", async () => {
    const s = siapkan("" + "9".repeat(64) + "  alat.tar.gz\n");
    const f = perekam();
    await expect(
      verifikasiArtefak(
        bundleSpek({
          checksums: { url: URL("checksums.txt"), sha256: s.sumsSha }
        }),
        {
          berkasArtefak: s.art,
          namaAset: "alat.tar.gz",
          cosign,
          trustedRoot: {
            path: s.akar,
            sha256: sha256Bytes(readFileSync(s.akar))
          },
          unduh: s.unduh,
          jalankan: f.jalankan
        }
      )
    ).rejects.toThrow(/tidak cocok checksums.txt terverifikasi/);
  });
  test("entri anggota tidak ada atau ganda: ditolak", async () => {
    for (const isi of [
      "HASH  lain.tar.gz\n",
      "HASH  alat.tar.gz\nHASH  alat.tar.gz\n"
    ]) {
      const s = siapkan(isi);
      await expect(
        verifikasiArtefak(
          bundleSpek({
            checksums: { url: URL("checksums.txt"), sha256: s.sumsSha }
          }),
          {
            berkasArtefak: s.art,
            namaAset: "alat.tar.gz",
            cosign,
            trustedRoot: {
              path: s.akar,
              sha256: sha256Bytes(readFileSync(s.akar))
            },
            unduh: s.unduh,
            jalankan: perekam().jalankan
          }
        )
      ).rejects.toThrow(/tepat satu entri/);
    }
  });
  test("trusted root yang hash-nya tidak cocok pin: ditolak sebelum cosign dipanggil", async () => {
    const s = siapkan("HASH  alat.tar.gz\n");
    const f = perekam();
    await expect(
      verifikasiArtefak(
        bundleSpek({
          checksums: { url: URL("checksums.txt"), sha256: s.sumsSha }
        }),
        {
          berkasArtefak: s.art,
          namaAset: "alat.tar.gz",
          cosign,
          trustedRoot: { path: s.akar, sha256: "0".repeat(64) },
          unduh: s.unduh,
          jalankan: f.jalankan
        }
      )
    ).rejects.toThrow(/trusted root sigstore tidak cocok pin/);
    expect(f.panggilan.length).toBe(0);
  });
  test("cosign menolak bundle: checksums.txt tidak dipercaya", async () => {
    const s = siapkan("HASH  alat.tar.gz\n");
    const f = perekam({
      kode: 1,
      stderr: "Error: failed to verify certificate identity"
    });
    await expect(
      verifikasiArtefak(
        bundleSpek({
          checksums: { url: URL("checksums.txt"), sha256: s.sumsSha }
        }),
        {
          berkasArtefak: s.art,
          namaAset: "alat.tar.gz",
          cosign,
          trustedRoot: {
            path: s.akar,
            sha256: sha256Bytes(readFileSync(s.akar))
          },
          unduh: s.unduh,
          jalankan: f.jalankan
        }
      )
    ).rejects.toThrow(/GAGAL/);
  });
});

describe("slsa-provenance (OSV-Scanner)", () => {
  test("argumen: source-uri, source-tag, builder-id persis", async () => {
    const f = perekam({
      kode: 0,
      stdout: "PASSED: SLSA verification passed\n"
    });
    const h = await verifikasiArtefak(slsaSpek(), {
      berkasArtefak: "/x/art",
      namaAset: "art",
      slsa,
      unduh: unduhDari(ISI),
      jalankan: f.jalankan
    });
    expect(h.mode).toBe("online-tuf-slsa");
    const a = f.panggilan[0]!.argv;
    expect(a.slice(0, 3)).toEqual([
      "/x/slsa-verifier",
      "verify-artifact",
      "/x/art"
    ]);
    expect(a[a.indexOf("--source-uri") + 1]).toBe("github.com/o/r");
    expect(a[a.indexOf("--source-tag") + 1]).toBe("v1.0.0");
    expect(a[a.indexOf("--builder-id") + 1]).toContain(
      "generator_generic_slsa3.yml@refs/tags/v2.1.0"
    );
  });
  test("FAILED atau kode bukan 0: Error", async () => {
    const f = perekam({
      kode: 1,
      stdout: "FAILED: SLSA verification failed: expected tag 'v0'"
    });
    await expect(
      verifikasiArtefak(slsaSpek(), {
        berkasArtefak: "/x",
        namaAset: "art",
        slsa,
        unduh: unduhDari(ISI),
        jalankan: f.jalankan
      })
    ).rejects.toThrow(/GAGAL/);
  });
  test("provenance dengan sha256 berbeda dari pin: ditolak", async () => {
    await expect(
      verifikasiArtefak(slsaSpek(), {
        berkasArtefak: "/x",
        namaAset: "art",
        slsa,
        unduh: unduhDari({ ...ISI, "multiple.intoto.jsonl": "lain" }),
        jalankan: perekam().jalankan
      })
    ).rejects.toThrow(/sha256 tidak cocok pin/);
  });
});

describe("pin nyata: spek verifikasi dan trusted root", () => {
  const pin = bacaPin();
  test("OSV-Scanner dan Betterleaks punya spek verifikasi sah; identitas sesuai laporan riset", () => {
    const osv = pin.alat["osv-scanner"]!.platform["linux-x64"]!
      .verifikasi as SpekSlsaProvenance;
    expect(osv.sourceUri).toBe("github.com/google/osv-scanner");
    expect(osv.sourceTag).toBe("v2.7.1");
    const bl = pin.alat.betterleaks!.platform["linux-x64"]!
      .verifikasi as SpekCosignBundleChecksums;
    expect(bl.identitas).toBe(
      "https://github.com/betterleaks/betterleaks/.github/workflows/release.yml@refs/tags/v1.10.1"
    );
    expect(
      periksaPin("osv-scanner", pin.alat["osv-scanner"]!.platform["linux-x64"])
    ).toEqual([]);
    expect(
      periksaPin("betterleaks", pin.alat.betterleaks!.platform["linux-x64"])
    ).toEqual([]);
  });
  test("Betterleaks adalah pilot dan tidak ikut `semua`", () => {
    expect(pin.alat.betterleaks!.pilot).toBe(true);
    expect(
      Object.entries(pin.alat)
        .filter(([, a]) => a.pilot)
        .map(([n]) => n)
    ).toEqual(["betterleaks"]);
  });
  test("berkas trusted root di samping pin cocok sha256 pin", () => {
    const t = trustedRootDariPin(pin)!;
    expect(sha256Bytes(readFileSync(t.path))).toBe(t.sha256);
  });
  test("pemverifikasi terpin dan tanpa spek verifikasi sendiri (hindari rekursi)", () => {
    for (const n of ["cosign", "slsa-verifier"])
      expect(pin.alat[n]!.platform["linux-x64"]!.verifikasi).toBeUndefined();
  });
  test("pin yang spek verifikasinya tidak sah ditolak periksaPin", () => {
    const p = pin.alat["osv-scanner"]!.platform["linux-x64"]!;
    expect(
      periksaPin("osv", {
        ...p,
        verifikasi: {
          ...(p.verifikasi as SpekSlsaProvenance),
          sourceTag: "main"
        }
      }).length
    ).toBeGreaterThan(0);
  });
});

describe("pasangAlat dengan verifikasi", () => {
  function pinUji(
    data: Uint8Array,
    spek: SpekSlsaProvenance,
    akar?: string
  ): { pin: BerkasPin; pinPath: string } {
    const d = tmp();
    const pinPath = join(d, "alat-l1.pin.json");
    const mk = (nama: string, bytes: Uint8Array) => ({
      versi: "v1.0.0",
      rilis: "2026-01-01",
      lisensi: "MIT",
      sumberRilis: "https://github.com/o/r/releases/tag/v1.0.0",
      platform: {
        "linux-x64": {
          asset: nama,
          url: URL(nama),
          sha256: sha256Bytes(bytes),
          ekstrak: null,
          sumberChecksum: "uji",
          status: "terverifikasi" as const,
          ...(nama === "osv-scanner" ? { verifikasi: spek } : {})
        }
      }
    });
    return {
      pinPath,
      pin: {
        diperiksa: "2026-12-01",
        basisDataOsv: { sumber: "x", integritas: "x", ekosistem: [] },
        alat: {
          "osv-scanner": mk("osv-scanner", data),
          "slsa-verifier": mk("slsa-verifier", enc("#!/bin/sh\n"))
        }
      }
    };
  }
  const data = enc("#!/bin/sh\necho osv\n");
  const unduh = async (url: string): Promise<Uint8Array> =>
    url.endsWith("/osv-scanner")
      ? data
      : url.endsWith("/slsa-verifier")
        ? enc("#!/bin/sh\n")
        : enc("prov");

  test("verifikasi lolos: biner masuk cache, catatan terikat sha256 biner, urutan: sha256 aset, verifikasi, cache", async () => {
    const cache = tmp();
    const { pin, pinPath } = pinUji(
      data,
      slsaSpek({
        provenance: { url: URL("multiple.intoto.jsonl"), sha256: H("prov") }
      })
    );
    const f = perekam({
      kode: 0,
      stdout: "PASSED: SLSA verification passed\n"
    });
    const r = await pasangAlat("osv-scanner", {
      pin,
      pinPath,
      cache,
      unduh,
      kunci: "linux-x64",
      jalankan: f.jalankan
    });
    expect(f.panggilan.length).toBe(1);
    expect(
      r.verifikasi && "mode" in r.verifikasi ? r.verifikasi.mode : ""
    ).toBe("online-tuf-slsa");
    const catatan = bacaCatatanVerifikasi(
      join(cache, "osv-scanner", "v1.0.0"),
      r.sha256
    );
    expect(catatan && "jenis" in catatan ? catatan.jenis : "").toBe(
      "slsa-provenance"
    );
    expect(
      bacaCatatanVerifikasi(
        join(cache, "osv-scanner", "v1.0.0"),
        "0".repeat(64)
      )
    ).toMatchObject({ tercatat: false });
    // cache hit: tidak memanggil verifikasi lagi, catatan tetap terbaca
    const r2 = await pasangAlat("osv-scanner", {
      pin,
      pinPath,
      cache,
      unduh,
      kunci: "linux-x64",
      jalankan: f.jalankan
    });
    expect(f.panggilan.length).toBe(1);
    expect(r2.verifikasi && "mode" in r2.verifikasi).toBe(true);
    // --paksa: verifikasi dijalankan lagi
    await pasangAlat("osv-scanner", {
      pin,
      pinPath,
      cache,
      unduh,
      kunci: "linux-x64",
      jalankan: f.jalankan,
      paksa: true
    });
    expect(f.panggilan.length).toBe(2);
  });

  test("verifikasi gagal: Error, biner TIDAK masuk cache, tanpa sisa sementara", async () => {
    const cache = tmp();
    const sebelum = readdirSync(tmpdir()).filter((n) =>
      n.startsWith("ci-keamanan-osv-scanner-")
    );
    const { pin, pinPath } = pinUji(
      data,
      slsaSpek({
        provenance: { url: URL("multiple.intoto.jsonl"), sha256: H("prov") }
      })
    );
    const f = perekam({ kode: 1, stdout: "FAILED: SLSA verification failed" });
    await expect(
      pasangAlat("osv-scanner", {
        pin,
        pinPath,
        cache,
        unduh,
        kunci: "linux-x64",
        jalankan: f.jalankan
      })
    ).rejects.toThrow(/GAGAL/);
    expect(
      existsSync(join(cache, "osv-scanner", "v1.0.0", "osv-scanner"))
    ).toBe(false);
    expect(
      readdirSync(tmpdir()).filter((n) =>
        n.startsWith("ci-keamanan-osv-scanner-")
      )
    ).toEqual(sebelum);
  });
});

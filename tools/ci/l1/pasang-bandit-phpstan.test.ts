import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bacaPin, PIN_BAWAAN, sha256Bytes } from "./pasang-alat-l1";
import {
  argvBandit,
  argvPhpstan,
  cariBandit,
  cariPhpstan,
  cariPython,
  digestPohon,
  KODE_JALAN_BANDIT,
  lingkunganPip,
  nilaiStatusGpg,
  PHPSTAN_LEVEL_BAWAAN,
  pasangBandit,
  periksaPinBandit,
  periksaPinPhpstan,
  type BanditSiap,
  type JalankanAnak,
  type PhpstanSiap
} from "./pasang-bandit-phpstan";

const sementara: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "bp-uji-"));
  sementara.push(d);
  return d;
}
afterEach(() => {
  while (sementara.length > 0)
    rmSync(sementara.pop() as string, { recursive: true, force: true });
});

const pin = bacaPin();
const FPR = "CA7C2C7A30C8E8E1274A847651C67305FFC2E5C0";

describe("pin Bandit dan PHPStan", () => {
  test("pin nyata lolos pemeriksaan dan berkas pendukungnya cocok sha256 pin", () => {
    const b = pin.paketPython!.bandit!;
    const p = pin.phar!.phpstan!;
    expect(periksaPinBandit(b)).toEqual([]);
    expect(periksaPinPhpstan(p)).toEqual([]);
    const dir = join(PIN_BAWAAN, "..");
    expect(sha256Bytes(readFileSync(join(dir, b.requirements.berkas)))).toBe(
      b.requirements.sha256
    );
    expect(sha256Bytes(readFileSync(join(dir, p.kunci.berkas)))).toBe(
      p.kunci.sha256
    );
    expect(p.kunci.sidikJari).toBe(FPR);
  });
  test("requirements Bandit: semua paket ber-hash dan dipin ke versi persis (tanpa rentang)", () => {
    const b = pin.paketPython!.bandit!;
    const isi = readFileSync(
      join(PIN_BAWAAN, "..", b.requirements.berkas),
      "utf8"
    );
    const baris = isi
      .split("\n")
      .filter((x) => x && !x.startsWith("#") && !x.startsWith(" "));
    expect(baris.length).toBe(b.paket.length);
    for (const x of baris)
      expect(x).toMatch(/^[A-Za-z0-9_.-]+==[0-9][^\s]* \\$/);
    expect(isi).not.toMatch(/>=|<=|~=|\blatest\b/);
    expect(isi.match(/--hash=sha256:[0-9a-f]{64}/g)!.length).toBeGreaterThan(
      b.paket.length
    );
  });
  test("versi PHPStan dan Bandit dipin persis; url phar memuat versi", () => {
    expect(pin.phar!.phpstan!.asset.url).toContain(
      `/${pin.phar!.phpstan!.versi}/`
    );
    expect(pin.paketPython!.bandit!.versi).toMatch(/^\d+\.\d+\.\d+$/);
  });
  test("pin rusak ditolak", () => {
    const b = pin.paketPython!.bandit!;
    expect(
      periksaPinBandit({ ...b, status: "belum-terverifikasi" }).length
    ).toBeGreaterThan(0);
    expect(
      periksaPinBandit({
        ...b,
        requirements: { berkas: "../x", sha256: "abc" }
      }).length
    ).toBeGreaterThan(0);
    expect(periksaPinBandit(undefined).length).toBeGreaterThan(0);
    const p = pin.phar!.phpstan!;
    expect(
      periksaPinPhpstan({ ...p, kunci: { ...p.kunci, sidikJari: "abc" } })
        .length
    ).toBeGreaterThan(0);
    expect(
      periksaPinPhpstan({
        ...p,
        asset: {
          url: "https://contoh.test/phpstan.phar",
          sha256: p.asset.sha256
        }
      }).length
    ).toBeGreaterThan(0);
    expect(periksaPinPhpstan(undefined).length).toBeGreaterThan(0);
  });
});

describe("nilaiStatusGpg: hanya VALIDSIG dengan sidik jari kunci utama persis", () => {
  const validsig = (utama = FPR): string =>
    `[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG 51C67305FFC2E5C0 PHPStan Bot\n[GNUPG:] VALIDSIG 143E36D5C2F10F65F29BD83374E8B72E3DD0895B 2026-11-15 1794772499 0 4 0 1 10 00 ${utama}\n`;
  test("lolos", () => expect(nilaiStatusGpg(validsig(), 0, FPR).ok).toBe(true));
  test("kunci utama berbeda ditolak walau subkunci valid", () =>
    expect(nilaiStatusGpg(validsig("A".repeat(40)), 0, FPR).ok).toBe(false));
  test("BADSIG, ERRSIG, EXPKEYSIG, REVKEYSIG, NO_PUBKEY ditolak", () => {
    for (const s of [
      "BADSIG",
      "ERRSIG",
      "EXPKEYSIG",
      "REVKEYSIG",
      "NO_PUBKEY",
      "EXPSIG"
    ]) {
      expect(
        nilaiStatusGpg(
          `[GNUPG:] ${s} 51C67305FFC2E5C0 x\n` + validsig(),
          0,
          FPR
        ).ok
      ).toBe(false);
    }
  });
  test("tanpa VALIDSIG, VALIDSIG ganda, atau kode gpg bukan 0 ditolak", () => {
    expect(nilaiStatusGpg("[GNUPG:] GOODSIG X\n", 0, FPR).ok).toBe(false);
    expect(nilaiStatusGpg(validsig() + validsig(), 0, FPR).ok).toBe(false);
    expect(nilaiStatusGpg(validsig(), 1, FPR).ok).toBe(false);
  });
});

describe("argv Bandit dan PHPStan", () => {
  const b: BanditSiap = {
    versi: "1.9.4",
    python: { exe: "/usr/bin/python3", versi: "3.12" },
    site: "/c/site",
    treeSha256: "t",
    requirementsSha256: "r"
  };
  test("Bandit: mode terisolasi -I, tanpa bytecode, site disisipkan, exit-zero, berkas eksplisit", () => {
    const a = argvBandit(b, ["a.py", "sub/b.py"]);
    expect(a.slice(0, 4)).toEqual(["/usr/bin/python3", "-I", "-B", "-c"]);
    expect(a[4]).toBe(KODE_JALAN_BANDIT);
    expect(a.slice(5)).toEqual([
      "/c/site",
      "-f",
      "json",
      "--exit-zero",
      "-q",
      "a.py",
      "sub/b.py"
    ]);
    expect(KODE_JALAN_BANDIT).toContain("sys.path.insert(0,sys.argv[1])");
  });
  const s: PhpstanSiap = {
    versi: "2.3.6",
    phar: "/c/phpstan.phar",
    sha256: "x",
    php: "/usr/bin/php",
    verifikasi: { sidikJari: FPR, mode: "m" }
  };
  test("PHPStan tanpa konfigurasi repo: level bawaan template dan daftar berkas", () => {
    const r = argvPhpstan(s, "/repo", ["a.php"], () => false);
    expect(r.konfigurasi).toBeNull();
    expect(r.level).toBe(PHPSTAN_LEVEL_BAWAAN);
    expect(r.argv.slice(0, 3)).toEqual([
      "/usr/bin/php",
      "/c/phpstan.phar",
      "analyse"
    ]);
    expect(r.argv).toContain("--error-format=json");
    expect(r.argv.slice(-3)).toEqual([
      "--level",
      String(PHPSTAN_LEVEL_BAWAAN),
      "a.php"
    ]);
  });
  test("PHPStan dengan phpstan.neon repo: -c konfigurasi, level dan paths dari konfigurasi", () => {
    const r = argvPhpstan(
      s,
      "/repo",
      ["a.php"],
      (p) => p === "phpstan.neon.dist"
    );
    expect(r.konfigurasi).toBe("phpstan.neon.dist");
    expect(r.level).toBeNull();
    expect(r.argv.slice(-2)).toEqual(["-c", "phpstan.neon.dist"]);
    expect(r.argv).not.toContain("a.php");
  });
});

describe("lingkungan pip dan Python", () => {
  test("PIP_* mesin tidak diteruskan; konfigurasi pip dimatikan", () => {
    const e = lingkunganPip(
      {
        PATH: "/bin",
        PIP_INDEX_URL: "https://evil",
        PIP_EXTRA_INDEX_URL: "x",
        HOME: "/h"
      },
      "/tmp/h"
    );
    expect(e.PIP_INDEX_URL).toBeUndefined();
    expect(e.PIP_EXTRA_INDEX_URL).toBeUndefined();
    expect(e.PIP_CONFIG_FILE).toBe("/dev/null");
    expect(e.HOME).toBe("/tmp/h");
  });
  const py =
    (versi: string): JalankanAnak =>
    async () => ({ kode: 0, stdout: `${versi}\n`, stderr: "" });
  test("Python terlalu lama atau tidak ada ditolak", async () => {
    await expect(
      cariPython("3.10", py("3.9"), "/usr/bin/python3")
    ).rejects.toThrow(/terlalu lama/);
    await expect(cariPython("3.10", py("3.12"), null)).rejects.toThrow(
      /tidak ada di PATH/
    );
    expect(
      (await cariPython("3.10", py("3.12"), "/usr/bin/python3")).versi
    ).toBe("3.12");
    expect(
      (await cariPython("3.10", py("3.10"), "/usr/bin/python3")).versi
    ).toBe("3.10");
  });
});

describe("pasangBandit: hash dan isolasi", () => {
  const python = { exe: "/usr/bin/python3", versi: "3.12" };
  /** pip palsu: membuat paket bandit di direktori --target. */
  const pipPalsu =
    (panggilan: string[][], gagal = false): JalankanAnak =>
    async (argv) => {
      panggilan.push(argv);
      if (gagal)
        return {
          kode: 1,
          stdout: "",
          stderr:
            "ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE."
        };
      const target = argv[argv.indexOf("--target") + 1] as string;
      mkdirSync(join(target, "bandit"), { recursive: true });
      writeFileSync(join(target, "bandit", "__init__.py"), "# palsu\n");
      return { kode: 0, stdout: "", stderr: "" };
    };
  test("argumen pip: --require-hashes, --no-deps, --only-binary=:all:, --target, requirements ber-hash; tanpa PIP_* mesin", async () => {
    const cache = tmp();
    const panggilan: string[][] = [];
    const r = await pasangBandit({
      pin,
      cache,
      python,
      jalankan: pipPalsu(panggilan),
      env: { PATH: "/bin", PIP_INDEX_URL: "https://evil" }
    });
    const a = panggilan[0]!;
    for (const f of [
      "--require-hashes",
      "--no-deps",
      "--only-binary=:all:",
      "--no-cache-dir",
      "--no-compile",
      "--target"
    ])
      expect(a).toContain(f);
    expect(a.slice(0, 5)).toEqual([
      "/usr/bin/python3",
      "-I",
      "-m",
      "pip",
      "install"
    ]);
    expect(a[a.indexOf("-r") + 1]).toBe(
      join(PIN_BAWAAN, "..", pin.paketPython!.bandit!.requirements.berkas)
    );
    expect(existsSync(join(r.site, "bandit", "__init__.py"))).toBe(true);
    expect(r.treeSha256).toBe(digestPohon(r.site));
  });
  test("pemasangan ulang dilewati bila digest pohon cocok; dipasang ulang bila pohon diubah", async () => {
    const cache = tmp();
    const panggilan: string[][] = [];
    const r = await pasangBandit({
      pin,
      cache,
      python,
      jalankan: pipPalsu(panggilan)
    });
    await pasangBandit({ pin, cache, python, jalankan: pipPalsu(panggilan) });
    expect(panggilan.length).toBe(1);
    expect((await cariBandit({ pin, cache, python })).treeSha256).toBe(
      r.treeSha256
    );
    writeFileSync(join(r.site, "bandit", "__init__.py"), "# disusupi\n");
    await expect(cariBandit({ pin, cache, python })).rejects.toThrow(
      /tidak cocok catatan/
    );
    await pasangBandit({ pin, cache, python, jalankan: pipPalsu(panggilan) });
    expect(panggilan.length).toBe(2);
  });
  test("pip menolak hash: Error, tidak ada site, tidak ada sisa staging", async () => {
    const cache = tmp();
    const panggilan: string[][] = [];
    await expect(
      pasangBandit({ pin, cache, python, jalankan: pipPalsu(panggilan, true) })
    ).rejects.toThrow(/pip install Bandit gagal.*HASHES/);
    const dir = join(
      cache,
      "bandit",
      `${pin.paketPython!.bandit!.versi}-py3.12`
    );
    expect(existsSync(join(dir, "site"))).toBe(false);
    expect(existsSync(join(dir, "site.part"))).toBe(false);
  });
  test("requirements yang hash berkasnya tidak cocok pin: ditolak sebelum pip dipanggil", async () => {
    const d = tmp();
    const kopi = JSON.parse(readFileSync(PIN_BAWAAN, "utf8"));
    writeFileSync(join(d, "alat-l1.pin.json"), JSON.stringify(kopi));
    writeFileSync(
      join(d, kopi.paketPython.bandit.requirements.berkas),
      "bandit==1.9.4 \\\n    --hash=sha256:" + "0".repeat(64) + "\n"
    );
    const panggilan: string[][] = [];
    await expect(
      pasangBandit({
        pin: kopi,
        pinPath: join(d, "alat-l1.pin.json"),
        cache: tmp(),
        python,
        jalankan: pipPalsu(panggilan)
      })
    ).rejects.toThrow(/requirements Bandit tidak cocok pin/);
    expect(panggilan.length).toBe(0);
  });
  test("cariBandit tanpa pemasangan: galat dengan petunjuk, tidak mengunduh", async () => {
    await expect(cariBandit({ pin, cache: tmp(), python })).rejects.toThrow(
      /belum terpasang.*pasang-bandit-phpstan\.ts pasang bandit/
    );
  });
});

describe("cariPhpstan", () => {
  test("belum terpasang atau hash cache rusak: galat; tanpa php: pesan jelas", async () => {
    const cache = tmp();
    await expect(cariPhpstan({ pin, cache })).rejects.toThrow(
      /belum terpasang/
    );
    const dir = join(cache, "phpstan", pin.phar!.phpstan!.versi);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "phpstan.phar"), "bukan phar");
    await expect(cariPhpstan({ pin, cache })).rejects.toThrow(
      /tidak cocok pin/
    );
  });
  test("phar sah di cache tetapi php tidak ada di PATH: gagal tertutup dengan pesan jelas", async () => {
    const cache = tmp();
    const dir = join(cache, "phpstan", "9.9.9");
    mkdirSync(dir, { recursive: true });
    const isi = new TextEncoder().encode("phar-palsu");
    writeFileSync(join(dir, "phpstan.phar"), isi);
    const p = JSON.parse(JSON.stringify(pin));
    p.phar.phpstan.versi = "9.9.9";
    p.phar.phpstan.asset.sha256 = sha256Bytes(isi);
    const lama = process.env.PATH;
    process.env.PATH = "/tidak-ada";
    try {
      await expect(cariPhpstan({ pin: p, cache })).rejects.toThrow(
        /php tidak ada di PATH/
      );
    } finally {
      process.env.PATH = lama;
    }
  });
});

describe("digestPohon", () => {
  test("stabil untuk isi sama, berubah bila satu byte atau satu nama berkas berubah", () => {
    const a = tmp();
    const b = tmp();
    for (const d of [a, b]) {
      mkdirSync(join(d, "x"), { recursive: true });
      writeFileSync(join(d, "x", "f"), "1");
      writeFileSync(join(d, "g"), "2");
    }
    expect(digestPohon(a)).toBe(digestPohon(b));
    writeFileSync(join(b, "g"), "3");
    expect(digestPohon(a)).not.toBe(digestPohon(b));
    writeFileSync(join(b, "g"), "2");
    writeFileSync(join(b, "tambahan"), "");
    expect(readdirSync(b).length).toBe(3);
    expect(digestPohon(a)).not.toBe(digestPohon(b));
  });
});

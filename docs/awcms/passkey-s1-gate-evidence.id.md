🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](passkey-s1-gate-evidence.md)

<!-- i18n-source-hash: sha256:dff8c8e4b9b17fefbc865da8b9224408f11a8b4069a9746926893408640165b9 -->

# Bukti gerbang S1 passkey (G1 sampai G7) — 2 Desember 2026

Bukti, di dalam repositori, bahwa verifier WebAuthn murni dari irisan S1
[ADR-0168](../adr/0168-passkeys-webauthn-are-a-principal-owned-phishing-resistant-factor-that-yields-aal2-with-self-implemented-attestation-none-verification.id.md)
(PR #1456) telah memenuhi gerbang amandemen A10. Isu #1405 (`Refs`, bukan
`Closes`) tetap **terbuka** karena **G3 belum terpenuhi**. Keputusan pemilik 2
Desember 2026, tercatat di #1405 dan #1406: susun bukti yang dapat diverifikasi
di repo; G3 adalah aktivitas pemilik di luar repositori ini.

S3 (apa pun yang membuka verifier lewat HTTP) tetap **diblokir** sampai G3
dilaporkan tertutup dan prasyarat S3 di bawah dibawa ke isunya (#1608).

## Tabel gerbang

| Gerbang | Persyaratan (A10)                                                                                                                                     | Status (2 Des 2026)                        | Bukti                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1      | Tanpa matematika kurva/bigint buatan sendiri; algoritma terbukti                                                                                      | LULUS                                      | Tidak ada aritmetika di `webauthn-cose.ts`: kunci lewat `createPublicKey` (`:115`, `:125`, `:138`), tanda tangan lewat `verify` (`verifyCoseSignature`, `:150`); probe round-trip per algoritma (`supportedCoseAlgorithms`, `:201-224`), `-8` diiklankan hanya bila probe lolos. Blok G1 di `tests/webauthn-vectors.test.ts`. Bun 1.4.5 = `ci.yml` = `Dockerfile.production` (pembandingan dengan image produksi menjadi tes sejak PR ini). |
| G2      | Vektor spesifikasi dan Wycheproof lulus 100%                                                                                                          | LULUS                                      | `tests/webauthn-vectors.test.ts` dengan `tests/fixtures/webauthn/` (W3C WebAuthn L3 §16, Wycheproof ECDSA P-256 / Ed25519 / RSA-2048). Tiga berkas tes asli: 139 pass, 0 fail, 25.144 `expect()` (audit 2 Des); dengan tambahan PR ini, empat berkas: 166 pass, 0 fail, 25.219 `expect()` (dijalankan di Bun 1.4.5, 2 Des). Jumlah vektor per suite (Wycheproof 484/210/259, 15 vektor W3C) sesuai laporan #1456 dan audit.                 |
| G3      | Uji diferensial terhadap `@simplewebauthn/server`, di luar repo, authenticator virtual CDP plus perangkat nyata, nol ketidaksepakatan tak terjelaskan | **BELUM — aktivitas pemilik**              | Hanya diferensial parsial: 73 kasus, 21 perbedaan, semuanya dijelaskan. Matriks authenticator virtual CDP dan perangkat nyata belum dijalankan. Lihat "Menutup G3" di bawah.                                                                                                                                                                                                                                                                |
| G4      | Setiap pemeriksaan punya tes yang gagal bila dihapus                                                                                                  | LULUS DENGAN TINDAK LANJUT (lihat catatan) | Matriks merah di `tests/webauthn-verifier.test.ts` (butir `[A6.n]`). Audit memutasi pemeriksaan dan menemukan empat yang selamat; PR ini menambah `tests/webauthn-gate-hardening.test.ts` yang mematikan keempatnya (tabel di bawah). Tidak ada klaim "semua pemeriksaan terbukti mutasi": mutasi yang diverifikasi adalah yang tercantum di sini dan di badan #1456.                                                                       |
| G5      | Tes fuzz dan properti, tanpa crash/accept, paling banyak 1 ms per input                                                                               | LULUS DENGAN TINDAK LANJUT (lihat catatan) | Fuzz di `tests/webauthn-cbor.test.ts` dan `tests/webauthn-verifier.test.ts` (rata-rata per input, `timeEach`). Audit menemukan rata-rata menyembunyikan pencilan (MEDIUM-1); PR ini menambah maksimum dan p99 per input atas korpus kasus terburuk (tabel di bawah).                                                                                                                                                                        |
| G6      | Paling banyak sekitar 600 baris, nol dependensi                                                                                                       | LULUS                                      | `webauthn-cbor.ts` 156 baris fisik / 101 non-kosong non-komentar, `webauthn-cose.ts` 239 / 163, `webauthn-verifier.ts` 442 / 344: 837 fisik, 608 non-kosong non-komentar. Impor hanya `node:crypto` dan ketiga berkas itu sendiri.                                                                                                                                                                                                          |
| G7      | Tinjauan keamanan sebelum S3                                                                                                                          | LULUS DENGAN TINDAK LANJUT                 | Audit independen read-only, 2 Des 2026: **PASS-WITH-FOLLOWUPS**, tanpa CRITICAL atau HIGH. MEDIUM-1, MEDIUM-2, LOW-1, LOW-2 ditangani PR ini; sisanya prasyarat S3 di bawah.                                                                                                                                                                                                                                                                |

Kosakata status: LULUS; LULUS DENGAN TINDAK LANJUT (gerbang terpenuhi, tindak
lanjut didaftar dan ada pemiliknya); BELUM — aktivitas pemilik.

## Yang ditambahkan PR ini (hanya tes, tanpa kode produksi)

`tests/webauthn-gate-hardening.test.ts` (26 tes) ditambah satu tes di
`tests/webauthn-vectors.test.ts`.

### Pewaktuan per input G5 (MEDIUM-1)

Korpus kasus terburuk, `supportedCoseAlgorithms()` dihangatkan lebih dulu. N =
200 panggilan (kripto) atau 500 (parsing) input, 20 panggilan pemanasan tak terukur; waktu sebuah input adalah MINIMUM dari 3 pengulangan input itu (input yang benar-benar lambat lambat di ketiganya, jeda GC atau penjadwal hanya mengenai satu), dan maks serta p99 dihitung atas nilai per-input itu.
Terburuk dari tiga jalan berturut-turut (min-dari-3 per input) di mesin pengembangan berbeban, Bun 1.4.5:

| Input                                                                                                      | Maks     | p99      | Batas yang di-assert        |
| ---------------------------------------------------------------------------------------------------------- | -------- | -------- | --------------------------- |
| Assertion ES256 valid                                                                                      | 0,107 ms | 0,085 ms | maks <= 25 ms               |
| Assertion Ed25519 valid                                                                                    | 0,138 ms | 0,123 ms | maks <= 25 ms               |
| Assertion RSA-2048 valid                                                                                   | 0,051 ms | 0,036 ms | maks <= 25 ms               |
| Assertion RSA-4096 valid (diterima: n sampai 4096 bit)                                                     | 0,159 ms | 0,151 ms | maks <= 25 ms               |
| RSA-4096 tanda tangan salah                                                                                | 0,141 ms | 0,095 ms | maks <= 25 ms               |
| clientDataJSON 16 KiB, JSON bersarang 7.457 tingkat, challenge 1.024 byte, jalur penuh sampai tanda tangan | 0,592 ms | 0,464 ms | maks <= 25 ms               |
| JSON 16 KiB tak seimbang (ditolak)                                                                         | 0,924 ms | 0,852 ms | p99 <= 10 ms, maks <= 25 ms |
| Array CBOR 16.381 item (diterima)                                                                          | 0,224 ms | 0,211 ms | p99 <= 2 ms, maks <= 5 ms   |
| Map CBOR berisi array 16.378 item (diterima)                                                               | 0,216 ms | 0,206 ms | p99 <= 2 ms, maks <= 5 ms   |
| Map CBOR mengumumkan 2^53 - 1 entri (ditolak)                                                              | 0,002 ms | 0,002 ms | p99 <= 1 ms, maks <= 5 ms   |
| attestationObject 16 KiB                                                                                   | 0,056 ms | 0,039 ms | p99 <= 2 ms, maks <= 5 ms   |

Alasan batas ini. Kripto: input sah paling lambat terukur ~0,5 ms; 25 ms sekitar
lima puluh kali lipatnya, cukup untuk runner CI bersama, dan tetap jauh di bawah
biaya regresi nyata (pembangkitan kunci atau kerja super-linear di jalur permintaan
memakan puluhan sampai ribuan ms). Parsing: 1 ms dari ADR dipegang sebagai p99
parser CBOR; maksimum satu panggilan diberi 5 ms karena satu jeda garbage collection
di runner berbeban dapat melewati 1 ms tanpa regresi apa pun, sedangkan parser
super-linear menggeser setiap sampel dan memicu p99. `JSON.parse` atas nesting 16
KiB adalah kode runtime sendiri dan memakan ~3 ms pada pengukuran awal satu-panggilan (sekitar 1 ms dengan min-dari-3), sehingga punya batas sendiri
(p99 10 ms, maks 25 ms); ini temuan terhadap kata-kata ADR "1 ms per input" yang
datar: berlaku untuk parser CBOR dan jalur tanda tangan, tetapi tidak untuk
`JSON.parse` atas `clientDataJSON` bermusuhan berukuran maksimum. Ia tetap dibatasi
batas input 16 KiB. Cek mutasi: spin 40 ms yang ditambahkan ke
`verifyCoseSignature` memerahkan tiga tes ini (lalu dipulihkan).

### Mutasi G4 yang selamat (MEDIUM-2)

| Mutasi yang selamat dari audit                           | Tes yang kini merah                                                                                                                      | Diverifikasi                |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| hapus `e.length !== 3` (`webauthn-cose.ts:135`)          | Eksponen RSA: empat byte `01 00 01 xx` (xx = 00, 01, 7f, ff), dua byte `01 00`, kosong                                                   | merah, dipulihkan, hijau    |
| batas `data.challenge` 1024 (`webauthn-verifier.ts:191`) | 1.024 byte diterima, 1.025 ditolak `malformed`; batas dinaikkan ke 2048 dan diturunkan ke 1023, keduanya merah                           | merah x2, dipulihkan, hijau |
| `MAX_USER_HANDLE_BYTES` 64 (`:118`)                      | 64 diterima, 65 ditolak `malformed`; batas dinaikkan ke 128 dan diturunkan ke 63, keduanya merah                                         | merah x2, dipulihkan, hijau |
| `MAX_SIGNATURE_BYTES` 1024 (`:117`)                      | 1.024 sampai pemeriksaan tanda tangan (`signature`), 1.025 ditolak `malformed`; dinaikkan ke 2048 dan diturunkan ke 1023, keduanya merah | merah x2, dipulihkan, hijau |

Keempat batas terjangkau dari titik masuk publik, sehingga diuji lewat
`verifyAssertion` (dan `decodeBase64UrlStrict` langsung), bukan sekadar
defence-in-depth. Mutasi tambahan: pin Bun image produksi (`Dockerfile.production`
`FROM oven/bun:1.4.5` diubah ke 1.4.4) memerahkan tes G1 baru. Total mutasi yang
diverifikasi untuk PR ini: 7 (G4), 1 (G5), 1 (pin G1), seluruhnya 9, masing-masing
merah lalu dipulihkan lalu hijau. Tidak ada klaim tentang mutasi pemeriksaan lain
selain yang didokumentasikan #1456.

### LOW-1 koordinat di luar medan

`x` atau `y` P-256 sama dengan p, p + 1, 2^256 - 1, kedua koordinat sama dengan p
atau 2^256 - 1, titik (0, 0), x = 0 dengan y valid, dan x valid dengan y = 0,
masing-masing ditolak `parseCoseKey` dan `verifyRegistration` (`algorithm`); kunci
yang tak diubah tetap diterima, sehingga tak satu pun ditolak karena alasan lain.
Runtime sudah menolak semua kasus: **tidak ditemukan cacat di kode produksi.**
Runtime-lah pemeriksanya di sini (G1 melarang matematika kurva sendiri), karena itu
ini pin, bukan mutasi: ia gagal bila peningkatan runtime kelak mulai menerimanya.

### LOW-2 pin Bun

`tests/webauthn-vectors.test.ts` kini juga membandingkan `Bun.version` dengan
setiap `FROM oven/bun:<tag>` di `Dockerfile.production`.

**Sudah diputuskan (butir 8 #1608): job lantai menjalankannya.** Job lantai
`bun-version: "1.3.0"` di `.github/workflows/ci.yml` sekarang punya langkah
"Passkey and WebAuthn tests on minimum Bun" yang menjalankan kelima berkas tes
webauthn, sehingga verifier memang diuji pada lantai Bun yang kita nyatakan.
Lantainya **tidak** dinaikkan: modul inilah satu-satunya yang kebenarannya
bergantung pada apa yang benar-benar didukung kripto runtime, jadi lantai yang
tidak bisa memverifikasi passkey adalah lantai yang sebenarnya tidak kita
dukung — dan itu layak dibuktikan di setiap PR, bukan diklaim.

Tepat dua tes tidak mungkin berlaku di sana, karena keduanya menyatakan Bun
ADALAH versi yang dipatok: "Bun version matches the CI pin" dan "Bun version
matches the production image (Dockerfile.production)". Job lantai menyetel
`AWCMS_BUN_FLOOR=1` dan kedua tes itu dilewati (`test.skipIf`); sisanya
berjalan apa adanya, termasuk ketersediaan algoritma. Terukur di Bun 1.3.0
sendiri: 201 lulus, 2 dilewati, 0 gagal pada kelima berkas; di Bun yang
dipatok: 203 lulus, 0 dilewati. Semuanya tes unit murni, jadi job lantai tetap
tidak memerlukan basis data maupun jaringan.

**Job lantai membuktikan gunanya pada jalan pertama.** `webauthn-gate-hardening`
menaruh batas 120 detik untuk pembangkitan kunci RSA-4096 sebagai
`beforeAll(fn, 120_000)`, dan Bun baru menerima timeout pada lifecycle hook
sejak 1.4. Di lantai, argumen kedua itu adalah error yang menggugurkan SELURUH
berkas: 6 tes tidak pernah terdaftar dan leg melaporkan `1 error`. Timeout pada
`test()` diterima kedua runtime, jadi kuncinya sekarang dibangun saat pertama
dipakai dan batas itu pindah ke dua tes yang menanggungnya. Tidak ada yang
salah pada verifier — berkas tesnya saja yang tidak bisa jalan di lantai yang
repo ini janjikan, dan itu persis celah yang ditutup job ini. Membacanya saja
tidak akan menemukannya.

Kelima nama berkas ada di skrip `test:webauthn`, bukan di ci.yml:
`tests/db-gated-suite-ci-parity.test.ts` mewajibkan setiap berkas tes root yang
disebut di workflow ber-DB-gate, sedangkan kelima berkas ini justru
sebaliknya. Skripnya memakai glob `tests/webauthn-*.test.ts`, jadi berkas tes
webauthn baru otomatis ikut di job lantai.

## Prasyarat S3 dari audit

Kode produksi sengaja tidak diubah di S1. Setiap butir adalah persyaratan bagi S3
(atau konfigurasinya), didaftar di #1608:

1. **Hangatkan probe algoritma saat start-up** (`webauthn-cose.ts:201-224`).
   `supportedCoseAlgorithms()` memanggil `generateKeyPairSync` secara sinkron pada
   panggilan pertama (~40-70 ms terukur, keygen RSA-2048 dominan), memblokir event
   loop. Panggil saat boot, sebelum melayani; jangan pernah malas di dalam permintaan.
2. **LOW-3, `userHandle: ""`** (`webauthn-verifier.ts:384-390`): string kosong
   bukan `undefined`/`null`, sehingga didekode dan ditolak sebagai `malformed`. S3
   harus memetakan "tanpa user handle" ke field yang absen (atau `null`) sebelum
   memanggil, dan tidak menganggap penolakan itu kesalahan authenticator.
3. **LOW-4, bit cadangan dan `run()`** (`:130-138`): bit flag cadangan (RFU)
   diabaikan, dan `run()` melaporkan setiap pengecualian tak terduga (termasuk bug
   pemrogram) sebagai `malformed`. S3 harus mencatat kelas alasan dengan penghitung
   yang dipantau agar lonjakan `malformed` diselidiki, bukan dibaca sebagai input
   bermusuhan.
4. **INFO, input yang harus dari server**: `allowCredentialIds` dan kredensial
   tersimpan (`credentialId`, `publicKeyCose`, `alg`, `signCount`,
   `backupEligible`, `rpId`) harus dibaca server dari basis data, tidak pernah
   disalin dari permintaan (`verifyAssertion`, `:354-358`).
5. **INFO, `config:validate`**: `rpId` harus berupa sufiks teregistrasi dari setiap
   origin yang dikonfigurasi; tambahkan cek itu ke `config:validate` di S3.
6. **INFO, `attestation: none`**: dengan `fmt` diabaikan dan `attStmt` tak
   diverifikasi (A6), flag tidak tercakup tanda tangan apa pun saat registrasi.
   Kebijakannya (tanpa kepercayaan attestation, tanpa daftar izin authenticator)
   harus dinyatakan di teks produk S3 dan event audit.
7. **INFO, kunci Ed25519 orde-campuran**: kunci berupa jumlah titik orde-prima dan
   titik orde-kecil diterima runtime (hanya orde-kecil murni dan pengkodean
   non-kanonik yang ditolak, `webauthn-cose.ts:72-95`). Tanda tangan di bawahnya
   tetap hanya terverifikasi bagi pemegang skalar privat, tetapi perilaku kofaktor
   harus didokumentasikan di model ancaman S3.

## Status prasyarat S3 setelah #1608

Butir 1 sampai 7 di atas diselesaikan PR #1949 untuk Issue #1608 (`Refs`: isi issue masih punya butir terbuka lain); butir 8 adalah keputusan pemilik yang dicatat di bawah. Daftar di atas dipertahankan sebagai teks audit asli.

| Butir                             | Status            | Lokasi                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Hangatkan probe saat start-up  | SELESAI           | `warmPasskeyCapabilities()` (`src/modules/identity-access/application/passkey-warmup.ts`), dipanggil di lingkup modul pada composition root web `src/middleware.ts`; no-op kecuali `AUTH_PASSKEY_ENABLED=true`. Astro memuat modul middleware sekali per proses, secara malas, sehingga probe berjalan sebelum handler permintaan pertama dan tidak pernah di dalam upacara passkey; ia tidak dijalankan saat boot proses sebelum listen (bundel aplikasi adalah instans modul terpisah dari `standalone-entry`, jadi pemanasan dari sana tidak menjangkaunya). Proses job tidak memverifikasi passkey dan tidak memanaskan. `tests/webauthn-s3-prerequisites.test.ts` menghitung pembangkitan kunci di proses baru: 3 saat pemanasan, 0 saat verifikasi pertama (kontrol tanpa pemanasan: 3 saat verifikasi), dan memuat `src/middleware.ts` yang asli di subproses (dengan `astro:middleware` di-stub): 3 pasang kunci bila flag menyala, 0 bila mati. Runtime yang probe-nya tidak memuat ES256 (-7) mencatat satu error `passkey.warmup.es256_unavailable` saat start-up.                                                                                                                                                                                                                                           |
| 2. LOW-3 `userHandle: ""`         | SELESAI           | `verifyAssertion`: absen, `null`, dan `""` semuanya berarti "tanpa user handle". Nilai tak-kosong tetap base64url ketat dan harus sama dengan handle principal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 3. LOW-4 bit cadangan dan `run()` | SELESAI           | Bit cadangan diabaikan (WebAuthn L3 6.1: authenticator mengaturnya ke nol; 7.1 dan 7.2 tidak memberi RP langkah yang menolaknya), dikunci tes. `run()` kini memisahkan kesalahan input dari pengecualian tak terduga: kesalahan `JSON.parse` dan UTF-8 ditolak sebagai `malformed` di tempat terjadinya, dan sisanya adalah kelas alasan baru `internal`, dicatat sekali sebagai `webauthn.verifier.internal_error` (tersanitasi) dan dihitung. Argumen `expected` yang salah konfigurasi (digest bukan 32 byte, origin kosong atau bukan string, `userHandle` yang diharapkan di luar 1 sampai 64 byte, RP ID yang bukan host huruf kecil persis) juga `internal`: itu cacat pemanggil. Begitu pula segala yang salah pada kredensial TERSIMPAN di jalur assertion (kunci yang tidak ter-parse, algoritma yang tidak cocok dengan kunci atau yang tidak dapat diverifikasi runtime): itu data kita, bukan data klien, dan `parseCoseKey` kini membiarkan pengecualian runtime tak terduga merambat alih-alih mengubah setiap error menjadi penolakan kunci (hanya `ERR_CRYPTO_INVALID_JWK` dan `ERR_OSSL_*`, runtime menolak materi kunci, yang tetap `CoseError`). Registrasi (input klien) mempertahankan kelasnya. Setiap hasil menaikkan `webauthn_verification_total{operation,outcome}` (paling banyak 26 seri). |
| 4. Input dari server              | TERDOKUMENTASI    | Model ancaman, "Kewajiban kontrak verifier untuk S3" (`20_threat_model_security_architecture.id.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 5. `config:validate`              | SELESAI           | `passkeyRpConfigProblems` (`src/modules/identity-access/domain/passkey-rp-config.ts`) terhubung ke `validateEnv` lewat `passkeyRpConfigProblemsFromEnv`, aktif saat `AUTH_PASSKEY_ENABLED=true`. `resolvePasskeyRpConfig(env)` di berkas yang sama menurunkan konfigurasi (S3 memanggil fungsi yang sama saat runtime): RP ID SELALU host `APP_URL` persis (ADR-0168 Q2; tidak ada override `AUTH_PASSKEY_RP_ID` dan yang terisi dilaporkan, tidak pernah diabaikan) dan origin-nya adalah origin `APP_URL` ditambah `AUTH_PASSKEY_EXTRA_ORIGINS`, yang masing-masing harus host itu atau subdomain batas-titik, bentuk kanonik persis, https kecuali localhost di luar produksi. Variabel baru `AUTH_PASSKEY_ENABLED` dan `AUTH_PASSKEY_EXTRA_ORIGINS`; S3 memakai nama ini atau mengganti namanya dalam perubahan yang sama. Batas: uji public-suffix adalah daftar bawaan pendek sebagai pertahanan berlapis, BUKAN Public Suffix List penuh (tidak di-vendor); aturan host persis ADR-0168 Q2 adalah pertahanan sebenarnya.                                                                                                                                                                                                                                                                                         |
| 6. Kebijakan `attestation: none`  | TERDOKUMENTASI    | Bagian model ancaman yang sama; S3 memiliki teks produk dan field event audit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 7. Kunci Ed25519 orde-campuran    | TERDOKUMENTASI    | Bagian model ancaman yang sama.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 8. Job lantai Bun                 | KEPUTUSAN PEMILIK | `.github/workflows/ci.yml` tidak diubah di sini; opsi ada di deskripsi PR dan laporan #1608.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Menutup G3 (aktivitas pemilik)

Pemilik: pemilik repositori (AhliWeb). Agen tidak dapat menutupnya: perlu
authenticator nyata dan browser. Untuk menutup G3, laporkan di #1405:

1. Di mana harness diferensial berada (repositori **selain** ini) dan SHA
   commit-nya, beserta versi `@simplewebauthn/server`, Chrome, dan Bun.
2. Matriks authenticator virtual CDP yang benar-benar dijalankan: transport
   (internal/usb), resident key ya/tidak, verifikasi pengguna ya/tidak, dan
   masing-masing ES256 (-7), EdDSA (-8), RS256 (-257) bila browser atau perangkat
   mendukung; registrasi dan assertion untuk tiap sel.
3. Perangkat nyata yang dipakai (authenticator platform di masing-masing Android,
   iOS, macOS, Windows; minimal satu security key roaming; minimal satu penyedia
   passkey tersinkron) dengan versi OS dan browser, serta hasil registrasi dan
   assertion per perangkat.
4. Untuk setiap kasus, vonis verifier ini dan `@simplewebauthn/server`, dan daftar
   setiap ketidaksepakatan beserta penjelasannya (21 perbedaan terjelaskan dari
   uji parsial 73 kasus hanya berlaku bila dijalankan ulang). Kriterianya nol
   ketidaksepakatan tak terjelaskan.
5. Pernyataan bahwa gerbang repositori sendiri hijau pada SHA yang sama.

Sebelum laporan itu ada, G3 tetap BELUM dan #1405 tetap terbuka.

## Verifikasi untuk dokumen ini (2 Desember 2026)

- `bun test tests/webauthn-gate-hardening.test.ts tests/webauthn-vectors.test.ts tests/webauthn-cbor.test.ts tests/webauthn-verifier.test.ts` lewat `ci-lokal`: 166 pass, 0 fail, 25.219 `expect()` (Bun 1.4.5).
- Uji mutasi seperti pada tabel di atas, masing-masing terhadap berkas tes baru atau tes vektor.
- Gerbang yang butuh pipeline penuh (`bun run check`, integrasi CI) diserahkan ke CI.

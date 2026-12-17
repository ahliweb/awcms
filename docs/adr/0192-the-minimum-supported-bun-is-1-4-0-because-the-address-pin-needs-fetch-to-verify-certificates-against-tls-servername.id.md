🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0192-the-minimum-supported-bun-is-1-4-0-because-the-address-pin-needs-fetch-to-verify-certificates-against-tls-servername.md)

<!-- i18n-source-hash: sha256:194b92d3d33f8fd7675068d566fd56af7bc2cbf0a8446647d73cd784f80fa94d -->

# ADR-0192 — Bun minimum yang didukung adalah 1.4.0, karena pin alamat membutuhkan `fetch` yang memverifikasi sertifikat terhadap `tls.serverName`

- **Status:** Diterima
- **Tanggal:** 2026-12-15
- **Pengambil keputusan:** ahliweb (pemilik). Diputuskan 2026-12-15 saat review PR #2105; tercatat di Issue #2048 dan PR #2105.
- **Terkait:** Issue [#2048](https://github.com/ahliweb/awcms/issues/2048) (patok alamat tervalidasi secara bawaan), PR [#2029](https://github.com/ahliweb/awcms/pull/2029) (pin opt-in), PR [#2105](https://github.com/ahliweb/awcms/pull/2105), [ADR-0002](0002-bun-only-runtime.id.md) (runtime Bun-only), [ADR-0028](0028-oidc-sso-tenant-aware-account-linking-break-glass.id.md) (SSRF guard dan sisanya), [ADR-0032](0032-family-compatibility-manifest-and-ci-conformance.id.md) (lantai `engines.bun` dan sel CI minimum-supported, yang nilainya diubah ADR ini).

## Konteks

`ssrfSafeFetch` (`src/lib/auth/ssrf-guard.ts`) memvalidasi setiap alamat hasil resolusi sebuah nama host, lalu, sejak Issue #2048, terhubung ke alamat tervalidasi itu secara bawaan. Caranya: IP ditaruh di URL, authority asli tetap di header `Host`, dan `tls: { serverName: <nama asli> }` diberikan ke `fetch`. Pin hanya sah bila `fetch` lalu memverifikasi sertifikat server terhadap `serverName`. Bila runtime mengabaikan `serverName`, ia memverifikasi sertifikat terhadap IP yang dihubungi, dan setiap panggilan HTTPS terpatok ke sertifikat yang diterbitkan untuk sebuah nama gagal.

`package.json` mendeklarasikan `engines.bun: ">=1.3.0"` dan CI menjalankan sel minimum-supported pada Bun 1.3.0 (ADR-0032). Review PR #2105 mereproduksi hal berikut terhadap server TLS lokal yang sertifikatnya menyebut `good.test`, dengan mengirim target terpatok milik guard:

| Bun         | Nama benar (`serverName: good.test`)                       | Nama salah                                  |
| ----------- | ---------------------------------------------------------- | ------------------------------------------- |
| 1.3.0       | **gagal**: sertifikat diperiksa terhadap IP yang dihubungi | gagal                                       |
| 1.4.0       | lulus                                                      | gagal dengan `ERR_TLS_CERT_ALTNAME_INVALID` |
| 1.4.5 (pin) | lulus                                                      | gagal dengan `ERR_TLS_CERT_ALTNAME_INVALID` |

Tidak ada bisection di dalam lini 1.3.x, jadi rilis persis yang memperbaikinya tidak diketahui; 1.4.0 adalah rilis tertua yang teramati benar dan yang dipilih pemilik sebagai lantai. Image produksi adalah Bun 1.4.5, sehingga deployment dari image repo ini tidak terdampak.

## Keputusan

Kami memutuskan untuk **menaikkan Bun minimum yang didukung dari 1.3.0 ke 1.4.0**.

- `engines.bun` di `package.json` menjadi `>=1.4.0`.
- Job CI `minimum-supported` memasang Bun `1.4.0` (nama job `Minimum-supported versions (Bun floor)`, yang tidak lagi memuat versi sehingga kenaikan lantai berikutnya tidak mengganti nama check wajib), dan `awcms-family-compatibility.yaml` mendeklarasikan `engines` `>=1.4.0` dan `ciMinimum` `1.4.0`. Gerbang family-conformance tetap menegaskan bahwa CI menjalankan persis {pin saat ini, lantai}.
- `tests/ssrf-pin-tls.test.ts` menguji kontrak yang menjadi dasar pin: ia mengirim target terpatok milik guard sendiri (`pinnedTarget`) ke server TLS lokal sungguhan, dengan sertifikat yang dibuat `openssl` saat tes berjalan (tanpa material kunci di repo). Nama benar harus berhasil dan nama salah harus gagal dengan `ERR_TLS_CERT_ALTNAME_INVALID`. Job lantai menjalankannya (`bun run test:ssrf-pin-tls`, dengan `REQUIRE_SSRF_PIN_TLS_TEST=1` agar `openssl` yang hilang menggagalkan, bukan melewati), sehingga runtime yang mengabaikan `serverName` tidak bisa lagi dinyatakan didukung.
- Pin tetap bawaan untuk setiap pemanggil; tidak ada fallback per-runtime ke koneksi tanpa pin, karena menjatuhkan pin secara diam-diam di runtime lama akan membuka kembali jendela DNS-rebinding yang ditutup perubahan ini.
- Entri `bun` di `scripts/dependency-held-back.ts` (register penahanan yang disengaja, dengan versi tertahan = lantai) pindah ke 1.4.0.

## Konsekuensi

- **Positif:** pin alamat terverifikasi ujung ke ujung pada runtime tertua yang diklaim repo, bukan hanya pada yang dipatok; regresi runtime di masa depan pada `tls.serverName` menggagalkan job lantai.
- **Negatif / trade-off:** operator yang menjalankan template ini di Bun 1.3.x wajib upgrade ke 1.4.0 atau lebih baru sebelum mengambil perubahan ini. Di 1.3.x guard tidak gagal-terbuka: setiap panggilan HTTPS terpatok gagal pada pemeriksaan sertifikat, sehingga egress OIDC, email, push, social, Telegram, dan WhatsApp ditolak sampai runtime di-upgrade.
- **Negatif / trade-off:** status check wajib dinamai menurut job lantai. Mengganti namanya sekali menjadi `Minimum-supported versions (Bun floor)` yang bebas versi (keputusan pemilik, 2026-12-15) berarti ruleset repositori harus mencantumkan nama baru; sampai pemilik memperbaruinya, check wajib yang lama tidak pernah melapor. Kenaikan lantai berikutnya mempertahankan nama itu.
- **Netral:** tes passkey dan WebAuthn tetap berjalan di lantai dengan `AWCMS_BUN_FLOOR=1`. Dokumen yang mencatat pengukuran di Bun 1.3.0 atau keputusan masa lalu (ADR-0032, bukti gerbang passkey, dasar performa) mempertahankan sejarahnya dan tidak ditulis ulang.
- **Netral:** menaikkan lantai adalah perubahan kontrak dukungan, bukan perubahan API publik, kontrak, atau skema, sehingga changeset-nya `minor` menurut kebijakan SemVer repositori (dokumen 09).

## Alternatif yang dipertimbangkan

- **Tetap 1.3.0 dan menjadikan pin opt-in lagi.** Ditolak: itu membiarkan jendela rebinding terbuka bagi setiap pemanggil, persis yang ditutup Issue #2048.
- **Mematok hanya bila runtime cukup baru (deteksi fitur atau cek versi).** Ditolak: guard yang diam-diam lebih lemah di runtime lama adalah mode kegagalan yang hendak dihapus oleh default itu, dan perilakunya berbeda antar lingkungan yang seharusnya identik.
- **Memverifikasi sertifikat sendiri terhadap nama asli.** Ditolak: mengimplementasikan ulang verifikasi nama TLS di kode aplikasi lebih berisiko daripada lantai versi, dan `fetch` tidak mengekspos sertifikat peer.
- **Lantai di pin (1.4.5).** Ditolak pemilik: 1.4.0 adalah rilis tertua yang teramati bekerja, dan lantai adalah janji kepada konsumen, bukan pin.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](public-get-decision-cost-2026-12-15.md)

<!-- i18n-source-hash: sha256:dcccfb721d0d6b993f3a1074252cf897f48ca871b6ca80e187a0fce04ca8d253 -->

# Biaya keputusan GET publik — pengukuran untuk #1963 dan #1983

## Metadata

- Versi: v1.0.0
- Terakhir diperbarui: 2026-12-15
- Changeset: catatan pengukuran awal untuk A-PERF-02 dan C-PERF-05 (hanya dokumen dan uji; tanpa perubahan perilaku, tanpa changeset).
- Status: pengukuran riset (tahap 1). Bukan ADR. Keputusan cache TIDAK diambil di sini; lihat §5.
- Snapshot bukti: `main` pada `e62f59b7` (2026-12-15), PostgreSQL 18.7, peran least-privilege `awcms_app` aktif.
- Melacak: [#1963](https://github.com/ahliweb/awcms/issues/1963) (A-PERF-02) dan [#1983](https://github.com/ahliweb/awcms/issues/1983) (C-PERF-05). Laporan tinjauan: [security-performance-review-2026-12-11.id.md](security-performance-review-2026-12-11.id.md).

## 1. Pertanyaan

Kedua isu bertanya berapa kerja basis data yang dibayar sebuah GET publik untuk memutuskan "request ini tidak punya redirect" sebelum halaman dirender, dengan edge cache mati (`EDGE_CACHE_MODE=off`, bawaan), dan apakah cache keputusan dalam-proses layak.

## 2. Metode

Penghitungan statement yang deterministik, bukan pengukuran waktu. `tests/integration/public-get-decision-cost.integration.test.ts` (baru) dan `tests/integration/middleware-query-budget.integration.test.ts` (sudah ada) membungkus pool dengan `countPoolQueries` dan memanggil `resolvePublicRedirect`, satu-satunya panggilan `src/middleware.ts` pada jalur publik (`resolvePublicRedirectForRequest` hanya menambah gerbang murni `isRedirectEligiblePath` di depannya). Angkanya dipastikan persis, sehingga perubahan biaya setiap request publik menggagalkan uji.

Angka adalah batas bawah: `BEGIN` dan `COMMIT` tiap `sql.begin` adalah round trip nyata yang tidak terlihat Proxy. Setiap transaksi tenant karena itu membayar dua round trip lebih banyak dari yang tertera.

## 3. Hasil (statement terhitung; +2 round trip per transaksi tenant)

| Kasus                                                                        |            Statement |    Transaksi tenant | Yang berjalan                                                                                           |
| ---------------------------------------------------------------------------- | -------------------: | ------------------: | ------------------------------------------------------------------------------------------------------- |
| Domain kustom, path tanpa aturan (juga path 404 acak)                        |                    5 |                   1 | lookup host, `SET LOCAL`, entri modul SEO, himpunan domain, lookup aturan                               |
| Sama, dengan 40 aturan                                                       |                    5 |                   1 | biaya tidak tumbuh mengikuti jumlah aturan                                                              |
| Sama, dengan `?cb=1`, `?cb=2`, `?cb=3`                                       |              5, 5, 5 |                   1 | query string bukan bagian keputusan; tiap varian membayar penuh                                         |
| Path dengan aturan cocok (redirect)                                          |                    6 |                   1 | lima ditambah lookup rantai kedua; +3 round trip untuk savepoint hit                                    |
| `Host` tak dikenal (bot, pemindai, IP mentah), tanpa tenant bawaan           |                    2 |                   0 | lookup host, fallback setup-state; tanpa transaksi, tanpa kerja tenant di pool                          |
| Tanpa pemetaan host, tenant bawaan lewat kode (`PUBLIC_DEFAULT_TENANT_CODE`) |                    5 |                   1 | lookup tenant bawaan menggantikan lookup host                                                           |
| Path `/news/**` yang dipensiunkan pada domain kustom                         | 10 (7 setelah #2114) | 2 (1 setelah #2114) | strategi 2 (5), lalu strategi 1 meresolusi tenant yang sama lagi (5); sejak #2114 satu resolusi bersama |
| Penulisan observasi 404 setelah respons 404 (terpisah, pasca-render)         |                    2 |                   1 | `SET LOCAL` dan satu `INSERT ... ON CONFLICT`; dibatasi laju per IP                                     |

Dalam round trip, kasus umum (domain kustom, tanpa aturan) adalah 5 + 2 = 7 per GET yang memenuhi syarat, ditahan pada satu koneksi pool selama transaksi.

## 4. Yang dituntaskan dan yang tidak oleh pengukuran ini

Dituntaskan:

- "4-6 query dan satu transaksi" pada isu akurat untuk middleware: 5 statement dan satu transaksi (7 round trip) pada kasus umum, 2 statement tanpa transaksi untuk host tak dikenal, 10 statement dan dua transaksi untuk URL `/news/**` yang dipensiunkan (7 dan satu sejak #2114).
- Biaya per request, bukan per aturan, dan tidak bergantung pada query string, sehingga request cache-buster dan 404 acak masing-masing membayar rantai penuh.
- "Sekitar 15 query per tampilan artikel" di #1983 bukan middleware. Bagian middleware adalah 5 di atas; sisanya adalah resolusi tenant-by-code dan pembacaan milik rute blog, di luar cakupan middleware kedua isu.
- Path yang tidak memenuhi syarat redirect (aset, `/api`, `/admin`) tidak membayar apa pun di sini.

Tidak dituntaskan, dan tidak dapat diukur di satu mesin:

- Rasio hit edge cache pada deployment nyata, yang menentukan berapa GET sampai ke origin. Kedua isu melabeli temuan "dugaan" atau "info" karena alasan ini. Dengan edge cache aktif, biaya hanya berlaku untuk miss.
- Kejenuhan pool pada ukuran pool terkonfigurasi di bawah beban serentak. Itu butuh harness beban (`docs/awcms/load-testing.md`), bukan uji penghitung.

## 5. Mengapa tahap 2 (cache) tidak diimplementasikan

Isu hanya mengizinkan cache "bila terbukti", dan #1983 meminta keputusan pemilik yang dicatat di isu. Cache di sini mengubah perilaku yang relevan dengan keamanan, sehingga butir berikut perlu keputusan pemilik lebih dulu:

1. **Kedaluwarsa status tenant dan kepemilikan domain.** Lookup host hanya meresolusi tenant selama tenant dan domain `active`. Cache host-ke-tenant 30-60 detik akan terus melayani tenant yang disuspend atau domain yang dihapus atau dialihkan selama itu. Jendela yang diterima adalah pilihan kebijakan.
2. **Invalidasi tidak melintasi proses.** Cache dalam-proses hanya diinvalidasi di proses yang menangani penulisan. Dengan lebih dari satu instance origin (profil multi-instance yang terdokumentasi), aturan redirect baru atau perubahan domain baru terlihat di instance lain setelah TTL. "Invalidasi lewat versi" membutuhkan pembacaan versi bersama, yang sendiri adalah satu query per request sehingga menghapus sebagian besar penghematan. Pilihannya: kedaluwarsa hanya-TTL, atau versi bersama lewat Redis yang ada bila dikonfigurasi.
3. **Pintasan "tidak ada aturan aktif" tidak bebas konsekuensi.** `src/modules/seo-distribution/presentation/redirect-middleware.ts` mendokumentasikan bahwa cabang passthrough masih butuh host turunan-server untuk atribusi observasi 404 dan bahwa redirect otomatis blog lama berasal dari pengaturan, bukan baris aturan. Melewati transaksi membutuhkan kedua masukan itu ikut di-cache.
4. **Penghematannya terbatas.** Penghematan tunggal terbesar adalah menghapus resolusi tenant berulang untuk `/news/**` (10 menjadi sekitar 6) dan transaksi untuk tenant tanpa aturan; lookup host sendiri adalah langkah termurah sekaligus paling sensitif keamanan.

Opsi dan rekomendasi ada di deskripsi pull request untuk pemilik.

## 6. Mereproduksi

Jalankan dengan PostgreSQL 18.7 sementara dan migrasi terterap:

```
DATABASE_URL=postgres://... bun test tests/integration/middleware-query-budget.integration.test.ts tests/integration/public-get-decision-cost.integration.test.ts
```

## Changelog

- v1.0.0 (2026-12-15): versi pertama.

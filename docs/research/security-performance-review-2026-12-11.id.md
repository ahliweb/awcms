🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](security-performance-review-2026-12-11.md)

<!-- i18n-source-hash: sha256:10922a17830dc914809c359ca38c8af1dd4f47d3a50e2d12b84e7925a7d74cb2 -->

# Tinjauan keamanan dan performa — laporan riset per waktu tertentu

## Metadata

- Versi: v1.0.0
- Terakhir diperbarui: 2026-12-11
- Changeset: laporan riset awal dari tinjauan keamanan dan performa 2026-12-11, beserta aturan skill turunannya (hanya dokumen dan skill; tanpa changeset).
- Status: laporan riset; bukan ADR, bukan keputusan Gate 9 atau Gate 15. Temuan adalah pengamatan per waktu tertentu, masing-masing dilacak oleh isunya sendiri.
- Snapshot bukti: `main` pada `b7d78913` (2026-12-11). Rujukan baris di isu terlacak berada pada commit itu.
- Pelacak: epik [#2008](https://github.com/ahliweb/awcms/issues/2008) dengan satu sub-isu per temuan publik.

## 1. Ruang lingkup dan metode

Tujuh grup tinjauan membaca repositori pada snapshot di atas, baca-saja:

- A: inti identitas dan akses (autentikasi, sesi, MFA, SSO, chokepoint otorisasi, middleware, resolusi tenant).
- B: runtime, data, dan platform (klien dan pool database, job, event domain, sync, pelaporan, siklus hidup data, logging, realtime).
- C: konten dan permukaan publik (blog, pencarian, media, formulir, analitik, redirect, cache tepi, render publik).
- D: pesan dan integrasi eksternal (email, push, WhatsApp, Telegram, webhook, OAuth, guard egress).
- E: modul bisnis (pengadaan, inventori, booking, pajak, tenaga kerja dan komisi, lead CRM).
- F: library, rantai pasok, hak akses database, dan infrastruktur (dependensi, Docker, deploy, workflow CI, migrasi SQL).
- G: uji beban efemeral (§3).

Metode: analisis statis kode, SQL, dan konfigurasi, ditambah skrip pemeriksa baca-saja milik repositori; tanpa akses produksi atau staging. Batas: pembacaan statis tidak dapat membuktikan sifat runtime, sehingga setiap temuan diberi label keyakinan (§4); butir berlabel "dugaan" memerlukan `EXPLAIN`, uji runtime, atau keputusan pemilik sebelum dikerjakan. Uji beban hanya indikatif (§3). Tidak adanya temuan di suatu area bukan bukti tidak adanya cacat.

Kebijakan pengungkapan: temuan yang menggambarkan cara menyerang sistem tidak dipublikasikan di sini. Temuan itu dilaporkan secara privat lewat GitHub Security Advisory sebagaimana di [`SECURITY.md`](../../SECURITY.md) (§5). Laporan ini hanya memuat temuan hardening dan performa.

## 2. Inventaris library

Sumber: `package.json` dan `bun.lock` (351 entri lockfile, 343 nama unik; Bun 1.4.5); "terbaru" dari registry npm pada 2026-12-11.

- Dependensi langsung: 2 runtime (`astro` 7.4.14, terbaru 7.5.0; `@astrojs/node` 11.1.15, terbaru 11.2.0) dan 9 pengembangan (termasuk `@playwright/test` 1.65.2, `typescript` 7.0.2, `ajv` 8.20.0 dipin tepat). 12 override transitif aktif.
- Versi terkunci berbeda dari terbaru sebagian besar karena disengaja (rentang caret, major yang ditahan); `bun run deps:held-back:check` mengonfirmasi satu penahanan transitif sesuai override dan lockfile.
- Pemakaian API runtime: tidak ada `Bun.serve`, `Bun.$`, `Bun.spawn`, `child_process`, `eval`, atau `new Function` di jalur aplikasi; server produksi membungkus handler adapter Node Astro; `Bun.password` dan `Bun.SQL` dipakai sesuai dokumentasi.

Hasil audit:

| Pemeriksaan                                    | Hasil                                                                                                                                                                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun audit`                                    | 3 advisory moderate, semuanya `css-what@7.0.0` lewat `astro > svgo > css-select > css-what` (optimasi SVG saat build atas aset repositori sendiri; diperbaiki di css-what 8.1.0 atau lebih baru; menunggu pembaruan upstream) |
| Kueri batch OSV (351 pasang nama@versi)        | hanya advisory `css-what` yang sama                                                                                                                                                                                           |
| `bun run deps:audit:check`                     | OK, tidak ada high atau critical tak tertangani, 0 pengecualian terdaftar                                                                                                                                                     |
| `bun run deps:license:check`                   | OK, 351 paket, 9 lisensi berbeda                                                                                                                                                                                              |
| `bun run deps:held-back:check`                 | OK                                                                                                                                                                                                                            |
| `bun run db:expected-privileges:check`         | OK, 16 tabel dengan ekspektasi hak `awcms_app`                                                                                                                                                                                |
| `bun scripts/db-function-search-path-check.ts` | OK, 201 fungsi trigger atau SECURITY DEFINER, semua berakhir `pg_temp` di `search_path`                                                                                                                                       |
| Pindai rahasia working tree                    | tidak ada nilai rahasia nyata; temuan berupa data fixture, digest, dan nama field                                                                                                                                             |

Status runtime dan komponen (advisory dibaca dari basis data GitHub Security Advisory, 2026-12-11):

- Astro 7.4.14 memuat perbaikan tiga advisory medium yang terbit 2026-12-02 (XSS terpantul di `/_image`, bypass otorisasi middleware lewat nama action ganda-encode, XSS nilai objek di JSX/MDX). `@astrojs/node` 11.1.15 berada di atas rentang rentan advisory low-nya; `@astrojs/prism` ter-resolve ke versi yang sudah diperbaiki.
- Bun 1.4.5 melewati versi perbaikan empat advisory Bun berkeparahan tinggi (penanganan HTTP/3 dan QPACK, brotli, perubahan bundel CA); produksi melayani lewat `node:http`, bukan server HTTP/3 Bun.
- **Perlu verifikasi (tidak dicek ke sumber vendor dalam tinjauan ini):** PostgreSQL (CI memakai `postgres:18.7`), Redis (`redis:8.2.7-alpine`), Varnish (`varnish:7.5`, mungkin bukan cabang terbaru), PgBouncer (`v1.25.1-p0`). Cek masing-masing ke halaman keamanan vendor dan cve.org sebelum mengutip CVE apa pun.

## 3. Uji beban efemeral

Status: lokal dan indikatif. Ini **bukan** baseline ADR-0161 dan bukan pengukuran NFR.

Konfigurasi: image app dari `Dockerfile.production` (target `runtime`), dipin 2 vCPU, satu proses, pool DB maksimum 20, cache tepi mati (kasus terburuk, origin murni), PostgreSQL 18.7 di tmpfs dengan `fsync=off`, satu tenant dengan 50 post terbit, dua generator k6 di mesin yang sama (k6 1.1.0), profil `baseline` (ramp 60 detik, hold 45 atau 60 detik, turun 15 detik) lewat `bun loadtest/run.ts --k6-docker` dan `bun loadtest/merge-results.ts --cpu-basis process`.

| Skenario                           | Target rps | Rata-rata rps | p50 ms | p95 ms | p99 ms | 5xx    | Ambang      |
| ---------------------------------- | ---------- | ------------- | ------ | ------ | ------ | ------ | ----------- |
| public-page                        | 150        | 210           | 1.8    | 5.4    | 8.0    | 0.00%  | lulus       |
| public-page                        | 600        | 801           | 1.4    | 3.3    | 13.6   | 0.11%  | lulus       |
| public-page                        | 1200       | 1602          | 23.8   | 130.9  | 570.9  | 82.58% | gagal (5xx) |
| admin-read (`GET /api/v1/offices`) | 300        | 200           | 4.3    | 10.4   | 18.3   | 0.00%  | lulus       |
| api-write (`POST` post blog)       | 50         | 33.5          | 6.0    | 12.6   | 16.1   | 0.00%  | lulus       |

Cara membaca tabel: latensi adalah generator terburuk; "rata-rata rps" adalah total request dibagi seluruh durasi termasuk ramp, sehingga lebih rendah dari target puncak untuk skenario datar, dan satu iterasi public-page adalah 2 request karena redirect locale (G-PERF-03, #1632).

Pengamatan:

- Pada target 1200 rps aplikasi mencatat sekitar 178.000 peristiwa `database.pool.rejected` untuk kelas kerja `interactive` (antrean 32 penuh) sementara CPU app tetap sekitar 70% dari pin 2 vCPU; penolakan sporadis pertama muncul pada 600 rps (5xx 0,11%). Ini menunjuk pool dan antrean sebagai batas, bukan CPU (G-PERF-01). **Ini inferensi dari satu run di host bersama, bukan bottleneck yang terbukti.**
- Kelebihan beban dilepas cepat (p95 sekitar 131 ms pada 5xx 82%), bukan kolaps latensi (G-PERF-02).
- Baca admin membebani database lebih berat daripada app (G-PERF-04; `docker stats` sesaat, sampel kecil).
- Terhadap target origin ADR-0161 (2.000 rps per node 2 vCPU, p95 di bawah 500 ms): tidak tercapai tanpa cache tepi pada uji ini. Menurut amandemen ADR 2026-12-01, baris itu hanya dibuktikan dengan cache tepi dan rasio hit, sehingga dicatat sebagai batas atas origin terburuk, bukan lulus atau gagal.

Penyimpangan dari prosedur terdokumentasi dan batasan:

- Server tidak memiliki plugin `docker compose`, sehingga `bun run loadtest:env:up` gagal. Lingkungan yang sama dibangun manual dengan `docker` biasa mengikuti `loadtest/ephemeral/` dan `docs/awcms/load-testing.md`; run melewati kode pengaman basis data efemeral milik harness, sehingga penanda database diberikan manual. Satu-satunya unduhan baru adalah image k6 dari berkas repositori. Lingkungan manual dihapus setelahnya (container beserta volume, jaringan, image, dan direktori kredensial).
- Host: 4 vCPU dibagi dengan sesi lain; CPU host mencapai 86 sampai 100% pada run 1200 rps, dan load average 2 sampai 10.
- Satu run per titik (N=1); tanpa CDN atau Redis; tanpa run spike (10x); cache tepi aktif tidak diuji.
- Prasyarat terdokumentasi "Docker dengan plugin compose" akurat; mesin ini belum memenuhinya.

## 4. Temuan publik

51 temuan dilacak sebagai isu publik (hardening, performa, dan informasi; tidak ada yang menggambarkan jalur serangan). Keparahan adalah estimasi peninjau; label keyakinan didefinisikan di bawah. Kolom Issue diisi oleh pelacak (penanda `{{ID}}` diganti nomor isu).

- terkonfirmasi: kode atau pengukuran menunjukkannya.
- terkonfirmasi di kode/pengukuran; dampak perlu verifikasi: mekanismenya terlihat, besaran nyatanya belum.
- dugaan; perlu verifikasi: dinalar dari kode, perlu `EXPLAIN`, uji runtime, atau pengukuran.

Total menurut keparahan: 11 sedang, 31 rendah, 9 info.

### Grup A: inti identitas dan akses

| ID        | Judul                                                                                                                       | Keparahan | Keyakinan                                                 | Issue                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ----------------------------------------------------- |
| A-SEC-06  | Header tenant bukan UUID memicu exception tak tertangani (500) di middleware dan rute auth publik                           | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1958](https://github.com/ahliweb/awcms/issues/1958) |
| A-SEC-07  | `X-Correlation-ID` dari klien diterima tanpa validasi, dipantulkan, dan disimpan di baris audit                             | rendah    | terkonfirmasi                                             | [#1959](https://github.com/ahliweb/awcms/issues/1959) |
| A-SEC-08  | Recovery code MFA hanya 40 bit dan di-hash dengan SHA-256 tanpa garam                                                       | rendah    | terkonfirmasi                                             | [#1960](https://github.com/ahliweb/awcms/issues/1960) |
| A-SEC-09  | Kebijakan kata sandi hanya panjang minimal 8: tanpa daftar blokir, tanpa batas panjang                                      | rendah    | terkonfirmasi                                             | [#1961](https://github.com/ahliweb/awcms/issues/1961) |
| A-PERF-01 | Argon2id (64 MiB) berjalan di dalam transaksi DB yang memegang slot pool `interactive`                                      | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1962](https://github.com/ahliweb/awcms/issues/1962) |
| A-PERF-02 | Setiap GET publik non-statis menjalankan 4-6 query dan satu transaksi sebelum render, tanpa cache                           | sedang    | dugaan; perlu verifikasi                                  | [#1963](https://github.com/ahliweb/awcms/issues/1963) |
| A-PERF-03 | Render `/admin/*` membuka dua transaksi berurutan yang mengulang resolusi sesi, peran, dan izin                             | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1964](https://github.com/ahliweb/awcms/issues/1964) |
| A-PERF-04 | `can()` di layar admin menjalankan rantai penuh per probe, dengan satu baris decision-log dan satu query ketersediaan modul | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1965](https://github.com/ahliweb/awcms/issues/1965) |

### Grup B: runtime, data, dan platform

| ID        | Judul                                                                                                                                  | Keparahan | Keyakinan                                                 | Issue                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ----------------------------------------------------- |
| B-PERF-01 | Pencarian `q` (`ILIKE '%...%'` pada 5 kolom) di daftar audit dan event domain memindai riwayat tenant sampai timeout                   | sedang    | dugaan; perlu verifikasi                                  | [#1966](https://github.com/ahliweb/awcms/issues/1966) |
| B-PERF-02 | Circuit breaker DB menghitung timeout query, deadlock, lock timeout, dan error handler sebagai kegagalan kesehatan DB                  | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1967](https://github.com/ahliweb/awcms/issues/1967) |
| B-SEC-01  | Advisory lock tingkat sesi di `runJob` tidak berfungsi di PgBouncer transaction mode, padahal profil itu didokumentasikan untuk worker | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1973](https://github.com/ahliweb/awcms/issues/1973) |
| B-SEC-03  | Redaksi teks bebas hanya menutup rahasia; email, telepon, NIK, NPWP, dan IP dalam pesan error disimpan dan dicetak                     | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1974](https://github.com/ahliweb/awcms/issues/1974) |
| B-SEC-05  | Peran `awcms_app` dan `awcms_worker` tidak menyetel `idle_in_transaction_session_timeout` maupun `transaction_timeout`                 | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1975](https://github.com/ahliweb/awcms/issues/1975) |
| B-PERF-03 | Dispatcher event domain menjalankan O(tenant x consumer) transaksi per tick, termasuk tenant tanpa pekerjaan                           | sedang    | dugaan; perlu verifikasi                                  | [#1968](https://github.com/ahliweb/awcms/issues/1968) |
| B-PERF-04 | Artefak ekspor laporan dan baris `export_runs` tidak pernah dipurge                                                                    | rendah    | terkonfirmasi                                             | [#1969](https://github.com/ahliweb/awcms/issues/1969) |
| B-PERF-05 | Satu error database pada ekspor terjadwal menghentikan seluruh run untuk semua tenant                                                  | rendah    | terkonfirmasi                                             | [#1970](https://github.com/ahliweb/awcms/issues/1970) |
| B-PERF-06 | Query head-of-line outbox memindai semua delivery pending per consumer di setiap pass                                                  | rendah    | dugaan; perlu verifikasi                                  | [#1971](https://github.com/ahliweb/awcms/issues/1971) |
| B-PERF-07 | Tugas workflow jatuh tempo tanpa konfigurasi eskalasi dipilih ulang setiap pass dan dapat menahan batch                                | rendah    | dugaan; perlu verifikasi                                  | [#1972](https://github.com/ahliweb/awcms/issues/1972) |
| B-SEC-06  | Urutan outbox per `order_key` mengasumsikan urutan commit sama dengan urutan sequence                                                  | info      | dugaan; perlu verifikasi                                  | [#1976](https://github.com/ahliweb/awcms/issues/1976) |

### Grup C: konten dan permukaan publik

| ID        | Judul                                                                                                                      | Keparahan | Keyakinan                                                 | Issue                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ----------------------------------------------------- |
| C-SEC-02  | Renderer Portable Text tidak memeriksa skema `href` saat render (dokumen menyatakan dua lapis)                             | rendah    | terkonfirmasi                                             | [#1977](https://github.com/ahliweb/awcms/issues/1977) |
| C-SEC-03  | Parameter publik komentar tidak divalidasi bentuknya; galat 22P02 Postgres menjadi 500                                     | rendah    | dugaan; perlu verifikasi                                  | [#1978](https://github.com/ahliweb/awcms/issues/1978) |
| C-SEC-04  | Sanitasi query string analitik berupa denylist dan tidak membatasi kardinalitas                                            | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1979](https://github.com/ahliweb/awcms/issues/1979) |
| C-PERF-02 | `ts_headline` dihitung sebelum `LIMIT` dan facet memindai ulang himpunan hasil                                             | sedang    | dugaan; perlu verifikasi                                  | [#1980](https://github.com/ahliweb/awcms/issues/1980) |
| C-PERF-03 | Feed blog per tenant melakukan N+1 (hingga 50 query media) per permintaan                                                  | rendah    | terkonfirmasi                                             | [#1981](https://github.com/ahliweb/awcms/issues/1981) |
| C-PERF-04 | Prefiks cookie `awcms_` memuat cookie non-identitas sehingga pengunjung kembali dapat melewati cache tepi                  | rendah    | dugaan; perlu verifikasi                                  | [#1982](https://github.com/ahliweb/awcms/issues/1982) |
| C-PERF-05 | Resolusi redirect di middleware menambah 4+ query dan satu transaksi tenant ke setiap tampilan publik saat cache tepi mati | info      | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1983](https://github.com/ahliweb/awcms/issues/1983) |
| C-INFO-02 | `tokens.css` mengirim `s-maxage` publik untuk `tenantCode` sembarang                                                       | info      | terkonfirmasi                                             | [#1984](https://github.com/ahliweb/awcms/issues/1984) |

### Grup D: pesan dan integrasi eksternal

| ID        | Judul                                                                                                                   | Keparahan | Keyakinan                                                 | Issue                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ----------------------------------------------------- |
| D-SEC-01  | Adapter Mailketing v1 memakai `fetch` langsung (tanpa guard SSRF, tanpa batas ukuran respons, tanpa abort)              | rendah    | terkonfirmasi                                             | [#1987](https://github.com/ahliweb/awcms/issues/1987) |
| D-SEC-03  | Pembatas laju gagal-terbuka saat Redis mati pada webhook publik                                                         | info      | terkonfirmasi                                             | [#1988](https://github.com/ahliweb/awcms/issues/1988) |
| D-PERF-01 | Re-claim lease kedaluwarsa pada email dan push tidak menaikkan `retry_count` (pesan beracun dapat berulang tanpa batas) | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1985](https://github.com/ahliweb/awcms/issues/1985) |
| D-PERF-02 | Filter opsional berbentuk `(:flag OR kolom = :nilai)` dan kunci scope hasil konkatenasi pada daftar percakapan inbox    | rendah    | dugaan; perlu verifikasi                                  | [#1986](https://github.com/ahliweb/awcms/issues/1986) |

### Grup E: modul bisnis

| ID        | Judul                                                                                                                             | Keparahan | Keyakinan                                                 | Issue                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ----------------------------------------------------- |
| E-PERF-01 | Rekonsiliasi pengadaan memindai seluruh dokumen tenant tanpa batas (hanya output yang dibatasi)                                   | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#1989](https://github.com/ahliweb/awcms/issues/1989) |
| E-PERF-02 | Agregat metrik tenaga kerja per kantor dihitung sinkron di jalur request, tanpa cache                                             | rendah    | dugaan; perlu verifikasi                                  | [#1990](https://github.com/ahliweb/awcms/issues/1990) |
| E-PERF-03 | Dispatch eskalasi follow-up melakukan query per tugas dan membaca ulang definisi aturan                                           | rendah    | terkonfirmasi                                             | [#1991](https://github.com/ahliweb/awcms/issues/1991) |
| E-SEC-01  | Pencarian kontak `leads/lookup` tanpa batas laju per principal                                                                    | rendah    | dugaan; perlu verifikasi                                  | [#1992](https://github.com/ahliweb/awcms/issues/1992) |
| E-SEC-02  | Tidak ada batas laju per principal pada endpoint tulis dan mahal terautentikasi di modul bisnis (kecuali availability dan intake) | rendah    | dugaan; perlu verifikasi                                  | [#1993](https://github.com/ahliweb/awcms/issues/1993) |
| E-SEC-03  | Fakta persetujuan pengadaan memakai `Number(total)` (float64) untuk nilai uang                                                    | info      | terkonfirmasi                                             | [#1994](https://github.com/ahliweb/awcms/issues/1994) |
| E-SEC-04  | Transisi `void` pada akrual komisi tidak dipisah tugas (terdokumentasi, disengaja)                                                | info      | terkonfirmasi                                             | [#1995](https://github.com/ahliweb/awcms/issues/1995) |

### Grup F: library, rantai pasok, basis data, dan infrastruktur

| ID        | Judul                                                                                                                                                           | Keparahan | Keyakinan                | Issue                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------ | ----------------------------------------------------- |
| F-SEC-02  | `awcms_app` memegang UPDATE seluruh kolom pada `awcms_tenants` yang tanpa RLS                                                                                   | rendah    | terkonfirmasi            | [#1996](https://github.com/ahliweb/awcms/issues/1996) |
| F-SEC-03  | Container job tidak dikeraskan seperti container aplikasi dan memakai image Debian penuh berisi seluruh dependensi                                              | rendah    | terkonfirmasi            | [#1997](https://github.com/ahliweb/awcms/issues/1997) |
| F-SEC-04  | Salinan bertingkat `@astrojs/internal-helpers@0.13.2` (versi yang dicakup advisory terbit) tertinggal di `bun.lock`; tidak terjangkau pada konfigurasi saat ini | info      | terkonfirmasi            | [#1998](https://github.com/ahliweb/awcms/issues/1998) |
| F-SEC-05  | Cadangan basis data default tidak terenkripsi, tanpa penjaga produksi                                                                                           | rendah    | dugaan; perlu verifikasi | [#1999](https://github.com/ahliweb/awcms/issues/1999) |
| F-SEC-07  | Checkout pada workflow rilis dan CI tidak memakai `persist-credentials: false`                                                                                  | rendah    | terkonfirmasi            | [#2000](https://github.com/ahliweb/awcms/issues/2000) |
| F-SEC-08  | Image dasar build/jobs dan image pihak ketiga dipin tag, bukan digest; `apt-get upgrade` membuat build tidak reprodusibel                                       | rendah    | terkonfirmasi            | [#2001](https://github.com/ahliweb/awcms/issues/2001) |
| F-PERF-01 | Job cron tanpa batas waktu eksekusi, dan `flock -n` membuat job yang macet berhenti diam-diam                                                                   | rendah    | dugaan; perlu verifikasi | [#2002](https://github.com/ahliweb/awcms/issues/2002) |
| F-PERF-02 | Kebijakan RLS memanggil `current_setting(...)` tanpa pembungkus `(SELECT ...)`                                                                                  | info      | dugaan; perlu verifikasi | [#2003](https://github.com/ahliweb/awcms/issues/2003) |
| F-PERF-03 | Hash kata sandi bawaan Bun tanpa batas konkurensi                                                                                                               | info      | dugaan; perlu verifikasi | [#2004](https://github.com/ahliweb/awcms/issues/2004) |

### Grup G: uji beban efemeral

| ID        | Judul                                                                                                                  | Keparahan | Keyakinan                                                 | Issue                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ----------------------------------------------------- |
| G-PERF-01 | Kapasitas origin tanpa cache dibatasi kelas pool DB `interactive` (8 aktif, antrean 32), bukan CPU                     | sedang    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#2005](https://github.com/ahliweb/awcms/issues/2005) |
| G-PERF-02 | Pelepasan beban saat jenuh gagal cepat tanpa kolaps latensi (positif); semantik `Retry-After`/503 eksplisit disarankan | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#2006](https://github.com/ahliweb/awcms/issues/2006) |
| G-PERF-03 | Halaman publik butuh 2 request per view karena redirect locale 307 (sudah dilacak)                                     | rendah    | terkonfirmasi                                             | [#1632](https://github.com/ahliweb/awcms/issues/1632) |
| G-PERF-04 | Jalur baca admin menekan DB lebih berat daripada app (CPU DB 52-67% vs app 22-25% pada 200 rps)                        | rendah    | terkonfirmasi di kode/pengukuran; dampak perlu verifikasi | [#2007](https://github.com/ahliweb/awcms/issues/2007) |

## 5. Temuan yang dilaporkan privat

16 temuan dilaporkan secara privat lewat GitHub Security Advisory sebagaimana di [`SECURITY.md`](../../SECURITY.md). Jumlah menurut keparahan (estimasi peninjau saat pelaporan): 0 kritis, 0 tinggi, 8 sedang, 6 rendah, 2 info. Tidak ada ID, judul, lokasi, atau deskripsi yang dipublikasikan di sini; ikuti proses advisory untuk statusnya.

## 6. Kontrol baik yang teramati

Bukti bahwa kontrol yang ada bertahan (terpilih; tidak lengkap):

- Otorisasi: satu chokepoint mengevaluasi suspensi, entitlement, scope platform, akses delegasi, pendaftaran MFA, ABAC (deny menang), dan pemisahan tugas sebelum membaca izin; setiap rute di modul bisnis yang ditinjau menyatakan otorisasinya.
- Sesi: token opak acak 256 bit dengan hanya SHA-256 berawalan namespace yang disimpan; sesi baru per login; epoch kredensial membatalkan sesi lintas tenant; batas idle per tingkat jaminan.
- Login dan pemulihan: respons tolak seragam, hash dummy untuk identifier tak dikenal, penghitung gagal di sisi DB, penguncian global per principal; token reset hanya hash dan sekali pakai.
- SSO dan OAuth: state sekali pakai ber-hash, PKCE S256, nonce, tenant terikat ke state, daftar-putih algoritma, compare-and-set pada state.
- Isolasi tenant: `SET LOCAL` di dalam transaksi setelah validasi UUID (aman di PgBouncer transaction mode); 274 tabel ENABLE dan FORCE RLS; peran NOLOGIN sempit tanpa BYPASSRLS; setiap fungsi SECURITY DEFINER mengunci `search_path`.
- Input dan render: pembaca body dibatasi dan dijaga gerbang statis; halaman HTML meng-escape output; CSP satu pemilik tanpa `unsafe-inline` untuk HTML dan JSON; unggah media mengendus magic bytes, membangun key di server, dan membatasi ukuran saat streaming.
- Webhook dan egress: pemeriksaan tanda tangan atas byte mentah dengan perbandingan waktu-konstan; tenant diturunkan dari token tersimpan, bukan payload; panggilan provider lewat fetch aman-SSRF dengan pembuangan header kredensial lintas origin.
- Penanganan data: klaim outbox dengan `FOR UPDATE SKIP LOCKED`, lease, backoff, dan dead-letter; job purge berbatch; uang disimpan sebagai bigint, rasional, atau `numeric`; bacaan sensitif diaudit dan kelompok kecil disupresi pada metrik HR.
- Rantai pasok dan CI: semua `uses:` workflow dipin ke SHA commit dengan izin minimum dan tanpa `pull_request_target`; leg keamanan berlapis; image runtime distroless dipin digest dan berjalan non-root; skrip lifecycle dependensi tidak berjalan secara bawaan.
- Operasi: cadangan terenkripsi bermanifes HMAC dengan verifikasi bila penerima age dan kunci HMAC diatur (bawaan dump polos dilacak F-SEC-05); ACL Redis per prefiks kunci; PgBouncer dikeraskan; rahasia job sebagai berkas 0600, tidak pernah di baris perintah.

## 7. Dokumen basi yang ditemukan

- `docs/awcms/database-pooling.md` (sekitar baris 365) dan `docs/awcms/deployment-profiles.md` (sekitar baris 304) menyebut lock job runner sebagai transaction-scoped atau kompatibel dengan PgBouncer transaction mode, padahal kode memakai advisory lock tingkat sesi. Dicatat sebagai temuan B-SEC-01. Dokumen itu sengaja **tidak** diubah di pull request ini; keduanya dikoreksi bersama isu temuan tersebut.
- `docs/awcms/load-testing.md` akurat soal prasyarat compose; ia tidak mencatat baseline yang diterima, dan tinjauan ini tidak membuatnya.

## 8. Perubahan skill turunan tinjauan ini

Skill `awcms-security-review`, `awcms-security-hardening`, dan `awcms-performance` mendapat aturan yang dapat diperiksa (perintah dan rujukan ke ID temuan di atas), tetap di dalam gerbang `skills:check`. Aturan yang hanya akan menggambarkan temuan privat yang belum diperbaiki sengaja tidak ditambahkan; praktik umum dinyatakan tanpa merujuk keadaan kode saat ini.

## Changelog

- v1.0.0 (2026-12-11): versi pertama.

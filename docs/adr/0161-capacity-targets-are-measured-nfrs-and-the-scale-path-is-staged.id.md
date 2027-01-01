🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0161-capacity-targets-are-measured-nfrs-and-the-scale-path-is-staged.md)

<!-- i18n-source-hash: sha256:6dcf3dbde49b9765ad3b44aef48a0267c4e48720e6bff8bf5608eae1b0b4efbf -->

# ADR-0161 — Target kapasitas adalah NFR yang terukur, dan jalur skala bertahap

- **Status:** Diterima
- **Tinjauan:** diterima pemilik 2026-11-12 lewat dialog pilihan baku. ADR ini tidak menambah kode; pekerjaan yang disebutnya dipecah menjadi issue yang menunggu gerbang Definition-of-Ready.
- **Tanggal:** 2026-11-12
- **Pengambil keputusan:** @ahliweb (diterima pemilik 2026-11-12)
- **Terkait:** [ADR-0042](0042-varnish-edge-cache-auto-activation.id.md) (cache tepi, allow-list surface fail-closed), [ADR-0061](0061-host-resolved-public-surfaces-are-edge-cacheable.id.md), [ADR-0066](0066-shared-rate-limiting-and-full-auth-surface-coverage.id.md) (rate limiting bersama), [ADR-0083](0083-this-template-deploys-to-one-environment.id.md) (satu environment), [ADR-0098](0098-the-cache-key-carries-the-locale-in-the-path.id.md), [ADR-0107](0107-a-readers-browser-may-search-and-the-origin-names-the-tenant.id.md); [`docs/awcms/edge-cache-architecture.id.md`](../awcms/edge-cache-architecture.id.md), [`docs/awcms/database-pooling.id.md`](../awcms/database-pooling.id.md), [`docs/awcms/database-capacity-runbook.id.md`](../awcms/database-capacity-runbook.id.md), [`docs/awcms/observability-metrics.id.md`](../awcms/observability-metrics.id.md), [`docs/awcms/standar-performa-dan-keamanan.md`](../awcms/standar-performa-dan-keamanan.md) (C14); `ahliweb/awcms-astro` (header cache HTML, dilacak di repo itu)

**Hanya dokumen dan tata kelola.** Tidak ada perubahan modul, migrasi, path API, dependensi, maupun runtime. ADR ini menetapkan _bentuk_ target kapasitas dan urutan langkah skala. Angka bertanda "awal" adalah usulan yang direvisi setelah baseline terukur pertama.

## Konteks

Pertanyaan pemicu ADR ini adalah "apakah keluarga ini sanggup melayani puluhan juta sampai miliaran request per detik?". Pertanyaan itu tidak bisa dijawab sebagaimana diajukan, dan repo belum punya pengukuran untuk menjawab versi yang lebih kecil.

- **Belum ada uji beban yang mendorong `awcms` sampai batasnya.** Satu-satunya uji beban HTTP yang diketahui maintainer (Juli 2026, terhadap deployment keluarga terdahulu, tercatat dalam tinjauan kapasitas internal di bawah standar lintas-portofolio internal) mencapai sekitar 620 rps lewat CDN dan 452 rps ke origin, dengan CPU aplikasi sekitar 1,4%. Batas sekitar 800 rps berasal dari **klien uji**, bukan aplikasi. Repo sendiri tidak punya harness uji beban HTTP, dan benchmark-nya (booking, commerce) mengukur operasi domain, bukan tumpukan HTTP.
- **Cache tepi baru aktif di bawah beban.** Produksi memakai `EDGE_CACHE_MODE=auto`: kenaikan TTL dimulai pada 5 request per detik yang bertahan di jendela 60 detik, atau rata-rata latensi origin 250 ms (`src/lib/edge-cache/config.ts`: `autoRequestRateThreshold: 5`, `autoLatencyThresholdMs: 250`; [`environments.id.md`](../awcms/environments.id.md) §Edge cache). Halaman publik yang sama untuk semua pembaca karena itu tidak di-cache oleh desain di bawah laju tersebut, dan lonjakan pertama menanggung biaya origin penuh sampai latch aktif.
- **Purge tidak sampai ke CDN.** Antrean purge hanya mem-ban di Varnish; lapisan yang menjawab pembaca adalah Cloudflare ([`edge-cache-architecture.id.md`](../awcms/edge-cache-architecture.id.md) §Batas jangkauan purge). Ini tercatat sebagai **C14** dan _ditutup dengan pernyataan_ pada 5 Agustus 2026: kebasian yang dibatasi `s-maxage` ≤ 300 detik diterima, dengan API purge zona Cloudflare disebut sebagai jalur peningkatan "bila jeda itu tidak lagi bisa diterima" ([`standar-performa-dan-keamanan.md`](../awcms/standar-performa-dan-keamanan.md) §9). TTL CDN yang lebih panjang, yang dibutuhkan rasio hit lebih tinggi, menggeser penerimaan itu.
- **Rate limiter turun ke per proses.** Tanpa Redis terkonfigurasi, `src/lib/security/rate-limit.ts` memakai `Map` dalam proses (ADR-0066). Itu bisa diterima untuk satu instance dan salah untuk dua.
- **Koneksi dianggarkan per proses, bukan lintas instance.** Pool bawaan 20 per jenis klien (`src/lib/database/client.ts`). Dukungan PgBouncer ada (`DATABASE_PGBOUNCER`, `deploy/pgbouncer/pgbouncer.ini.example`) tetapi koneksi langsung secara bawaan, dan `bun run database:capacity:check`, pemeriksaan lintas instance, belum ada (catatan status runbook sendiri). Scale-out tanpanya bisa melampaui batas koneksi PostgreSQL.
- **Metrik latensi belum terpasang.** `http_request_duration_ms` dideklarasikan di `src/lib/observability/metrics-port.ts`, tetapi tidak ada yang merekamnya: pemanggilan di middleware masih "planned" di [`observability-metrics.id.md`](../awcms/observability-metrics.id.md). Target p95 belum bisa diukur hari ini.
- **Satu deployment hidup.** ADR-0083 memilih satu environment dan menghapus `staging`. Baseline kapasitas membutuhkan beban, dan satu-satunya deployment berisi data nyata; di mana uji semacam itu boleh dijalankan adalah pertanyaan terbuka bagi pemilik (dilacak sebagai issue).

### Rumus yang menentukan segalanya

```mermaid
flowchart LR
    U[Pembaca] --> E[Tepi CDN\nrps tepi]
    E -->|rasio hit h| C[Dilayani dari cache]
    E -->|1 - h| O[rps dinamis origin\n= rps tepi x 1 - h]
    O --> A[Instance aplikasi]
    A --> D[(PostgreSQL)]
```

**rps origin = rps tepi × (1 − rasio hit).** Pada 1 juta rps di tepi, rasio hit 99% menyisakan 10.000 rps di origin dan 90% menyisakan 100.000. Halaman publik CMS sama untuk semua pembaca dan bisa mencapai 99%+; admin, API, dan data per pengguna tidak bisa memakai pengali itu, sehingga targetnya ditetapkan terpisah dan jauh lebih kecil. Di sisi publik, tuasnya adalah rasio hit cache, bukan kecepatan aplikasi; di sisi terautentikasi, tuasnya adalah basis data.

Sebagai skala rujukan: Cloudflare melaporkan rata-rata lebih dari 81 juta dan puncak lebih dari 129 juta request HTTP per detik di seluruh jaringannya pada 2025 ([Cloudflare Radar 2025 Year in Review](https://blog.cloudflare.com/radar-2025-year-in-review/)), dan AWS melaporkan puncak DynamoDB 192 juta request per detik saat Prime Day 2026 ([AWS News Blog](https://aws.amazon.com/blogs/aws/all-the-numbers-amazon-prime-day-2026-powered-by-aws/)). Satu miliar request per detik kira-kira 7,75 kali puncak Cloudflare itu. Ia sifat CDN global, bukan sifat satu aplikasi.

## Keputusan

Kami mengusulkan hal berikut.

1. **Target kapasitas adalah NFR yang terukur.** Target hanya sah bila menyatakan cara membuktikannya. Angka absolut tanpa rasio hit dan batas latensi bukan NFR dan tidak ditulis di dokumen mana pun.
2. **Bentuk NFR.** Nilai awal di bawah adalah titik berangkat, direvisi setelah baseline terukur pertama (issue harness uji beban terdistribusi).

   | Permukaan                          | Target awal                                                                                            | Cara membuktikan                        |
   | ---------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------- |
   | Halaman publik yang dapat di-cache | Laju request di tepi dan **rasio hit ≥ 99%**, sehingga beban dinamis origin tetap ≤ 1% dari beban tepi | Uji beban lewat CDN plus analitik cache |
   | Origin dinamis, per node           | rps per node yang terukur pada **p95 < 500 ms**; target awal 2.000 rps per node 2 vCPU                 | Beban terdistribusi langsung ke origin  |
   | Admin dan API terautentikasi       | **p95 baca ≤ 500 ms, tulis ≤ 900 ms** pada jumlah pengguna serentak per tenant yang dinyatakan         | Uji beban skenario admin                |
   | Ketersediaan                       | **99,9%** sampai ada replika dan high availability; 99,95% hanya sesudahnya                            | Pemantauan uptime                       |
   | Lonjakan                           | **10× trafik normal dalam 60 detik** dengan **5xx ≤ 1%**                                               | Uji lonjakan                            |

3. **"Miliaran request per detik" adalah non-tujuan yang eksplisit.** Ia bukan NFR produk dan tidak ada tahap di bawah yang menjanjikannya.
4. **Jalur skala bertahap.** Setiap tahap punya kriteria masuk yang diukur, bukan diklaim; tahap berikutnya dimulai hanya bila tahap sekarang terukur dan kriteria masuknya terpenuhi.

   | Tahap  | Arti                                                                                                         | Kriteria masuk                                                                                                                                                         |
   | ------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | **S0** | Hari ini: satu host, satu PostgreSQL, batas belum diukur                                                     | n/a                                                                                                                                                                    |
   | **S1** | Cache tepi yang benar untuk halaman publik, rate limiter bersama, connection pooler, metrik p95 terpasang    | Baseline terukur dari uji beban terdistribusi; surface publik dapat di-cache di CDN tanpa bergantung beban; keputusan purge untuk CDN diambil; metrik p95 HTTP terekam |
   | **S2** | Tier aplikasi horizontal dengan anggaran koneksi lintas instance, replika baca, job dan SSE dipisah dari web | NFR S1 terpenuhi dalam uji; rate limiter berbasis Redis; PgBouncer plus pemeriksaan anggaran lintas instance; keputusan topologi replika                               |
   | **S3** | Tenant sebagai kunci shard, CQRS tier 2 opsional, multi-region                                               | Belum dirancang. Butuh ADR sendiri setelah S2 terukur dan pemicunya dinyatakan dengan angka                                                                            |

   Target pemilik adalah **S1 → S2**. S3 di luar cakupan ADR ini.

5. **Pekerjaan lanjutan** (masing-masing issue sendiri, S atau M, menunggu gerbang Definition-of-Ready): harness uji beban terdistribusi dan baseline (#1283); surface publik selalu dapat di-cache di CDN lewat allow-list fail-closed yang ada (ADR-0042) (#1284); purge yang sampai ke CDN dalam batas paket, meninjau ulang C14 (#1282); Redis bersama untuk rate limiter (#1285); PgBouncer plus pemeriksaan anggaran lintas instance (#1286); metrik p95 HTTP (#1287); dan keputusan pemilik tentang di mana baseline kapasitas boleh dijalankan (#1281).
6. **Tidak ada invarian yang dilonggarkan.** Kemampuan di-cache tetap allow-list fail-closed per surface, respons terautentikasi dan ber-scope tenant tetap tidak boleh di-cache, dan RLS tetap batas otorisasi (ADR-0003).

## Konsekuensi

- **Positif:** klaim kapasitas menjadi dapat diuji; ketidakpastian terbesar (batas sebenarnya) mendapat rencana; sisi publik ditangani lewat tuas yang bekerja (rasio hit), bukan kecepatan aplikasi; jalur bertahap menghindari komitmen ke sharding sebelum dibutuhkan.
- **Negatif / trade-off:** menaikkan rasio hit CDN memperpanjang jendela kebasian kecuali purge sampai ke CDN, sehingga pekerjaan purge CDN dan penerimaan C14 harus ditinjau bersama; harness uji beban membutuhkan environment yang boleh dibebani, yang merupakan keputusan pemilik; Redis dan PgBouncer menambah komponen operasional.
- **Netral:** angka awal akan berubah setelah baseline; nama tahap adalah kosakata perencanaan, bukan jadwal rilis; `awcms-astro` membawa pertanyaan ADR terkait sendiri untuk header cache HTML dan dilacak di repo itu.

## Alternatif yang dipertimbangkan

- **Langsung ke sharding per tenant.** Ditolak untuk sekarang: tenant memang kunci shard yang alami, tetapi belum ada pengukuran yang menunjukkan tier satu basis data adalah batasnya, dan sharding mahal untuk dibatalkan. Tinjau ulang di S2 dengan data.
- **Mempertahankan target rps absolut (misalnya "jutaan rps").** Ditolak: tidak bisa diuji tanpa rasio hit dan batas latensi, dan mendorong arsitektur yang dirancang untuk angka yang tidak bisa dibuktikan siapa pun.
- **Tidak berbuat apa-apa sampai trafik menuntut.** Ditolak: cache tepi baru aktif setelah beban datang, purge tidak bisa meng-invalidasi CDN, dan batasnya belum terukur, sehingga lonjakan nyata pertama akan menjadi uji pertama.
- **Komputasi di tepi sebagai pengganti cache.** Ditolak untuk halaman publik: komputasi tepi per request ditagih per request dan bukan pengganti cache hit.

## Amandemen 2026-12-01: target origin per node dibuktikan sebagai rps origin pada rasio hit tepi yang dinyatakan

Ini catatan bertanggal. Teks Keputusan di atas tidak ditulis ulang. Catatan ini menyatakan ulang cara membuktikan baris **"Origin dinamis, per node"** pada §2, mengikuti keputusan pemilik K19.21 atas [ADR-0172](0172-more-than-one-application-process-per-node-is-supervised-inside-the-image-behind-an-opt-in-count-and-is-gated-on-the-state-that-assumes-one-process.id.md) Q5 (Issue [#1509](https://github.com/ahliweb/awcms/issues/1509)).

- **Alasan.** Pengukuran di balik Konteks 3 ADR-0172 menunjukkan proses saja tidak dapat mencapai 2.000 rps **tanpa cache** pada node 2 vCPU: dua thread memberi plafon sekitar 950 sampai 1.400 tampilan/dtk pada utilisasi 100% (angka LOKAL, satu host yang padat), dan baseline di [`capacity-baseline-2026-11-22.id.md`](../awcms/capacity-baseline-2026-11-22.id.md) hanya mencapai sekitar 15% target tanpa cache. Target yang tidak dapat dipenuhi tanpa cache, dan tidak menyebut keadaan cache saat dipenuhi, bukan NFR yang sah menurut §1.
- **Target yang dinyatakan ulang.** Angka per node adalah **rps origin per node 2 vCPU pada p95 < 500 ms, diukur dengan cache tepi aktif pada rasio hit tepi yang dinyatakan** (baris halaman publik pada §2 menetapkan batas bawah **>= 99%**; sebuah uji menyebut rasio yang benar-benar terjadi). Angka awal tetap 2.000 rps origin per node 2 vCPU dan tetap nilai "awal" yang direvisi setelah baseline pertama dengan cache aktif (§2). Hubungannya sama dengan di ADR: rps origin = rps tepi x (1 - rasio hit), sehingga angka origin yang sama setara dengan laju tepi sebesar rps origin / (1 - rasio hit) untuk halaman publik yang dapat di-cache.
- **Angka tanpa cache tetap dilaporkan, tidak digerbangi.** Uji tanpa cache tetap dicatat sebagai **plafon kasus terburuk** terukur (batas cache dingin dan cache dilewati; respons terautentikasi dan ber-scope tenant tetap tidak dapat di-cache menurut §6). Ia bukan lulus/gagal baris ini.
- **Tidak ada invarian yang dilonggarkan.** Cacheability tetap daftar izin fail-closed per permukaan (§6, ADR-0042). Menaikkan `APP_PROCESS_COUNT` di atas 1 tetap digerbangi ADR-0172 dan bukan pengganti rasio hit maupun penurunan CPU per request.
- **Tempat perbandingan didokumentasikan.** [`load-testing.id.md`](../awcms/load-testing.id.md) (tabel "Membandingkan dengan ADR-0161") memuat kalimat yang sepadan.

## Amandemen 2026-12-30 (Diterima 2027-01-02): baca mana yang boleh memakai replika pada S2

- **Pengambil keputusan:** pemilik, lewat dialog pilihan baku tanggal 2027-01-02 (Issue [#2474](https://github.com/ahliweb/awcms/issues/2474)): "Terima (Disarankan)".
- **Diterima:** amandemen seperti diusulkan pada 2026-12-30, dengan batas 5 detik tidak berubah. Penerimaan ini tidak menambah replika dan tidak menambah kode.

**Amandemen ini berstatus Diterima (2027-01-02).** Isinya rancangan aturan rute baca, bagian dari "keputusan topologi replika" yang diminta §4 sebelum S2 (Issue [#2474](https://github.com/ahliweb/awcms/issues/2474)). Ia tidak menambah replika maupun kode, dan tidak memulai S2.

**Mengapa perlu aturan.** Replikasi streaming PostgreSQL secara bawaan asinkron. Permintaan yang menulis lalu membaca dari standby bisa mendapat nilai lama: catatan yang baru disimpan, atau izin yang baru dicabut.

### Yang dilakukan kode hari ini

- **Baca oleh pengguna yang masuk juga menulis.** Dalam transaksi yang sama dengan bacaannya, pencarian sesi bisa mencap atau mencabut sesi (`UPDATE … FOR UPDATE SKIP LOCKED`, `src/modules/identity-access/application/session-lookup.ts`), dan penjaga akses menulis satu baris ke `awcms_abac_decision_logs` (`access-guard.ts`, `decision-log.ts`). Hot standby menolak keduanya: ia tidak mengizinkan `INSERT`, `UPDATE`, atau `SELECT … FOR UPDATE` ([PostgreSQL 18, Hot Standby](https://www.postgresql.org/docs/18/hot-standby.html)). Jadi rute tenant tidak bisa dipindah ke replika begitu saja.
- **Halaman publik mengisi cache tepi.** Purge sesudah perubahan membuang halaman yang disebutnya dari cache. Bila halaman untuk pembaca berikutnya dibangun dari standby yang tertinggal, teks lama masuk cache lagi dan bertahan selama seluruh TTL. Tidak ada purge berikutnya yang memperbaikinya.

### Aturannya

1. **Bawaannya primary.** Sebuah baca memakai replika hanya bila ia ada di daftar dalam kode, beserta alasannya. Baca baru berada di primary tanpa perlu ada yang memutuskan.
2. **Satuannya transaksi.** Satu transaksi tidak pernah mencampur keduanya. Baca replika yang gagal atau ditolak boleh diulang di primary, tidak pernah sebaliknya.
3. **Kelas:**

   | Baca                                                                                                                                                                           | Tempat                                                                                                                                                       |
   | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | Masuk, sesi, izin, status tenant, keadaan modul, kredensial dan kunci                                                                                                          | Primary, selalu                                                                                                                                              |
   | Apa pun yang dibaca seseorang sesudah tulisannya sendiri, idempotensi, dan setiap baca yang menentukan sebuah tulis (`critical_transaction`, `interactive`, `background_sync`) | Primary                                                                                                                                                      |
   | Penahanan hukum, pembatasan pemrosesan, persetujuan, daftar penahanan kirim, job penghapusan dan purge (`maintenance`)                                                         | Primary, selalu: jawaban lama menghapus, mengirim, atau mengungkap yang tidak boleh                                                                          |
   | Ekspor data pribadi dan penggajian                                                                                                                                             | Primary                                                                                                                                                      |
   | Laporan agregat (`reporting`) yang tidak menentukan apa pun                                                                                                                    | Kandidat: otorisasi berjalan di primary dulu, lalu laporannya di transaksi kedua yang hanya-baca di replika. Jawabannya menyebut setua apa datanya bisa jadi |
   | Halaman publik, feed, dan sitemap                                                                                                                                              | Primary, sampai purge baru dikirim sesudah replika memutar ulang perubahannya                                                                                |
   | Aliran progres (`realtime_stream`)                                                                                                                                             | Primary: setiap detak memeriksa akses lagi (ADR-0075)                                                                                                        |

   Bila dua baris cocok, yang lebih ketat menang, dengan satu pengecualian yang disebut: laporan yang terdaftar boleh belum memuat tulisan pembacanya sesaat sebelumnya, karena jawabannya menyebut setua apa datanya bisa jadi. Daftar itu menyebut rute, bukan kelas `reporting`: kelas itu juga memuat pembangunan ulang, rekonsiliasi, dan sebuah ekspor, dan semua itu tetap di primary.

4. **Isolasi tenant tidak berubah.** Koneksi replika memakai peran non-pemilik yang sama, menetapkan konteks tenant dengan cara yang sama, dan tercakup kebijakan RLS yang sama. Replika bukan jalan memutar atas ADR-0003.
5. **Jaminan dibuktikan, tidak diandaikan.** `synchronous_commit = remote_apply` hanya mencakup standby yang sinkron pada saat itu; dengan kuorum `ANY n`, `n` mana pun dari yang terdaftar sudah cukup, jadi satu standby tertentu masih bisa tertinggal. Menunggu posisi log (`pg_last_wal_replay_lsn()` dibandingkan dengan posisi tulisnya) adalah cara lain yang mungkin nanti. Ia memerlukan amandemennya sendiri.

### Mengukur ketertinggalan

Satu nilai yang menentukan, dihitung aplikasi sendiri:

1. Setiap detik ia mencatat waktu menurut jamnya sendiri, lalu `pg_current_wal_lsn()` primary.
2. Ia membaca `pg_last_wal_replay_lsn()` di standby. Ketertinggalannya adalah umur posisi tercatat terbaru yang sudah diputar ulang standby.
3. Bila standby belum memutar ulang satu pun, ketertinggalannya tidak diketahui.

Datanya tidak lebih tua dari nilai ini. Pengecualiannya commit dengan `synchronous_commit = off`, yang bisa belum tampak sampai tiga kali `wal_writer_delay` lebih lama (bawaan 0,6 detik). Sistem yang menganggur atau sehat memberi sekitar satu detik. Bila pencatatannya berhenti, nilainya naik, jadi baca kembali ke primary dengan sendirinya. Tulisan permintaan itu sendiri tidak mengubahnya, dan hanya satu jam yang dipakai. `now() - pg_last_xact_replay_timestamp()` tidak dipakai: ia naik saat primary menganggur, dan tepat setelah sebuah tulisan pada sistem yang sepi ia memberi umur tulisan sebelumnya.

Aturan ini mengandaikan standby mengikuti primary yang posisinya dicatat. Sesudah failover semua catatan dibuang, jadi ketertinggalannya mula-mula tidak diketahui; selebihnya tentang failover termasuk keputusan topologi yang masih terbuka.

`pg_stat_replication` hanya untuk operator: ia menyembunyikan sebagian besar kolom dari peran tanpa `pg_read_all_stats`, dan `replay_lag` kosong begitu standby yang menganggur sudah menyusul. Peran aplikasi tidak mendapat hak baru.

**Batas:** diusulkan 5 detik, nilai awal seperti yang lain di §2. Di atasnya, atau bila ketertinggalan tidak diketahui atau salah satu bacaan di atas gagal, baca replika kembali ke primary. Bila primary tidak sanggup, laporannya ditolak dengan 503 dan `Retry-After`. Jawaban lama tidak pernah diberikan tanpa disebutkan; umur yang disebutnya adalah ketertinggalan ini.

### Ujinya

Ia berjalan di CI terhadap primary dan standby sungguhan, sebelum baca pertama dipindah. Standby memakai `recovery_min_apply_delay = '30s'`, dan `synchronous_commit` berada di bawah `remote_apply` (dengan `remote_apply` setiap commit akan menunggu jeda itu).

**Bagian A, rute.** Pengalihan karena batas dan pengulangan di primary akan menyembunyikan daftar yang salah, jadi keduanya dimatikan di sini: pemeriksa ketertinggalan diganti dengan yang selalu menjawab "di dalam batas", dan baca replika yang gagal adalah galat.

1. Simpan sebuah catatan, cabut sebuah izin, dan pasang sebuah penahanan hukum di primary. Kueri langsung di standby harus masih menunjukkan keadaan lama; kalau tidak, ujinya tidak membuktikan apa pun.
2. Lewat aplikasi: catatan yang disimpan kembali dalam keadaan baru, izin yang dicabut ditolak, dan purge melewati baris yang ditahan.
3. **Ujinya harus bisa gagal.** Sebuah pemeriksa yang membaca catatan itu dan tidak menulis apa pun berada di primary secara bawaan dan mengembalikan nilai baru. Ditaruh di daftar replika, pemeriksa yang sama harus mengembalikan nilai lama.

Bagian A harus selesai dalam 30 detik jeda itu. Lewat dari itu, langkah 3 gagal; ia tidak lulus secara keliru.

**Bagian B, pengalihan.** Pemeriksa ketertinggalan yang asli menyala. Permintaan laporan menulis baris log keputusan, yang menahan standby selama 30 detik, jadi ujinya tidak pernah menunggu dengan mengulang laporan.

1. Tanyai standby langsung sampai ia memutar ulang posisi primary saat ini, lalu tunggu 2 detik. Satu laporan yang terdaftar harus memakai replika.
2. Tulis sekali lagi dan tunggu 10 detik tanpa permintaan apa pun: lebih dari batas, kurang dari jeda. Laporannya harus pergi ke primary.
3. Ulangi langkah 1. Laporannya memakai replika lagi, walaupun tidak ada hal lain yang ditulis.

### Terbuka untuk pemilik

- Diterima 2027-01-02 seperti diusulkan (lihat catatan keputusan di atas).
- Batas 5 detik: diterima bersama amandemen pada 2027-01-02.
- Topologinya sendiri (berapa standby, di mana, dan failover) tetap terbuka dan menunggu baseline terukur (#1283).

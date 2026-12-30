🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](legacy-ledger-pii-inventory.md)

<!-- i18n-source-hash: sha256:faa50a7a3d8aacc5b9177ba2d412b9251d39cbbc5396566eaa12b61927f87d81 -->

# Inventaris PII dan usulan retensi untuk tabel ledger warisan

> **Ini adalah usulan, bukan klaim kepatuhan hukum.** Tidak ada yang di sini mengubah ledger, descriptor, gerbang, migrasi, kode, atau data apa pun. Periode di bawah adalah usulan dengan dasar tertulis; pemilik menyetujui retensi per grup modul pada langkah berikutnya (tabel grup di bagian 6 adalah unit persetujuannya). Bila sebuah periode memerlukan keputusan bisnis atau hukum, tertulis `needs owner decision` beserta opsinya, bukan ditebak.

Isu: [#1501](https://github.com/ahliweb/awcms/issues/1501), sub-isu (1) dari epik [#1397](https://github.com/ahliweb/awcms/issues/1397). Keputusan pemilik K19.16 (24 Nov 2026) membuatnya siap. Aturan yang menjadi dasarnya: [`data-lifecycle.md`](data-lifecycle.md) bagian "Legacy tables without a descriptor: review order".

## 1. Hitung ulang (dapat direproduksi)

Jumlah tabel dibaca dari ledger di kode, tidak pernah dihitung manual.

| Butir                                      | Nilai                                                                                                                  |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Tanggal hitung ulang                       | 2026-12-31                                                                                                             |
| Commit dasar (origin/main)                 | `04312715` + Isu #1397                                                                                                 |
| Tabel ledger (`TABLES_PREDATING_THE_RULE`) | **41**                                                                                                                 |
| Keluaran gerbang                           | `bun run data-lifecycle:table-coverage:check` mencetak `41 utang warisan (hanya boleh menyusut)` pada commit yang sama |

```sh
bun scripts/data-lifecycle-ledger-inventory.ts --count    # mencetak jumlah tabel ledger
bun scripts/data-lifecycle-ledger-inventory.ts --tables   # satu nama tabel per baris
bun scripts/data-lifecycle-ledger-inventory.ts               # kolom, baris sumber sql/, klasifikasi subject-data
bun test tests/data-lifecycle-ledger-inventory.test.ts
```

Skrip (`scripts/data-lifecycle-ledger-inventory.ts`) melipat `sql/` berurutan nama berkas (CREATE TABLE, lalu ADD, DROP, dan RENAME COLUMN) dan membaca descriptor `subjectData` serta penolakan `NO_SUBJECT_DATA` yang ada. Tes membuktikan jumlahnya sama dengan panjang ledger dan setiap tabel di bagian 5 dokumen ini muncul tepat sekali, sehingga ledger yang menyusut atau bertambah membuat tes merah sampai dokumen ini diperbarui.

## 2. Konvensi

- **Vonis PII.** `yes`: sebuah kolom menyimpan data pribadi itu sendiri (nama, pengenal login, kontak, alamat IP atau hash-nya, subject IdP), atau baris mencatat sesuatu TENTANG orang yang diidentifikasi lewat id (pemberian akses, penugasan, delegasi). `no`: tidak ada kolom seperti itu; paling banyak stempel aktor (`created_by`, `deleted_by`, `requested_by`), yang tidak lagi menunjuk siapa pun setelah identitas dianonimkan (jawaban `severed_with_subject_row` di registry subject-data). `unknown`: kolom `jsonb` atau teks bebas yang isinya bergantung pada apa yang ditulis pemanggil; dicantumkan terpisah di bagian 5 beserta pertanyaan yang memutuskannya.
- **Tingkat.** T1 data pribadi langsung atau pengenal jaringan; T2 baris tentang seseorang lewat id; U tidak diketahui; T3 hanya stempel aktor; T4 tanpa kolom orang.
- **Volume.** H tumbuh bersama request, sign-in atau event; M tumbuh bersama pengguna, konten atau aksi admin; L dibatasi tenant atau konfigurasi buatan. Ini penilaian dari cara kode menulis tabel, bukan pengukuran; tidak ada database yang dibaca.
- **Peringkat.** Vonis PII dahulu (T1, T2, unknown, lalu no/T3, no/T4), kemudian sensitivitas, kemudian volume, kemudian nama.
- **Disposisi.** `descriptor`: descriptor retensi berbasis umur; `bounded`: kandidat `BOUNDED_BY_DESIGN` (tabel tidak tumbuh karena lalu lintas); `owner`: perlu keputusan pemilik sebelum keduanya.
- Field teks bebas `reason` dan `note` yang ditulis staf berwenang tentang sebuah aksi (workflow, akses, status tenant, moderasi) dapat menyebut nama orang. Field itu TIDAK diklasifikasi satu per satu sebagai unknown, karena akan menandai sebagian besar skema; pemilik boleh mengklasifikasi ulang.
- Rahasia (hash kata sandi, hash token, secret klien) dicantumkan hanya bila berdampingan dengan data pribadi; melindungi rahasia adalah soal kerahasiaan, bukan retensi.

## 3. Ringkasan

| Ukuran                                            | Tabel |
| ------------------------------------------------- | ----: |
| Tabel ledger                                      |    41 |
| PII `yes` (T1: 0, T2: 2)                          |     2 |
| PII `unknown`                                     |     1 |
| PII `no` (T3 stempel aktor: 28, T4 tidak ada: 10) |    38 |
| Disposisi `descriptor`                            |    21 |
| Disposisi `bounded`                               |    10 |
| Disposisi `owner`                                 |    10 |

## 4. Dasar retensi

Setiap periode usulan merujuk kode dasar. Periodenya adalah usulan; angka yang dikutip berasal dari kode atau dokumen repositori ini, dengan berkas dan barisnya.

_Kolom:_ Code — Basis

- **AUD:** Riwayat kontrol akses dan otorisasi. Diselaraskan dengan default audit-event 730 hari (`AUDIT_EVENT_DEFAULT_RETENTION_DAYS`, `src/modules/logging/application/audit-purge.ts:54`) dan berada di dalam pita audit_security 365-1825 hari di `data-lifecycle.md`. Opsi untuk pemilik: 1825 hari.
- **CAT:** Data katalog atau referensi yang disinkronkan dari kode atau dataset publik. Dibangun ulang pada sinkronisasi atau impor berikutnya dan tidak menampung lalu lintas, jadi tidak ada yang perlu dikadaluarsakan.
- **CFG:** Konfigurasi yang dibuat administrator, satu baris per tenant atau per item buatan, tidak pernah menumpuk karena lalu lintas. Hidup selama tenant ada. Kandidat entri `BOUNDED_BY_DESIGN` (entri yang ada memakai argumen yang sama persis).
- **CMT:** Komentar. Job `comments:retention` yang sudah ada menganonimkan penulis komentar setelah 365 hari (`COMMENTS_DEFAULT_ANONYMIZE_DAYS`, `scripts/comments-retention.ts:33`) dan sengaja menyimpan riwayat moderasi append-only (berkas yang sama, baris 5-10). Laporan penyalahgunaan semula diusulkan 365 hari yang sama, tetapi pemilik memutuskan lain pada 2026-12-09 (Isu #1690): `awcms_comments_reports` mengikuti kelas telemetri, jadi `reporter_ip_hash` dianonimkan setelah 90 hari dan barisnya dihapus 13 bulan setelah laporan diselesaikan. Pemilik juga memutuskan (2026-12-09, Isu #1933) bahwa teks bebas `detail` dikosongkan pada 90 hari yang sama, dan (2026-12-10) bahwa 90 hari itu dihitung dari hari laporan dibuat, dalam status apa pun. Kebijakan itu SUDAH ditegakkan sejak Isu #1933 (`sql/985`): tabel sudah keluar dari ledger ini dan memiliki deskriptor delegated `comments.reports`. Hash IP dan detail dikosongkan 90 hari setelah laporan dibuat, status apa pun; baris dihapus 13 bulan setelah diselesaikan; laporan open tidak pernah dihapus. `resolved_at` adalah jam penghapusan (dicap oleh trigger saat laporan menjadi reviewed atau dismissed, dijaga konsisten oleh CHECK; baris yang sudah selesai mulai dihitung pada migrasi), `comments:retention` menganonimkan (hash diganti `anonymized:<uuid>`, `detail` dikosongkan) dan menghapus sesuai itu, dan basis data mengikat `awcms_worker` pada jendela yang sama.
- **CNT:** Konten buatan. Baris aktif adalah produknya dan tidak dikadaluarsakan. Baris yang dihapus lunak ada agar dapat dipulihkan; 180 hari diusulkan sebagai jendela pemulihan (opsi: 90 atau 365). Tidak ada undang-undang yang diketahui dokumen ini yang mewajibkan menyimpan draf CMS yang dihapus; ini keputusan produk yang boleh diubah pemilik.
- **DER:** Turunan dan dapat dibangun ulang (proyeksi, indeks pencarian). Sumber kebenaran ada di tempat lain; baris dihapus bersama baris sumbernya, dan dibatasi per proyeksi atau aliran.
- **ENT:** Tabel entitas orang atau tenant. Daur hidupnya adalah daur hidup akun, bukan umur: ia dianonimkan atau dihapus lewat jalur penghapusan subject-data (ADR-0094), bukan lewat purge berbasis umur. Berapa lama akun TIDAK AKTIF boleh disimpan adalah keputusan bisnis dan hukum, sehingga ditandai needs owner decision dengan opsi 2 tahun, 5 tahun, atau sampai orang tersebut meminta penghapusan.
- **EVT:** Log event. Batas bawahnya adalah yang terpanjang dari: retensi delivery (120 hari, `DELIVERY_DEFAULT_RETENTION_DAYS`, `src/modules/domain-event-runtime/application/delivery-retention-purge.ts:46`) dan, begitu `SYNC_REPLICABLE_EVENT_TYPES` tidak kosong, waktu terlama sebuah node offline boleh absen (`/sync/pull` membaca tabel ini, ADR-0077). Karena `payload` dapat membawa data pribadi, usulannya di ujung pendek: 180 hari. Perlu keputusan pemilik antara 120, 180, dan 365.
- **HLD:** Pembukuan kepatuhan mesin lifecycle itu sendiri. Catatan hold adalah bukti bahwa aturan retensi ditangguhkan; menghapusnya berdasarkan umur dapat menghapus bukti itu, sehingga periodenya adalah keputusan pemilik.
- **OPS:** Riwayat run operasional dan telemetri. 90 sampai 180 hari, pita yang sama yang sudah dipakai repo untuk tabel sejenis (webhook delivery 90, deliveries 120, `data_lifecycle_runs` 180 di `data-lifecycle.md`).
- **REV:** Riwayat revisi konten. Tumbuh pada setiap simpan, sehingga ia tabel konten dengan volume tertinggi; batasnya (berdasarkan jumlah atau umur) adalah keputusan produk. Perlu keputusan pemilik, opsi: simpan 50 terakhir, atau 730 hari.
- **SEC:** Artefak keamanan sekali pakai dengan masa hidup menit dan tanpa peran pembuktian: jejak audit mencatat sign-in, bukan artefaknya. Diusulkan 7 hari setelah kedaluwarsa atau terpakai; 7 adalah batas bawah terendah yang dipakai descriptor repo (`retentionMinDays: 7`).
- **SES:** Catatan kredensial atau sesi. 90 hari setelah kedaluwarsa atau pencabutan, cukup untuk menyelidiki pengambilalihan akun yang dilaporkan terlambat, sementara jejak audit (730 hari) menyimpan bukti sign-in. Opsi: 30 atau 180 hari.
- **SUP:** Daftar supresi. Menghapus entri mengaktifkan kembali pengiriman ke alamat yang opt-out atau mengajukan komplain, sehingga untuk alasan itu penghapusan tidak berbasis umur. Hard bounce boleh kadaluarsa (365 hari) karena penyedia email mengevaluasi ulang alamat. Aturan opt-out adalah keputusan hukum, sehingga needs owner decision.
- **SYN:** Sinkronisasi offline. Retensi harus lebih lama dari waktu terlama node offline boleh absen dan waktu yang dibutuhkan menyelesaikan konflik; keduanya keputusan operasional (ADR-0077, `docs/awcms/08_offline_online_sync_design.md`). 90 hari untuk batch dan inbox yang sudah diproses, 365 hari untuk konflik yang sudah diselesaikan.
- **VIS:** Analitik pengunjung. Ini adalah default job yang sudah ada, `analytics:purge` (`src/modules/visitor-analytics/domain/visitor-analytics-settings.ts:69-71`): IP mentah dan snapshot login 30 hari, rollup 730 hari. Baris sesi (`awcms_visitor_sessions`) kini sudah keluar dari ledger ini: Issue #1686 memberinya descriptor dan penegakan sendiri (`sql/610`), sehingga baris sesi dianonimkan di tempat setelah 90 hari tak aktif dan dihapus setelah 13 bulan (395 hari), bukan lagi "baris sesi 90 hari". Mengusulkan sisa default itu sebagai descriptor membuat perilaku yang sudah ada terlihat, bukan hal baru.
- **WF:** Catatan workflow. Workflow menyetujui tindakan bisnis, mungkin keuangan, yang retensinya sendiri dapat bertahun-tahun (catatan terkait KUP di `data-lifecycle.md`). Karena itu periodenya mengikuti sumber daya yang diatur dan merupakan keputusan pemilik. Opsi: 1825 hari setelah selesai, 3650 hari setelah selesai, atau ikuti sumber daya yang diatur.

## 5. Inventaris berperingkat (setiap tabel ledger sekali)

Notasi sumber `[NNN:baris]` berarti `sql/NNN_*.sql` pada baris itu, pernyataan yang mendeklarasikan kolom. Untuk tabel tanpa kolom data pribadi, kurung itu adalah baris CREATE TABLE.

| Rank | Table                                    | Module group         | PII     | Tier | Vol | Personal-data columns (sql/NNN:line)                                                                                        | Subject-data today | Proposed retention                                  | Basis | Disposition |
| ---: | ---------------------------------------- | -------------------- | ------- | ---- | --- | --------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------- | ----- | ----------- |
|    1 | `awcms_workflow_task_assignments`        | workflow             | yes     | T2   | M   | tenant_user_id [013:203]; reassigned_to_tenant_user_id [013:207]                                                            | severed            | needs owner decision                                | WF    | owner       |
|    2 | `awcms_workflow_delegations`             | workflow             | yes     | T2   | L   | delegator_tenant_user_id [013:307]; delegate_tenant_user_id [013:308]; reason [013:313]                                     | severed            | needs owner decision                                | WF    | owner       |
|    3 | `awcms_workflow_instances`               | workflow             | unknown | U    | M   | facts [013:111]                                                                                                             | severed            | needs owner decision                                | WF    | owner       |
|    4 | `awcms_blog_revisions`                   | blog_content         | no      | T3   | H   | stamps: created_by_tenant_user_id [035:271]                                                                                 | severed            | follows the parent; age cap needs owner decision    | REV   | owner       |
|    5 | `awcms_business_scope_assignment_events` | identity_access      | no      | T3   | M   | stamps: actor_tenant_user_id [027:167]                                                                                      | severed            | 730 d after the event                               | AUD   | descriptor  |
|    6 | `awcms_comments_moderation_events`       | comments             | no      | T3   | M   | stamps: actor_user_id [066:169]                                                                                             | severed            | retained with its comment; no independent age purge | CMT   | bounded     |
|    7 | `awcms_workflow_decisions`               | workflow             | no      | T3   | M   | stamps: decided_by_tenant_user_id, on_behalf_of_tenant_user_id [013:272]                                                    | severed            | needs owner decision                                | WF    | owner       |
|    8 | `awcms_blog_ads`                         | blog_content         | no      | T3   | M   | stamps: deleted_by [037:142]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|    9 | `awcms_blog_redirects`                   | blog_content         | no      | T3   | M   | stamps: deleted_by [035:306]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   10 | `awcms_blog_terms`                       | blog_content         | no      | T3   | M   | stamps: deleted_by [035:206]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   11 | `awcms_reporting_reconciliation_runs`    | reporting            | no      | T3   | M   | stamps: requested_by [015:146]                                                                                              | severed            | 180 d                                               | OPS   | descriptor  |
|   12 | `awcms_seo_redirects`                    | seo_distribution     | no      | T3   | M   | stamps: created_by, updated_by, deleted_by [060:49]                                                                         | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   13 | `awcms_site_search_index_runs`           | site_search          | no      | T3   | M   | stamps: triggered_by [064:166]                                                                                              | severed            | 90 d                                                | OPS   | descriptor  |
|   14 | `awcms_theming_config_versions`          | theming              | no      | T3   | M   | stamps: created_by [033:48]                                                                                                 | severed            | no age purge; version cap needs owner decision      | CNT   | owner       |
|   15 | `awcms_theming_preview_sessions`         | theming              | no      | T3   | M   | stamps: created_by [033:182]                                                                                                | hard_delete        | 7 d after expiry                                    | SEC   | descriptor  |
|   16 | `awcms_auth_providers`                   | identity_access      | no      | T3   | L   | stamps: created_by, updated_by, deleted_by [025:52]                                                                         | severed            | no age purge; follows the tenant                    | CFG   | bounded     |
|   17 | `awcms_blog_menus`                       | blog_content         | no      | T3   | L   | stamps: deleted_by [037:52]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   18 | `awcms_blog_templates`                   | blog_content         | no      | T3   | L   | stamps: deleted_by [037:26]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   19 | `awcms_blog_widgets`                     | blog_content         | no      | T3   | L   | stamps: deleted_by [037:110]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   20 | `awcms_data_lifecycle_archive_manifests` | data_lifecycle       | no      | T3   | L   | stamps: created_by [055:119]                                                                                                | severed            | kept while the archive artifact it describes exists | HLD   | owner       |
|   21 | `awcms_domain_event_replays`             | domain_event_runtime | no      | T3   | L   | stamps: requested_by [009:269]                                                                                              | severed            | 180 d                                               | OPS   | descriptor  |
|   22 | `awcms_email_templates`                  | email                | no      | T3   | L   | stamps: created_by, updated_by, deleted_by, restored_by [014:43]                                                            | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   23 | `awcms_news_portal_ad_placements`        | blog_content         | no      | T3   | L   | stamps: deleted_by [045:19]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   24 | `awcms_news_portal_homepage_sections`    | blog_content         | no      | T3   | L   | stamps: deleted_by [044:14]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   25 | `awcms_offices`                          | tenant_admin         | no      | T3   | L   | stamps: created_by, updated_by, deleted_by, restored_by [002:20]                                                            | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   26 | `awcms_reporting_rebuild_runs`           | reporting            | no      | T3   | L   | stamps: requested_by [015:104]                                                                                              | severed            | 180 d                                               | OPS   | descriptor  |
|   27 | `awcms_reporting_scheduled_exports`      | reporting            | no      | T3   | L   | stamps: created_by, deleted_by [015:169]                                                                                    | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   28 | `awcms_roles`                            | identity_access      | no      | T3   | L   | stamps: deleted_by, restored_by [005:30]                                                                                    | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   29 | `awcms_tenant_domains`                   | tenant_domain        | no      | T3   | L   | stamps: created_by, updated_by, deleted_by [046:85]                                                                         | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   30 | `awcms_tenant_status_transitions`        | tenant_admin         | no      | T3   | L   | stamps: actor_tenant_user_id [092:32]                                                                                       | severed            | retained while the tenant row exists                | ENT   | bounded     |
|   31 | `awcms_workflow_definitions`             | workflow             | no      | T3   | L   | stamps: created_by_tenant_user_id, published_by_tenant_user_id, retired_by_tenant_user_id, deleted_by, restored_by [013:39] | severed            | kept while any instance references the version      | WF    | owner       |
|   32 | `awcms_domain_event_consumer_effects`    | domain_event_runtime | no      | T4   | H   | none [009:228]                                                                                                              | retain             | 180 d after applied_at                              | OPS   | descriptor  |
|   33 | `awcms_sync_push_batches`                | sync_storage         | no      | T4   | H   | none [010:85]                                                                                                               | retain             | 90 d                                                | SYN   | descriptor  |
|   34 | `awcms_comments_threads`                 | comments             | no      | T4   | M   | none [066:38]                                                                                                               | retain             | follows the commentable resource                    | CMT   | bounded     |
|   35 | `awcms_module_health_checks`             | module_management    | no      | T4   | M   | none [008:149]                                                                                                              | retain             | 90 d                                                | OPS   | descriptor  |
|   36 | `awcms_sync_aggregate_versions`          | sync_storage         | no      | T4   | M   | none [011:5]                                                                                                                | retain             | no age purge; one row per synced aggregate          | SYN   | bounded     |
|   37 | `awcms_visitor_daily_rollups`            | visitor_analytics    | no      | T4   | M   | none [050:164]                                                                                                              | retain             | 730 d (existing job default)                        | VIS   | descriptor  |
|   38 | `awcms_workflow_join_arrivals`           | workflow             | no      | T4   | M   | none [013:241]                                                                                                              | retain             | follows the parent instance                         | WF    | owner       |
|   39 | `awcms_workflow_tasks`                   | workflow             | no      | T4   | M   | none [013:148]                                                                                                              | retain             | follows the parent instance                         | WF    | owner       |
|   40 | `awcms_domain_event_activity_daily`      | domain_event_runtime | no      | T4   | L   | none [009:300]                                                                                                              | retain             | 730 d                                               | OPS   | descriptor  |
|   41 | `awcms_sync_nodes`                       | sync_storage         | no      | T4   | L   | none [010:6]                                                                                                                | retain             | no age purge; one row per registered node           | CFG   | bounded     |

### Tabel yang ditandai unknown

| Peringkat | Tabel                      | Pertanyaan yang memutuskannya                                                                                                                                                                  |
| --------: | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|         3 | `awcms_workflow_instances` | Apakah `facts` menyimpan field pribadi orang yang menjadi subjek workflow (nama, gaji) atau hanya id dan nominal? Diputuskan oleh `facts_schema` definisi yang benar-benar diterbitkan tenant. |

**Keputusan pemilik 2026-12-06 (Isu #1698, epik #1397): `awcms_tenants` DITAHAN.** Pemilik menerima tabel kebijakan retensi per kelas data dan mencatat dua pengecualian: baris `awcms_tenants` (kebijakan yang diusulkan: umur tenant ditambah 5 tahun) menunggu konfirmasi hukum, dan kolom `jsonb` berklasifikasi `unknown` menunggu sampling data nyata. Sampai saat itu dokumen ini TIDAK memutuskan keduanya: tidak ada deskriptor, tidak ada entri `BOUNDED_BY_DESIGN`, tidak ada purge, dan tidak ada penghapusan dari ledger untuk `awcms_tenants`; barisnya tetap di ledger dan pertanyaan di atas tetap terbuka. Sub-isu #1698 hanya memuat tabel ini, jadi tetap terbuka sampai konfirmasi hukum ada. Empat tabel `tenant_admin` lain di bagian 6 (`awcms_offices`, `awcms_tenant_status_transitions`, `awcms_setup_state`, `awcms_tenant_settings`) ber-PII `no`, bukan bagian #1698, dan tidak diubah di sini.

**Ditutup 2026-12-27 (Isu #1698, ADR-0201 bagian 3):** pemilik memutuskan masanya, 10 tahun setelah akhir tahun buku saat layanan berakhir. `awcms_tenants` kini punya deskriptor `dataLifecycle` dan sudah keluar dari ledger; paragraf di atas adalah sejarah. Penggantian nama belum dibangun.

### Dijawab 2026-12-31 (sudah keluar dari ledger)

Isu #1397: ke-33 tabel ini diusulkan `bounded` tanpa purge berbasis umur, dan skema serta kode penulisnya, atau tidak adanya kode itu, mendukung itu (`awcms_bff_clients` dan `awcms_blog_ad_placements` tidak punya penulis yang hidup). Masing-masing punya alasan di `exemptions.boundedByDesign` modulnya (`awcms_bff_clients`, yang tidak ditulis kode modul mana pun, dan `awcms_role_permissions`, yang tidak boleh disebut descriptor modul karena `access:grant-readers:check`, ada di daftar sentral `BOUNDED_BY_DESIGN`). Alasannya menyebut apa yang membatasi tabel dan apa yang masih dapat membuatnya tumbuh. Ini bukan klaim kepatuhan.

| Modul                | Tabel                                                                                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| identity_access      | `awcms_abac_policies`, `awcms_bff_clients`, `awcms_role_permissions`, `awcms_tenant_mfa_policies`                                                                                                     |
| comments             | `awcms_comments_settings`                                                                                                                                                                             |
| domain_event_runtime | `awcms_domain_event_consumer_state`                                                                                                                                                                   |
| idn_admin_regions    | `awcms_idn_region_datasets`, `awcms_idn_admin_regions`                                                                                                                                                |
| module_management    | `awcms_tenant_modules`, `awcms_module_settings`, `awcms_modules`, `awcms_module_dependencies`, `awcms_module_navigation`, `awcms_module_jobs`, `awcms_sidebar_menu_types`, `awcms_sidebar_menu_items` |
| seo_distribution     | `awcms_seo_tenant_settings`, `awcms_seo_redirect_settings`                                                                                                                                            |
| site_search          | `awcms_site_search_settings`                                                                                                                                                                          |
| theming              | `awcms_theming_tenant_state`                                                                                                                                                                          |
| blog_content         | `awcms_blog_ad_placements`, `awcms_blog_menu_items`, `awcms_blog_post_terms`, `awcms_blog_internal_tag_link_settings`, `awcms_blog_settings`, `awcms_blog_theme_settings`                             |
| data_lifecycle       | `awcms_data_lifecycle_cursors`                                                                                                                                                                        |
| media_library        | `awcms_media_library_tenant_state`                                                                                                                                                                    |
| reporting            | `awcms_reporting_projection_state`, `awcms_reporting_projection_cursors`, `awcms_reporting_projection_metrics`                                                                                        |
| tenant_admin         | `awcms_setup_state`, `awcms_tenant_settings`                                                                                                                                                          |

### Usulan bounded yang tetap di ledger

| Tabel                                                                                       | Mengapa belum dijawab                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `awcms_auth_providers`                                                                      | Penyedia yang hidup dibatasi per tenant (`AUTH_SSO_MAX_PROVIDERS_PER_TENANT`, bawaan 20), tetapi penghapusan adalah soft delete: baris yang dihapus tidak dibatasi dan menyimpan `client_secret_ciphertext` tanpa batas waktu. |
| `awcms_comments_moderation_events`                                                          | Riwayat: satu baris per tindakan moderasi, penghapusan sendiri oleh penulis, atau anonimisasi retensi, sehingga pengunjung dan sebuah job menambah baris. Tidak ada yang menghapus baris.                                      |
| `awcms_comments_threads`                                                                    | Komentar pertama pengunjung membuat thread. Thread unik per sumber daya dan locale, tetapi tidak punya foreign key ke sumber dayanya dan tidak ada kode yang menghapusnya, sehingga tetap ada setelah sumber daya itu dipurge. |
| `awcms_sync_aggregate_versions`                                                             | Satu baris per id agregat yang didorong node sync (`sql/011`): mesin yang menentukan jumlah id, dan tidak ada yang menghapus baris.                                                                                            |
| `awcms_sync_nodes`                                                                          | Request bertanda tangan dengan kode node yang belum dikenal mendaftarkan node `inactive` (`resolveOrRegisterSyncNode`), jadi barisnya bukan hanya node yang didaftarkan administrator. Tidak ada yang menghapus baris.         |
| `awcms_tenant_status_transitions`                                                           | Riwayat: satu baris per perubahan status tenant (`sql/092`), tanpa unique key atas tenant dan status, dan tanpa penghapusan.                                                                                                   |
| `awcms_offices`, `awcms_reporting_scheduled_exports`, `awcms_roles`, `awcms_tenant_domains` | Usulannya memuat masa 180 hari untuk baris yang di-soft-delete, yang perlu persetujuan dan penegakan.                                                                                                                          |

Tabel `awcms_workflow_*` juga tetap (Isu #1818).

## 6. Usulan per grup modul (unit persetujuan)

Pemilik menyetujui retensi per grup modul. Peringkat merujuk ke tabel di bagian 5. Grup ber-PII didahulukan. Kolom terakhir memetakan ke sub-isu lanjutan #1397 dengan usulan ukuran.

| Grup modul           | Tabel | PII yes atau unknown | Peringkat                       | Sub-isu | Ukuran | Persetujuan                  |
| -------------------- | ----: | -------------------: | ------------------------------- | ------- | ------ | ---------------------------- |
| visitor_analytics    |     1 |                    0 | 37                              | (2)     | S      | menunggu persetujuan pemilik |
| identity_access      |     3 |                    0 | 5, 16, 28                       | (2)     | M      | menunggu persetujuan pemilik |
| email                |     1 |                    0 | 22                              | (2)     | S      | menunggu persetujuan pemilik |
| comments             |     2 |                    0 | 6, 34                           | (2)     | S      | menunggu persetujuan pemilik |
| workflow             |     7 |                    3 | 1, 2, 3, 7, 31, 38, 39          | (2)     | M      | menunggu persetujuan pemilik |
| domain_event_runtime |     3 |                    0 | 21, 32, 40                      | (2)     | M      | menunggu persetujuan pemilik |
| sync_storage         |     3 |                    0 | 33, 36, 41                      | (2)     | M      | menunggu persetujuan pemilik |
| data_lifecycle       |     1 |                    0 | 20                              | (2)     | S      | menunggu persetujuan pemilik |
| site_search          |     1 |                    0 | 13                              | (2)     | S      | menunggu persetujuan pemilik |
| tenant_admin         |     2 |                    0 | 25, 30                          | (2)     | S      | menunggu persetujuan pemilik |
| blog_content         |     9 |                    0 | 4, 8, 9, 10, 17, 18, 19, 23, 24 | (3)     | M      | menunggu persetujuan pemilik |
| reporting            |     3 |                    0 | 11, 26, 27                      | (3)     | S      | menunggu persetujuan pemilik |
| seo_distribution     |     1 |                    0 | 12                              | (3)     | S      | menunggu persetujuan pemilik |
| theming              |     2 |                    0 | 14, 15                          | (3)     | S      | menunggu persetujuan pemilik |
| module_management    |     1 |                    0 | 35                              | (3)     | S      | menunggu persetujuan pemilik |
| tenant_domain        |     1 |                    0 | 29                              | (3)     | S      | menunggu persetujuan pemilik |

Sub-isu (2) adalah satu isu per grup modul yang memiliki tabel PII yes atau unknown; sub-isu (3) adalah satu isu per modul sisanya. S adalah perubahan kecil (beberapa descriptor dan teks README-nya); M menambah beberapa keputusan yang harus diambil pemilik lebih dulu atau jalur purge yang belum ada (sesi, challenge, dan payload event belum punya penghapusan berbasis umur; grep hitung ulang tidak menemukannya).

## 7. Yang tidak dilakukan dokumen ini

- Tidak menghapus atau menambah entri ledger, dan tidak mengubah gerbang.
- Tidak membaca database produksi; volume adalah perkiraan dari kode.
- Tidak mengklaim kepatuhan terhadap UU PDP atau hukum lain. Periodenya adalah usulan rekayasa untuk dikonfirmasi pemilik, sebaiknya dengan nasihat hukum untuk baris yang ditandai `needs owner decision`.

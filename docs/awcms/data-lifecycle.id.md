🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](data-lifecycle.md)

<!-- i18n-source-hash: sha256:53be35c72eece0b9e6cf4ae0bd169f4a68671371d9a35a9cc241eb11432fed7f -->

# Data Lifecycle — panduan operasional dan kepatuhan

> **Status dokumen (AWCMS, tahap foundation-rebuild).** Modul
> `data_lifecycle` di bawah adalah mekanisme generik yang pada base
> `awcms-mini` sudah diimplementasikan penuh (registry descriptor, mesin
> dry-run/archive/purge, legal hold, job terjadwal, test integrasi
> lengkap). Di AWCMS, **belum ada implementasi kode untuk modul ini**, dan
> belum ada satu pun descriptor tabel bervolume tinggi terdaftar karena
> belum ada modul ERP yang menghasilkan tabel semacam itu. Dokumen ini
> menjelaskan **target arsitektur dan kontrak** yang akan diporting dan
> diperluas dengan descriptor ERP begitu modul finance/inventory/HR-
> payroll dibangun. Baca klaim "sudah terdaftar"/"sudah berjalan" sebagai
> spesifikasi target, bukan status implementasi hari ini.
>
> **Catatan retensi khusus ERP.** Data finansial dan payroll pada platform
> ERP umumnya tunduk pada periode retensi hukum/pajak yang jauh lebih
> ketat dan lebih panjang daripada retensi konten CMS (mis. kewajiban
> penyimpanan bukti transaksi/pajak/pembukuan sesuai UU KUP dan peraturan
> perpajakan terkait, umumnya bertahun-tahun, seringkali melebihi retensi
> tipikal 1-5 tahun untuk log audit keamanan). Setiap descriptor untuk
> tabel finance/payroll (ledger entries, payroll records, tax invoice)
> punya minimum menurut hukum **10 tahun sejak akhir tahun buku** (4.018 hari bila
> dinyatakan dalam hari). Jangan mewarisi angka CMS/telemetry generik dari base. Masanya
> ada di [ADR-0201 bagian 3](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md#3-masa-retensi),
> alasannya di [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md);
> keduanya pembacaan proyek atas hukum, bukan nasihat hukum.

Modul `data_lifecycle` (`type: "system"`) — registry tabel
bervolume tinggi kontribusi-modul dan mesin lifecycle aman (retensi,
partisi, arsip, legal hold, purge). Dokumen ini fokus pada panduan
operasional dan pemetaan kepatuhan; detail teknis lengkap akan ada di
`src/modules/data-lifecycle/README.md` begitu modul ini diimplementasikan.

## Ringkasan modul

Base teknis AWCMS (`awcms-mini`) sudah punya pola beberapa job retensi/
purge spesifik-resource (audit log purge, analytics purge, form-draft
purge) yang masing-masing mengimplementasikan retensi/batching/audit
sendiri-sendiri. `data_lifecycle` menambah **registry kontribusi-modul**
(kontrak statis kode yang dideklarasikan tiap modul pemilik tentang tabel
bervolume tingginya sendiri) plus **mesin lifecycle aman** (dry-run
planning, bounded archive/purge, legal hold) yang beroperasi lewat
kontrak itu — tidak pernah langsung ke skema modul lain ("no shared-table
write").

## Registry descriptor (target, contoh ERP)

Setiap modul pemilik mendeklarasikan `HighVolumeTableDescriptor` di
`module.ts`-nya sendiri (`dataLifecycle` array,
`src/modules/_shared/module-contract.ts`) — nama tabel, kolom
tenant/cursor, kelas retensi + batas aman, kelayakan partisi, kebijakan
arsip, perilaku deletion, keberlakuan legal hold, index wajib, batas
batch, dan mode eksekusi (`"delegated"` — adopter mekanisme yang sudah
ada; `"generic"` — dieksekusi langsung oleh mesin ini; atau `"definer"` —
dieksekusi mesin ini lewat dua fungsi `SECURITY DEFINER`, untuk tabel yang tidak
memberi peran job hak apa pun). Descriptor
`"generic"` juga menyatakan **baris lama mana yang boleh dihapus**
(`purgeableRows`: semua, sebagian, atau tidak ada), karena umur tidak memberi tahu
apakah sebuah baris masih berlaku (Issue #2434; aturannya di
[README modul](../../src/modules/data-lifecycle/README.id.md)). Divalidasi
`bun run data-lifecycle:registry:check` (bagian `bun run check`) dan
`security:readiness`'s `checkDataLifecycleRegistryValid`.

### Tabel yang tidak punya modul pemilik ([ADR-0076](../adr/0076-infrastructure-tables-may-hold-lifecycle-descriptors.md))

Sebagian kecil tabel dimiliki **infrastruktur** (`src/lib/`), bukan modul —
sengaja, sama seperti subsistem database dan rate limit. Tabel seperti itu tidak
punya `module.ts` untuk menaruh deskriptornya, dan `ownerModuleKey` tidak
dilonggarkan untuknya: melonggarkannya akan membuat deskriptor modul yang **lupa**
menyebut pemilik berhenti menjadi kesalahan dan mulai berarti "infrastruktur".

Deskriptornya tinggal di
`src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry.ts`, memakai
`ownerPath` (direktori `src/lib/…/`) sebagai ganti `ownerModuleKey`, dan **wajib**
`executionMode: "delegated"` — mesin generik menghapus atas nama modul pemilik,
dan tabel ini tidak punya.

Yang menjaga registry itu dari menjadi tempat parkir bukan aturan tertulis:
`data-lifecycle:registry:check` memindai `src/` dengan `ownerOfFile()` — fungsi
yang sama yang dipakai `modules:table-writes:check` — dan menolak deskriptor
infrastruktur untuk tabel yang penulisnya sebuah modul, maupun untuk tabel yang
tidak ditulis siapa pun.

| Descriptor key      | Tabel                     | Owner                 | Mode        | Kelas retensi       | Jendela                          |
| ------------------- | ------------------------- | --------------------- | ----------- | ------------------- | -------------------------------- |
| `edge_cache.purges` | `awcms_edge_cache_purges` | `src/lib/edge-cache/` | `delegated` | `operational_queue` | `done` 7 hari, `failed` 180 hari |

Purge-nya dijalankan `bun run edge-cache:purge` dan menghormati legal hold atas
`edge_cache.purges` seperti setiap adopter terdelegasi lain.

Descriptor di bawah adalah **contoh target ERP** (belum terdaftar di
kode — belum ada modul finance/inventory/HR-payroll):

| Descriptor key                        | Tabel                                                                                                                                     | Owner            | Mode        | Kelas retensi           |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------- | ----------------------- |
| `logging.audit_events`                | `awcms_audit_events`                                                                                                                      | `logging`        | `delegated` | `audit_security`        |
| `finance.ledger_entries`              | `awcms_ledger_entries`                                                                                                                    | `finance`        | `delegated` | `financial_record`      |
| `hr_payroll.compensation`             | `awcms_hr_compensation` (sudah dibangun)                                                                                                  | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.periods`                  | `awcms_hr_payroll_periods` (sudah dibangun)                                                                                               | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.runs`                     | `awcms_hr_payroll_runs` (sudah dibangun)                                                                                                  | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_lines`                | `awcms_hr_payroll_run_lines` (sudah dibangun)                                                                                             | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_events`               | `awcms_hr_payroll_run_events` (sudah dibangun)                                                                                            | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_calculations`         | `awcms_hr_payroll_run_calculations` (sudah dibangun)                                                                                      | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_findings`             | `awcms_hr_payroll_run_findings` (sudah dibangun)                                                                                          | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.recovery_approvals`       | `awcms_hr_payroll_recovery_approvals` (sudah dibangun)                                                                                    | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.deduction_types`          | `awcms_hr_payroll_deduction_types` (sudah dibangun)                                                                                       | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.payout_accounts`          | `awcms_hr_payout_accounts` (sudah dibangun; setelah dipensiunkan: hanya rekening yang tidak pernah membayar yang di-purge, pada 180 hari) | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.payslips`                 | `awcms_hr_payslips` (sudah dibangun)                                                                                                      | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.payslip_notes`            | `awcms_hr_payslip_notes` (sudah dibangun)                                                                                                 | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.rule_run_decisions`       | `awcms_hr_payroll_rule_run_decisions` (sudah dibangun)                                                                                    | `hr_payroll`     | `delegated` | `financial_tax`         |
| `integration.webhook_delivery_events` | `awcms_webhook_delivery_events`                                                                                                           | `integration`    | `delegated` | `operational_telemetry` |
| `data_lifecycle.data_lifecycle_runs`  | `awcms_data_lifecycle_runs`                                                                                                               | `data_lifecycle` | `generic`   | `operational_queue`     |

## Retensi data (per descriptor)

Prinsip: **tidak ada satu periode retensi legal universal** — setiap
descriptor mendeklarasikan kelas retensi dan batas amannya sendiri,
dipetakan ke kebutuhan bisnis/kepatuhan tabel itu spesifik, bukan angka
generik yang dipaksakan ke semua data. Untuk AWCMS, ini berarti kelas
`financial_record`/`payroll_record` memakai minimum menurut hukum di catatan atas dan tidak
disalin dari kelas `audit_security`/`analytics_telemetry` warisan base.

| Descriptor                            | Default (ilustratif)                                                  | Batas aman (min–max, ilustratif) | Rasional                                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `logging.audit_events`                | 730 hari                                                              | 365–1825 hari                    | Security/audit log: 1–5 tahun sesuai kebutuhan — titik tengah rentang                                                              |
| `finance.ledger_entries`              | 10 tahun sejak akhir tahun buku                                       | minimum 4.018 hari               | UU 8/1997 Pasal 11(1), KUP Pasal 28(11). Diputuskan, belum dibangun                                                                |
| `hr_payroll.*`                        | sampai 10 tahun setelah akhir tahun buku saat hubungan kerja berakhir | minimum 4.018 hari               | Keputusan pemilik 27 Desember 2026. Diputuskan, belum dibangun (#1447)                                                             |
| `integration.webhook_delivery_events` | 90 hari                                                               | 7–730 hari                       | Telemetry integrasi eksternal (payment gateway/marketplace/logistik) — retensi jauh lebih pendek dari data finansial itu sendiri   |
| `data_lifecycle.data_lifecycle_runs`  | 180 hari                                                              | 30–1825 hari                     | Riwayat eksekusi lifecycle ITU SENDIRI adalah bukti kepatuhan (ISO 27001/22301) — retensi menengah, diarsipkan sebelum purge fisik |

`retentionDaysOverride` (dry-run on-demand, `POST
/api/v1/data-lifecycle/dry-run`) selalu di-clamp ke `[retentionMinDays,
retentionMaxDays]` descriptor — operator tidak bisa memaksa retensi di
luar batas aman yang dideklarasikan pemilik tabel, dan **legal hold
tetap menang** di atas override apa pun (lihat §Legal hold).

### Riwayat run, rollup, dan sesi pratinjau (Isu #1397)

Menurut keputusan pemilik 31 Desember 2026 baris-baris ini punya masa simpan.
Masanya dihitung dari kolom yang disebut; legal hold atas deskriptor atau tenant
menghentikan purge.

| Deskriptor                                | Disimpan | Dihitung dari                   | Baris tetap tinggal                                 |
| ----------------------------------------- | -------- | ------------------------------- | --------------------------------------------------- |
| `site_search.index_runs`                  | 90 hari  | `finished_at`                   | selama run berstatus `running`                      |
| `sync_storage.sync_push_batches`          | 90 hari  | `created_at`                    |                                                     |
| `reporting.rebuild_runs`                  | 180 hari | `completed_at`                  | selama run berstatus `running`                      |
| `reporting.reconciliation_runs`           | 180 hari | `executed_at`                   |                                                     |
| `domain_event_runtime.consumer_effects`   | 180 hari | `applied_at`                    | selama delivery event itu ke consumer itu masih ada |
| `domain_event_runtime.activity_daily`     | 730 hari | `activity_date`                 |                                                     |
| `theming.preview_sessions`                | 7 hari   | `expires_at`                    |                                                     |
| `visitor_analytics.visitor_daily_rollups` | 730 hari | `date` (oleh `analytics:purge`) |                                                     |

- Node sync yang mengirim ulang batch push setelah 90 hari diproses sebagai batch
  baru. Baris inbox-nya juga dihapus pada hari ke-90.
- `VISITOR_ANALYTICS_ROLLUP_RETENTION_DAYS` tetap menentukan jendela total
  harian; bawaannya 730.

**Langkah deploy untuk `sql/1430`: tahan purge sampai Anda melihat hasilnya.**
Run pertama rilis baru menghapus semua yang lebih tua dari masanya, dan tidak ada
yang diarsipkan. Lakukan berurutan:

1. Jeda baris cron yang menjalankan `data-lifecycle:archive-purge`
   (`deploy/cron/awcms.crontab` atau `ops/awcms-jobs.crontab`), atau timer systemd
   atau task platform yang Anda pasang untuknya, dan biarkan yang sedang berjalan
   selesai.
2. Deploy rilisnya dan jalankan migrasi.
3. Jalankan `bun run data-lifecycle:archive-purge --dry-run`, lalu baca hitungannya
   untuk setiap tenant, dengan tenant diatur (`app.current_tenant_id`):

   ```sql
   SELECT DISTINCT ON (descriptor_key) descriptor_key, eligible_count, held_count
   FROM awcms_data_lifecycle_runs
   WHERE run_type = 'dry_run'
   ORDER BY descriptor_key, created_at DESC;
   ```

4. Pasang legal hold atas yang harus tetap ada; sebuah hold milik satu tenant.
   Untuk menyimpan apa yang dikirim node sync, tahan ketiganya:
   `sync_storage.sync_inbox`, `sync_storage.sync_conflicts`, dan
   `sync_storage.sync_push_batches`, atau seluruh tenant. Hold atas dua yang
   pertama tidak menyimpan batch push.
5. Kembalikan baris cron.

Database juga menolak penghapusan oleh worker atas batch push yang lebih muda dari
90 hari, dan atas penanda efek yang lebih muda dari 180 hari atau masih punya
delivery (`sql/1430`, di-pin oleh `security:readiness`).

### Konten dan konfigurasi yang dihapus dan revisi (Isu #1397)

Menurut keputusan pemilik 31 Desember 2026. Legal hold atas deskriptor atau
tenant menghentikan purge.

**Baris soft delete, 180 hari setelah `deleted_at`.** Baris yang masih hidup atau
sudah dipulihkan tidak punya `deleted_at` dan tidak pernah dihapus. Baris yang
sudah dipurge tidak dapat dipulihkan.

| Deskriptor                                   | Baris yang dihapus tetap tinggal               |
| -------------------------------------------- | ---------------------------------------------- |
| `blog_content.blog_ads`                      | selama ada penempatan iklan yang merujuknya    |
| `blog_content.blog_menus`                    | selama masih punya item menu                   |
| `blog_content.blog_terms`                    | selama ada post atau term anak yang merujuknya |
| `blog_content.blog_redirects`                |                                                |
| `blog_content.blog_templates`                |                                                |
| `blog_content.blog_widgets`                  |                                                |
| `blog_content.news_portal_ad_placements`     | selama iklan lama asal ingest-nya masih ada    |
| `blog_content.news_portal_homepage_sections` |                                                |
| `seo_distribution.redirects`                 |                                                |
| `email.templates`                            |                                                |
| `reporting.scheduled_exports`                | selama salah satu run ekspornya masih ada      |
| `identity_access.auth_providers`             | selama ada proses masuk atau tautan dibatasi   |
| `tenant_domain.tenant_domains`               | selama ada sumber website yang mencantumkannya |

Dua yang terakhir adalah purge definer (lihat di bawah).

- **Baris lain.** `blog_content.blog_revisions` menyimpan 50 revisi terbaru tiap
  post; yang lebih lama dihapus setelah berumur satu hari juga. Semua revisi page
  tetap ada.
- **Secret penyedia SSO yang dihapus** dikosongkan dalam pernyataan yang sama
  dengan penghapusannya. `sql/1450` juga mengosongkannya untuk penyedia yang
  dihapus sebelumnya. Barisnya tetap ada sampai 180 hari di atas terlewati.
- **Tiga riwayat append-only diarsipkan lalu dihapus** (keputusan pemilik
  2 Januari 2027; menggantikan keputusan 1 Januari 2027 untuk menyimpannya
  selamanya). Lihat "Riwayat append-only" di bawah.
- **Disimpan menurut keputusan pemilik 1 Januari 2027,** sebagai pengecualian
  dari 180 hari: role yang dihapus (`identity_access.roles`) dan kantor yang
  dihapus (`tenant_admin.offices`), yang masih disebut catatan lain; menu yang
  dihapus tetapi masih punya item dan iklan yang dihapus tetapi masih punya
  penempatan. Semua revisi page disimpan.
- **Health check modul, 90 hari** setelah `checked_at`
  (`module_management.module_health_checks`, purge definer). Ini satu tabel
  global tanpa kolom tenant, sehingga berjalan sekali per run job. Tidak ada
  legal hold yang menjangkaunya (lihat "Legal hold").
- Riwayat workflow tidak dipurge mesin ini: ia punya job sendiri, dan `sql/1480`
  menetapkan periodenya 1.825 hari (lihat "Catatan persetujuan workflow").

**Langkah deploy untuk `sql/1450`: tahan purge sampai Anda melihat hasilnya,**
dengan lima langkah yang sama seperti untuk `sql/1430` di atas. Run pertama
menghapus setiap baris yang dihapus lebih dari 180 hari lalu dan setiap revisi
post di luar 50 terbaru. Menjalankan migrasinya saja sudah memusnahkan secret
tersimpan dari penyedia yang telah dihapus. Database menolak penghapusan oleh
worker atas baris hidup atau yang dihapus kurang dari 180 hari lalu, dan atas
revisi yang termasuk 50 terbaru atau milik page.

Dua batas yang perlu direncanakan:

- Antara migrasi dan peluncuran kode baru, atau setelah rollback kode,
  menghapus penyedia SSO yang punya secret tersimpan akan gagal: kode lama
  mempertahankan secret dan check yang baru menolak baris itu. Tidak ada yang
  berubah; luncurkan kode baru lalu hapus lagi.
- Legal hold atas `blog_content.blog_posts` tidak mencakup revisi. Untuk
  menyimpannya, tahan juga `blog_content.blog_revisions`, atau seluruh tenant.

### Purge definer (Isu #1397)

Baris tabel-tabel ini dihapus lewat fungsi, bukan dengan hak peran job
(`sql/1610`, `sql/1620`, `sql/1630`): penyedia SSO yang dihapus beserta tautan identitas
eksternalnya dan domain tenant yang dihapus (180 hari setelah `deleted_at`), serta
health check modul (90 hari setelah `checked_at`).

| Tabel                        | Fungsi                                                                 | Peran pemilik                |
| ---------------------------- | ---------------------------------------------------------------------- | ---------------------------- |
| `awcms_auth_providers`       | `awcms_auth_providers_retention_{count,purge,held_count,linked_count}` | `awcms_auth_provider_purger` |
| `awcms_tenant_domains`       | `awcms_tenant_domains_retention_{count,purge}`                         | `awcms_tenant_domain_purger` |
| `awcms_module_health_checks` | `awcms_module_health_checks_retention_{count,purge}`                   | `awcms_module_health_purger` |

- **Tidak ada hak baru untuk peran job.** `awcms_worker` mendapat `EXECUTE` atas
  fungsi-fungsi itu dan tidak mendapat apa pun atas tabelnya. Tiap peran pemilik
  tidak bisa login dan hanya membaca kolom yang dibandingkan fungsinya. Ia hanya
  menghapus dari satu tabelnya; peran penyedia juga menghapus dari
  `awcms_external_identities`. `security:readiness` mem-pin fungsi dan peran itu.
- **Database memegang batas umur.** Fungsi menurunkan cutoff apa pun menjadi
  paling lambat 180 atau 90 hari sebelum sekarang, menghapus paling banyak 1.000
  baris per panggilan, dan fungsi tenant menolak panggilan yang tenantnya bukan
  tenant sesi.
- **Tautan identitas eksternal** (keputusan pemilik 2 Januari 2027, `sql/1620`).
  Tautan milik penyedia yang dihapus ikut dihapus bersamanya, 180 hari setelah
  penghapusan, dihitung pada penyedianya. Tautan milik penyedia yang masih hidup
  atau milik tenant lain tidak dapat dihapus oleh fungsi-fungsi ini. Tautan ke
  penyedia yang dihapus sudah tidak bisa memasukkan siapa pun: penyedia yang
  dihapus tidak dapat dipulihkan, dan penyedia baru mendapat id baru. Satu batch
  mengambil tautan dulu, lalu penyedia yang tidak punya tautan.
- **Yang tetap tinggal.** Penyedia SSO yang dihapus beserta tautannya tetap ada
  selama ada permintaan masuk yang merujuk penyedia itu. Domain yang dihapus
  tetap ada selama masih dicantumkan sumber website.
- **Hold.** Legal hold atas deskriptor atau tenant menghentikan kedua purge
  tenant; untuk penyedia, itu mencakup tautannya juga. Hold ditanyakan dua kali:
  oleh engine di bawah kunci retensi tenant, dan oleh fungsi purge itu sendiri,
  sehingga panggilan langsung tidak menghapus apa pun milik tenant yang ditahan.
- **Hold atas data identitas** (keputusan pemilik 2 Januari 2027, `sql/1630`).
  Tautan adalah data identitas, jadi hold aktif apa pun atas kunci `identity_access.*` (misalnya `identity_access.sessions` atau `identity_access.auth_providers`) atau
  atas tenant menahannya, sama seperti pada penghapusan akun. Tautan yang ditahan mempertahankan penyedianya. Penyedia
  tanpa tautan tetap hanya menunggu hold atas `identity_access.auth_providers`
  atau atas tenant. Hold seperti itu diterapkan oleh fungsinya: purge membiarkan
  tautannya, dan dry run menghitung tautan beserta penyedianya sebagai ditahan.
- Tautan milik orang yang pemrosesannya dibatasi, atau yang memintanya, juga
  tetap ada
  ([ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md)),
  demikian pula penyedianya; tautan lain tetap dihapus. Tautan yang identitasnya
  tidak ditemukan di tenant itu tetap ada. Baris lain tabel-tabel ini hanya
  menyebut orang sebagai administrator yang bertindak, dan ADR-0203 menahan untuk
  pelaku hanya pada tiga riwayat yang diarsipkan.
- **Dry run.** `eligibleCount` memuat penyedia dan tautan, `linkedCount` tautan
  di antaranya, `heldCount` yang ditahan pembatasan atau legal hold. Dry run job
  terjadwal mencatat jumlah yang memenuhi syarat dan yang ditahan, bukan
  `linkedCount`.
- **Yang dicatat sebuah purge.** Catatan run memuat satu jumlah terhapus,
  penyedia dan tautan bersama. Audit event tiap batch juga menyebut jumlah tautan
  yang dihapus (`purgedLinkedCount`).
- `awcms_app` juga boleh menjalankan fungsi itu: ia melayani API dry-run, dan job
  tersambung sebagai peran itu bila `WORKER_DATABASE_URL` tidak diatur. Peran itu
  juga masih memegang `DELETE`-nya sendiri atas tabel-tabel itu (default privilege
  `sql/019`); fungsi, batas umur, dan hold-nya tidak membatasi hak itu.
- Cutoff `NULL` ditolak.

**Langkah deploy untuk `sql/1610`, `sql/1620`, dan `sql/1630`: tahan purge sampai Anda melihat
hasilnya,** dengan lima langkah yang sama seperti untuk `sql/1430` di atas. Run
pertama menghapus setiap penyedia yang dihapus lebih dari 180 hari lalu beserta
tautan identitas eksternalnya, setiap domain yang dihapus selama itu dan tidak
dicantumkan apa pun, serta setiap health check yang lebih tua dari 90 hari.
Tautan yang sudah dihapus tidak dapat dipulihkan kecuali dari backup. Legal hold
tidak dapat menahan health check: salin yang harus disimpan sebelum melanjutkan
job.

Sebelum melanjutkannya:

- **Periksa legal hold setiap tenant.** Daftarkan hold yang aktif
  (`GET /api/v1/data-lifecycle/legal-holds?status=active`, atau layar Data
  Lifecycle). Setelah `sql/1630` diterapkan, hold atas seluruh tenant atau atas
  kunci `identity_access.*` (seperti `identity_access.sessions` atau
  `identity_access.auth_providers`) menahan tautan ini, jadi tidak perlu hold
  tambahan untuknya.
- **Jalankan dulu backfill nama tampilan bila masih tertunda**
  (`bun run identity-access:sso-jit-display-name:backfill`, lalu `--commit`). Ia
  menemukan akun dari proses masuk SSO pertama lewat tautannya (lihat
  [`environments.md`](environments.id.md)).

### Riwayat append-only

| Deskriptor                                         | Periode  | Umur dihitung dari |
| -------------------------------------------------- | -------- | ------------------ |
| `identity_access.business_scope_assignment_events` | 730 hari | `occurred_at`      |
| `tenant_admin.tenant_status_transitions`           | 730 hari | `created_at`       |
| `domain_event_runtime.event_replays`               | 180 hari | `created_at`       |

`data-lifecycle:archive-purge` menulis baris yang jatuh tempo ke JSONL, membaca
berkasnya kembali, dan membandingkan checksum-nya. Baru sesudah itu baris
ditandai (`archived_at`), manifest dicatat sebagai `verified`, dan baris yang
bertanda dihapus. Di database (`sql/1590`):

- hanya `awcms_worker` yang dapat menghapus, dan kebijakan restrictive hanya
  mengizinkannya menghapus baris bertanda yang sudah lewat periodenya;
- role aplikasi dapat membaca dan menyisipkan. Ia tidak dapat mengubah atau
  menghapus, dan tidak dapat menyisipkan baris yang sudah bertanda.

Legal hold menghentikan penyalinan maupun penghapusan. **Tanpa penyimpanan arsip
tidak ada yang disalin atau dihapus**, dan begitu ada baris yang jatuh tempo job
berakhir `partial` dan menyebutnya. Penyimpanan itu dianggap ada hanya bila
`DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` diisi dan root-nya memuat berkas bernama
`.awcms-archive-store`, yang dibuat operator. Job tidak pernah membuat berkas itu,
juga tidak membuat root untuk tabel-tabel ini, sehingga direktori yang belum
di-mount atau sudah terhapus tidak lolos sebagai penyimpanan. Penulisan atau
verifikasi yang gagal juga tidak menghapus apa pun.

Artefak dibaca kembali sekali lagi tepat sebelum penghapusan. Baris yang ditandai
oleh run sebelumnya hanya dihapus bila setiap manifest yang rentang cursor-nya
memuatnya masih terverifikasi. Berkas yang hilang atau berubah mempertahankan
barisnya, job berakhir `partial` dan mencatat log
`data_lifecycle.archive_cover_broken`. Pulihkan berkasnya dari cadangan; run
berikutnya lalu menghapus barisnya.

Adapter lokal membuat direktori dengan mode 0700 dan berkas dengan mode 0600.

Yang berubah karena penghapusan:

- Keadaan sekarang tidak dibaca dari tabel-tabel ini: penugasan ada di
  `awcms_business_scope_assignments`, status tenant di `awcms_tenants`.
- Catatan replay menahan delivery-nya dari purge. Setelah catatan itu tiada,
  replay delivery yang sudah selesai dapat dipurge. Delivery asal yang
  dead-letter tidak pernah.
- Ekspor data seseorang tidak lagi memuat baris yang sudah diarsipkan.
- Berkas arsip tidak dihapus oleh job mana pun. Menurut keputusan pemilik 2
  Januari 2027, untuk sekarang berkas itu disimpan tanpa batas waktu.

**Pembatasan pemrosesan juga menahan baris ini** (keputusan pemilik 2 Januari
2027, [ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md)
bagian 7 butir 12). Sejak permintaan dicatat sampai ditolak, ditutup, atau
dicabut, baris yang menyebut orang itu tidak disalin dan tidak dihapus, baik ia
yang bertindak maupun yang dikenai tindakan:

| Deskriptor                                         | Ditahan oleh                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------- |
| `identity_access.business_scope_assignment_events` | akun yang bertindak, dan akun pemilik penugasannya               |
| `tenant_admin.tenant_status_transitions`           | operator yang bertindak, dibatasi di tenant operator itu sendiri |
| `domain_event_runtime.event_replays`               | akun yang meminta replay                                         |

- Dry run dan riwayat run menghitung baris itu sebagai `heldCount`. Baris lain
  pada batch yang sama tetap diproses.
- Deskriptor menyatakannya sebagai `restrictionHolds`. Syaratnya hanya ada di
  pernyataan job; kebijakan database `sql/1590` tidak bertanya.
- Operator adalah akun tenant platform. Job membaca pembatasan tenant itu dengan
  konteks dan kunci retensi tenant itu sendiri, hanya untuk akun yang disebut
  barisnya. Diterima pemilik: lewat dry run, admin tenant mungkin dapat
  mengenali bahwa seorang operator platform tertentu punya permintaan pembatasan
  yang terbuka. Catatan dan alasannya tidak ditampilkan.
- Akun yang tidak ditemukan mempertahankan barisnya. Akun yang penghapusannya
  sudah selesai tidak.
- Berkas arsip yang ditulis sebelum permintaan tidak diubah. Permintaan yang
  dicatat saat sebuah pass arsip sedang berjalan masih mungkin mendapati barisnya
  sudah disalin; barisnya tidak dihapus.

**Langkah deploy untuk `sql/1590`.**

1. Buat root arsip di penyimpanan persisten, cadangkan bersama database, dan
   taruh berkas penanda di dalamnya. Dengan `ops/run-job.sh` root harus berada di
   bawah `var/`, yaitu volume yang di-mount; bila tidak, runner menolak job. Untuk
   direktori data dan user job bawaan:

   ```bash
   install -d -m 0700 -o 1000 -g 1000 /var/lib/awcms-jobs/data-lifecycle-archive
   install -m 0600 -o 1000 -g 1000 /dev/null \
     /var/lib/awcms-jobs/data-lifecycle-archive/.awcms-archive-store
   ```

   Lalu set `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH=./var/data-lifecycle-archive` untuk
   job. Bawaan tidak dihitung, walaupun nilainya sama. Runner tidak dapat
   mengetahui apakah direktori data itu sendiri bertahan setelah reboot.

2. Luncurkan rilis dan terapkan migrasi.
3. Jalankan `bun run data-lifecycle:archive-purge --dry-run`, baca jumlah ketiga
   deskriptor, dan pasang legal hold pada yang harus tetap ada.
4. Biarkan job berjalan, lalu periksa bahwa manifest-nya `verified` dan
   berkasnya ada.

### Catatan keuangan: 4018 hari (Issue #1447)

Menurut keputusan pemilik 27 Desember 2026 (bacaan proyek atas undang-undang,
bukan nasihat hukum), catatan keuangan disimpan 10 tahun dihitung dari akhir
tahun buku barisnya, yaitu sampai 4018 hari. Deskriptor `financial_tax` milik
`hr_workforce`, `inventory`, dan `procurement` memakai angka itu sebagai minimum,
bawaan, dan maksimum; tidak ada yang menghapusnya. `tax.snapshots`, yang memang
dihapus oleh purge generik, memakainya sebagai minimum, dengan bawaan dua hari
lebih lambat (4020) dan maksimum 4383; `sql/1130` menolak penghapusan kecuali
`created_at` dan `tax_date` keduanya cukup tua. Registry menolak deskriptor
`financial_tax` modul mana pun yang minimum atau bawaannya lebih rendah. Periode
yang dimulai dari peristiwa lain, seperti berakhirnya hubungan kerja, tidak
dinyatakan oleh angka ini: `hr_workforce.employments` dan `.employment_terms`
tidak punya batas atas 4018 hari, dan purge di kemudian hari harus menghitung
periodenya sendiri.

### Tabel warisan tanpa descriptor: urutan peninjauan (keputusan pemilik, 2026-11-20)

Gerbang cakupan tabel (`bun run data-lifecycle:table-coverage:check`) menyimpan **ledger yang hanya boleh menyusut** berisi tabel yang mendahului aturan descriptor (102 pada 2026-11-20 menurut audit tanggal itu; hitung ulang dengan gerbang sebelum mengutip angka). Pemilik memutuskan urutan peninjauan utang itu:

1. **Tabel dengan kolom yang menyimpan data pribadi (PII) lebih dulu**, karena membawa paparan privasi (Undang-Undang Pelindungan Data Pribadi, UU PDP; lihat §Pemetaan kepatuhan). Langkah pertama adalah inventaris tabel warisan mana yang menyimpan data pribadi, diambil dari skema dan klasifikasi data subjek yang sudah ada, bukan ditebak dari nama.
2. **Sisanya bertahap, modul demi modul**, saat tiap modul berikutnya dikerjakan.

Aturan yang tidak berubah: ledger hanya boleh menyusut; tidak ada gerbang baru untuk ini; tabel yang sudah ditinjau mendapat descriptor dengan alasan tertulis, atau entri bounded-by-design atau pengecualian yang terdokumentasi, di PR yang sama yang menghapusnya dari ledger. Peninjauan memutuskan retensi dan tidak menghapus data produksi. Catatan ini prioritas, bukan klaim kepatuhan. Dilacak oleh epik #1397.

## Penghapusan otomatis dan siapa yang diberi tahu

Mulai 16 Januari 2027 seseorang harus diberi tahu sebelum dan sesudah penghapusan otomatis
(PP 33/2026, Pasal 87; ini bacaan proyek sendiri, bukan nasihat hukum, lihat
[`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md) CRM-4). Menurut
keputusan pemilik tanggal 27 Desember 2026, tiga penghapusan disertai pesan. Penghapusan
lain disebut di kebijakan privasi dengan masa pastinya, dan tidak ada yang dikirimi pesan
tentangnya.

| Penghapusan                                                         | Siapa yang diberi tahu                                                     |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Profil tanpa akun, 90 hari setelah seseorang menghapusnya           | Orangnya, lewat email, sebelum dan sesudah (#2405)                         |
| Akun, 90 hari setelah dinonaktifkan dan setelah disetujui seseorang | Pemegang akun, lewat email, sebelum dan sesudah (#2405)                    |
| Prospek: `crm_leads.leads` 365                                      | Modul produk mengirim kedua pesan; `CrmLeadPort` menyebut orangnya (#2378) |

Angka di belakang nama adalah masa bawaan dalam hari; tenant boleh mengubahnya dalam batas
descriptor. **Descriptor baru membutuhkan keputusan tentang pemberitahuannya, lalu tempat
di daftar ini**: tanpa itu `tests/erasure-notices.test.ts` gagal.

Hanya disebut di kebijakan privasi:

- **Pengunjung, pelanggan, dan pengirim:** `visitor_analytics.visit_events` 90, `visitor_analytics.visitor_sessions` 395, `site_search.query_log` 30, `newsletter.subscribers` 30, `comments.abuse_events` 30, `comments.reply_subscriptions` 365, `comments.comments` 365, `comments.reports` 395, `website_engagement.submissions` 180, `telegram_engagement.inbound` 7, `telegram_engagement.messages` 30, `crm_follow_up.tasks` 365, `crm_follow_up.task_actions` 365, `crm_follow_up.notifications` 365, `omnichannel_inbox.conversations` 365, `omnichannel_inbox.activity` 365, `omnichannel_inbox.conversation_tags` 365, `omnichannel_inbox.notes` 365, `omnichannel_inbox.sla_summaries` 365
- **Akun dan karyawan:** `identity_access.public_form_challenge_burns` 1, `identity_access.password_reset_tokens` 7, `identity_access.passkey_challenges` 1, `identity_access.registration_requests` 90, `identity_access.invitations` 90, `identity_access.delegated_access_grants` 365, `identity_access.abac_decision_logs` 365, `identity_access.sessions` 30, `identity_access.mfa_challenges` 30, `identity_access.session_handoff_codes` 30, `identity_access.oidc_auth_requests` 30, `email.test_recipients` 180, `reporting.export_runs` 1, `form_drafts.form_drafts` 30, `push_delivery.subscriptions` 180, `hr_workforce.attendance_location_evidence` 90, `hr_workforce.group_aggregates` 90, `hr_commission.intents` 30, `telegram_delivery.bindings` 90, `telegram_delivery.link_codes` 1
- **Log, antrean, catatan penghapusan, dan salinan lain:** `logging.audit_events` 730, `domain_event_runtime.deliveries` 120, `domain_event_runtime.idempotency_keys` 30, `domain_event_runtime.events` 120, `sync_storage.object_sync_queue` 90, `sync_storage.sync_inbox` 90, `sync_storage.sync_conflicts` 90, `email.delivery_attempts` 30, `email.messages` 90, `email.provider_events` 90, `media_library.news_media_objects` 180, `media_library.news_media_purge_tombstones` 30, `data_lifecycle.executed_erasures` 400, `data_lifecycle.erasure_notices` 2555, `data_lifecycle.subject_requests` 2555, `tax.snapshots` 4020, `push_delivery.messages` 30, `push_delivery.delivery_attempts` 30, `whatsapp_delivery.messages` 30, `whatsapp_delivery.delivery_attempts` 30, `whatsapp_delivery.service_windows` 2, `whatsapp_delivery.webhook_receipts` 8, `whatsapp_delivery.media_requests` 8, `telegram_delivery.messages` 14, `telegram_delivery.delivery_attempts` 14, `social_publishing.publications` 730, `social_publishing.jobs` 730, `social_publishing.attempts` 730

Tanpa pemberitahuan, karena tidak ada data tentang orang yang dihapus otomatis:

- **Catatan tentang sistem dan halaman; sebagian menyebut administrator yang bertindak:** `data_lifecycle.data_lifecycle_runs` 180, `seo_distribution.not_found_observations` 30, `site_search.index_failures` 90, `omes_control.health_snapshots` 30, `omes_control.jobs` 60, `omes_control.audit_projections` 730, `omes_control.servers` 365, `omes_control.enrollments` 30, `omes_control.deployments` 180, `omes_control.operation_requests` 60, `omes_control.backup_snapshots` 90, `omes_control.worker_nonces` 1, `sync_storage.sync_node_nonces` 1, `omes_control.worker_results` 730, `omes_control.ai_privacy_posture` 730, `omes_control.ai_egress_approvals` 730, `omes_control.hermes_orchestration_trees` 30, `omes_control.hermes_orchestration_events` 90, `omes_control.repository_progress_config` 365, `omes_control.repository_progress` 30, `site_search.index_runs` 90, `sync_storage.sync_push_batches` 90, `reporting.rebuild_runs` 180, `reporting.reconciliation_runs` 180, `domain_event_runtime.consumer_effects` 180, `domain_event_runtime.activity_daily` 730, `theming.preview_sessions` 7, `visitor_analytics.visitor_daily_rollups` 730, `blog_content.blog_ads` 180, `blog_content.blog_menus` 180, `blog_content.blog_terms` 180, `blog_content.blog_redirects` 180, `blog_content.blog_templates` 180, `blog_content.blog_widgets` 180, `blog_content.news_portal_ad_placements` 180, `blog_content.news_portal_homepage_sections` 180, `seo_distribution.redirects` 180, `email.templates` 180, `reporting.scheduled_exports` 180, `identity_access.auth_providers` 180, `tenant_domain.tenant_domains` 180, `module_management.module_health_checks` 90, `blog_content.blog_revisions` 1, `identity_access.business_scope_assignment_events` 730, `tenant_admin.tenant_status_transitions` 730, `domain_event_runtime.event_replays` 180 (ketiga yang terakhir sesudah disalin ke arsip)
- **Tidak ada job yang menghapusnya; sebagian boleh dihapus seseorang di layar:** `tenant_admin.tenants` 4018, `blog_content.blog_institutions` 365, `blog_content.blog_post_institutions` 365, `blog_content.blog_posts` 365, `blog_content.blog_pages` 365, `inventory.movements` 4018, `inventory.low_stock_signals` 3650, `inventory.locations` 3650, `inventory.settings` 3650, `inventory.balances` 4018, `procurement.documents` 4018, `procurement.document_lines` 4018, `procurement.document_movements` 4018, `procurement.document_events` 3650, `procurement.suppliers` 3650, `procurement.supplier_labels` 3650, `procurement.supplier_identifiers` 3650, `procurement.settings` 3650, `hr_workforce.employments` 4018, `hr_workforce.employment_terms` 4018, `hr_workforce.shift_templates` 3650, `hr_workforce.shift_assignments` 4018, `hr_workforce.attendance_events` 4018, `hr_workforce.attendance_corrections` 4018, `hr_workforce.geofences` 3650, `hr_workforce.geolocation_notices` 3650, `hr_workforce.geolocation_notice_acknowledgements` 4018, `hr_workforce.geolocation_settings` 3650, `hr_workforce.settings` 3650, `whatsapp_delivery.consents` 3650, `whatsapp_delivery.suppressions` 3650, `booking.settings` 1095, `booking.resource_pools` 1095, `booking.resources` 1095, `booking.resource_units` 1095, `booking.service_offerings` 1095, `booking.schedules` 1095, `booking.schedule_exceptions` 1095, `booking.resource_blocks` 1095, `booking.reservations` 1095, `booking.reservation_items` 1095, `booking.resource_allocations` 1095, `booking.staff_assignments` 1095, `booking.reminder_intents` 1095, `booking.reservation_events` 1095, `hr_commission.intake_settings` 1095, `hr_payroll.compensation` 4018, `hr_payroll.payout_accounts` 4018, `hr_payroll.periods` 4018, `hr_payroll.runs` 4018, `hr_payroll.run_lines` 4018, `hr_payroll.run_events` 4018, `hr_payroll.run_calculations` 4018, `hr_payroll.run_findings` 4018, `hr_payroll.recovery_approvals` 4018, `hr_payroll.deduction_types` 4018, `hr_payroll.rule_run_decisions` 4018, `hr_payroll.payslips` 4018, `hr_payroll.payslip_notes` 4018, `hr_payroll.settings` 3650, `telegram_delivery.settings` 3650, `crm_leads.contact_link_evidence` 3650, `telegram_engagement.endpoints` 3650, `telegram_engagement.contacts` 3650, `telegram_engagement.consents` 3650, `omnichannel_inbox.tags` 365, `omnichannel_inbox.sla_policies` 365, `identity_access.roles` 180, `tenant_admin.offices` 180 (disimpan selamanya, apa pun angkanya)

Pengenal yang dihapus sendiri, tanpa profilnya, juga dihapus permanen setelah 90 hari.
Saat ini tidak ada kode yang menghapus pengenal seperti itu, jadi tidak ada
pemberitahuannya.

### Email tentang profil yang dihapus

- `data-lifecycle:erasure-notices:queue` berjalan setiap hari dan menulis kepada orangnya
  mulai 7 hari sebelum tanggalnya. Penghapusan menunggu paling sedikit 72 jam setelah email
  masuk antrean; basis data menolaknya bila lebih awal (`sql/1191`). Email kedua masuk
  antrean dalam transaksi yang menghapus.
- Basis data menjaga 72 jam itu sejak sebuah email masuk antrean. Basis data melihat sendiri
  bahwa tidak ada alamat, bahwa organisasinya tidak aktif, atau bahwa profilnya sebuah
  organisasi. Bahwa sebuah alamat diblokir atau email dimatikan adalah keterangan dari job.
- **Masuk antrean belum berarti sampai.** Email yang terpental tidak menghentikan
  penghapusan.
- Orang yang tidak dapat diberi tahu dihapus tepat waktu, dan alasannya dihitung: tidak ada
  alamat email, alamat diblokir administrator, ada keluhan atau terpental permanen, email
  dimatikan (`EMAIL_ENABLED`), atau organisasi tidak aktif. Setiap run bertanya lagi.
  Berhenti berlangganan tidak menghentikan email ini. Job memberi peringatan bila tidak
  seorang pun dalam sebuah run diberi tahu karena email dimatikan. Tidak ada saklar lain.
- Profil sebuah organisasi bukan orang: tidak ada email untuknya, dan ia dihitung sebagai
  `not_a_person`.
- Administrator tidak dapat membatalkan pemberitahuan yang sudah mengantre. Untuk
  menghentikan penghapusan, pulihkan profilnya atau pasang legal hold. Pemberitahuan tetap
  berlaku setelah hold yang lama: begitu hold berakhir, penghapusan dapat terjadi pada run
  berikutnya, tanpa email baru.
- Teksnya tetap di dalam kode, dalam bahasa Inggris dan Indonesia, dan mengikuti bahasa
  organisasi. Teks menyebut kontak dari profil situs. Tanpa kontak, hanya nama organisasi
  yang disebut, dan `security:readiness` memberi peringatan. Nama orangnya tidak disebut.
- **Tidak ada email pertama setelah penghapusan.** Bila email pertama masih menunggu saat
  profil dihapus, email itu dibatalkan dalam transaksi yang sama. Ini terjadi bila email
  dimatikan setelah email itu masuk antrean, atau bila penyedia menolaknya berulang kali.
  Penghapusannya tetap tepat waktu, tetapi orangnya tidak diberi tahu sebelumnya. Email
  kedua dibatalkan bila masih menunggu 7 hari setelah penghapusan. Email yang sedang
  dikirim pada saat itu ditinggalkan untuk run berikutnya. Bila percobaan itu gagal, email
  itu masih dapat terkirim sebelum run tersebut. Setiap run menghitung keduanya,
  dan `security:readiness` menghitung yang masih menunggu setelah 7 hari.
- **Alamatnya keluar dari antrean email.** Setelah profil dihapus dan sebuah email sudah
  terkirim, dibatalkan, atau gagal permanen, alamat dan variabelnya ditimpa dengan
  `[erased]`. Sapuan dan job pemberitahuan sama-sama melakukannya, jadi salah satu saja
  cukup: paling lambat satu hari setelah email terkirim, pada jadwal harian.
  `security:readiness` memberi peringatan setelah 7 hari. Legal hold pada `email.messages`
  atau pada seluruh organisasi menahan alamat dan variabelnya sampai hold berakhir. Yang tersisa: hash berkunci alamatnya, bersama barisnya, sampai antrean
  dibersihkan (90 hari), dan catatan pemberitahuan tanpa nama dan alamat (2.555 hari).
  Pentalan yang datang setelah alamat dihapus tidak lagi dicocokkan dengan emailnya.
- Orang yang dipulihkan setelah email pertama tidak mendapat email kedua, dan tidak ada
  email yang mengatakan penghapusannya batal.
- Setelah pemulihan dari cadangan, orang yang diberi tahu sesudah cadangan itu diberi tahu
  lagi, dan 72 jamnya mulai lagi.
- **Nyalakan kedua job bersamaan.** Keduanya dikomentari di crontab yang digenerate; baca
  dulu `--dry-run` masing-masing. Keduanya membutuhkan `EMAIL_RECIPIENT_HASH_KEYS` bila
  `EMAIL_ENABLED=true`.

### Email tentang akun yang tidak aktif

Aturan di atas berlaku juga di sini, dengan perbedaan berikut:

- `data-lifecycle:account-erasure-notices:queue` berjalan setiap hari dan menulis kepada
  orangnya mulai 7 hari sebelum masa 90 hari berakhir. Job ini menyala sejak awal (keputusan
  pemilik, 29 Desember 2026), karena penghapusannya membutuhkan orang yang menyetujui dan
  persetujuannya membutuhkan pemberitahuan. Selama job ini tidak berjalan, tidak satu pun
  usulan retensi dapat disetujui.
- **Run pertama mengirimi surel seluruh tumpukan** akun yang sudah 83 hari atau lebih tidak
  aktif, paling banyak 5.000 per tenant dan sisanya pada run berikutnya. Surel tidak bisa
  ditarik kembali: baca `--dry-run` per tenant produksi sebelum memasang crontab.
- **Yang menunggu adalah persetujuannya, bukan job.** Usulan dapat disetujui paling cepat 72
  jam setelah email masuk antrean. Persetujuan yang lebih awal dijawab `409
ERASURE_NOTICE_PENDING` dan tidak menghapus apa pun; `/admin/subject-requests` menunjukkan
  mulai kapan setiap usulan dapat disetujui. Basis data menjaga aturan ini (`sql/1193`),
  jadi rilis yang lebih lama pun tidak dapat menyetujui tanpa pemberitahuan. Yang dijaga
  basis data adalah persetujuannya, bukan setiap penulisan dari penghapusan sesudahnya.
- Email kedua masuk antrean dalam transaksi persetujuan itu. Persetujuan juga membatalkan
  email pertama akun itu bila masih menunggu, dan menghapus alamatnya dari email itu. Job
  harian mengerjakan sisanya.
- Usulan untuk orang yang tidak dapat diberi tahu bisa disetujui tanpa menunggu. Bila saat
  itu ada alamat yang sudah berfungsi lagi, persetujuannya menunggu sampai run berikutnya
  memberi tahu orangnya.
- Emailnya dikirim ke nama masuk (login) akun. Bila itu bukan alamat email, emailnya dikirim
  ke alamat email terbaik dari profilnya.
- Bahasanya mengikuti pilihan orangnya untuk layar admin; tanpa pilihan, bahasa organisasi.
- Tidak ada yang diberi tahu selama penghapusan tidak dapat terjadi: administrator terakhir,
  akun di bawah legal hold yang menjangkau kelas ini, dan akun yang usulannya ditolak dalam
  masa nonaktif yang sama.
- Akun yang aktif lagi lalu dinonaktifkan kemudian mulai dari awal, dengan email baru.
- **Permintaan orang itu sendiri** (`origin` `manual`) bukan penghapusan otomatis. Tidak ada
  email untuknya dan tidak ada masa tunggu. Email pertama yang sedang menunggu saat itu
  dibatalkan.
- `security:readiness` memberi peringatan bila sebuah akun jatuh tempo dan tidak ada upaya
  memberi tahu pemegangnya.
- Setelah pemulihan dari cadangan yang masih memuat usulannya dalam keadaan terbuka,
  `erasures:replay` menghapus data akunnya, tidak menulis kepada siapa pun, dan membiarkan
  usulannya terbuka. Seseorang menyetujuinya lagi (langkah 7
  [`restore-drill.id.md`](restore-drill.id.md)).

## Tenant mana yang dilewati job retensi (Issue #1939)

Kebijakan retensi pemilik (epik #1397, keputusan 10 Desember 2026) tidak punya
pengecualian status tenant: tenant yang disuspend atau nonaktif tetap menyimpan
data pribadi, dan data itu melewati jendela retensinya seperti data tenant lain.
Job retensi karena itu menyapu **semua** tenant, apa pun `status`-nya, lewat
`fetchRetentionTenants` (`src/lib/jobs/batching.ts`) atau
`SELECT id FROM awcms_tenants` polos. Yang membatasi sapuan adalah predikat
retensinya sendiri, lantai retensi di database, dan penjaga legal hold (tenant
atau descriptor yang ditahan tetap dilewati), bukan status tenant. Offboarding
dan penghapusan tenant tetap jalur terpisah. Job dispatch, kedaluwarsa, dan
rekonsiliasi tetap memakai `fetchActiveTenants`: tidak ada yang perlu dikirim
untuk tenant yang mati.

| Job                                                                                                                                                                                                                    | Tenant                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `audit-log:purge`, `comments:retention`, `email:queue:purge`, `form-drafts:purge`, `sync:objects:purge`, `push:queue:purge`                                                                                            | Semua (sebelum Issue #1939 hanya `active`)                                     |
| `visitor-analytics:purge`, `data-lifecycle:archive-purge`, purge registri media (langkah `news-media:reconcile`)                                                                                                       | Semua (sebelum Issue #1939 hanya `active`)                                     |
| `data-lifecycle:retention-anonymization-propose`, `data-lifecycle:retained-profile-anonymization`, `data-lifecycle:erasure-notices:queue`, `data-lifecycle:account-erasure-notices:queue`, `crm-leads:retention-sweep` | Semua                                                                          |
| `sync:retention:purge`, `domain-event-*:purge`, `crm-follow-up:retention-purge`, purge antrean social/telegram/whatsapp                                                                                                | Semua (`SELECT id FROM awcms_tenants` sendiri)                                 |
| `workflow:purge` (role dedicated `awcms_workflow_purge`, mati sampai pemilik mengaktifkannya)                                                                                                                          | Semua (`fetchRetentionTenants`)                                                |
| `edge-cache:purge`, sapuan state OAuth `channel-accounts`                                                                                                                                                              | Hanya `active`, disengaja: state pengiriman atau handshake, bukan data pribadi |

`tests/retention-tenant-coverage.test.ts` mengklasifikasikan setiap entrypoint
purge, retensi, anonimisasi, dan sapuan di `scripts/`: entrypoint baru yang tidak
terdaftar di sana, atau yang hanya membaca tenant `active` tanpa alasan tertulis,
menggagalkan suite.

### Catatan persetujuan workflow (Issue #1818, ADR-0185)

Baris `awcms_workflow_*` disimpan 1.825 hari setelah instance selesai (lebih lama
untuk tipe resource yang diatur; keputusan pemilik 1 Januari 2027 pada Issue
#1397, `sql/1480`, mengamandemen 24 bulan ADR-0185) lalu dihapus UTUH, tidak tabel per tabel, oleh
`awcms_workflow_purge_instance`, fungsi definer yang terikat ke role pemilik
NOLOGIN; mesin generik tidak bisa menyatakan "seluruh pohon ini atau tidak
sama sekali" maupun perujuk yang masih dimiliki sebuah instance. Pemanggil
terjadwalnya `workflow:purge` (`scripts/workflow-purge.ts`): ia tersambung
sebagai role sendiri, menelusuri setiap tenant, mengambil kunci retensi
bersama tenant sebelum tiap purge sehingga legal hold yang dibuat sementara itu
dihormati, memurge satu instance per transaksi lewat kursor keyset dan menulis
satu baris audit per batch; lalu ia memurge delegasi 1.825 hari setelah berakhir,
begitu tidak ada keputusan yang masih ada dan merujuknya (S4). Legal hold yang
dilepas kurang dari 30 hari lalu masih menahan keduanya (keputusan pemilik 17
Desember 2026). **Ia dikirim mati**: dry run kecuali `--commit`
dan `WORKFLOW_PURGE_ENABLED=true` keduanya ada, dan baris crontab-nya
dikomentari. Pemilik mengaktifkannya per environment setelah membaca laporan
dry run; sampai saat itu entri ledger retensi keenam tabel workflow tetap
seperti semula. Lihat `src/modules/workflow-approval/README.id.md` untuk
irisan-irisannya (S3 dan S4 dikirim di sini, S5 pengaktifan tersisa).

## Ekspor data subjek dan penyimpanan idempotensi (Issue #2417)

Ekspor data subjek (`POST /api/v1/data-lifecycle/subject-requests/export`)
menyimpan tanda terima tanpa isi untuk `Idempotency-Key`-nya: id baris, bukan
barisnya. Pengulangan membaca baris itu lagi dan menampilkan nilai saat ini, jadi
nilai yang sudah dihapus tidak muncul lagi; lihat [ADR-0094](../adr/0094-a-data-subject-is-answered-per-tenant.id.md).
Pengulangan dicatat sebagai pengungkapan (`replay: true`), dan tabel yang
barisnya tidak punya `id` disebut di `withheld`. `sql/1170` menghapus jawaban
yang disimpan sebelum perubahan ini dan sejak itu menolak baris di scope ini.

## Permintaan membatasi pemrosesan (Issue #2403)

Seseorang boleh meminta agar datanya hanya disimpan dan tidak dipakai lagi. Aturannya di
[ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md)
(diterima). Layarnya adalah bagian "Pembatasan pemrosesan" di `/admin/subject-requests`
(membukanya juga memerlukan `data_lifecycle.subject_request.read`); API-nya di
`/api/v1/data-lifecycle/processing-restrictions`.

- **Mencatat untuk satu orang:** pakai "Catat permintaan pembatasan" di daftar pengguna atau
  daftar tenaga kerja. Formulirnya terbuka dengan id profil terisi; perlu `create`.
- **Tanda "Pemrosesan dibatasi"** tampil di kedua daftar itu bagi siapa pun yang boleh melihat
  barisnya. Isinya hanya ya atau tidak, tanpa catatan dan alasan, dan muncul setelah
  permintaan diterapkan.
- **Membaca permintaan dicatat** sebagai pembacaan sensitif
  (`sensitive_read.processing_restriction`), di layar maupun lewat API, karena catatan dan
  alasannya teks bebas. Nama tampil hanya dengan
  `profile_identity.profile_management.read`.

| Langkah                                   | Panggilan                                          | Izin `data_lifecycle.processing_restriction.` |
| ----------------------------------------- | -------------------------------------------------- | --------------------------------------------- |
| Mencatat permintaan                       | `POST …` dengan `profileId`, waktunya, dan catatan | `create`                                      |
| Memutuskan                                | `POST …/{id}/decide`: terapkan, tolak, tutup       | `approve`                                     |
| Mencatat bahwa orangnya sudah diberi tahu | `POST …/{id}/informed`                             | `approve`                                     |
| Mengakhiri                                | `POST …/{id}/lift`                                 | `release`                                     |
| Melihat                                   | `GET …`, yang terlambat lebih dulu                 | `read`                                        |

- **Tidak ada role yang mendapat izin ini dengan sendirinya.** Berikan dulu ke sebuah role.
  Tanpa orang yang bisa memutuskan, permintaannya hanya menunggu.
- **Dua jam masing-masing 72 jam:** dari penerimaan sampai keputusan, dan dari keputusan
  sampai orangnya diberi tahu. Permintaan yang terlambat tetap bertanda terlambat.
- **Baca `coverage` di jawabannya.** Baris dengan `asks: false` tidak berhenti sendiri.
  Hentikan manual, atau sebut di `continues` beserta dasarnya.
- **Berhenti sendiri:** putusan lokasi saat absen (absensinya tetap tercatat), dan purge
  putusan lokasi lama, yang menunggu sejak permintaannya dicatat.
- **Penghapusan otomatis juga berhenti sendiri** (#2463), sejak permintaannya dicatat:
  pemberitahuan dan usulan untuk akun yang tidak aktif, persetujuan usulan yang sudah
  menunggu, dan penghapusan profil terhapus tanpa akun. Semuanya berjalan lagi pada run
  pertama setelah permintaannya ditolak, ditutup, atau dicabut. Jangan menolak usulan yang
  menunggu: usulan yang ditolak tidak dibuat lagi untuk penonaktifan yang sama. Keluaran job
  tidak menghitung orang yang menunggu; `GET …` menampilkan pembatasan yang terbuka.
- **Baris lama Telegram, push, WhatsApp, dan surel juga tetap ada** (#2463), sejak permintaannya
  dicatat: pesan yang sudah selesai, percobaan kirimnya, ikatan Telegram yang sudah
  berakhir, dan langganan push yang dinonaktifkan. **Kode tautan Telegram tetap dihapus.**
  Pesan
  surel dan percobaan kirimnya dicocokkan lewat alamat: baris itu tetap ada bila dikirim ke
  identitas login atau identifier email orangnya. Surel ke alamat yang tidak lagi dimilikinya
  tidak ditemukan, dan surel ke alamat bersama disimpan lebih lama. Event provider surel dan
  penerima uji kirim tetap dihapus menurut umur. Baris WhatsApp yang hanya memuat nomor atau hash
  nomor (pesan tanpa profil, jendela layanan, tanda terima webhook, permintaan media) tidak
  dicocokkan di sini dan tetap dihapus. Kedaluwarsa pesan yang menunggu tetap berjalan. Bila Anda memerlukan bukti yang tidak dicakup di sini, pasang legal hold.
- **Kunjungan dan komentar milik sebuah akun juga tetap ada** (#2463), sejak permintaannya
  dicatat: `analytics:purge` (dan purge atas permintaan) tidak menghapus, mengosongkan, atau
  menganonimkan event kunjungan dan sesi yang menyebut akunnya, dan `comments:retention`
  menahan isian penulis pada komentar penulis terdaftar itu. Kunjungan dan komentar anonim,
  langganan balasan, laporan penyalahgunaan, dan total harian tidak menyebut akun dan tidak
  dicakup. Beacon kunjungan publik saat ini tidak mencatat akun, jadi kunjungan yang
  dikumpulkannya dihapus menurut umur. Baris yang sudah ditandai `[erased]` oleh penghapusan
  atas permintaan orangnya tidak ditahan. Tidak ada lantai basis data untuk tabel-tabel ini.
  Bila pertanyaannya gagal, purge kunjungan membatalkan
  putaran tenant itu dan lanjut ke tenant lain; job komentar berhenti.
- **Langganan, catatan, permintaan komisi, dan prospek juga tetap ada** (#2463), sejak
  permintaannya dicatat. `data-lifecycle:archive-purge` menyimpan langganan buletin pada alamat
  orang itu, catatan pemberitahuan penghapusannya, dan catatan permintaan subjek data tentang
  akunnya. Catatan itu baru diarsipkan setelah boleh dihapus, dan tidak ditahan setelah
  penghapusan akunnya selesai (ADR-0203 bagian 7 butir 8).
  `hr-commission:intents:post` menyimpan permintaan intake miliknya yang sudah selesai.
  `crm-leads:retention:sweep` beserta pemberitahuan sebelumnya melewati prospek yang tertaut ke
  profilnya, dan `crm-follow-up:retention:purge` menyimpan tugasnya. Tautkan prospek ke profil
  bila harus ditahan, atau pasang legal hold. Bila pertanyaannya gagal, job itu tidak menghapus
  apa pun dan melaporkan kegagalannya.
- **Riwayat akses, status tenant, dan replay event juga tetap ada** (#1397), sejak permintaannya
  dicatat, baik orang itu yang bertindak maupun yang dikenai tindakan. Lihat "Riwayat
  append-only" di atas.
- **Di luar cakupan** (ADR-0203 bagian 7 butir 9): baris yang tidak terikat ke orang tanpa
  aturan identitas baru tetap dihapus menurut umur. Yaitu baris yang hanya memuat nomor
  telepon atau nomor atau alamat yang di-hash atau dienkripsi, event provider surel dan
  penerima uji kirim, kunjungan dan komentar anonim, kontak dan percakapan obrolan tanpa
  profil, prospek tanpa tautan, serta log dan antrean teknis. Pasang legal hold bila Anda
  memerlukannya; ia berlaku untuk seluruh tabel.
- **Juga di luar cakupan, karena alasan lain** (butir 10): hibah akses delegasi, instance dan
  riwayat workflow (tiga riwayat yang diarsipkan tidak termasuk, lihat "Riwayat append-only"). Barisnya menyebut akun, tetapi barisnya catatan kewenangan dan siapa
  bertindak, bukan data tentang orang itu. Legal hold pada deskriptor lifecycle tabelnya
  menyimpannya; tabel tanpa deskriptor memerlukan legal hold seluruh tenant.
- **Bila pertanyaan pembatasan gagal** di salah satu dari ketiga job pesan, kunjungan, dan komentar (misalnya grant
  hilang), seluruh putaran tenant itu dibatalkan: tidak ada yang dihapus, dan untuk Telegram
  serta WhatsApp kedaluwarsa pesan yang menunggu, pengosongan isinya, dan pengakhiran ikatan
  Telegram juga dibatalkan. Job berhenti, jadi tenant berikutnya tidak diproses pada run itu.
  Perbaiki penyebabnya lalu jalankan job lagi.
  Di job surel, kegagalan yang sama membatalkan seluruh putaran tenant itu (termasuk event
  provider dan penerima uji kirim), keluarannya menghitungnya di `failedTenants`, dan tenant
  lain tetap diproses.
- **Draf formulir, undangan, dan permintaan pendaftaran milik akun juga tetap ada** (#2463),
  sejak permintaan diterima: `form-drafts:purge` menyimpan draf yang dibuat akun itu (tetap
  ditandai `expired` bila sudah waktunya), dan `data-lifecycle:archive-purge` menyimpan
  undangan yang diterima akun itu serta permintaan yang disetujui yang menjadi asal akunnya.
  Undangan yang tidak pernah diterima dan permintaan tanpa akun hanya memuat alamat.
  Keduanya tetap ada bila alamat itu identitas login atau identifier email milik orang yang
  dibatasi. Baris untuk alamat yang tidak lagi dimiliki orangnya dihapus menurut umur, dan
  baris untuk alamat bersama disimpan lebih lama; pasang legal hold bila Anda memerlukan
  baris yang terlewat. Undangan dan permintaan milik akun yang penghapusannya sudah dijalankan
  tidak ditahan. Tidak ada lantai basis data untuk ketiga tabel ini. Bila pertanyaannya
  gagal, `form-drafts:purge` tidak menghapus apa pun untuk tenant itu dan berhenti dengan
  galat, jadi tenant berikutnya tidak diproses pada run itu, dan
  job arsip dan purge melaporkan descriptor yang gagal.
- **Jangan ditulis di catatan atau alasan:** data kesehatan dan rincian lain yang tidak
  diperlukan untuk keputusannya. Teks ini ikut dalam ekspor data orangnya.
- **Setelah pemulihan**, pembatasan yang diminta atau diterapkan sesudah cadangan hilang
  sampai `erasures:replay` mengulangnya dari daftar di samping cadangan
  ([ADR-0210](../adr/0210-a-restore-repeats-opt-outs-and-processing-restrictions.id.md)).
  Pengulangan mencakup semua pemrosesan; bila orangnya mengizinkan sesuatu berlanjut, cabut
  lalu catat pembatasan baru.

## Legal hold

`awcms_data_lifecycle_legal_holds` (RLS FORCE, tenant-scoped).
Field: `descriptorKey` (nullable = tenant-wide), `scopeDescription`,
`reason` (wajib, minimum 10 karakter), `authorityReference` (wajib —
nomor surat pengadilan/regulator/otoritas pajak), `authorityMetadata`
(jsonb, non-secret), `status` (`active`/`released`), `startsAt`/`endsAt`
(informational — `endsAt` TIDAK otomatis melepas hold, lihat di bawah),
`requestedBy`/`approvedBy`, `releasedBy`/`releasedAt`/`releaseReason`.

**Precedence tidak bisa dilewati**: hold aktif (tenant-wide atau
menyasar descriptor spesifik) membuat SEMUA baris eligible pada
descriptor itu dilaporkan `held`, bukan `purgeable` — dicek di
`planLifecycleDryRun` SEBELUM cabang archive/purge apa pun, dan
`retentionDaysOverride` agresif sekalipun tidak bisa membuka jalan
purge. Field `legalHold.applicable` pada descriptor adalah metadata
dokumentasi murni (apakah kelas data ini masuk akal untuk di-hold) —
**bukan** gerbang teknis; hold record nyata selalu berlaku terlepas dari
nilai field itu (mencegah modul pemilik mendeklarasikan tabelnya sendiri
"tidak berlaku hold" untuk menghindar). Untuk data finansial/payroll,
legal hold ini adalah mekanisme yang relevan saat ada audit pajak atau
sengketa ketenagakerjaan yang mewajibkan preservasi data melebihi
retensi rutin.

**Tabel global berada di luar hold.** Sebuah hold milik satu tenant, sedangkan
tabel `scope: "global"` tidak punya tenant. Hold baru yang menyebut deskriptor
global dengan `legalHold.applicable: false`
(`module_management.module_health_checks`,
`identity_access.public_form_challenge_burns`) ditolak dengan `400`, dan layar
tidak menawarkannya. Hold seluruh tenant pun tidak menjangkau tabel semacam itu:
salin yang harus disimpan.

**Default-deny release**: `data_lifecycle.legal_hold.create` dan
`data_lifecycle.legal_hold.release` adalah permission TERPISAH — role
yang bisa membuat hold tidak otomatis bisa melepasnya. Release wajib
`releaseReason` (≥10 karakter), permission eksplisit, `Idempotency-Key`,
dan audit `critical`. Hold yang `endsAt`-nya sudah lewat TETAP `active`
sampai ada aksi release eksplisit — mencegah hold "kedaluwarsa diam-diam"
saat data yang dilindungi masih relevan secara hukum.

**Register tidak bisa diubah atau dihapus oleh role runtime** (Issue #1918, `sql/710`, gerbang untuk ADR-0185 S5): setiap jalur purge dan anonimisasi berkonsultasi ke `awcms_data_lifecycle_legal_holds`, sehingga lantai yang bertumpu pada baris yang bisa ditulis `awcms_app` bukan lantai. `awcms_app` memegang `SELECT`, `INSERT` dan `UPDATE` tanpa `DELETE`, dan tiga trigger baris menjadikan tabel ini mesin status yang mengikat setiap role, termasuk owner dan superuser: `BEFORE DELETE` menolak mutlak (hold dilepas, tidak pernah dihapus); `BEFORE INSERT` mewajibkan hold lahir `active` tanpa stempel release dan mengecap `created_at`/`updated_at` dari jam database; `BEFORE UPDATE` hanya mengizinkan hold `active` berpindah ke `released`, dengan hanya mengubah `status`, `released_by`, `released_at`, `release_reason` dan `updated_at` (sehingga `descriptor_key`, `starts_at`, `ends_at` dan sisa cakupan tidak dapat digeser), dan mengecap `released_at` dari jam database (`clock_timestamp()`; nilai kiriman penulis diabaikan, sehingga release tidak bisa di-backdate maupun diberi tanggal masa depan); hold `released` bersifat final (tidak bisa dihidupkan lagi, stempel tidak bisa ditulis ulang). **Memperpanjang hold berarti membuat hold baru DULU, baru melepas yang lama**: `ends_at` tidak bisa diedit, dan melepas lebih dulu membuka celah saat data tidak terlindungi. `security:readiness` mem-pin isi ketiga trigger secara persis, himpunan trigger tabel dan matriks grant `awcms_app`, lalu memeriksa perilakunya dalam transaksi ber-rollback sebagai `awcms_app` (`checkLegalHoldIntegrity`). Tidak tercakup: trigger tidak menyala pada jalur operator `session_replication_role = replica`, dan `TRUNCATE` bukan peristiwa baris (superuser atau owner tabel tetap dapat `TRUNCATE`).

### Penahanan dan penghapusan atas permintaan subjek

Persetujuan permintaan penghapusan ditolak seluruhnya (`409 ERASURE_BLOCKED`)
bila sebuah penahanan mencakup tabel yang barisnya milik orang itu akan ditulis
oleh penghapusan:

- tabel yang punya deskriptor siklus hidup dijaga oleh penahanan yang
  menyebutnya;
- tabel tanpa deskriptor dijaga oleh penahanan atas deskriptor mana pun dari
  modulnya, sehingga penahanan atas deskriptor `identity_access.*` juga menjaga
  akun, identitas, identitas eksternal, kredensial mesin, dan kebijakan
  autentikasi, dan penahanan atas deskriptor `crm_leads.*` menjaga anggaran
  pengungkapan kontak. Setiap orang punya akun, sehingga penahanan atas
  deskriptor `identity_access.*` mana pun menolak semua permintaan penghapusan
  penuh di tenant itu sampai dilepas;
- penahanan seluruh tenant menjaga semua tabel.

Tidak ada yang dihapus, penolakannya dicatat di audit beserta penahanan
penyebabnya, dan permintaan tetap menunggu sehingga dapat disetujui setelah
penahanan dilepas. Pemanggil yang boleh membaca register penahanan mendapat
kunci deskriptor di `error.details`. Penahanan dibaca di bawah kunci retensi per
tenant yang sama, yang dipegang penghapusan sampai commit, sehingga penahanan
yang dipasang pada saat bersamaan menang. Baris yang muncul di tabel tertahan
saat penghapusan berjalan membatalkan seluruh penghapusan.

Modul pemilik tabel berikut tidak mendeklarasikan deskriptor siklus hidup, jadi
saat ini tidak ada penahanan yang dapat menyebutnya; hanya penahanan seluruh
tenant yang menjaganya. Ini termasuk tabel profil `profile_identity`:

- `awcms_channel_account_assignments`
- `awcms_profile_entity_links`
- `awcms_profile_identifiers`
- `awcms_profiles`

Jalur terjadwal juga membaca penahanan: usulan akun tidak dijalankan selama ada
penahanan seluruh tenant atau `identity_access.*` (ADR-0184), dan pekerjaan
profil tanpa pemilik tidak melakukan apa pun di bawah penahanan seluruh tenant
(ADR-0188). Keduanya juga menghormati `profile_identity.*`, yang saat ini tidak
dapat disebut penahanan mana pun.

**Satu batas: chat id binding staf Telegram yang sudah berakhir.** Binding yang berakhir, ada penahanan atau tidak, tetap menyimpan barisnya, `chat_hash`, `chat_masked`, waktu, dan sebabnya. Chat id terenkripsi dihapus saat itu juga: skema tidak mengizinkan binding berakhir menyimpannya (`sql/216`, [ADR-0140](../adr/0140-telegram-delivery-adapter-ops-staff-alerts-only.id.md)).

### Legal hold dan sapuan retensi terserialisasi per tenant (Issue #1938)

Sebelumnya, sapuan menanyakan guard legal hold lalu menjalankan `DELETE` atau `UPDATE` sebagai statement terpisah pada READ COMMITTED, sehingga hold yang **di-commit di antara keduanya** terlewat untuk batch itu, padahal penghapusan dan anonimisasi tidak bisa dibatalkan (temuan audit L4 atas PR #1936). Jendelanya selebar milidetik; hold ada untuk menghentikan tindakan persis seperti itu, jadi jendela ini ditutup, bukan diperdebatkan.

**Protokolnya** adalah satu advisory lock per tenant, berlingkup transaksi (`src/lib/database/tenant-retention-lock.ts`), dalam dua mode:

- **Shared**: setiap sapuan mengambilnya di awal transaksi yang menjalankan pemeriksaan hold **dan** statement yang mengubah data, dan menjaga keduanya dalam satu transaksi itu. Guard (`legalHoldGuardPortAdapter.isDescriptorHeld`) mengambilnya sampai akhir transaksi sebelum membaca hold, sehingga sapuan yang bertanya ke guard tidak mungkin lupa; ketiga sapuan yang pemeriksaannya ada di dalam fungsi SQL (`awcms_crm_lead_retention_sweep`, `awcms_anonymize_retained_profiles`, dan pemeriksaan ulang checker `awcms_retention_anonymization_eligible`) mengambilnya di pembungkus TypeScript-nya, sebelum statement. Lock shared tidak saling bentrok, sehingga sapuan dari job dan descriptor berbeda pada tenant yang sama berjalan bersamaan.
- **Exclusive**: `createLegalHold` mengambilnya sebelum `INSERT`. Ia menunggu semua batch sapuan tenant itu yang sedang berjalan selesai, dan menahan batch baru sampai hold di-commit; sejak itu setiap batch baru membaca hold tersebut. Batch yang sudah berjalan dimulai sebelum hold itu ada.

Lock adalah statement tersendiri sebelum pembacaan, sehingga pembacaan hold (lalu `DELETE`) mengambil snapshot READ COMMITTED yang baru setelah lock diberikan. **Melepas hold tidak mengambil lock** (ia hanya membolehkan lebih banyak, dan batch berikutnya melihatnya); tidak ada operasi yang memperluas hold (hold dibuat sekali dan dilepas sekali, dan memperpanjangnya berarti membuat hold baru lebih dulu), sehingga pembuatan adalah satu-satunya penulis yang membutuhkan bentuk exclusive. Dry run dan pratinjau hanya membaca dan tidak butuh lock demi kebenaran (guard tetap mengambilnya, tanpa efek buruk).

**Kunci.** Dua `int4`: namespace `890_417_234` dan `hashtext(<uuid tenant>::text)`. Ruang kuncinya berbeda dari lock migrasi (satu `bigint`), dari job runner (`JOB_LOCK_NAMESPACE` `890_417_233`) dan dari lock modul (`hashtextextended`, satu `bigint`), sehingga tidak satu pun bisa bertabrakan dengannya. ID tenant dikanonikalkan lewat `::uuid::text`, sehingga huruf besar dan kecil menamai lock yang sama. Dua tenant yang hash-nya bertabrakan hanya terserialisasi, tanpa bahaya.

**Waktu tunggu terburuk.** Pembuat hold menunggu transaksi yang sudah berjalan saat ia meminta, dan ia menyerah setelah statement timeout-NYA SENDIRI (lock adalah satu statement, jadi `DATABASE_STATEMENT_TIMEOUT_MS`, default 15 dtk): lalu `createLegalHold` melempar `LegalHoldLockTimeoutError` dan `POST /api/v1/data-lifecycle/legal-holds` menjawab **`503 LEGAL_HOLD_RETENTION_BUSY` dengan `Retry-After: 5`**. Hold tidak dibuat, tidak ada yang dicatat (idempotency key pun tidak), dan pemanggil mengulang dengan `Idempotency-Key` yang sama. Yang bisa ditunggu pembuat, per pemegang:

- Batch sapuan biasa: satu batch terbatas (setiap sapuan memakai `LIMIT`) berisi beberapa statement, masing-masing dibatasi statement timeout (15 dtk), sehingga dalam praktik beberapa detik.
- **Purge registry media**: setelah mengambil lock ia menaikkan statement timeout menjadi 30 dtk untuk DELETE terbatasnya (`MEDIA_REGISTRY_PASS_STATEMENT_TIMEOUT_MS`), sehingga satu batch bisa memegang lock sampai sekitar 30 dtk ditambah pembacaan guard. Pembuat habis waktu lebih dulu (15 dtk) lalu mengulang.
- **Purge ekspor reporting** (Issue #1938 mengubahnya menjadi SATU transaksi per batch): transaksi memegang lock selama menghapus berkas artefak, sehingga loop berkas berhenti mengambil berkas baru setelah `EXPORT_RETENTION_FILE_BUDGET_MS` (10 dtk), jauh di bawah `idle_in_transaction_session_timeout` 30 dtk milik role worker (`sql/190`); lock dipegang kira-kira sepanjang anggaran itu ditambah dua statement.
- **Route decide milik checker** (`isStillDueForRetentionAnonymization`): lock shared diambil saat pemeriksaan ulang dan dipegang sampai transaksi request berakhir, yaitu selama seluruh executor penghapusan atas tabel-tabel kelas akun. Batasnya hanya `transaction_timeout` role request (120 dtk untuk `awcms_app`, `sql/190`), sehingga pembuatan hold yang tiba saat persetujuan bisa menerima 503 dan harus mengulang; ia tidak pernah menunggu lebih dari 15 dtk miliknya. Menyetujui penghapusan adalah pekerjaan langka yang digerakkan manusia, itu sebabnya ini diterima dan penghapusannya tidak dipecah.

Selebihnya, PostgreSQL mengantrekan permintaan lock, jadi begitu pembuat menunggu, batch baru mengantre di belakangnya alih-alih membuatnya kelaparan. Batch yang menunggu di belakang pembuat dibatasi statement timeout-nya sendiri dan **gagal tertutup** (tidak ada yang dihapus; run terjadwal berikutnya mengulang). Jaga batch tetap pendek: sapuan baru yang menahan transaksinya terbuka lama (misalnya di sekitar panggilan jaringan) memperpanjang tunggu ini bagi setiap pembuatan hold tenant itu, dan panggilan eksternal memang tidak boleh ada di dalam transaksi tersebut. Satu-satunya pengecualian yang disengaja adalah penghapusan berkas lokal pada purge ekspor, itu sebabnya ia punya anggaran waktu.

**Menambah sapuan.** Periksa hold dan jalankan statement yang mengubah data di transaksi yang **sama**, setelah pemeriksaan. `tests/legal-hold-sweep-serialization.test.ts` mengunci inventaris berkas yang memanggil guard (menambah satu berarti menambahkannya di sana, dan itulah reviewnya), bahwa di setiap fungsi yang bertanya ke guard lalu menghapus atau mengubah, keduanya berada dalam SATU callback transaksi (pemeriksaan di satu transaksi dan perubahan di transaksi lain, atau di luar transaksi, menggagalkannya), bahwa guard dan `createLegalHold` mengambil lock sebelum membaca atau menulis, dan bahwa pemanggil TypeScript untuk fungsi SQL destruktif yang sadar-hold adalah pembungkus yang dikenal dan mengunci lebih dulu. Fungsi purge `sql/795` belum punya pemanggil TypeScript; saat satu ditambahkan ia juga harus mengambil lock shared. `tests/integration/legal-hold-sweep-serialization.integration.test.ts` membuktikan perilakunya dengan dua sesi nyata, dan memuat kontrol yang mereproduksi balapan semula dengan guard tanpa lock.

**Tidak tercakup.** Database tidak menegakkan hold dengan sendirinya: klausa `NOT EXISTS (...legal_holds...)` di fungsi `sql/940`, `sql/981` dan `sql/881` membaca keadaan ter-commit statement-nya sendiri dan tidak mengambil lock ini, sehingga pemanggil yang melewati lock (misalnya `SELECT awcms_crm_lead_retention_sweep(...)` yang dijalankan manual) tetap terpapar jendelanya. Penegakan hold di level database untuk setiap penulis dicatat sebagai keterbatasan terpisah.

### Endpoint purge manual juga menghormati hold (Issue #2107)

Sapuan terjadwal bukan satu-satunya jalur penghapusan tak terpulihkan. Empat endpoint yang dipicu operator menghapus baris secara permanen: `POST /api/v1/blog/posts/{id}/purge`, `.../blog/pages/{id}/purge`, `.../blog/institutions/{id}/purge` dan `.../media/objects/{id}/purge`. Masing-masing kini melewati guard yang sama, di **transaksi yang sama dengan penghapusan**, setelah guard mengambil lock retensi tenant mode SHARED (`src/lib/retention/manual-purge-legal-hold.ts`, `refuseManualPurgeUnderLegalHold`). Urutan di dalam route: otorisasi, `Idempotency-Key`, pencarian replay, **guard legal hold**, pemeriksaan kelayakan, hapus.

- **Sumber daya yang di-hold dijawab `409 LEGAL_HOLD_ACTIVE`** dan tidak ada yang dihapus. Penolakan menulis satu baris audit berseverity `warning` (`blog.post.purge_refused_legal_hold`, `blog.page.purge_refused_legal_hold`, `blog.institution.purge_refused_legal_hold`, `news_media.object.purge_refused_legal_hold`) yang hanya memuat id sumber daya, kunci descriptor, dan id tenant user pelaku: tanpa judul, slug, isi, kunci objek, maupun id hold.
- **Penolakan tidak disimpan untuk replay idempoten.** Hold bisa dilepas, sehingga percobaan ulang dengan `Idempotency-Key` yang sama dievaluasi ulang, bukan memutar ulang penolakan usang.
- **Descriptor yang ditanyakan tiap endpoint.** Institusi: `blog_content.blog_institutions`. Post: `blog_content.blog_posts`. Halaman: `blog_content.blog_pages`. Media: `media_library.news_media_objects`. Semuanya terdaftar (post dan halaman sejak Issue #2127), sehingga hold bisa dicakup ke salah satunya atau ke seluruh tenant; hold yang dicakup ke institusi TIDAK melindungi post atau halaman. Ketiga descriptor blog bersifat `delegated` dengan `status_transition_then_purge` dan tanpa sweep terjadwal: mendaftarkannya tidak membuat engine menghapus apa pun, karena satu-satunya penghapusan adalah purge manual operator atas baris yang sudah di-soft-delete. Konstantanya ada di `src/modules/blog-content/domain/blog-lifecycle-keys.ts`, dan sebuah tes mengikatnya ke kunci terdaftar.
- **Purge TTL unggahan tertunda berada di luar cakupan hold.** `purgeExpiredPendingNewsMediaObject` (job `news-media-r2-reconcile`) menghapus permanen unggahan `failed` yang melewati TTL. Baris itu tidak pernah menjadi resource nyata (tidak pernah diterbitkan, dirujuk, atau ditahan), jadi hold tidak punya apa pun untuk dilindungi dan mematuhinya hanya meninggalkan baris mati dan objek yatim di penyimpanan objek. Purge manual atas objek media nyata yang sudah di-soft-delete tetap bertanya ke guard.
- **Hold yang ter-commit bersamaan dihormati.** Purge yang mulai saat pembuat hold memegang lock EXCLUSIVE menunggu pembuat itu commit, lalu membaca hold dan ditolak. Purge yang lebih dulu memegang lock shared selesai sebelum hold bisa dibuat, persis seperti batch sapuan.
- **Media: byte objek.** Endpoint hanya menghapus baris registry (ADR-0056 bagian B) dan tidak memanggil API penyimpanan, sehingga penolakan membiarkan baris dan objek utuh. `news-media:reconcile` hanya meneruskan guard hold ke langkah purge registry-nya; langkah R2-nya tidak punya pemeriksaan hold sendiri dan hanya terlindungi secara tidak langsung: baris yang di-hold masih ada, sehingga objeknya bukan orphan-in-R2.
- **Penarikan dengan tangan juga menghapus** (Issue #2355). `POST /api/v1/website-engagement/submissions/{id}/withdraw` mengosongkan sebuah kiriman formulir, bukan menghapus barisnya. Endpoint ini bertanya kepada guard yang sama untuk `website_engagement.submissions`, di transaksi yang menghapus, dan menjawab serta mengaudit dengan cara yang sama (`website_engagement.submission.withdraw_refused_legal_hold`).

Fungsi kelayakan purge instance workflow (`sql/759`) adalah bagian lain dari audit yang sama dan ditangani bersama pemanggil pertamanya, bukan di sini.

## Dry-run lifecycle planning

`GET /api/v1/data-lifecycle/registry` (daftar descriptor) →
`POST /api/v1/data-lifecycle/dry-run` (`{ descriptorKey,
retentionDaysOverride? }`) — murni `SELECT count(*)`, tanpa mutasi sama
sekali, tanpa `Idempotency-Key` (tidak ada efek samping untuk
diamankan), tanpa persist row (berbeda dari dry-run job terjadwal di
bawah, yang MEMANG mencatat snapshot run history untuk visibilitas
backlog dari waktu ke waktu). Melaporkan `eligibleCount`/`heldCount`/
`archivedCount`/`purgeableCount`/`blockedCount`.

## Job terjadwal (`bun run data-lifecycle:archive-purge`)

`scripts/data-lifecycle-archive-purge.ts` — dibangun di atas shared
worker runner: advisory lock, timeout, SIGTERM/SIGINT-aware cancellation,
JSON telemetry. Iterasi tenant-first; legal hold di-fetch ulang tiap
tenant tiap invocation (hold baru berlaku mulai pass berikutnya, bukan
menunggu invocation berikutnya).

- Descriptor `"generic"`: archive batch (bila `archive.archivable`) lalu purge
  batch, keduanya terbatas pada baris yang boleh dihapus menurut
  `purgeableRows` dan keduanya bounded
  (`batchLimit` per pass, `maxPasses` safety bound). Hanya
  `deletion.mode === "hard_delete"` yang dieksekusi.
- Descriptor `"definer"`: fungsi purge, satu batch per panggilan, dengan batas
  `maxPasses` yang sama; hitungannya dari fungsi hitung. Yang global berjalan
  sekali per run job, tidak terikat tenant mana pun, dan dilaporkan di log
  (`data_lifecycle.global_descriptor_pass`), bukan di riwayat run per tenant.
- Descriptor `"delegated"` (audit/finance/payroll/integration): snapshot
  dry-run saja, TIDAK PERNAH mutasi — purge asli tetap lewat job masing-
  masing yang sudah ada (atau akan dibangun bersamaan modul pemiliknya).
- Tabel payroll adalah pengecualiannya: worker tidak boleh membaca atau menghitungnya,
  jadi job tidak mengambil snapshot dan hasilnya menyebutnya sebagai tidak dihitung
  (`PAYROLL_NOT_COUNTED_DELEGATED_TABLES`, Issue #957). Gerbang
  `data-lifecycle:worker-grants:check` menolak entri yang bukan tabel payroll, tidak
  menyebut issue, atau tidak diperlukan lagi.
- `--dry-run`: tanpa mutasi untuk kedua mode, snapshot tetap dicatat.

`bun run data-lifecycle:archive-purge --dry-run --json-output=<path>`
aman dijalankan produksi untuk pratinjau sebelum dijadwalkan nyata.

### Ketepatan batas cursor (microsecond vs millisecond)

`timestamptz` PostgreSQL presisi mikrodetik; `Date` JavaScript hanya
milidetik. Setiap perbandingan batas cursor (`archivedThrough` untuk
purge, `resumeAfter` untuk resume archive) perlu di-pad
`CURSOR_BOUNDARY_SAFETY_MARGIN_MS` (1ms) — tanpa ini, baris batas
sendiri gagal memenuhi perbandingan `<=`/`>` terhadap nilai dirinya
sendiri yang sudah terpotong presisi (dibuktikan empiris di base
`awcms-mini` lewat test volume besar — lihat dokumentasi teknis modul
untuk detail lengkap begitu diporting). Dampak bila tidak ditangani:
purge kehilangan tepat satu baris tiap siklus (baris batas tidak pernah
terhapus), dan archive resume mengarsipkan ulang baris terakhir tanpa
henti sampai batas `DEFAULT_MAX_PASSES`.

### Baris yang terlalu cepat dihapus rilis sebelumnya (Issue #2434)

Sebelum rilis yang membawa `sql/1210`, job memilih baris tabel `"generic"` menurut
umur saja. Di tempat job itu dijadwalkan, baris yang masih berlaku bisa ikut
terhapus. Repo ini tidak bisa mengetahui apakah hal itu terjadi di sebuah
pemasangan. Sebuah baris hanya terkena bila umurnya melewati masa di tabel ini, jadi
pemasangan yang memiliki tabelnya lebih singkat dari itu biasanya tidak kehilangan
apa pun dari sana.

| Deskriptor                                | Baris yang terlalu cepat dihapus                                                     | Setelah                           | Sejak     |
| ----------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------- | --------- |
| `newsletter.subscribers`                  | yang sudah konfirmasi, berhenti, atau diblokir; yang baru saja mendaftar lagi        | 30 hari sejak pendaftaran pertama | `v10.0.0` |
| `identity_access.password_reset_tokens`   | tautan yang masih berlaku, hanya bila masa berlakunya diatur lebih dari 7 hari       | 7 hari sejak dibuat               | `v7.0.0`  |
| `identity_access.invitations`             | undangan yang dikirim ulang dan masih berlaku                                        | 90 hari sejak undangan pertama    | `v8.0.0`  |
| `data_lifecycle.subject_requests`         | permintaan ekspor atau penghapusan yang masih menunggu persetujuan (diarsipkan dulu) | 2555 hari sejak dibuat            | `v9.0.0`  |
| `omes_control.enrollments`                | worker yang terdaftar dan challenge yang masih berlaku                               | 30 hari sejak dibuat              | `v10.4.0` |
| `omes_control.operation_requests`, `jobs` | permintaan dan job yang masih terbuka                                                | 60 hari sejak dibuat              | `v10.4.0` |
| `omes_control.worker_results`             | hasil, terhapus bersama job-nya                                                      | 60 hari, seharusnya 730           | `v10.4.0` |
| `omes_control.deployments`                | keadaan terkini server yang masih dipakai                                            | 180 hari sejak perubahan terakhir | `v10.4.0` |
| `omes_control.servers`                    | server yang masih dipakai                                                            | 365 hari sejak dibuat             | `v10.4.0` |
| `omes_control.repository_progress_config` | setelan repositori                                                                   | 365 hari sejak dibuat             | `v10.4.0` |
| `omes_control.ai_egress_approvals`        | persetujuan yang belum diputuskan                                                    | 730 hari sejak dibuat             | `v10.4.0` |
| `omes_control.ai_privacy_posture`         | postur terkini server yang masih dipakai                                             | 730 hari sejak laporan terakhir   | `v10.4.0` |

**Hentikan job lama sebelum menerapkan `sql/1210`.** Keluarkan baris crontab yang
memuat `data-lifecycle:archive-purge` (ada di `deploy/cron/awcms.crontab` dan
`ops/awcms-jobs.crontab`), atau hentikan timer systemd atau tugas platform yang Anda
buat untuk perintah itu, dan tunggu run yang sedang berjalan selesai. Pasang kembali
setelah rilis baru berjalan. Database hanya menolak penghapusan keliru dari job lama
untuk pelanggan newsletter, akses bantuan, server OMES, pendaftaran worker OMES, job
OMES (beserta hasilnya), dan setelan repositori. Dari tabel lain di atas, job lama tetap menghapus menurut umur.

**Jumlah yang terhapus bisa dihitung.** Setiap purge menulis peristiwa audit.
Jalankan ini per tenant, dengan tenant sudah disetel (`app.current_tenant_id`), lalu
baca bersama kunci deskriptornya:

```sql
SELECT resource_type, count(*) AS runs,
       sum((attributes->>'purgedCount')::int) AS deleted_rows,
       min(created_at) AS first_run, max(created_at) AS last_run
FROM awcms_audit_events
WHERE module_key = 'data_lifecycle' AND action = 'purge'
GROUP BY resource_type ORDER BY resource_type;
```

Peristiwa itu memuat jumlah baris, bukan baris yang mana. Untuk
`newsletter.subscribers`, jumlahnya juga mencakup permintaan yang tidak pernah
dikonfirmasi, yang memang harus dihapus. Peristiwa audit punya masa simpan sendiri,
jadi run yang lama bisa sudah tidak ada.

**Pemulihan hanya bisa dari cadangan, dan itu keputusan operator.** Yang perlu
dipertimbangkan: seseorang bisa sudah berhenti berlangganan atau meminta
penghapusan setelah cadangan dibuat, dan alamat yang kehilangan baris `suppressed`
atau `unsubscribed` bisa sudah mendaftar lagi. Worker yang pendaftarannya terhapus
harus didaftarkan ulang. Purge tidak punya bukti bahwa server tanpa catatan server
sudah dinonaktifkan, jadi pendaftaran worker, deployment, dan postur privasi AI yang
menyebut server seperti itu tetap disimpan; hapus sendiri bila servernya memang
sudah tidak ada.

### Baris yang tetap tersimpan tanpa akhir (Issue #2434)

- **Alamat newsletter yang ditahan.** Penahanan tidak punya masa simpan: itulah yang
  menolak alamatnya. Operator bisa menghapus alamatnya sendiri (bagian berikutnya).
- **Akses bantuan.** Sebuah akses tetap tersimpan selama ada peristiwa audit atau
  keputusan akses yang menyebutnya. Job di halaman ini menghapus keputusan akses
  yang lama, tetapi peristiwa audit hanya dihapus `bun run logs:audit:purge`. Di
  tempat job itu tidak dijadwalkan, akses yang disebut peristiwa audit tersimpan
  tanpa akhir.

### Alamat newsletter: masa simpan dan penghapusan (Issue #2449)

| Status         | Berapa lama alamatnya tersimpan                                                             |
| -------------- | ------------------------------------------------------------------------------------------- |
| `pending`      | 30 hari setelah surel konfirmasi terakhir (deployment boleh mengatur 7 sampai 365)          |
| `active`       | selama langganannya berjalan                                                                |
| `unsubscribed` | satu tahun setelah hari orangnya berhenti; tetap, di deskriptor dan di `sql/1230`           |
| `suppressed`   | tanpa akhir, atau sampai operator menghapusnya; setelah itu hanya tersisa hash berkunci-nya |

`bun run data-lifecycle:archive-purge` menjalankan baris pertama dan ketiga, jadi
tidak ada yang terhapus di tempat job itu tidak dijadwalkan. Memakai tautan berhenti
sekali lagi tidak memulai ulang tahunnya. Satu tahun adalah masa terpanjang, bukan masa
yang dijanjikan: bila seseorang memasukkan alamat itu lagi di formulir publik, statusnya
menjadi `pending`, dan alamatnya terhapus setelah 30 hari bila tidak ada yang
mengonfirmasinya. Pemberitahuan privasi pengendali menyebut
masa simpan ini; tidak ada pemberitahuan yang dikirim sebelum atau sesudahnya.

**Penghapusan.** `/admin/newsletter` dan `DELETE /api/v1/newsletter/subscribers/{id}`
menghapus satu alamat atas permintaan orangnya. Ini membutuhkan
`newsletter.subscribers.delete` dan ditolak selama ada penahanan hukum pada
`newsletter.subscribers` atau pada tenant. Yang tersisa di tempat lain:

- **Antrean surel.** Surel konfirmasi yang masih menunggu dibatalkan. Surel yang
  dibatalkan atau sudah terkirim menyimpan alamatnya selama masa simpan antrean surel.
- **Jejak audit.** Entri lama menyimpan alamat yang disamarkan, dan alasan yang ditulis
  saat alamatnya ditahan, selama masa simpannya sendiri. Entri penghapusan tidak
  menyimpan keduanya.
- **Cadangan.** Pemulihan mengembalikan alamatnya, dan penghapusan ini tidak diulang.
  Sampai itu ada, catat penghapusan sejak cadangan dibuat dan ulangi dengan tangan.
- **Hash alamat yang ditahan** masih data pribadi: siapa pun yang punya kuncinya bisa
  mencocokkan sebuah alamat yang dikenal dengannya. Hash itu hanya bisa dibandingkan dengan kunci di
  `EMAIL_RECIPIENT_HASH_KEYS`. Simpan kunci itu di cincin selama
  `bun run security:readiness` masih menghitung baris padanya. Bila kuncinya hilang,
  hash itu tidak cocok dengan apa pun: alamat yang dihapus bisa dimasukkan lagi dan
  mendapat surel konfirmasi. Tidak ada yang bisa membuatnya ulang, karena alamatnya
  sudah tidak ada.

## Archive port dan restore procedure (local/offline archive)

Provider-neutral (`domain/archive-port.ts`); default DAN target adapter
pertama: `local_offline` (`infrastructure/local-archive-adapter.ts`) —
menulis artefak JSONL/CSV ke `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH`,
checksum SHA-256, manifest tercatat di
`awcms_data_lifecycle_archive_manifests` (lokasi, jumlah baris, rentang
cursor, checksum, versi skema, referensi prosedur restore).
`external_object_storage` adalah nilai valid untuk `archive.port`
(typing forward-compatible) tapi belum ada adapter nyata.

**Prosedur restore (local/offline archive):**

1. Cari manifest lewat `GET /api/v1/data-lifecycle/runs` (korelasi
   `jobRunId`/`correlationId`) atau langsung query
   `awcms_data_lifecycle_archive_manifests` (akses admin/operator).
2. Verifikasi integritas SEBELUM memakai artefak apa pun:
   `ArchivePort.verify(artifactLocation, checksumHex)` — recompute
   SHA-256 dan bandingkan; harus `true` sebelum lanjut.
3. Baca isi artefak: `ArchivePort.read(artifactLocation)` — mengembalikan
   baris sebagai `Record<string, unknown>[]`. **Nilai balik JSON/CSV-
   native** (string/number/boolean/null/object), BUKAN otomatis
   ter-cast ke tipe kolom Postgres aslinya (mis. kolom `timestamptz`
   kembali sebagai string ISO, bukan objek `Date`) — operator restore
   HARUS meng-cast ulang per kolom sesuai skema tujuan, tidak diasumsikan
   sudah tepat. Untuk data finansial (mis. kolom `numeric` untuk nilai
   uang), casting yang salah adalah risiko integritas data yang lebih
   serius daripada pada data CMS — validasi tipe dan presisi secara
   eksplisit.
4. Restore-KE-tabel-sumber adalah **prosedur manual operator terpisah**
   yang terdokumentasi — port ini sengaja TIDAK menulis balik ke tabel
   sumber secara otomatis (batasan "no shared-table write" yang sama
   berlaku: hanya kode modul PEMILIK tabel yang boleh menulis ke
   tabelnya). Restore berarti operator (dengan akses admin DB langsung,
   di luar API) menjalankan `INSERT` manual dari baris yang sudah dibaca
   ke tabel tujuan, memvalidasi `tenant_id`/constraint sebelum insert.
5. Rekonsiliasi: bandingkan `rowCount` manifest dengan jumlah baris hasil
   `read()` — harus sama persis; ketidakcocokan berarti artefak korup
   atau salah lokasi, HENTIKAN restore dan investigasi sebelum lanjut.

Target pengujian end-to-end (checksum + read + rekonsiliasi jumlah baris)
mengikuti pola test integrasi base `awcms-mini` begitu modul ini
diimplementasikan di AWCMS.

## Kebijakan partisi dan panduan runbook

`partition.eligible`/`partition.granularity` pada descriptor adalah
**panduan**, bukan otomasi — otomasi operasi partisi hanya dilakukan bila
keamanan PostgreSQL bisa dibuktikan, dan migrasi destruktif seluruh tabel
yang sudah ada dalam satu PR tetap di luar cakupan. Descriptor bervolume
tinggi (mis. `logging.audit_events` bulanan; tabel transaksi finance/
inventory volume tinggi begitu modulnya ada) adalah kandidat masa depan;
descriptor volume rendah (form drafts, run history) menandai
`eligible: false` (volume belum menjustifikasi kompleksitas partisi).

**Runbook (bila suatu saat diimplementasikan — checklist evaluasi, bukan
langkah eksekusi yang sudah teruji):**

1. Buktikan volume nyata menjustifikasi partisi (metrik row count/growth
   rate, bukan asumsi) — lihat §Metrics di bawah.
2. Migrasi partisi PostgreSQL WAJIB non-destruktif: buat tabel baru
   ter-partisi, salin data via batch (bukan `ALTER TABLE` langsung pada
   tabel besar aktif), swap nama via transaksi pendek, verifikasi jumlah
   baris cocok persis sebelum drop tabel lama.
3. RLS policy dan index harus dibuat ulang PERSIS sama pada setiap child
   partition — tidak cukup pada tabel induk saja (PostgreSQL declarative
   partitioning mewarisi RLS dari induk hanya untuk beberapa operasi;
   uji eksplisit sebelum mengklaim aman).
4. Grant role aplikasi (`awcms_worker`/`awcms_app`) harus diverifikasi
   ulang berlaku pada partition baru (grant pada tabel induk partitioned
   tidak selalu otomatis mewarisi ke semua child yang dibuat belakangan,
   tergantung strategi `ALTER DEFAULT PRIVILEGES`).
5. Uji beban nyata (query plan `EXPLAIN ANALYZE` pada query
   representatif) SEBELUM dan SESUDAH partisi — partisi yang salah
   granularitas bisa memperlambat, bukan mempercepat.
6. Rencana rollback eksplisit sebelum cutover produksi.

## Config dan readiness checks

Satu var baru (target): `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` (default
`./var/data-lifecycle-archive`; riwayat append-only di atas mewajibkannya diisi). `security:readiness` menambah dua check
(`checkDataLifecycleRegistryValid` — critical, memvalidasi ulang seluruh
registry; `checkDataLifecycleLegalHoldReleaseSeparate` — critical,
memverifikasi `legal_hold.create`/`.release` tetap permission terpisah
dan `release` tetap terklasifikasi high-risk).

## Metrics

Mengikuti pola `src/lib/observability/metrics-port.ts` — label
berkardinalitas rendah, tidak pernah tenant id/row content:
`job_run_total`/`job_run_duration_ms`/`job_run_item_count` (generik dari
shared worker runner, otomatis berlaku untuk
`data-lifecycle:archive-purge` tanpa instrumentasi tambahan). Volume/
backlog/held-data per descriptor tersedia lewat `GET /api/v1/
data-lifecycle/runs` (riwayat run, count teragregasi) dan
`GET /api/v1/data-lifecycle/registry` (deskriptor terdaftar) — bukan
metrik Prometheus khusus tambahan (agregat run history sudah menjawab
"backlog seberapa besar" tanpa menduplikasi mekanisme metrics-port untuk
data yang sama).

## Pemetaan kepatuhan

Prinsip yang berlaku pada SETIAP baris tabel di bawah: **retensi adalah
keputusan per data class yang dideklarasikan pemilik tabel** (lihat
§Retensi data), bukan satu angka legal universal yang diklaim benar
untuk semua yurisdiksi/jenis data. Modul ini menyediakan MEKANISME
(registry, dry-run, legal hold, archive, purge aman) — organisasi
pengguna AWCMS tetap wajib mengadopsi kebijakan retensinya, dalam minimum menurut hukum di
catatan atas, — ini adalah tanggung jawab tambahan
dibanding base CMS generik, bukan sesuatu yang otomatis benar begitu
kode diporting.

### UU PDP (Undang-Undang Pelindungan Data Pribadi, UU No. 27/2022)

| Prinsip UU PDP                                                     | Implementasi (target)                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pembatasan penyimpanan (data disimpan tidak lebih lama dari perlu) | Setiap descriptor mendeklarasikan `retentionMinDays`/`retentionMaxDays`/`defaultRetentionDays` eksplisit; dry-run mengekspos backlog "eligible" sebelum purge nyata dijalankan                                                                                                                                   |
| Hak penghapusan/permintaan subjek data                             | Purge bounded + audit ada sebagai MEKANISME; keputusan KAPAN menghapus atas permintaan subjek tetap keputusan operasional operator, bukan otomatis dari modul ini — untuk data payroll/HR, keputusan ini juga harus mempertimbangkan kewajiban retensi ketenagakerjaan yang mungkin mengalahkan permintaan hapus |
| Akuntabilitas pemrosesan                                           | Setiap purge (mode `"generic"`) diaudit `critical` dengan `descriptorKey`/`purgedCount`/`cutoffIso`; run history menyimpan bukti eksekusi teragregasi                                                                                                                                                            |
| Legal hold vs hak hapus                                            | Legal hold OVERRIDE hak penghapusan rutin — kepatuhan terhadap kewajiban hukum lain (mis. audit pajak, sengketa ketenagakerjaan) yang sah secara hukum mengalahkan permintaan hapus rutin, konsisten dengan pengecualian lazim UU PDP untuk kewajiban hukum                                                      |

### PP PSTE (Penyelenggaraan Sistem dan Transaksi Elektronik, PP No. 71/2019)

| Aspek                                                             | Implementasi (target)                                                                                                                                                                           |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kewajiban retensi data elektronik untuk keperluan penegakan hukum | Legal hold mechanism eksplisit memungkinkan operator mem-preserve data melebihi retensi rutin saat diminta otoritas berwenang, dengan `authorityReference` sebagai bukti dasar hukum permintaan |
| Keandalan sistem elektronik                                       | Bounded batch (tidak pernah unbounded DELETE), advisory lock (tidak pernah purge ganda konkuren), checksum arsip (integritas terverifikasi)                                                     |

### ISO/IEC 27001:2022 Annex A (kontrol relevan-kode)

| Kontrol                              | Implementasi (target)                                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| A.5.33 Protection of records         | Archive manifest + checksum + restore procedure sebelum purge fisik (untuk descriptor archivable)                                                  |
| A.5.34 Privacy and protection of PII | Dry-run/run history mengagregasi count, tidak pernah row content/PII individual                                                                    |
| A.8.10 Information deletion          | Bounded, audited, permission-gated purge; `deletion.mode` eksplisit per tabel                                                                      |
| A.5.15 Access control                | ABAC default-deny + RLS pada semua endpoint; permission terpisah create/release legal hold                                                         |
| A.8.15 Logging                       | Setiap purge (`"generic"`) dan aksi legal hold diaudit `critical`/`warning` via `recordAuditEvent` yang sudah ada (tidak ada mekanisme audit baru) |

### ISO/IEC 27002:2022 (panduan implementasi kontrol di atas)

Panduan retensi berbasis-kelas (bukan satu angka global) selaras 27002
§5.33 ("retention periods should take into account... legal, statutory,
regulatory and contractual requirements" — plural, per jenis data).
Panduan penghapusan aman (27002 §8.10) tercermin di `deletion.mode`
eksplisit per descriptor (`hard_delete`/`anonymize`/
`status_transition_then_purge`) alih-alih satu strategi seragam.

### ISO/IEC 27005:2023 (manajemen risiko)

| Risiko                                                  | Mitigasi (target)                                                                                                                                                                                             |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Purge tak terbatas mengunci tabel lama                  | `batchLimit` wajib per descriptor (divalidasi registry gate, maksimum absolut 50.000), statement bounded, tidak pernah `DELETE` tanpa `LIMIT`                                                                 |
| Legal hold dilewati diam-diam                           | Precedence dicek unconditional sebelum cabang purge mana pun; `legalHold.applicable` bukan gerbang teknis (lihat §Legal hold)                                                                                 |
| Purge lintas-tenant tak sengaja                         | RLS FORCE + filter `tenant_id` eksplisit di setiap query; job iterasi tenant SATU PER SATU via transaksi tenant-scoped terpisah, tidak pernah satu query lintas-tenant                                        |
| Artefak arsip korup/tidak bisa dipulihkan               | Checksum SHA-256 wajib per manifest, `verify()` sebelum pemakaian, diuji end-to-end                                                                                                                           |
| Kredensial bocor lewat log/arsip                        | `artifactLocation` selalu path/URI, tidak pernah kredensial; tidak ada mekanisme baru yang menulis raw secret ke log                                                                                          |
| Purge dini data finance/payroll melanggar retensi hukum | Descriptor `finance.*`/`hr_payroll.*` butuh `retentionMinDays` sekurangnya 4.018 (lihat catatan di awal dokumen); registri menolak yang kurang (#1447) — risiko yang tidak ada padanannya di base CMS generik |

### ISO/IEC 27701:2025 (ekstensi privasi untuk ISO 27001, PIMS)

Dry-run dan run history mengagregasi (count per descriptor per tenant),
tidak pernah mengekspos identifier/nilai baris individual — selaras
prinsip minimisasi data PIMS. Legal hold `authorityMetadata` (jsonb)
didokumentasikan sebagai non-secret tapi tetap tenant-scoped RLS — tidak
pernah lintas tenant meski berisi metadata otoritas eksternal.

### ISO/IEC 22301 (kontinuitas bisnis)

Archive-sebelum-purge (untuk descriptor archivable) adalah bukti retensi
yang bisa dipulihkan pasca insiden — manifest + checksum + restore
procedure yang terdokumentasi dan teruji (bukan hanya diklaim) adalah
bagian dari kesiapan pemulihan data historis. Lihat juga
[`resilience-dr-verification.md`](resilience-dr-verification.md) untuk
cakupan backup/restore penuh basis data (independen dari mekanisme
arsip modul ini — archive manifest melengkapi, bukan menggantikan,
backup database rutin).

## Batasan yang dicatat, bukan diabaikan

- **Belum ada modul ini sama sekali di AWCMS** — gap utama pada tahap
  fondasi saat ini, terpisah dari batasan-batasan teknis di bawah yang
  berlaku begitu porting dari base selesai.
- **Descriptor ERP di atas hanyalah contoh ilustratif** — belum ada
  modul finance/inventory/HR-payroll/integration nyata untuk didaftarkan;
  daftar aktual akan ditentukan saat modul-modul tersebut dibangun.
- **`scope: "global"` descriptor** dieksekusi hanya sebagai descriptor
  `"definer"`. Descriptor global bermode lain diterima registry validator dan
  dilewati, bukan salah dieksekusi.
- **Tidak ada admin UI screen khusus** direncanakan sebagai bagian
  acceptance criteria awal — API dulu, layar `/admin/data-lifecycle`
  adalah follow-up yang masuk akal.
- **Adapter object-storage eksternal** — `local_offline` saja pada
  target implementasi awal.
- **Cursor tie edge case** — lihat §Ketepatan batas cursor di atas; batas
1ms yang mungkin tersisa setelah fix (berdasarkan pengalaman base),
tidak dieliminasi sepenuhnya secara teoretis.
</content>

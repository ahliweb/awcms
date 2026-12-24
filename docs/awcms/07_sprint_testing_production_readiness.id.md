🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](07_sprint_testing_production_readiness.md)

<!-- i18n-source-hash: sha256:abcf54fc3d56427863fe6d06d304363e56a72a1df6925c1ba214d1533a552d70 -->

# Bagian 7 — Sprint Plan, Testing Checklist, dan Production Readiness

> **Status dokumen (AWCMS, tahap foundation-rebuild).** AWCMS baru berada
> pada tahap fondasi (lihat [ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md))
> — **belum ada modul ERP (finance, inventory, procurement, manufacturing,
> HR/payroll) yang diimplementasikan**. Dokumen ini diadaptasi dari standar
> `awcms-mini` (base teknis yang sudah fully-implemented dan terverifikasi
> live di repo asalnya). Di sini, checklist/prosedur/target performa yang
> pada sumbernya berstatus "sudah terverifikasi live"/"tersedia" harus
> dibaca sebagai **rencana/target yang akan dijalankan begitu modul terkait
> ada** — bukan klaim bahwa AWCMS hari ini sudah lulus semuanya. Bagian yang
> menyebut sesuatu "sudah berjalan" merujuk pada mekanisme milik base
> `awcms-mini` yang diwarisi AWCMS, bukan pada modul ERP itu sendiri.

> **Contoh domain.** Dokumen sumber (`awcms-mini`) memakai domain
> retail/POS sebagai ilustrasi generik untuk aplikasi turunan apa pun. Untuk
> AWCMS, domain ERP (finance/accounting, inventory/warehouse, procurement,
> manufacturing, HR/payroll, dan integrasi payment gateway/marketplace/
> Coretax/logistik) BUKAN lagi ilustrasi — itu adalah skop produk
> sesungguhnya (lihat ADR-0001). **Pola & standar** di bawah (sprint
> discipline, testing pyramid, migration checklist, production readiness
> gate, go-live plan) tetap reusable dari `awcms-mini`; entitas/nama modul
> di bawah sudah disesuaikan ke ERP.

## Tujuan

Dokumen ini menetapkan rencana sprint, strategi testing, migration checklist, production readiness, backup/restore SOP, dan go-live checklist AWCMS.

## Prinsip sprint

1. Satu sprint menghasilkan progress nyata.
2. Semua perubahan database lewat migration.
3. API baru update OpenAPI.
4. Event baru update AsyncAPI.
5. High-risk mutation idempotent.
6. High-risk action audit log.
7. Soft delete untuk resource deletable; posted/append-only tetap immutable.
8. Dokumentasi sesuai implementasi.

## Sprint Plan 1–12 (target, ERP)

> Roadmap di bawah adalah **target perencanaan**, bukan status implementasi saat ini — Sprint 1 (Foundation) adalah satu-satunya sprint yang tumpang tindih dengan pekerjaan yang sudah ada di repo (docs/ADR/governance).

```mermaid
gantt
  title Roadmap Sprint AWCMS (target ERP)
  dateFormat X
  axisFormat S%s
  section Foundation
  S1 Foundation            :s1, 0, 1
  section Core
  S2 Tenant/Identity/Profile :s2, after s1, 1
  S3 RBAC/ABAC/RLS         :s3, after s2, 1
  S4 Finance/Accounting Core :s4, after s3, 1
  S5 Inventory & Warehouse MVP :s5, after s4, 1
  section Reliability
  S6 Logging & Pooling     :s6, after s5, 1
  S7 Procurement & Vendor  :s7, after s6, 1
  S8 Offline Sync & R2     :s8, after s7, 1
  section Ext modules
  S9 Manufacturing         :s9, after s8, 1
  S10 HR/Payroll & Tax/Coretax :s10, after s9, 1
  S11 UI/Reporting/Integrations :s11, after s10, 1
  S12 Production Readiness  :s12, after s11, 1
```

| Sprint | Fokus                       | Output utama                                                      |
| -----: | --------------------------- | ----------------------------------------------------------------- |
|      1 | Repository Foundation       | Skeleton, migration runner, OpenAPI/AsyncAPI, health              |
|      2 | Tenant, Identity, Profile   | Tenant, office, setup, login, profile resolver                    |
|      3 | RBAC, ABAC, RLS             | Role, policy, evaluator, decision log                             |
|      4 | Finance/Accounting Core     | Chart of account, jurnal, ledger entry, posting                   |
|      5 | Inventory & Warehouse MVP   | Item master, stock balance, movement, warehouse/bin               |
|      6 | Logging & Pooling           | Structured log, audit, DB pool, backpressure                      |
|      7 | Procurement & Vendor        | PO, vendor, penerimaan barang, approval workflow                  |
|      8 | Offline Sync & R2           | Sync push/pull, conflict, object queue                            |
|      9 | Manufacturing               | BOM, work order, production posting                               |
|     10 | HR/Payroll & Tax/Coretax    | Payroll run, komponen gaji, tax profile, Coretax batch            |
|     11 | UI/UX, Reporting, Integrasi | Admin UI, reports, integrasi payment gateway/marketplace/logistik |
|     12 | Production Readiness        | Workflow, security readiness, deployment, handover                |

## Sprint acceptance criteria ringkas

### Sprint 1

- `bun install` berhasil.
- `bun run build` berhasil.
- `bun run db:migrate` tersedia.
- `bun run api:spec:check` tersedia.
- `/api/v1/health` aktif.
- No secret committed.

### Sprint 2

- Tenant, office, owner dapat dibuat.
- Owner login berhasil.
- Profile resolver berjalan.
- Identifier dimasking.
- Setup locked.

### Sprint 3

- Role dan permission tersedia.
- ABAC default deny.
- Deny overrides allow.
- Decision log tercatat.
- Cross-tenant access blocked.

### Sprint 4

- Chart of account CRUD berjalan.
- Kode akun unique.
- Jurnal dan ledger entry berjalan.
- Akun inactive tidak bisa dipakai posting.
- Akun soft-deleted tidak muncul di list/search default dan tidak bisa dipakai posting.

### Sprint 5

- Item master, stock balance, dan movement berjalan.
- Posting stock movement atomic.
- Idempotency same key aman.
- Idempotency conflict 409.
- Stock lock dan rollback diuji.

### Sprint 6

- Correlation ID tersedia.
- Log diredaksi.
- Audit helper berjalan.
- Audit soft delete/restore/purge berjalan.
- Pool health endpoint aktif.
- Pool saturation terdeteksi.

### Sprint 7

- PO dan vendor CRUD berjalan.
- Approval workflow procurement berjalan.
- Penerimaan barang (goods receipt) berjalan.
- Idempotency pada posting penerimaan.

### Sprint 8

- Sync HMAC valid.
- Push/pull event berjalan.
- Duplicate event aman.
- Conflict tercatat.
- Object checksum diverifikasi.

### Sprint 9

- BOM dibuat.
- Work order dibuat dan diposting.
- Konsumsi bahan baku dan output produksi tercatat sebagai stock movement.

### Sprint 10

- Payroll run dan komponen gaji dibuat.
- Tax profile dan NITKU dibuat.
- Coretax batch XML-ready dan checksum.
- Data gaji/pajak dimasking.

### Sprint 11

- Admin shell tampil.
- Reports tenant-aware.
- Integrasi payment gateway/marketplace/logistik lewat outbox.

### Sprint 12

- Workflow approve/reject.
- Security readiness pass.
- Go-live gate blocking critical fail.
- Backup/restore SOP dan deployment profile tersedia.

## Testing Strategy

```mermaid
flowchart TB
  E[Security & Performance test<br/>cross-tenant · ABAC · load posting] --> D[API contract test<br/>OpenAPI · AsyncAPI]
  D --> C[Integration test<br/>migration · setup · posting · transfer]
  C --> B[Unit test<br/>evaluator · resolver · total · idempotency]
  style B fill:#1f6f3f,stroke:#0d3,color:#fff
  style C fill:#2a7d4f,color:#fff
  style D fill:#3a8b5f,color:#fff
  style E fill:#4a996f,color:#fff
```

Piramida: banyak unit test di dasar, sedikit end-to-end di puncak; security & performance test mengawal.

> **Menjalankan setiap lapisan seperti CI: `bun run ci:local` (Issue #1001).**
> `bun run check` menjalankan lapisan unit/kontrak dengan `DATABASE_URL`
> dikosongkan, sehingga lapisan integrasi DB-gated dan lapisan browser selama ini
> hanya berjalan di GitHub. Runner `ci:local` (`scripts/ci-local.ts`, rujukan di
> [`ci-local.md`](ci-local.md)) menjalankannya di mesin Anda dengan perintah
> workflow sendiri: `integration` = `bun run db:migrate` + `bun test
tests/integration/` (suite harness) + daftar berkas legacy ad-hoc, masing-masing
> terhadap database sementara yang dibuat dan dihapusnya; `e2e` = build,
> menyalakan server, seed lewat `POST /api/v1/setup/initialize`, `bun run
test:e2e`; `minimum-supported` = lantai Bun 1.4.0; ditambah `hygiene`,
> `changesets`, dan `quality`. Job yang tidak bisa dijalankan di mesin itu
> berstatus `SKIPPED (alasan)` dan exit code-nya bukan nol, sehingga "tes
> integrasi di-skip" tidak pernah terbaca sebagai "lulus". Ini verifikasi sebelum
> push; required checks GitHub (ruleset
> `11653326`, [`branch-protection.md`](branch-protection.md)) tetap yang
> menentukan merge.

> **E2E browser sungguhan (Playwright + Bun).** Harness-nya kini **sudah ada**
> di repo ini (Issue #166, port dari awcms-mini): `playwright.config.ts` +
> `tests/e2e/*.e2e.ts`, dijalankan lewat `bun run test:e2e` (→ `bun --bun
playwright test`, Bun-only), terpisah dari `bun test`
> (unit/integration/API-contract) — lihat skill `awcms-browser-test`. Spec
> pertama `not-found.e2e.ts` menguji route catch-all 404
> (`src/pages/[...path].ts`, memakai ulang `src/lib/html/error-responses.ts`):
> browser membuka path asing → dapat halaman 404 HTML bersih tanpa bocor
> detail internal (Issue #540). Halaman `.astro` admin kini **sudah ada**
> (Issue #166): `login.astro`, `admin/index.astro` (dashboard), dan tujuh layar
> manajemen — `offices`, `profiles`, `users`, `roles`, `abac-policies`,
> `modules`, `email-templates` — masing-masing SSR-read via fungsi aplikasi
> yang sama dengan endpoint JSON-nya, di-gate ABAC; `offices` & `profiles` juga
> punya **create-form** ter-gate permission (POST via cookie auth, script
> eksternal CSP-safe). Semua memakai
> `AdminLayout` + design token doc 14 (`src/styles/tokens.css`). Spec
> `login.e2e.ts` menguji render + properti CSP (script eksternal bukan inline —
> `default-src 'self'`), dan `admin-offices.e2e.ts` menguji alur
> ter-autentikasi penuh (login → cookie sesi → guard `/admin` → render tabel
> tiap layar, termasuk login identifier ter-mask di layar users). Dijalankan di
> CI oleh job `e2e-smoke` (`.github/workflows/ci.yml`), yang menyalakan
> `postgres:18.7`, `db:migrate`, lalu men-seed satu tenant+owner lewat
> `POST /api/v1/setup/initialize` (bootstrap sungguhan) dan mengoperkan
> kredensialnya ke spec via env.

> **Smoke aksesibilitas otomatis (`@axe-core/playwright`, Issue #877).**
> `tests/e2e/a11y-axe.e2e.ts` menjalankan `AxeBuilder` (tag WCAG 2.0/2.1/2.2
> A+AA, termasuk `wcag22aa`) terhadap setiap layar `/admin/*` statis yang
> ditemukan dari berkasnya, plus keadaan yang hanya dicapai query string —
> dalam tema terang MAUPUN gelap
> (mekanisme sungguhan aplikasi `localStorage["awcms_theme"]`, bukan override
> CSS), pada 360px dan desktop, plus tombol di `HOVERED_BUTTONS` di bawah
> penunjuk dan `ConfirmDialog`/`ReasonPanel` ADR-0125 dibuka lalu dibatalkan. Layar baru
> ikut dipindai tanpa entri di mana pun (Issue #2246; sebelumnya spec ini
> memindai delapan layar dari daftar tangan). Yang belum tercakup: layar yang
> butuh id, dan isi yang baru muncul setelah tenant punya data. Ia gagal pada pelanggaran `critical`/`serious` apa
> pun dan diklasifikasikan READ_WAVE (`tests/e2e/support/e2e-waves.ts`) —
> setiap dialog yang dibukanya dibatalkan, tidak pernah dikirim, sehingga
> tidak memutasi apa pun lewat aplikasi. Dijalankan sungguhan saat
> menambahkannya, ia menemukan dan repo ini memperbaiki lima cacat yang
> sudah terlanjur dikirim (lihat skill `awcms-browser-test` dan
> `docs/awcms/admin-ui-parity-matrix.md` §7 untuk daftarnya). Lihat komentar
> header spec itu sendiri untuk alasan ia berjalan di bawah `reducedMotion:
"reduce"` — animasi masuk `.fade-in-up` benar-benar menurunkan kontras
> terender di tengah transisi, yang bukan yang ingin diukur smoke ini.

> **Sapuan overflow responsif (Issue #884).** `tests/e2e/responsive-360.e2e.ts`
> memuat setiap layar `/admin/*` statis dan menegaskan
> `document.documentElement.scrollWidth <= innerWidth` (+1px) pada lima
> viewport: **320×256** (desktop 1280×1024 pada zoom browser 400%; 320 piksel
> CSS adalah lebar yang disebut WCAG 2.2 SC 1.4.10; Issue #2222), **360px**
> (ponsel tersempit), **640×360** (desktop 1280×720 pada
> zoom browser 200% — WCAG 2.1 SC 1.4.10 mengukur reflow dalam piksel CSS dan
> Playwright tak punya API zoom, jadi viewport CSS yang setara dipakai),
> **768px** (tablet potret) dan **1024px** (tumpang-tindih topbar #843). Tiap
> viewport adalah satu `test()` di berkas yang sama dengan asersi yang sama;
> tak ada layar atau lebar yang dikecualikan. Layar ber-id dimuat pada 320px
> dalam kedua bahasa (Issue #2272), dan di bawah 768px setiap kartu dari tabel
> bertumpuk diukur: terhadap kotak di sekelilingnya, label yang tidak tampil,
> isi yang terpotong, dan kata pendek yang terpenggal (Issue #2284).

> **Kompresi upload media (Issue #1221).** Kompresi gambar di peramban di balik
> batas default 2 MiB diuji dalam tiga lapis.
> `tests/media-image-compression-plan.test.ts` (perencana murni: dalam batas
> tidak disentuh, GIF melebihi batas ditolak, tidak pernah memperbesar, alpha
> tetap WebP, langkah kualitas/sisi terpanjang dan batas bawah),
> `tests/media-image-compression.test.ts` (orkestrasi terhadap codec palsu yang
> ukuran keluarannya fungsi dari ukuran dan kualitas, sehingga "muat pada
> kualitas 0,65" dan "mencapai batas bawah" adalah asersi yang tepat) dan
> `tests/media-image-compression-browser.test.ts` (adaptor `createImageBitmap` +
> canvas lewat lingkungan palsu yang diinjeksi — `bun test` tidak punya canvas)
> berjalan di `bun run check`; `tests/media-upload-client.test.ts` memastikan
> sesi mengklaim `byteSize` dan tipe hasil kompresi, dan
> `tests/admin-media-upload-compression-contract.test.ts` memastikan kabel halaman
> (live region, `data-max-bytes`, pesan terjemahan, tanpa pengecualian CSP). Spec
> peramban sungguhan `tests/e2e/media-upload-compression.e2e.ts` (JPEG melebihi
> batas dikompres dan diterima, GIF melebihi batas ditolak, tata letak 360 px)
> adalah WRITE_WAVE dan **tidak dapat berjalan di job `e2e-smoke` default**:
> pengunggah hanya dirender dengan `NEWS_MEDIA_R2_ENABLED=true`, sehingga dilewati
> di sana (storage di-mock dengan `page.route`, jadi blok `NEWS_MEDIA_R2_*`
> placeholder sudah cukup untuk menjalankannya).

> **Single flight (Issue #1224).** Setiap form dilindungi dari double submit oleh
> helper bersama di `src/lib/ui/admin-form-client.ts`, dan itu diuji pada tiga
> tingkat. `tests/admin-single-flight.test.ts` menguji unit mesin state in-flight
> yang murni (`createSingleFlight`, port yang disuntikkan) dan adaptor DOM
> terhadap `document` palsu minimal: `submit` kedua saat tertunda tidak
> mengirim request kedua, flag dilepas saat throw dan saat `{ ok: false }`,
> label `lockElement` milik halaman tetap utuh, `lockElement` idempoten, sukses
> yang berpindah halaman mempertahankan kunci, dan `pageshow` dengan `persisted`
> memulihkannya. `tests/single-flight-source-contract.test.ts` gagal bila
> script halaman memasang `submit` atau `click` yang mengubah data di luar
> helper (allow-list eksplisit di `scripts/lib/single-flight-audit.ts`) atau bila
> tabel audit di `docs/awcms/ui-single-flight-audit.id.md` usang. Bukti di
> browser adalah `tests/e2e/admin-offices-double-submit.e2e.ts` (gelombang
> write: klik ganda dan Enter menghasilkan satu `POST` dan satu baris) dan
> `tests/e2e/login-double-submit.e2e.ts` (gelombang read: request login
> dipenuhi oleh spec, satu percobaan terkirim, dan percobaan yang ditolak bisa
> diulang). Seperti semua spec e2e, keduanya berjalan di tempat yang punya
> browser dan tenant ter-seed (CI `e2e-smoke`).

> **Runner test.** Runner = **`bun test`** (`bun:test`), berkas di
> `tests/`. Daftar target di bawah bersifat **target rencana modul ERP**,
> bukan status implementasi hari ini — belum ada satu pun modul ERP
> (finance, inventory, procurement, manufacturing, HR/payroll) yang
> berjalan di repo AWCMS.

> **Belum ada modul domain nyata di AWCMS (berbeda dari `awcms-mini`).**
> Base sumber (`awcms-mini`) punya modul `blog_content` (CMS) yang sudah
> berjalan penuh dengan suite integration test lengkap sebagai contoh nyata
> non-ilustratif. AWCMS tidak mewarisi modul CMS tersebut sebagai bagian
> dari skop produk — modul pertama yang akan menjadi "contoh nyata, bukan
> ilustratif" di AWCMS adalah salah satu modul ERP inti (kandidat: Finance/
> Accounting Core, Sprint 4). Sampai modul itu ada, seluruh target
> unit/integration/contract di bawah adalah rencana.

### Unit test target

- ABAC evaluator.
- Profile resolver.
- Perhitungan harga/kurs.
- Perhitungan stock movement.
- Perhitungan total jurnal/ledger.
- Idempotency service.
- Transaction posting guard.
- Perhitungan VAT/PPh.
- Procurement/manufacturing status machine.
- Payroll component calculation.
- HMAC signature.
- AI tool policy (jika modul AI analyst diaktifkan).

### Integration test target

- Migration dari database kosong.
- Setup wizard.
- Login owner/operator.
- Chart of account & jurnal create.
- Opening stock/opening balance.
- Posting transaksi finansial.
- Stock berkurang/bertambah sesuai movement.
- Payroll run posting.
- Sync outbox event.
- VAT/tax invoice draft.
- Procurement/manufacturing workflow.
- ABAC dan RLS.

### API contract test

- OpenAPI valid.
- Success/error response standard.
- Tenant header ada.
- Idempotency header ada.
- Pagination konsisten.
- `includeDeleted`/restore/purge contract konsisten untuk resource soft-deletable.
- Sensitive data tidak tampil penuh.

### Security test

- Tenant A tidak bisa baca Tenant B.
- Role non-finance tidak bisa export Coretax/payroll.
- Role operasional tidak bisa assign role.
- Soft-deleted record tenant lain tetap tidak terlihat; archive view butuh permission.
- Password/token/API key tidak masuk response/log.
- NPWP/NIK/rekening bank/gaji dimasking.
- Sync HMAC invalid ditolak.
- AI raw PII/SQL ditolak (jika modul AI analyst diaktifkan).

### Performance test awal

| Area                            |               Target awal |
| ------------------------------- | ------------------------: |
| Pencarian item/produk           |                  < 300 ms |
| Tambah baris dokumen transaksi  |                  < 300 ms |
| Post transaksi finansial normal |                   < 1.5 s |
| Cetak dokumen (invoice/slip)    |                     < 3 s |
| Laporan keuangan harian         | < 2 s data kecil-menengah |
| Pool acquire critical           |           < 500 ms normal |
| Sync push small batch           |                     < 2 s |

> **Suite performa berbasis generik (diwarisi dari `awcms-mini`) — belum
> diimplementasikan di repo ini.** `bun run performance:suite` dan
> `bun run performance:query-plan:check` **belum ada** di `awcms`: tidak
> ada key itu di `package.json`, dan repo belum punya
> `src/lib/performance/`/`scripts/performance-suite.ts`. Lihat
> [`performance-suite.md`](performance-suite.md) untuk arsitektur target
> (fixture multi-tenant, skenario load/soak/saturasi, budget regresi
> query-plan) yang akan diporting dari base begitu modul ERP terkait ada.
> Tabel di atas adalah target ilustratif domain ERP AWCMS, bukan angka
> yang sudah divalidasi suite nyata.

## Migration checklist

### Sebelum migration

- Backup database dibuat.
- Backup diverifikasi.
- Migration direview.
- Nomor migration benar.
- Tidak ada destructive SQL tanpa rencana.
- Soft-delete table memiliki kolom/index/partial unique yang benar bila diperlukan.
- RLS, index, constraint dicek.
- Recovery plan disiapkan.

### Saat migration

- Latih dulu di environment kedua — **bila instalasi itu memang punya satu**.
  Repo ini tidak, dan tidak ada profil untuk itu: `staging` dihapus dari
  kosakata profil deployment
  ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)
  sebagaimana diamandemen; tersisa `development`/`production`/`offline-lan`).
  Jadi yang berdiri di depan migrasi produksinya adalah butir "Backup
  diverifikasi" di atas, dan butir itu berhenti menjadi formalitas.
- Jalankan berurutan.
- Catat start/end time.
- Stop jika error.

### Setelah migration

- Row count penting dicek.
- Constraint/index dicek.
- RLS aktif.
- API smoke test.
- Login test.
- Smoke test transaksi domain (mis. posting jurnal/stock movement begitu modul ada).
- Backup baru dibuat.

Mekanisme `bun run production:preflight` (diwarisi dari base) bersifat
**read-only** (config/security/connectivity/spec/test/build/pool-health/
migration-plan — tidak ada stage yang menulis). Menerapkan migrasi adalah
langkah terpisah dan eksplisit (`--apply-migrations --backup-verified
--acknowledge-target=<APP_ENV>`), hanya berjalan bila verdict preflight
`GO-LIVE DIIZINKAN`. **Belum ada implementasi kode untuk `production:preflight`
di repo ini** (tidak ada key itu di `package.json`, `scripts/production-preflight.ts`
belum ada) — deskripsi di atas adalah target arsitektur. Prosedur rehearsal
(hanya bagi instalasi yang memang mendirikan environment kedua) → bukti
backup → apply → rollback lengkap serta status implementasi sesungguhnya:
[`production-preflight-runbook.md`](production-preflight-runbook.md).

## Legacy migration checklist

- Backup legacy tersedia.
- Import ke schema `legacy` berhasil.
- Row count dihitung.
- Mapping table/field tersedia.
- Password legacy tidak digunakan ulang.
- Duplicate profile/master-data scan.
- Stock/saldo negative scan.
- Dry-run tanpa menulis final.
- Error/warning dicatat.

## Production readiness checklist

### Application

- Build pass.
- Migration pass (`migration:plan` stage bersih, dan apply — langkah
  terpisah, lihat §Migration checklist di atas — berhasil).
- API spec valid.
- Production preflight pass (`bun run production:preflight`, read-only;
  `APP_ENV=production` memblokir go-live bila `db:pool:health` skip) —
  **belum diimplementasikan di repo ini**, lihat
  [`production-preflight-runbook.md`](production-preflight-runbook.md).
- Setup wizard locked.
- Role default tersedia.
- ABAC default deny tested.
- RLS tested.
- Logging aktif.

### Database

- PostgreSQL version sesuai target.
- PostgreSQL tidak public.
- Least privilege DB user.
- Backup aktif.
- Restore tested.
- Index utama tersedia.
- Partial index soft delete tersedia untuk resource yang sering di-list.
- Pool sehat.
- Slow query monitoring.

### Security

- No hardcoded secret.
- `.env` permission aman.
- Password hash modern.
- Login lockout.
- RLS aktif.
- ABAC aktif.
- Audit log aktif.
- Soft delete/restore/purge audit aktif; purge dibatasi retention/legal (lihat [`data-lifecycle.md`](data-lifecycle.md) — retensi finansial/payroll ERP umumnya lebih ketat daripada retensi konten CMS).
- Tax data masking.
- Data payroll/HR masking.
- AI read-only (jika modul AI analyst diaktifkan).
- Sync HMAC jika hybrid.
- Error tidak expose stack trace.

## Backup SOP ringkas

Command contoh (konsep dasar; implementasi nyata diwarisi dari base
`deploy/backup/backup-postgres.sh`, dikeraskan dengan enkripsi + manifest
bertanda tangan — lihat `deploy/backup/README.md` untuk command lengkap
dan model keamanannya, jangan jalankan `pg_dump` polos di bawah ini
langsung terhadap production):

```bash
pg_dump --format=custom --file=/backup/awcms_$(date +%Y%m%d_%H%M%S).dump "$DATABASE_URL"
```

Checklist:

- File backup terbentuk.
- Ukuran masuk akal.
- Checksum dibuat.
- Disimpan aman.
- Tidak public.
- Retention diterapkan.
- Restore diuji.

## Restore SOP ringkas

Command contoh (konsep dasar; implementasi nyata adalah
`deploy/backup/restore-postgres.sh`, yang memverifikasi manifest HMAC +
checksum dump SEBELUM mutasi apa pun — lihat `deploy/backup/README.md`):

```bash
createdb awcms_restore_test
pg_restore --dbname=awcms_restore_test --clean --if-exists /backup/awcms_YYYYMMDD_HHMMSS.dump
```

Validasi:

- Tenant terbaca.
- User terbaca.
- Master data/transaksi ERP terbaca (begitu modul terkait ada).
- Login test.
- Smoke test modul aktif.
- Report smoke test.

`deploy/backup/restore-drill.sh` mengotomasi restore drill terjadwal: pilih
backup eligible terbaru (terenkripsi atau polos) → verifikasi manifest +
dekripsi bila perlu → restore ke database disposable → verifikasi migrasi
schema, baris tenant, dan `FORCE ROW LEVEL SECURITY` → tambahkan bukti
RTO/RPO ke `restore-drill-evidence.jsonl`. Tidak pernah meneruskan
`--target` di mana pun, sehingga tidak bisa menyasar database hidup
sekalipun karena kesalahan operator.

`bun run resilience:dr-drill` (lihat
[`resilience-dr-verification.md`](resilience-dr-verification.md)) — **belum
ada implementasi kode untuk tool ini di repo ini**, ini adalah target
arsitektur yang diwarisi dari base — memperluas ini menjadi
failure-injection terkontrol: disconnect PostgreSQL (level klien), pool
saturation, worker interruption (SIGTERM nyata), dan partial provider
outage (SSO/email — R2 cross-verified), plus tier `--full` yang
menjalankan `restore-drill.sh` di atas. Interlock keamanannya menolak
eksekusi secara default terhadap target mirip-produksi tanpa kemungkinan
override untuk `APP_ENV=production`.

## Go-live plan

```mermaid
flowchart LR
  H7[H-7<br/>master data · training · uji backup] --> H3[H-3<br/>freeze · preflight · security · load test]
  H3 --> H1[H-1<br/>backup final · cek operator/environment]
  H1 --> H0[Hari H<br/>start · health · transaksi test · monitor]
  H0 --> HP[H+1<br/>review transaksi · stok/saldo minus · backup]
```

### H-7

- Finalisasi master data (akun, item, vendor, karyawan) dan user.
- Training admin/operator.
- Uji backup restore.
- Uji posting transaksi domain aktif.

### H-3

- Freeze fitur besar.
- Production preflight.
- Security readiness.
- Pool load test.
- Review critical finding.
- Rollback plan.

### H-1

- Backup final.
- Saldo/stok awal final.
- Cek user operator.
- Cek integrasi eksternal (payment gateway/marketplace/logistik/Coretax).
- Cek SOP darurat.

### Hari H

- Start aplikasi.
- Health check.
- Login admin/operator.
- Transaksi kecil test.
- Cetak dokumen test (jika ada).
- Monitor log/error/pool.

### H+1

- Review transaksi hari pertama.
- Review stok/saldo minus.
- Review failed integration/outbox.
- Review sync conflict.
- Backup setelah hari pertama.

## Definition of MVP Ready

- Tenant setup.
- Owner/operator login.
- Master data dan saldo/stok awal.
- Posting transaksi domain inti (mis. jurnal atau stock movement).
- Idempotency berjalan.
- Audit log.
- Backup/restore tested.

## Definition of Production Ready

- MVP selesai.
- Security readiness pass.
- No critical finding.
- Pool health pass.
- RLS dan ABAC tested.
- Modul aktif (finance/inventory/procurement/manufacturing/HR-payroll/integrasi) tested sesuai skop yang di-deploy.
- SOP dan handover selesai.
</content>

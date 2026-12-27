🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:da5027f2abcca4a41ce4786f8c50b9fc0ba725c406c3bc26a27c41f409d80644 -->

# Tenant Admin

Tenant root, office hierarchy, tenant settings, dan setup wizard satu-kali.

## Schema

- `awcms_tenants` — root multi-tenant, unique `tenant_code`, `status` (active/inactive/suspended). **RLS-free** (lihat `application/tenant-settings-directory.ts` — endpoint wajib `WHERE id = <tenantId>` eksplisit).
- `awcms_offices` — hierarki kantor per tenant, unique `(tenant_id, office_code)` selama belum soft-deleted, RLS tenant isolation, soft delete standar. Parent hierarki dijaga FK **komposit** `(tenant_id, parent_office_id) → (tenant_id, id)` (`sql/020`), bukan FK ke `id` saja — lihat "Kenapa FK-nya komposit" di bawah.
- `awcms_tenant_settings` — 1:1 per tenant (timezone, feature flag generik), RLS tenant isolation. Isian yang menawarkan "hari ini" mengambil tanggalnya dari `fetchTenantToday()`, yang memakai timezone ini. `PATCH /api/v1/settings` hanya menerima zona waktu yang dikenal runtime ini; nilai yang tersimpan sebelumnya tetap terbaca dan boleh dikirim kembali tanpa diubah.
- `awcms_setup_state` — singleton (`id boolean PRIMARY KEY DEFAULT true`, tanpa `tenant_id`/RLS), mengunci setup permanen setelah berhasil sekali.

Skema: `sql/002_awcms_tenant_office_schema.sql`, `sql/006_awcms_setup_wizard_schema.sql`.

## Setup wizard

- `GET /api/v1/setup/status` — public. `{ locked: false }` atau `{ locked: true, tenantId, lockedAt }`.
- `POST /api/v1/setup/initialize` — public, hanya sekali. Satu transaksi: klaim lock (`INSERT ... ON CONFLICT DO NOTHING`), buat tenant, `SET LOCAL app.current_tenant_id`, tenant_settings, office (`head_office`), profile+identity+tenant_user owner, role `owner` (`is_system=true`) berisi seluruh permission yang ada saat itu, assignment owner, kunci `setup_state`. Orkestrasi di `application/platform-bootstrap.ts`.
- Dengan `APP_ENV=production` panggilan itu butuh header `X-Setup-Bootstrap-Token` berisi nilai `SETUP_BOOTSTRAP_TOKEN` (minimal 32 karakter); kosong, terlalu pendek, atau berbeda dijawab `403 SETUP_TOKEN_REQUIRED`. Di lingkungan lain ia hanya dicek bila variabelnya diisi. Urutan: rate limit, token, body, captcha, hash password, database (`domain/setup-bootstrap-token.ts`). Langkah operator: `docs/awcms/deploy-coolify.id.md` §Setup pertama.

### Nama pemilik (Issue #1940)

`ownerDisplayName` (wizard setup dan `POST /api/v1/tenants`) melewati `normalizeNameAllowingAt` (`_shared/display-name-normalizer.ts`): karakter kontrol, bidi, dan tak terlihat lain dibuang, minimal satu karakter terlihat harus tersisa, paling banyak 200 karakter, dan nilai berbentuk alamat email ditolak dengan `400 VALIDATION_ERROR` (satu pesan tetap; nilainya tidak pernah digemakan). Tanda `@` di tempat lain dalam nama diterima. Baris yang ditulis sebelum aturan ini tidak dimigrasi: mengirim ulang nilai lama itulah yang memunculkan penolakan.

### Nama organisasi (Issue #2016)

`tenantName` dan `officeName` (wizard penyiapan dan `POST /api/v1/tenants`, yang memakai satu validator yang sama) serta `tenantName` dan `legalName` (`PATCH /api/v1/settings`) mengikuti aturan yang SAMA, lewat `normalizeNameAllowingAt` yang sama: karakter kontrol, bidi, dan karakter tak terlihat lain dibuang, harus tersisa setidaknya satu karakter yang terlihat, paling panjang 200 karakter, dan nilai yang SELURUHNYA berbentuk alamat surel ditolak. Tanda `@` di dalam nama biasa — jenama seperti `Warung @ Pojok` — tetap diterima. Sebelum ini keempatnya hanya memakai `trim()`, yang tidak membuang U+200B, sehingga nama yang isinya hanya karakter tak terlihat lolos sebagai "tidak kosong" dan dua nama yang tampak sama di layar dapat tersimpan berbeda.

Pemilik memutuskan pada 2026-12-12 bahwa nama organisasi mengikuti aturan nama orang alih-alih memakai varian yang hanya membersihkan, sehingga modul ini memegang satu aturan, bukan empat perilaku. Imbalan yang tercatat bersama keputusan itu: tenant yang memang berjenama alamat harus memilih nama lain, dan tidak ada jalan keluar.

`legalName` tetap opsional — `null` dan string kosong sama-sama berarti "tidak ada nama badan hukum", dan hanya nilai yang ada tetapi tidak dapat dipakai yang ditolak. Nilai kosong sekarang tersimpan sebagai `NULL`, sedangkan `trim()` yang lama menyimpan `""`. `legalName` yang isinya hanya U+FEFF terhitung kosong karena `trim()` membuangnya, sementara yang hanya U+200B ditolak; kedua hasil itu aman, jadi pembelahannya dibiarkan dan dipaku sebuah uji. Nama penyiapan yang tidak dikirim tetap mendapat penolakan `is required`, jawaban yang berbeda dari ada-tetapi-tidak-dapat-dipakai. Batas 200 karakter dideklarasikan di `openapi/modules/tenant-admin.openapi.yaml` untuk kelima request body (pembaruan pengaturan, penyiapan, pembuatan tenant, pembuatan kantor, pembaruan kantor). Seperti pada #1940, baris yang ditulis sebelum aturan ini tidak dimigrasikan: penolakannya tersingkap saat nilai lama dikirim ulang.

Aturan yang sama juga berlaku untuk dua penulis lain kolom `office_name`, yaitu `POST /api/v1/offices` dan `PATCH /api/v1/offices/{id}`, sehingga penolakan wizard penyiapan tidak dapat dilewati satu permintaan berikutnya: nama kantor yang hanya berisi karakter tak terlihat atau berbentuk alamat kini ditolak di sana juga (perilaku lebih ketat yang terlihat pengguna), paling panjang 200 karakter, dan penolakan tidak pernah mengulang nilainya. Pada pembuatan, `officeName` yang tidak dikirim atau kosong tetap mendapat penolakan `officeName is required.` dan normalizer baru berjalan setelahnya, sehingga satu field hanya menghasilkan satu galat; pada pembaruan `officeName` tetap opsional dan hanya divalidasi bila dikirim. `officeCode`, `officeType`, `parentOfficeId`, dan `status` tidak berubah.

## Tenant settings

`GET/PATCH /api/v1/settings` — guard `tenant_admin.tenant_settings.{read,update}`.

## Akhir layanan (Issue #1698)

`POST /api/v1/tenants/{id}/end-service` (izin platform
`tenant_admin.tenant_lifecycle.retire`) membuat tenant `inactive` dan mencatat
`service_ended_at`; `restore` menghapusnya (dan saat itu butuh `retire` juga), dan
`suspend` ditolak selama terisi.
Hanya API. Lihat [runbook](../../../docs/awcms/tenant-end-of-service-runbook.id.md).

## Offices

`GET/POST /api/v1/offices`, `GET/PATCH/DELETE /api/v1/offices/{id}`, `POST /api/v1/offices/{id}/restore` — guard `tenant_admin.office_management.{read,create,update,delete}`.

`GET /api/v1/offices` **keyset-paginated**: maksimal 100 baris per halaman, urut **terbaru dulu**, plus `nextCursor` opaque (`null` di halaman terakhir). Cursor rusak → `400`, bukan diam-diam menyajikan halaman 1.

### Soft-delete + restore (Issue #171)

- `DELETE /api/v1/offices/{id}` — guard `office_management.delete`. Soft delete (`deleted_at/deleted_by/delete_reason`), **bukan** hard delete: baris tetap restorable dan kode office langsung bebas dipakai ulang (partial unique index `WHERE deleted_at IS NULL`). Body opsional/bodyless — `reason` yang ada disimpan+diaudit, `reason` kosong ditolak. Audit `delete` severity `warning`. 404 bila id tak ada/tenant lain/sudah terhapus.
- `POST /api/v1/offices/{id}/restore` — guard **`office_management.update`** (bukan `delete`, bukan action `restore` tersendiri: activity ini tak punya permission `restore`, dan un-delete adalah edit siklus-hidup record — otoritas yang sama dengan mengubah office). Membersihkan stempel delete, mengisi `restored_at/restored_by`, audit `restore` severity `warning`. Idempotent-safe: restore ulang → 404. **409 `OFFICE_CODE_ALREADY_EXISTS`** bila office live lain sudah mengambil kode itu selagi terhapus — partial unique index memicu 23505 pada UPDATE; ditangkap **di dalam** `withTenant` (tanpa tulis apa pun setelahnya) dan dipetakan 409, aturan yang sama dengan `createOffice`.

`restoreOffice` membaca `office_code` baris terhapus **sebelum** UPDATE — untuk menamai `DuplicateOfficeCodeError` dengan presisi sekaligus jadi cek eksistensi (id live/absen → tak ada baris → 404 sebelum tulis apa pun).

Layar admin `admin/offices.astro`: form **create office** (gate `.create`), plus **inline edit per-baris** (name + status → PATCH, gate `.update`), tombol **soft-delete** per-baris (gate `.delete`), dan section **"Deleted offices"** dengan tombol **Restore** (gate `.update`). Semua gate UI hanya UX — otoritas tetap guard endpoint. Script bundled eksternal (CSP-safe), pakai `sendJson(method,url,body?)` dari `admin-form-client.ts` termasuk DELETE/restore bodyless.

### Kenapa FK-nya komposit (GHSA-r7cx-c4jh-cvvw)

`parent_office_id` dulu `REFERENCES awcms_offices (id)` — FK ke primary key saja, yang tidak berkata apa pun soal tenancy. Admin tenant A bisa mengirim `parentOfficeId` milik tenant B dan dapat `200 OK`; hierarkinya menyeberang tenant, dan field itu sekaligus jadi existence oracle (id nyata milik tenant lain → 200, uuid acak → FK violation → 500).

**RLS tidak menolong dan memang tidak bisa**: PostgreSQL menjalankan pemeriksaan integritas referensial dengan hak pemilik tabel dan **melewati RLS** — jadi lookup parent di balik FK tetap melihat baris tenant B walau sesi dipin ke tenant A. Terbukti masih tembus setelah `FORCE ROW LEVEL SECURITY` aktif (`sql/017`). RLS membatasi apa yang bisa di-SELECT sebuah query; ia tidak membatasi apa yang boleh direferensikan sebuah constraint.

Dua lapis, tidak redundan:

1. **FK komposit** (`sql/020`) — invarian level database, berlaku walau tidak ada kode aplikasi yang jalan.
2. **Validasi aplikasi** (`createOffice` → `fetchOfficeById(tx, tenantId, parentOfficeId)`) — mengubah parent buruk jadi `400` yang benar (bukan FK violation → 500), **dan** menolak parent yang sudah soft-deleted, yang tidak bisa diungkapkan FK mana pun (baris soft-deleted masih ada secara fisik).

Ketiga sebab parent buruk — tidak ada, milik tenant lain, sudah soft-deleted — sengaja gagal **identik** (`ParentOfficeNotFoundError` → satu pesan yang sama). Membedakannya di response persis oracle yang ditutup advisory ini.

**Aturan yang harus dijaga**: pemeriksaan parent wajib mendahului tulis pertama di `createOffice`. `withTenant` COMMIT saat callback-nya return normal, jadi route yang menangkap error di dalam transaksi lalu return 4xx akan **mem-persist** apa pun yang tertulis sebelum throw. Begitu juga `DuplicateOfficeCodeError` (23505 → `409 OFFICE_CODE_ALREADY_EXISTS`): ditangkap **di dalam** `withTenant` supaya tidak dihitung circuit breaker (`tenant-context.ts` mengecualikan kelas 23 lewat cek `instanceof PostgresError` yang tidak lagi cocok begitu error-nya dibungkus), dan INSERT-nya berjalan di dalam **savepoint** (Issue #1099), sehingga 23505 di-rollback ke savepoint itu dan transaksi tetap valid: 409 ter-commit normal (dulu statement gagal membuat transaksi abort dan Bun >= 1.4.3 melempar error pada commit itu). Tidak ada audit event untuk percobaan yang ditolak.

## Belum tersedia

Seed ABAC policy row (`awcms_abac_policies` kosong — evaluator memakai aturan generik di `evaluateAccess`), event AsyncAPI `tenant.created`/`access.assignment`, role selain `owner`, module-management (enable/disable modul per tenant).

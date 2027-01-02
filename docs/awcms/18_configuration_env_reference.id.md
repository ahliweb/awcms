🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](18_configuration_env_reference.md)

<!-- i18n-source-hash: sha256:84da23470a9535607f7d5fcac43ab4653b50e98ce887d988e9242a77da10fd21 -->

# Bagian 18 — Configuration dan Environment Reference

> **Status (2026-07-14):** Repo `awcms` baru pada tahap fondasi ulang
> (lihat [ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md)) —
> **belum ada modul ERP yang diimplementasikan**. Dokumen ini adalah
> **standar/pola target** untuk konfigurasi fondasi (runtime, database, auth,
> sync, storage) yang akan berlaku begitu implementasi dimulai — diadaptasi
> dari base [awcms-mini](https://github.com/ahliweb/awcms-mini) yang sudah
> fully implemented, DIKURANGI seluruh env var yang spesifik untuk fitur CMS
> (blog/news portal, social publishing, visitor analytics publik, R2 media
> berita) yang tidak relevan untuk skop ERP repo ini. Env var spesifik modul
> ERP (finance, inventory, procurement, manufacturing, HR/payroll) dan
> integrasi bisnis (payment gateway, marketplace, Coretax, logistik) BELUM
> ada — akan didokumentasikan bertahap begitu modul itu benar-benar dibangun
> (lihat §ERP & integrasi bisnis — placeholder di bawah), bukan ditulis di
> muka.

## Tujuan

Dokumen ini akan melengkapi referensi konfigurasi fondasi AWCMS: seluruh
environment variable, feature flag opsional, presedensi konfigurasi, profil
per-environment, penanganan secret, dan topologi deployment offline/LAN-first
yang menjadi baseline platform ERP ini.

## Prinsip konfigurasi

1. Semua secret hanya dari **environment**, tidak pernah di kode/commit.
2. `.env` di-ignore; `.env.example` hanya placeholder.
3. Provider eksternal (payment gateway, marketplace, tax/logistik, dst.)
   **opsional** via feature flag; default off.
4. Operasional inti (mis. transaksi/pencatatan) tidak boleh gagal karena
   provider off — degradasi anggun (queue/pending), bukan hard failure.
5. Konfigurasi tervalidasi saat boot; nilai wajib yang hilang menghentikan
   start dengan pesan jelas.
6. Soft delete adalah perilaku platform wajib, bukan feature flag;
   retention/purge dikontrol policy dan workflow.
7. Runtime, build, dan seluruh tooling wajib **Bun** (Bun-only); tidak ada
   binary `node` di jalur dev/build/deploy.

## Runtime & tooling (Bun-only)

- **Runtime & package manager**: Bun (`packageManager: bun@x.y.z` mengunci
  versi). Semua script `package.json` dipanggil via `bun`/`bun run`; tidak
  ada `node`/`npm`/`npx`/`pnpm`/`yarn`.
- **Build/dev**: bin dengan shebang node (astro/vite) dijalankan
  `bun --bun …` agar tidak jatuh ke binary `node`. Jangan sediakan varian
  script `build:node`.
- **Server**: `Bun.serve` native; jika memakai `@astrojs/node` (standalone)
  untuk SSR, entry dijalankan `bun ./dist/standalone-entry.mjs` (runtime tetap
  Bun).
- **Database**: `Bun.sql` atau `postgres` (postgres.js).
- **Deployment**: `deploy/systemd` `ExecStart` memakai path `bun`; image
  container memakai basis `oven/bun` (bukan `node`). CI Bun-only
  (setup-bun, `bun install --frozen-lockfile`, `bun test`,
  `bun --bun astro build`).
- **Diizinkan** (bukan pelanggaran): import `node:*` (API bawaan Bun) dan
  `@types/*` di devDependencies — keduanya tidak menarik runtime Node.js.

## Presedensi

```mermaid
flowchart LR
  Def[Default kode] --> Env[Environment variable] --> Set[awcms_tenant_settings - per tenant/entitas] --> Eff[Konfigurasi efektif]
```

- Runtime/secret (DB, auth, HMAC sync, provider key): dari **environment**.
- Preferensi tenant/entitas (locale, timezone, theme): dari **`awcms_tenants`**;
  flag fitur tampilan: dari **`awcms_tenant_settings`**. Dikelola lewat
  `GET/PATCH /api/v1/settings` dan layar `/admin/settings` (rencana target).
- Retention soft delete/purge dapat menjadi tenant policy, tetapi tidak boleh
  menonaktifkan audit, RLS, atau default filter `deleted_at IS NULL`.

## Referensi environment variable

Legenda: Wajib = perlu untuk boot; Sensitif = jangan bocor ke log/response.

> **Catatan status**: tabel di bawah adalah target standar konfigurasi
> fondasi. `src/lib/config/registry.ts`, `scripts/validate-env.ts`, dan
> `scripts/config-docs-check.ts` (config registry terstruktur + parity check
> tiga arah registry/`.env.example`/dokumen ini) **belum diimplementasikan**
> di repo ini — akan dibangun mengikuti pola yang sama seperti awcms-mini
> begitu implementasi fondasi dimulai.

### Inti aplikasi

| Var                         | Wajib | Default                 | Sensitif | Fungsi                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | ----- | ----------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                   | Ya    | `development`           | –        | development/test/production (`staging` DIHAPUS — ADR-0083)                                                                                                                                                                                                                                                                               |
| `APP_URL`                   | Ya    | `http://localhost:4321` | –        | Base URL aplikasi                                                                                                                                                                                                                                                                                                                        |
| `APP_PROCESS_COUNT`         | –     | `1`                     | –        | Jumlah proses aplikasi per container di balik satu port (ADR-0172, #1502). Bilangan bulat positif desimal, paling banyak jumlah vCPU node; nilai tak sah menggagalkan `config:validate` dan boot. Bawaan 1 tidak memuat supervisor. Jangan dinaikkan sebelum gerbang ADR-0172 lulus                                                      |
| `APP_SHUTDOWN_TIMEOUT_MS`   | –     | `30000`                 | –        | Batas keras drain saat `SIGTERM` (ADR-0172, #1505), pada jumlah proses berapa pun: berhenti menerima, selesaikan yang berjalan, tutup pool, kalau tidak sambungan dihancurkan dan keluar 1. Bilangan bulat 1000 sampai 120000 ms; di luar batas menggagalkan `config:validate` dan boot. Set masa tunggu berhenti orkestrator di atasnya |
| `APP_HEADERS_TIMEOUT_MS`    | –     | `10000`                 | –        | Waktu menerima header request, 1000 sampai 12000 ms. Bun menutup header yang belum lengkap pada sekitar 12 detik apa pun nilainya                                                                                                                                                                                                        |
| `APP_REQUEST_TIMEOUT_MS`    | –     | `120000`                | –        | Waktu menerima seluruh request (header dan body), 45000 sampai 600000 ms. Respons yang tetap terbuka, seperti server-sent events, tidak diputus                                                                                                                                                                                          |
| `APP_KEEP_ALIVE_TIMEOUT_MS` | –     | `5000`                  | –        | Lama sambungan keep-alive menganggur dipertahankan (praktiknya sekitar 1 detik lebih), 1000 sampai 600000 ms. Di belakang reverse proxy, set di atas idle timeout upstream milik proxy                                                                                                                                                   |
| `LOG_LEVEL`                 | –     | `info`                  | –        | `debug`/`info`/`warning`/`error`; `warn` diterima sebagai alias untuk `warning` dan mencatat pemberitahuan sekali (temuan D3 — sebelumnya ia lolos validasi, tidak cocok level mana pun, dan diam-diam jatuh ke `info`)                                                                                                                  |
| `AUDIT_LOG_RETENTION_DAYS`  | –     | `730`                   | –        | Retensi `awcms_audit_events` (hari), dipakai job purge audit log                                                                                                                                                                                                                                                                         |
| `FORM_DRAFT_RETENTION_DAYS` | –     | `30`                    | –        | Retensi draft form `expired`/`abandoned` (hari)                                                                                                                                                                                                                                                                                          |

Timezone/locale default per tenant/entitas direncanakan dari data
(`awcms_tenants`/`awcms_tenant_settings`), bukan env var — mengikuti pola
awcms-mini yang men-deprecate `APP_TIMEZONE`/`APP_DEFAULT_LOCALE` sebagai env
var karena nilai efektifnya selalu berasal dari DB per tenant.

### Database & pool

| Var                                     | Wajib                    | Default                         | Sensitif    | Fungsi                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------------ | ------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                          | Ya                       | –                               | Ya          | Koneksi PostgreSQL runtime; arahkan ke role `awcms_app` (lihat §Model role database)                                                                                                                                                                                                                                                                                                                    |
| `AWCMS_APP_DB_PASSWORD`                 | –                        | –                               | Ya          | Password role `awcms_app` dipakai script init container; harus sama dengan password di `DATABASE_URL`                                                                                                                                                                                                                                                                                                   |
| `DATABASE_POOL_MAX`                     | –                        | `20`                            | –           | Maks koneksi pool (kind `app`; default untuk `worker`/`setup` juga, kecuali di-override)                                                                                                                                                                                                                                                                                                                |
| `DATABASE_POOL_MAX_WORKER`              | –                        | fallback ke `DATABASE_POOL_MAX` | –           | Override maks koneksi pool khusus kind `worker`                                                                                                                                                                                                                                                                                                                                                         |
| `DATABASE_POOL_MAX_SETUP`               | –                        | fallback ke `DATABASE_POOL_MAX` | –           | Override maks koneksi pool khusus kind `setup`                                                                                                                                                                                                                                                                                                                                                          |
| `DATABASE_STATEMENT_TIMEOUT_MS`         | –                        | `15000`                         | –           | Timeout statement                                                                                                                                                                                                                                                                                                                                                                                       |
| `DATABASE_PGBOUNCER`                    | –                        | `false`                         | –           | Mode PgBouncer (transaction) untuk role web; worker lalu butuh `WORKER_DATABASE_URL` langsung (`runJob` dan `config:validate` gagal bila tidak)                                                                                                                                                                                                                                                         |
| `WORKER_DATABASE_URL`                   | –                        | fallback ke `DATABASE_URL`      | Ya          | Koneksi + pool terpisah background job/cron; wajib URL PostgreSQL LANGSUNG, bukan PgBouncer. Opt-in ke role `awcms_worker` (sql/022) — lihat §Model role database. Dibutuhkan agar `email:dispatch`, `whatsapp:dispatch`, dan `whatsapp:media:fetch` bisa membuka kredensial kanal tenant bila login web adalah `awcms_app` (`sql/1340`)                                                                |
| `APP_DIRECT_DATABASE_URL`               | –                        | –                               | Ya          | URL PostgreSQL LANGSUNG (bukan PgBouncer) login `awcms_app` untuk tiga job terjadwal role-app (`hr-commission:intents:post`, `omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`). Wajib bila `DATABASE_PGBOUNCER=true` (kalau tidak, job dan `config:validate` gagal); diabaikan bila tidak. Kredensial scope-job, tidak pernah dicatat di log (Issue #2102)                                 |
| `SETUP_DATABASE_URL`                    | –                        | fallback ke `DATABASE_URL`      | Ya          | Koneksi + pool terpisah `POST /api/v1/setup/initialize`. Opt-in ke role `awcms_setup` (sql/022)                                                                                                                                                                                                                                                                                                         |
| `SECURITY_READINESS_PROBE_DATABASE_URL` | –                        | kosong                          | Ya (secret) | Login istimewa yang dipakai `security:readiness` hanya untuk probe perilaku yang di-rollback, pada basis data yang sama dengan `DATABASE_URL`. Diisi untuk perintah itu saja, tidak pernah untuk aplikasi atau job                                                                                                                                                                                      |
| `SETUP_BOOTSTRAP_TOKEN`                 | Setup pertama (produksi) | –                               | Ya          | Token operator untuk setup pertama, minimal 32 karakter (`openssl rand -hex 32`). Dengan `APP_ENV=production` setup ditolak bila variabel ini kosong atau terlalu pendek, atau bila header permintaan `X-Setup-Bootstrap-Token` tidak sama. Di lingkungan lain ia hanya dicek bila diisi. Tidak dibutuhkan lagi setelah setup berjalan; `config:validate` memberi peringatan bila ia kosong di produksi |

#### Model role database

Yang **benar-benar ada** di repo ini (Issue #141, #160, #163) adalah **empat**
role: migration owner, `awcms_app`, dan — opt-in — `awcms_worker`/`awcms_setup`.

1. **Migration owner** (superuser/owner) — dipakai `bun run db:migrate` saja.
   Satu-satunya role yang bisa `ALTER`/`DROP`/`CREATE`/`GRANT`. Runner
   membaca env var yang **sama** (`DATABASE_URL`), jadi jalankan migrasi
   dengan var itu ditimpa ke connection string owner, bukan `awcms_app`.
2. **`awcms_app`** ("web runtime", `DATABASE_URL`) — melayani setiap HTTP
   request dan setiap background job. Dibuat
   `sql/019_awcms_db_role_separation.sql`: bukan superuser, bukan BYPASSRLS,
   bukan pemilik tabel, DML saja (tanpa DDL). Di situlah RLS baru menjadi
   batas keamanan nyata: `FORCE ROW LEVEL SECURITY` (migration 017) menutup
   bypass pemilik tabel, tapi SUPERUSER/BYPASSRLS melewati RLS tanpa peduli
   FORCE — jadi kedua bagian harus ada, dan sebelum 019 **belum**.
   Dibuat NOLOGIN tanpa password; deployment mengaktifkannya sekali dengan
   `ALTER ROLE awcms_app LOGIN PASSWORD '<secret>';` (password tidak pernah
   masuk migration).
   Default GUC fail-closed `app.current_tenant_id =
'00000000-0000-0000-0000-000000000000'` ikut disetel pada role ini:
   query yang menyentuh tabel RLS di luar `withTenant()` mendapat **nol
   baris**, bukan error `unrecognized configuration parameter` dan bukan data
   tenant lain.

Penyempitan grant tabel global (Issue #160,
`sql/021_awcms_db_role_grants_narrow.sql`): pada tabel **global tanpa RLS**,
`awcms_app` **tidak lagi** memegang DML berlebih yang jadi residual #159 —
sekarang **read-only** pada `awcms_permissions` (katalog permission, hanya diseed
migration) dan `awcms_schema_migrations` (ledger migrasi, hanya ditulis
`db:migrate` sebagai owner), dan **tidak bisa `DELETE`** `awcms_tenants` maupun
`awcms_setup_state`. Yang **sengaja dipertahankan** karena benar-benar dipakai
jalur kode `awcms_app`: `INSERT`/`SELECT` pada `awcms_tenants` (INSERT lewat
wizard setup yang fallback ke koneksi `awcms_app`), `UPDATE` pada `awcms_tenants`
**hanya tingkat kolom** (lihat di bawah), dan `awcms_setup_state`
(`INSERT`/`UPDATE`/`SELECT`, lock singleton via jalur setup), plus DML penuh pada
tabel module-registry (`awcms_modules` + turunannya) yang ditulis saat request
oleh module-management. Regresi (tabel global baru ikut terbawa
blanket DML dari default privileges, atau tabel tenant-scoped baru RLS-forced
tapi **ungranted** → `permission denied`) ditangkap cek `security:readiness`
"Runtime role table grants match least-privilege matrix".

`UPDATE` tingkat kolom pada `awcms_tenants` (Issue #1996,
`sql/1001_awcms_tenants_app_column_update.sql`): tabel akar tenant tidak punya
RLS (ADR-0003), sehingga `UPDATE` seluruh tabel yang ditinggalkan `sql/021`
berarti satu celah di jalur `awcms_app` mana pun dapat menulis ulang
`tenant_code`, `status`, atau nama tenant lain, dengan klausa `WHERE` di kode
sebagai satu-satunya pagar. Kini `awcms_app` memegang `UPDATE` pada tepat
sembilan kolom, masing-masing kolom yang di-assign dua penulis nyata: layar
tenant-settings (`tenant_name`, `legal_name`, `default_locale`, `default_theme`,
`updated_at`, `updated_by`) dan endpoint suspend/restore (`status`,
`suspended_at`, `suspension_reason`, `updated_at`). Kolom lain (`id`,
`tenant_code`, `created_at`, `created_by`, dan setiap kolom yang ditambahkan
migrasi berikutnya) ditolak dengan `permission denied` (SQLSTATE `42501`)
sampai migrasi yang ditinjau memberinya grant, bersama
`GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS` di `scripts/security-readiness.ts`.
**Mengubah perilaku kode kustom:** deployment yang meng-UPDATE kolom lain pada
`awcms_tenants` sebagai `awcms_app` harus memindahkan tulisan itu ke migrasi
(sebagai owner) atau memperluas grant. Cek `security:readiness` "Runtime role
table grants match least-privilege matrix" membandingkan himpunan kolom yang
dapat di-UPDATE dengan daftar itu secara persis dan melaporkan grant ulang
`UPDATE` seluruh tabel.

3. **`awcms_worker`** ("background worker", `WORKER_DATABASE_URL`) dan
4. **`awcms_setup`** ("bootstrap/setup", `SETUP_DATABASE_URL`) — dibuat
   `sql/022_awcms_db_worker_setup_roles.sql` (Issue #163, paruh kedua pemecahan
   role mini-045; paruh pertama = penyempitan `awcms_app` di sql/021).
   `awcms_worker` melayani tujuh cron worker (purge audit, dispatch object/
   email/domain-event/workflow/reporting), `awcms_setup` melayani bootstrap
   `POST /api/v1/setup/initialize`. Masing-masing hanya memegang GRANT
   per-jalur-tulis yang benar-benar dipakai kodenya (ditelusuri per-script di
   repo INI, bukan disalin dari mini — set worker mini
   visitor-analytics/blog/form-drafts tidak ada di sini), dengan **nol** akses
   ke katalog global yang tidak disentuhnya (`awcms_permissions`,
   `awcms_schema_migrations`, `awcms_setup_state`, module registry). Keduanya
   bukan superuser/BYPASSRLS/owner, punya default GUC fail-closed sama seperti
   `awcms_app`, dan NOLOGIN tanpa password sampai deployment mengaktifkannya.

**OPT-IN, bukan breaking.** `getWorkerDatabaseClient`/`getSetupDatabaseClient`
(`src/lib/database/client.ts`) tetap fallback ke `DATABASE_URL` (koneksi
`awcms_app`) saat `WORKER_DATABASE_URL`/`SETUP_DATABASE_URL` kosong — deployment
yang mengelola satu connection string tetap jalan tanpa perubahan, dan role
sekadar ada tak terpakai sampai sebuah URL diarahkan padanya. Manfaat opt-in:
**isolasi pool** (job lambat tidak menghabiskan koneksi yang melayani HTTP,
`DATABASE_POOL_MAX_WORKER`/`DATABASE_POOL_MAX_SETUP`) **plus isolasi role
least-privilege nyata**. Konsekuensi jujur dari desain opsional ini: isolasi
`awcms_app` dari `awcms_tenants`/`awcms_setup_state` baru **penuh** setelah
`SETUP_DATABASE_URL` diarahkan ke `awcms_setup` — sampai itu, wizard setup masih
menjalankan INSERT/UPDATE-nya sebagai `awcms_app` lewat jalur fallback (persis
alasan sql/021 mempertahankan INSERT/UPDATE `awcms_app` di kedua tabel itu).

Regresi grant untuk KEDUA lapis role ditangkap cek `security:readiness`: tabel
global baru ikut blanket-DML atau tabel tenant-scoped baru ungranted pada
`awcms_app` oleh "Runtime role table grants match least-privilege matrix"; dan
`awcms_worker`/`awcms_setup` yang — bila diprovisikan — under/over-granted
dibanding matriksnya oleh "Worker/setup least-privilege role grants match
matrix" (non-blocking bila role belum diprovisikan: default fallback). Dibanding
kondisi sebelum 019 (semuanya lewat superuser), ini perbaikan tegas berlapis.

Pembacaan grant memakai katalog `pg_*`, jadi jalankan `security:readiness` dengan `DATABASE_URL` aplikasi (`awcms_app`); lihat [`production-readiness.id.md`](production-readiness.id.md) §Login basis data.

#### Kapasitas deployment-aware (target)

Direncanakan model kapasitas koneksi lintas-instance yang sama seperti
awcms-mini — pool/work-class per proses vs kapasitas PostgreSQL/PgBouncer
yang disetujui untuk seluruh armada instance, divalidasi lewat perintah
`database:capacity:check` sebelum go-live.

| Var                                             | Wajib | Default | Sensitif | Fungsi                                                                                                             |
| ----------------------------------------------- | ----- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_WORK_CLASS_QUEUE_MULTIPLIER`          | –     | `4`     | –        | Kedalaman antrean FIFO per work class = max konkurensi x angka ini; penuh -> reject langsung (503 + `Retry-After`) |
| `DATABASE_CAPACITY_APP_INSTANCES_MIN`           | –     | `1`     | –        | Instance `app` (web/SSR) minimum yang diharapkan berjalan bersamaan                                                |
| `DATABASE_CAPACITY_APP_INSTANCES_EXPECTED`      | –     | `1`     | –        | Instance `app` steady-state yang diharapkan                                                                        |
| `DATABASE_CAPACITY_APP_INSTANCES_MAX`           | –     | `1`     | –        | Batas atas horizontal instance `app`                                                                               |
| `DATABASE_CAPACITY_WORKER_INSTANCES_MIN`        | –     | `0`     | –        | Instance `worker` minimum (script periodik, bukan daemon selalu-jalan)                                             |
| `DATABASE_CAPACITY_WORKER_INSTANCES_EXPECTED`   | –     | `1`     | –        | Instance `worker` steady-state yang diharapkan                                                                     |
| `DATABASE_CAPACITY_WORKER_INSTANCES_MAX`        | –     | `1`     | –        | Batas atas horizontal instance `worker`                                                                            |
| `DATABASE_CAPACITY_SETUP_INSTANCES_MIN`         | –     | `0`     | –        | Instance `setup` minimum                                                                                           |
| `DATABASE_CAPACITY_SETUP_INSTANCES_EXPECTED`    | –     | `0`     | –        | Instance `setup` steady-state yang diharapkan                                                                      |
| `DATABASE_CAPACITY_SETUP_INSTANCES_MAX`         | –     | `1`     | –        | Batas atas horizontal instance `setup`                                                                             |
| `DATABASE_CAPACITY_PGBOUNCER_MAX_CLIENT_CONN`   | –     | `200`   | –        | `pgbouncer.ini`'s `max_client_conn` yang diharapkan (bila `DATABASE_PGBOUNCER=true`)                               |
| `DATABASE_CAPACITY_PGBOUNCER_DEFAULT_POOL_SIZE` | –     | `20`    | –        | `pgbouncer.ini`'s `default_pool_size` yang diharapkan (bila `DATABASE_PGBOUNCER=true`)                             |
| `DATABASE_CAPACITY_APPROVED_CONNECTIONS`        | –     | `100`   | –        | Budget koneksi PostgreSQL/PgBouncer yang disetujui untuk deployment ini                                            |
| `DATABASE_CAPACITY_RESERVED_ADMIN_CONNECTIONS`  | –     | `5`     | –        | Koneksi dicadangkan untuk admin/migration/backup-restore — tidak pernah dipakai sizing runtime app/worker/setup    |

Default di atas ditujukan aman untuk topologi LAN-first satu-instance tanpa
PgBouncer. Naikkan var instance MAX hanya saat benar-benar scale-out
horizontal.

### Auth & keamanan

| Var                                         | Wajib          | Default                                  | Sensitif | Fungsi                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | -------------- | ---------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SESSION_TTL_MIN`                      | –              | `120`                                    | –        | Umur sesi (token opaque, disimpan sebagai `token_hash` — bukan JWT) Rentang yang diizinkan 1–10080 (7 hari, #1837): `config:validate` menolak nilai lebih besar dan runtime kembali ke `120` dengan peringatan. Plafon ini menjaga retensi 30 hari sesi yang telah berakhir (dihitung dari `expires_at`, #1833) tetap terbatas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN`        | –              | `60`                                     | –        | Batas inaktivitas sesi `aal2`, dalam menit (#1642). Rentang yang diizinkan 5–60 (plafonnya angka AAL2 NIST SP 800-63B-4); nilai di luar rentang menggagalkan `config:validate` dan jatuh ke default saat runtime. Ditegakkan dari database di setiap permintaan; stempel aktivitas (`awcms_sessions.last_seen_at`, sql/484) ditulis ulang paling sering sekali per menit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN`        | –              | `720`                                    | –        | Batas inaktivitas sesi `aal1`, dalam menit (#1642). Rentang yang diizinkan 5–1440; validasi dan penegakannya sama dengan nilai `aal2`. Hanya berlaku bila `AUTH_SESSION_TTL_MIN` lebih panjang darinya.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AUTH_COOKIE_SECURE`                        | Ya (produksi)  | –                                        | –        | Runtime memasang atribut `Secure` cookie sesi **hanya** bila nilainya persis `"true"` — variabel yang **tidak diset berarti cookie TANPA `Secure`**, itulah alasan aturannya dibalik: `config:validate` di produksi menolak nilai apa pun selain `"true"`, termasuk keadaan tidak diset (gagal-tertutup, `scripts/validate-env.ts`; keadaan-absen digerbangi `tests/validate-env.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `IDENTITY_ACCESS_GRANTER_BOUND_MODE`        | –              | `report`                                 | –        | ADR-0191 langkah 3a/3b: batas pemberian peran (setiap jalur bagian 1, pemulihan peran, dan penetapan business scope dan pencabutannya). `off` melewati; `report` (bawaan; juga bila kosong) mengaudit `grant_bound_would_refuse` tanpa menolak; `enforce` menolak 409 `ROLE_NOT_WITHIN_HOLDINGS`, atau `SCOPE_NOT_WITHIN_HOLDINGS` untuk scope yang tidak dipegang pemberi yang dibatasi. Nilai lain gagal di `config:validate` dan jatuh tertutup ke `enforce` saat runtime. Sebelum `enforce`, jalankan `bun run identity-access:granter-bounds:report -- --tenant <uuid> [--days 30] [--max 200]` (langkah 4, hanya-baca, per tenant; `--max`, 1 sampai 5000, membatasi artefak tertunda yang diperiksa per jenis, yang belum kedaluwarsa lebih dulu): ia mendaftar pemberi yang pemberian terbarunya akan ditolak serta undangan tertunda dan pemberian terdelegasi belum ditebus yang melebihi pegangan pembuatnya (tidak diperiksa ulang saat ditebus), dan diakhiri baris VERDICT. Selesaikan yang terdaftar (perluas pegangan pemberi, atau cabut dan terbitkan ulang artefaknya), jalankan ulang sampai verdict aman, baru setel `enforce`, lalu simpan saklar ini satu rilis lagi. |
| `AUTH_LOGIN_MAX_ATTEMPTS`                   | –              | `5`                                      | –        | Lockout login — **per principal**, satu penghitung per manusia lintas seluruh tenant (ADR-0086)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_REAUTH_MAX_FAILURES_PER_SESSION`      | –              | `3`                                      | –        | Kata sandi saat ini yang salah yang boleh diajukan satu SESI ke pemeriksaan re-autentikasi (ganti kata sandi, enrolmen MFA) sebelum sesi itu dicabut dan credential epoch orangnya dinaikkan (#1641). Rentang 1–10; di luar rentang menggagalkan `config:validate` dan jatuh ke default saat runtime. Terpisah dari lockout login.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AUTH_LOGIN_RATE_LIMIT_MAX`                 | –              | `20`                                     | –        | Rate limit login per sumber+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AUTH_LOGIN_RATE_LIMIT_WINDOW_SEC`          | –              | `60`                                     | –        | Jendela waktu rate limit login (detik)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `TRUSTED_PROXY_ENABLED`                     | Ya (produksi)  | `false`                                  | –        | Wajib eksplisit di produksi. `true` bila di belakang proxy tepercaya (profil nginx); `false` bila terekspos langsung. Salah pilih merusak rate limit login ke dua arah — lihat catatan di bawah                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `TRUSTED_PROXY_HOP_COUNT`                   | –              | `1`                                      | –        | Jumlah hop tepercaya di depan proses ini. Entri klien dihitung dari KANAN sejauh angka ini; entri di kirinya bisa ditulis penyerang dan tak pernah dibaca (#438). Ditolak `config:validate` bila `TRUSTED_PROXY_ENABLED` bukan `true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AUTH_IP_HASH_SECRET`                       | –              | –                                        | secret   | Kunci HMAC `ipHash` audit login; kosong → kunci acak per proses (hash tak sebanding lintas restart); WAJIB (`config:validate` gagal-tertutup) bila `APP_INSTANCE_COUNT` x `APP_PROCESS_COUNT` > 1, #1577                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `IDEMPOTENCY_HMAC_SECRET`                   | Ya (produksi)  | –                                        | secret   | Kunci HMAC-SHA-256 untuk request hash idempotency (ADR-0145). Minimal 32 karakter, bukan placeholder. Produksi menolak boot dan `config:validate` gagal tanpanya; di luar produksi kosong memberi kunci acak per proses (replay setelah restart atau di instance lain dijawab 409). Merotasinya membuat retry atas request lama dijawab 409 (aman, tak pernah eksekusi ganda).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTH_PASSWORD_RESET_TOKEN_TTL_MIN`         | –              | `30`                                     | –        | Umur token reset password                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_PASSWORD_RESET_RATE_LIMIT_MAX`        | –              | `5`                                      | –        | Rate limit forgot/reset per sumber+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC` | –              | `900`                                    | –        | Jendela waktu rate limit reset password (detik)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_INVITATION_TOKEN_TTL_HOURS`           | –              | `168`                                    | –        | Umur tautan undangan, dalam JAM (ADR-0082). Resend merotasi token sehingga TTL dihitung ulang dari resend; basis data membatasi resend 5 kali per baris                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AUTH_INVITATION_RATE_LIMIT_MAX`            | –              | `5`                                      | –        | Rate limit preview/accept undangan per sumber+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AUTH_INVITATION_RATE_LIMIT_WINDOW_SEC`     | –              | `900`                                    | –        | Jendela waktu rate limit undangan (detik)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_ONLINE_SECURITY_ENABLED`              | –              | `false`                                  | –        | Gate full-online-only auth hardening — lihat §Full-online auth security hardening di bawah                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_ONLINE_SECURITY_PROFILE`              | –              | `disabled`                               | –        | `disabled` (default) atau `full_online`; wajib `full_online` bila `AUTH_ONLINE_SECURITY_ENABLED=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `TURNSTILE_ENABLED`                         | –              | `false`                                  | –        | Cloudflare Turnstile bot protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `TURNSTILE_SITE_KEY`                        | bila Turnstile | –                                        | –        | Site key publik (bukan secret) — dirender di widget `/login`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TURNSTILE_SECRET_KEY`                      | bila Turnstile | –                                        | Ya       | Secret key — hanya untuk verifikasi server-side                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `TURNSTILE_VERIFY_TIMEOUT_MS`               | –              | `5000`                                   | –        | Timeout panggilan siteverify Cloudflare (ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BLOG_VIDEO_EMBED_ENABLED`                  | –              | `false`                                  | –        | ADR-0110 — menambahkan satu origin `youtube-nocookie.com` ke `frame-src` CSP agar embed blok `video_news` bisa dimuat. Bila tidak diset, embed-nya tetap dirender dan diblokir peramban                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AUTH_PASSKEY_ENABLED`                      | –              | `false`                                  | –        | Upacara passkey (WebAuthn), ADR-0168; bawaan mati. RP ID selalu host `APP_URL` persis (Q2, tanpa override). Bila `true`, `config:validate` memeriksa origin tambahan terhadapnya dan probe verifier dipanaskan saat start                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_PASSKEY_EXTRA_ORIGINS`                | –              | –                                        | –        | Origin tambahan yang diizinkan, dipisah koma, masing-masing persis `https://host[:port]`; setiap host harus sama dengan host `APP_URL` atau subdomain batas-titiknya. Origin `APP_URL` selalu diizinkan. Uji public-suffix hanya daftar bawaan pendek, bukan Public Suffix List penuh; RP ID host persis adalah pertahanan sebenarnya                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AUTH_MFA_ENABLED`                          | –              | `false`                                  | –        | MFA/TOTP login challenge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_MFA_SECRET_ENCRYPTION_KEY`            | bila MFA       | –                                        | Ya       | Key AES-256-GCM (base64, 32 byte) untuk enkripsi-at-rest TOTP secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AUTH_MFA_RECOVERY_PEPPER_KEYS`             | bila MFA       | –                                        | Ya       | Cincin kunci pepper (`keyId:base64,…`, pertama menulis, semua memverifikasi, masing-masing 32 byte) untuk hash berkunci recovery code MFA; tidak boleh berbagi kunci dengan `AUTH_MFA_SECRET_ENCRYPTION_KEY`; lihat `mfa-totp-step-up.id.md` §2a                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `AUTH_MFA_TOTP_ISSUER`                      | –              | `AWCMS`                                  | –        | Nama issuer yang tampil di aplikasi authenticator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_MFA_TOTP_PERIOD_SEC`                  | –              | `30`                                     | –        | Panjang time-step TOTP (detik)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTH_MFA_TOTP_DIGITS`                      | –              | `6`                                      | –        | Jumlah digit kode TOTP (`6` atau `8`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AUTH_MFA_CHALLENGE_TTL_SEC`                | –              | `300`                                    | –        | Umur challenge MFA login (detik)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `AUTH_MFA_RATE_LIMIT_MAX`                   | –              | `5`                                      | –        | Rate limit verifikasi MFA per sumber+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AUTH_MFA_RATE_LIMIT_WINDOW_SEC`            | –              | `300`                                    | –        | Jendela waktu rate limit verifikasi MFA (detik)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_GOOGLE_LOGIN_ENABLED`                 | –              | `false`                                  | –        | Google OIDC login                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_GOOGLE_CLIENT_ID`                     | bila Google    | –                                        | –        | OAuth client ID dari Google Cloud Console                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_GOOGLE_CLIENT_SECRET`                 | bila Google    | –                                        | Ya       | OAuth client secret — hanya untuk token exchange server-side                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AUTH_GOOGLE_ALLOWED_DOMAINS`               | –              | –                                        | –        | Daftar domain email (dipisah koma) yang boleh auto-link; kosong = auto-link selalu ditolak                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_GOOGLE_REDIRECT_PATH`                 | –              | `/api/v1/auth/providers/google/callback` | –        | Path callback OAuth di bawah `APP_URL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `AUTH_SSO_ENABLED`                          | –              | `false`                                  | –        | Generic tenant OIDC SSO                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY`        | bila SSO       | –                                        | Ya       | Key AES-256-GCM (base64, 32 byte) untuk enkripsi-at-rest client secret provider — beda dari key MFA                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `AUTH_SSO_CLIENT_SECRET_<SUFFIX>`           | –              | –                                        | Ya       | SATU-SATUNYA bentuk nama variabel yang boleh disebut provider SSO tenant di `clientSecretEnvVar` (`^AUTH_SSO_CLIENT_SECRET_[A-Z0-9_]{1,48}$`). Tidak ada satu pun secara bawaan; buat satu per provider. Nama lain ditolak saat tulis DAN ditolak lagi saat secretnya dibaca, sehingga baris yang ditulis sebelum aturan ini tidak bisa terus bekerja                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AUTH_SSO_DISCOVERY_TIMEOUT_MS`             | –              | `5000`                                   | –        | Timeout discovery/JWKS/token-exchange OIDC provider tenant (ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_SSO_MAX_PROVIDERS_PER_TENANT`         | –              | `20`                                     | –        | Batas jumlah baris provider aktif per tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

**Meng-upgrade dengan `IDENTITY_ACCESS_GRANTER_BOUND_MODE=enforce`.** Sejak
amandemen 4 ADR-0191 saklar ini juga mencakup penetapan business scope, jadi
deployment yang sudah memakai `enforce` menolak di sana sejak versi baru pertama
kali berjalan. Untuk melihat dampaknya lebih dulu, setel `report` selama upgrade,
baca laporan dampak setelah satu masa pemakaian normal, lalu kembali ke
`enforce`. Biayanya: saklarnya satu untuk semua jalur, jadi selama `report` batas
ini juga tidak menolak apa pun di sembilan jalur lain. Sejak amandemen 5 saklar
ini juga mencakup pencabutan penetapan: `enforce` menjawab 409
`LAST_SCOPE_ASSIGNMENT` bila orang yang dibatasi mengakhiri pembatasan terakhir
seseorang, yaitu yang berakhir paling akhir. Laporan dampak mencetak berapa
orang yang masih dapat mengakhirinya
(`canEndLast`); pastikan angkanya bukan 0 sebelum `enforce`.

### Full-online auth security hardening (opsional, target)

Gate bersama untuk fitur online-only: Cloudflare Turnstile, MFA/TOTP, Google
OIDC login, generic tenant OIDC SSO, dan admin policy UI. **Bukan** pengganti
model deployment `APP_ENV=production` — deployment offline/LAN direncanakan
bisa production-grade secara operasional tanpa pernah butuh fitur
online-only ini.

- `AUTH_ONLINE_SECURITY_ENABLED` tidak di-set (atau bukan `"true"`) → seluruh
  fitur hardening online-only dianggap nonaktif; tidak ada credential
  provider apa pun yang dibutuhkan. Ini default setiap deployment
  offline/LAN.
- `AUTH_ONLINE_SECURITY_ENABLED=true` mewajibkan
  `AUTH_ONLINE_SECURITY_PROFILE=full_online` — nilai lain (termasuk
  `"disabled"` yang eksplisit kontradiktif) direncanakan gagal
  `config:validate`.
- Direncanakan satu helper terpusat (pola `isFullOnlineSecurityActive(env)`)
  yang wajib dipanggil setiap fitur online/provider-terkait sebelum
  melakukan apa pun yang online/provider-terkait — jangan re-derive aturan
  "keduanya harus setuju" di tempat lain.
- **Cloudflare Turnstile** — direncanakan divalidasi independen dari gate di
  atas, tapi aktivasi runtime butuh KEDUANYA (gate ∧ `TURNSTILE_ENABLED=true`).
  Berlaku di `POST /auth/login`, `/auth/password/forgot`,
  `/auth/password/reset`, `/setup/initialize` — token diverifikasi
  server-side ke Cloudflare siteverify SEBELUM proses password/DB yang
  mahal. Verifikasi fail-closed by design; hanya kegagalan transport genuine
  ke Cloudflare yang membuka circuit breaker-nya — respons `success:false`
  yang normal (token client memang salah) tidak memicu breaker.
- **MFA/TOTP** — `AUTH_MFA_ENABLED` direncanakan divalidasi independen dari
  gate di atas, tapi aktivasi runtime butuh KEDUANYA. MFA **opt-in per
  identity**, bukan mandatory tenant-wide. TOTP secret dienkripsi at rest
  (AES-256-GCM, `AUTH_MFA_SECRET_ENCRYPTION_KEY`) — satu-satunya secret
  aplikasi yang dienkripsi reversibel, bukan di-hash, karena harus bisa
  dihitung ulang untuk verifikasi kode. Recovery code berukuran 80 bit dan disimpan sebagai HMAC di bawah cincin pepper sisi server (`AUTH_MFA_RECOVERY_PEPPER_KEYS`).
  Reset password TIDAK menonaktifkan MFA.
- **Google OIDC login** — provider account ditautkan via `sub` (subject
  OIDC), TIDAK PERNAH via email — auto-link by email hanya terjadi bila
  `email_verified` DAN domain-nya ada di `AUTH_GOOGLE_ALLOWED_DOMAINS`
  (kosong = auto-link selalu ditolak, fail-closed). ID token diverifikasi
  kriptografis penuh (signature, issuer, audience, expiry, nonce).
- **Generic tenant OIDC SSO** — jalur PARALEL untuk provider
  tenant-configured (Okta, Azure AD, Keycloak, dst.), terpisah dari Google
  OIDC login. Client secret provider terenkripsi AES-256-GCM ATAU env-var
  reference — persis salah satu, tidak pernah keduanya, dan tidak pernah
  plaintext di response API manapun. **Break-glass enforcement**:
  `sso_required=true` atau `password_login_enabled=false` tidak bisa
  disimpan kecuali minimal satu identity break-glass yang saat ini aktif —
  dicek ulang dari DB di titik SAVE dan di titik readiness/go-live.
- **Admin policy UI** — menampilkan ringkasan status seluruh fitur di atas;
  di setiap deployment offline/LAN/local (default), halaman hanya
  menampilkan informasi read-only, tanpa form/tabel apa pun.

### Batas ukuran request body (target)

Direncanakan sebagai konstanta kode (bukan env var) — sengaja tidak dibuat
configurable agar tidak ada deployment yang bisa diam-diam melonggarkan
plafon keras tanpa review kode. Setiap handler `/api/*` yang menerima body
membaca lewat helper `readJsonBody`/`readTextBody`/`readFormBody` (pengganti
`request.json()`/`.text()`/`.formData()` langsung) — menegakkan
`Content-Length` yang dideklarasikan SEBELUM byte apa pun dibaca, dan
penghitungan byte streaming untuk body chunked/tanpa `Content-Length`. Tier
direncanakan: `default` (128 KiB, mayoritas endpoint CRUD/settings/auth),
`large` (5 MiB, endpoint konten-berat/batch — mis. import data
finance/inventory, `sync/push`/`sync/objects` batch). Plafon keras 10 MiB —
tidak ada tier yang boleh melebihinya. Body yang terlalu besar selalu `413
PAYLOAD_TOO_LARGE`.

Satu rute membaca body-nya dalam dua tahap (`openStagedBody`, Issue #2323):
webhook Meta `POST /api/v1/whatsapp/webhooks/meta/{token}` menerima 128 KiB dari
pemanggil mana pun dan sampai 3 MiB setelah token callback-nya sah, dan memberi
waktu 30 detik sampai seluruh body tiba. Reverse proxy di depannya harus
meloloskan 3 MB di jalur itu.

### Sync & node

| Var                               | Wajib      | Default | Sensitif | Fungsi                                                                                                                                                                                                                                        |
| --------------------------------- | ---------- | ------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AWCMS_SYNC_ENABLED`              | –          | `false` | –        | Aktifkan sync hybrid (offline-first outbox)                                                                                                                                                                                                   |
| `AWCMS_SYNC_HMAC_SECRET`          | bila sync  | –       | Ya       | Signature HMAC; opsional bila `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` diisi                                                                                                                                                                         |
| `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` | kunci node | –       | Ya       | Ring kunci untuk kunci sinkronisasi per node (ADR-0200): `keyId:base64`, masing-masing 32 byte acak, tidak dipakai di tempat lain. Tanpanya tidak ada kunci yang diterbitkan atau diterima dan node yang baru mendaftar tidak bisa diaktifkan |
| `AWCMS_SYNC_MAX_SKEW_SEC`         | –          | `300`   | –        | Toleransi anti-replay dalam detik, 1 sampai 600. Runtime membatasi nilai lebih besar ke 600 dan membaca bukan-angka sebagai 300                                                                                                               |
| `SYNC_HMAC_ALLOW_LEGACY`          | –          | `false` | –        | Terima signature v1, yang tidak mengikat tenant atau node. Ditolak secara bawaan; `true` hanya selama node lama dipindah ke v2. `security:readiness` gagal di production selama aktif                                                         |

Identitas node direncanakan berasal dari tabel `awcms_sync_nodes` (DB),
teregistrasi otomatis lewat header/HMAC saat request sync pertama — bukan
env var terpisah (mengikuti temuan awcms-mini yang men-deprecate
`AWCMS_MINI_NODE_ID` karena tidak pernah dibaca kode).

### Storage

| Var                             | Wajib   | Default             | Sensitif | Fungsi                                                                                                                           |
| ------------------------------- | ------- | ------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `R2_ENABLED`                    | –       | `false`             | –        | Aktifkan object storage R2 (mis. lampiran dokumen finance, foto barang inventory)                                                |
| `R2_ACCOUNT_ID`                 | bila R2 | –                   | –        | Akun R2 (identifier, bukan kredensial)                                                                                           |
| `R2_ACCESS_KEY_ID`              | bila R2 | –                   | Ya       | Kredensial R2                                                                                                                    |
| `R2_SECRET_ACCESS_KEY`          | bila R2 | –                   | Ya       | Kredensial R2                                                                                                                    |
| `R2_BUCKET`                     | bila R2 | –                   | –        | Bucket                                                                                                                           |
| `OBJECT_SYNC_UPLOAD_TIMEOUT_MS` | –       | `10000`             | –        | Timeout upload dispatcher                                                                                                        |
| `OBJECT_SYNC_LOCAL_ROOT_PATH`   | –       | `./var/object-sync` | –        | Satu-satunya direktori yang boleh dibaca dispatcher object-sync; `localPath` dari node relatif terhadapnya dan tidak bisa keluar |

Storage lokal filesystem (`STORAGE_DRIVER`/`LOCAL_STORAGE_PATH`) sengaja
tidak dijadikan env var terpisah — mengikuti temuan awcms-mini bahwa
switch lokal/R2 sesungguhnya cukup satu flag (`R2_ENABLED`).

**Batas per gambar media library (`NEWS_MEDIA_R2_MAX_UPLOAD_BYTES`).** Alur
upload `media_library` (`NEWS_MEDIA_R2_*`, terpisah dari blok `R2_*` di atas)
menerima paling banyak **2 MiB (`2097152` byte) per gambar secara default**
(sebelumnya 10 MiB; Issue #1221). Atur variabel ini ke bilangan bulat positif
dalam byte untuk mengubahnya, misalnya `10485760` untuk mempertahankan batas
lama. Layar media admin mengompres JPEG/PNG/WebP yang melebihi batas di peramban
agar muat dan menolak GIF yang melebihi batas; server tetap menegakkan batas ini
saat sesi upload dibuat dan sekali lagi saat finalize. Rincian:
[`src/modules/media-library/README.id.md`](../../src/modules/media-library/README.id.md)
§Batas ukuran upload.

**Objek media privat (ADR-0186, Issue #1745).** Blok R2 kedua yang opsional,
MATI kecuali ketiga nilainya diset. Objek privat tidak punya URL publik dan hanya
dilayani lewat `POST /api/v1/media/objects/{id}/download-url`, tautan pembawa yang
hidup 300 dtk secara default dan tidak pernah lebih dari 900 dtk. Ia butuh bucket
SENDIRI (tanpa domain publik, tanpa alamat r2.dev, tanpa aturan cache) dan pasangan
kunci SENDIRI yang dibatasi ke bucket itu; bucket harus berbeda dari
`NEWS_MEDIA_R2_BUCKET` dan dari `R2_BUCKET` milik `sync-storage`, dan pasangan
kuncinya dari kedua pasangan itu. Tanpanya endpoint menjawab 503
`MEDIA_PRIVATE_UNAVAILABLE` untuk setiap id (tidak pernah kembali ke bucket
publik). `bun run security:readiness` melaporkan blok yang setengah terkonfigurasi
atau tidak terpisah sebagai kritis; cakupan token Cloudflare dan ketiadaan domain
publik pada bucket adalah langkah operator yang tidak terlihat olehnya. Pasangan
kunci itu dipegang proses web dan satu job saja, `news-media:reconcile` (irisan S3
ADR-0186: ia mendaftar dan menghapus di bucket itu); tidak ada container job lain yang
menerimanya.

| Var                                                | Wajib        | Default | Sensitif | Fungsi                                                                                                                                                                |
| -------------------------------------------------- | ------------ | ------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEWS_MEDIA_R2_PRIVATE_BUCKET`                     | bila dipakai | –       | –        | Nama bucket privat (sebuah nama, bukan kredensial)                                                                                                                    |
| `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID`              | bila dipakai | –       | Ya       | Access key token yang dibatasi ke bucket privat saja                                                                                                                  |
| `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY`          | bila dipakai | –       | Ya       | Secret-nya                                                                                                                                                            |
| `NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS`     | –            | `300`   | –        | Umur bawaan tautan yang dicetak; ditahan di bawah batas atas                                                                                                          |
| `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` | –            | `900`   | –        | Batas atas, mutlak 900 di kode (variabel hanya dapat menurunkannya): permintaan di atasnya diturunkan ke batas, tidak pernah ditolak (tautan bocor tak dapat dicabut) |

### Cache tepi / Varnish (ADR-0042)

Tier cache OPSIONAL di depan aplikasi (`src/lib/edge-cache/config.ts`,
[`edge-cache-architecture.md`](edge-cache-architecture.md)). Seluruh variabel
tidak diset secara default, dan tidak diset berarti subsistem **benar-benar
inert** — tidak ada surrogate header, tidak ada invalidasi, tidak ada
perubahan perilaku. Mengaktifkannya adalah perubahan dua sisi: aplikasi
dikonfigurasi di sini DAN container Varnish dipasang di depan
(`infra/varnish/docker-compose.varnish.yml`).

| Var                                         | Wajib         | Default           | Sensitif | Fungsi                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | ------------- | ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EDGE_CACHE_MODE`                           | –             | `off`             | –        | `off` (inert) \| `auto` (TTL menanjak hanya saat origin tertekan — direkomendasikan) \| `on` (selalu iklankan TTL terdeklarasi). Mode TIDAK pernah mengubah APA yang boleh di-cache — itu allow-list fail-closed                                                                                                                  |
| `EDGE_CACHE_PURGE_ENDPOINT`                 | bila aktif    | –                 | –        | Listener Varnish tujuan permintaan `BAN` (invalidasi), mis. `http://varnish:80`. Tanpa ini konten yang diedit tetap tampil sampai TTL habis. Catatan: purge menjangkau **Varnish saja** — lihat §Batas jangkauan purge di `edge-cache-architecture.md`                                                                            |
| `EDGE_CACHE_PURGE_TOKEN`                    | bila endpoint | –                 | Ya       | Minimal 32 karakter acak, diperiksa `config:validate`. Shared secret header `X-Edge-Purge-Token`, wajib sama dengan milik container Varnish. Endpoint TANPA token = temuan CRITICAL `security:readiness`: VCL menolak BAN tak-terautentikasi, tiap invalidasi mendapat 403 dan situs menyajikan konten basi sambil terlihat sehat |
| `VARNISH_PUBLISH_ADDRESS`                   | –             | `127.0.0.1`       | –        | Hanya dibaca overlay compose Varnish: alamat tempat port 8080 dipublikasikan. Jaga tetap privat                                                                                                                                                                                                                                   |
| `EDGE_CACHE_MAX_TTL_SECONDS`                | –             | `300`             | –        | Plafon keras TTL tepi yang diiklankan; meng-clamp surface yang mendeklarasikan lebih panjang. Nilai `0` saat cache aktif = tidak ada yang pernah di-cache (dilaporkan validator)                                                                                                                                                  |
| `EDGE_CACHE_STALE_WHILE_REVALIDATE_SECONDS` | –             | `600`             | –        | Lama tepi boleh menyajikan salinan basi sambil revalidasi latar — proteksi utama thundering herd ke database                                                                                                                                                                                                                      |
| `EDGE_CACHE_AUTO_REQUEST_RATE_THRESHOLD`    | –             | `5`               | –        | Ambang request/detik berkelanjutan yang memulai tanjakan TTL mode `auto` (TTL penuh tercapai pada 2× ambang)                                                                                                                                                                                                                      |
| `EDGE_CACHE_AUTO_LATENCY_THRESHOLD_MS`      | –             | `250`             | –        | Ambang rata-rata bergulir latensi origin (ms) yang memulai tanjakan TTL mode `auto`                                                                                                                                                                                                                                               |
| `EDGE_CACHE_AUTO_WINDOW_SECONDS`            | –             | `60`              | –        | Jendela pengukuran ambang mode `auto` (detik)                                                                                                                                                                                                                                                                                     |
| `EDGE_CACHE_PUBLIC_SURFACES`                | –             | `pressure`        | –        | `pressure` (mode menentukan TTL) \| `always` (surface publik terdeklarasi mengiklankan TTL dan `s-maxage` CDN apa pun bebannya; jaga `EDGE_CACHE_MAX_TTL_SECONDS` ≤ 300). Tidak pernah memperluas APA yang boleh di-cache                                                                                                         |
| `EDGE_CACHE_PURGE_BATCH_SIZE`               | –             | `200`             | –        | Baris antrean purge yang dikuras per tenant per pass `bun run edge-cache:purge`                                                                                                                                                                                                                                                   |
| `EDGE_CACHE_CDN_PURGE`                      | –             | `off`             | –        | `on` mengaktifkan purge CDN per tag setelah BAN Varnish dan header `Cache-Tag` (Issue #1282); selain itu mati. Flag nyala dengan setelan di bawah kurang = worker purge menolak jalan                                                                                                                                             |
| `EDGE_CACHE_CDN_ZONE_ID`                    | –             | –                 | –        | Identifier zona CDN untuk purge (hanya environment; tidak pernah di-commit)                                                                                                                                                                                                                                                       |
| `EDGE_CACHE_CDN_API_TOKEN`                  | –             | –                 | secret   | Token API CDN terbatas purge cache pada satu zona; job-scoped ke `edge-cache:purge`                                                                                                                                                                                                                                               |
| `EDGE_CACHE_CDN_API_BASE`                   | –             | API Cloudflare v4 | –        | Override basis API opsional; `https://`, atau `http://` hanya di loopback                                                                                                                                                                                                                                                         |

Salah isi yang paling mahal bukan yang memerahkan boot: endpoint tanpa token
(tiap invalidasi mendapat 403, konten basi tak terbatas) dan `MAX_TTL` yang
dinaikkan tanpa sadar (satu deklarasi ceroboh mem-pin konten basi di tepi) —
keduanya diperiksa `config:validate`/`security:readiness`, bukan ditebak.

### Email (notifikasi — target)

Direncanakan sebagai modul base reusable untuk password reset, system
announcement, dan notifikasi workflow (mis. approval finance/procurement
yang butuh persetujuan berjenjang) — provider-neutral.

| Var                                      | Wajib      | Default       | Sensitif | Fungsi                                                                                                                                                    |
| ---------------------------------------- | ---------- | ------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_ENABLED`                          | –          | `false`       | –        | Aktifkan modul email                                                                                                                                      |
| `EMAIL_PROVIDER`                         | bila aktif | –             | –        | Adapter provider email (`log` untuk dev tanpa kredensial)                                                                                                 |
| `EMAIL_FROM_ADDRESS`                     | bila aktif | –             | –        | Alamat pengirim default                                                                                                                                   |
| `EMAIL_FROM_NAME`                        | –          | `AWCMS`       | –        | Nama pengirim default                                                                                                                                     |
| `EMAIL_SEND_TIMEOUT_MS`                  | –          | `10000`       | –        | Timeout satu percobaan kirim (dispatcher)                                                                                                                 |
| `EMAIL_SEND_MAX_RETRIES`                 | –          | `5`           | –        | Batas percobaan retry sebelum `failed` final                                                                                                              |
| `EMAIL_MAILKETING_API_VERSION`           | –          | `v1`          | –        | Versi API Mailketing: `v1` (bawaan) atau `v2` (opt-in, host tetap, token hanya di header; Issue #1159)                                                    |
| `EMAIL_MAILKETING_V2_AUTH_SCHEME`        | –          | `x-api-token` | –        | Header pembawa token Mailketing v2: `x-api-token` (bawaan; ada bukti live) atau `bearer`; nilai lain adalah galat konfigurasi (Issue #1159, ADR-0151 Q12) |
| `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE` | –          | kosong        | –        | Opt-in: peringatkan bahwa Mailketing v1 usang selama v1 dipakai; tidak mengubah perilaku                                                                  |
| `EMAIL_MAILKETING_V2_VERIFIED`           | –          | kosong        | –        | Pengakuan tahap 2 untuk Mailketing v2; v2 produksi BELUM disetujui sampai pemeriksaan live selesai (hanya membungkam peringatan UNVERIFIED)               |

Akun Mailketing milik tenant dan pengirim terverifikasi (Issue #1160, ADR-0151
bagian 2). Akun, token, dan identitas pengirim adalah catatan
`channel_accounts` (`CHANNEL_ACCOUNTS_ENABLED`,
`CHANNEL_SECRETS_ENCRYPTION_KEYS`), tidak pernah variabel lingkungan; pengirim
tenant selalu memakai Mailketing v2.

| Variabel                              | Bawaan | Fungsi                                                                                                                                                 |
| ------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EMAIL_SENDER_ROUTING_ENABLED`        | kosong | Tepat `true` menyalakan pengirim tenant. Mati: pengirim yang disebut ditolak, kebijakan tidak dipakai, baris pengirim tenant tidak pernah diklaim      |
| `EMAIL_SENDER_HEALTH_MAX_AGE_MINUTES` | `360`  | Verifikasi pengirim atau kredit akun yang lebih tua dari ini dianggap basi dan MENAHAN email; jalankan `email:senders:verify` lebih sering dari ini    |
| `EMAIL_MAILKETING_CREDIT_FLOOR`       | `100`  | Di bawah saldo yang dilaporkan ini, semua pengirim akun itu ditahan (`0` hanya menahan saat saldo tidak diketahui)                                     |
| `EMAIL_SENDER_RATE_PER_HOUR`          | `300`  | Batas lokal per pengirim tenant per jam berjalan (ADR-0151 M9)                                                                                         |
| `EMAIL_SENDERS_VERIFY_DATABASE_URL`   | kosong | Login RAHASIA `email:senders:verify` sebagai role `awcms_email_senders_verify` (`sql/460`); TANPA fallback ke `DATABASE_URL`; khusus job (Issue #1479) |
| `EMAIL_SENDER_DNS_EVIDENCE_ENABLED`   | `true` | Pencarian SPF/DKIM/DMARC bersifat saran dari container jobs; `false` mematikannya. Tidak pernah mengubah status sender (Issue #1479)                   |
| `EMAIL_SENDER_DKIM_SELECTORS`         | kosong | Daftar selector DKIM dipisah koma (maks 5); kosong berarti DKIM `not_checked`                                                                          |

Callback pengiriman Mailketing (Issue #1161, ADR-0151 bagian 5, mode `strict`).
Mailketing tidak mendokumentasikan cara mengautentikasi callback, jadi setiap
event dikarantina sebagai tidak terautentikasi dan tidak mengubah state apa pun
sampai operator mengonfirmasinya.

| Variabel                               | Bawaan   | Fungsi                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_WEBHOOK_ENABLED`                | kosong   | Tepat `true` membuka `POST /api/v1/email/webhooks/mailketing/{token}`; selain itu menjawab `404`                                                                                                                                                                                                                                                                |
| `EMAIL_WEBHOOK_RATE_PER_MINUTE`        | `120`    | Permintaan diterima per menit per URL callback, setelah pembuktian (10..6000)                                                                                                                                                                                                                                                                                   |
| `EMAIL_WEBHOOK_SOFT_BOUNCE_THRESHOLD`  | `3`      | Jumlah bounce lunak/tak terklasifikasi satu penerima pada pesan BERBEDA dalam 30 hari sebelum operator boleh mengonfirmasi (2..20)                                                                                                                                                                                                                              |
| `EMAIL_WEBHOOK_MAX_PENDING`            | `5000`   | Event pending (belum ditinjau) per tenant (100..100000); melewatinya, bounce dan unsubscribe berikutnya tidak dicatat sampai operator meninjau antrean                                                                                                                                                                                                          |
| `EMAIL_WEBHOOK_MODE`                   | `strict` | Tepat `restrictive-only` membiarkan bounce yang terikat id pesan provider menambah suppression yang teraudit dan dapat dibalik sendiri (ADR-0151 K19.3); selain itu, termasuk `authenticated`, adalah `strict`                                                                                                                                                  |
| `EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR` | `200`    | Hanya `restrictive-only`: suppression otomatis per tenant per jam terakhir (1..10000); melewatinya event tetap pending untuk operator                                                                                                                                                                                                                           |
| `EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE`       | kosong   | Hanya `restrictive-only`; tepat `true` membuat unsubscribe juga men-suppress sendiri (selain itu tetap pending). RISIKO: terikat lewat penerima (tanpa id pesan), jadi pemegang URL callback dapat men-suppress penerima mana pun yang dikirimi akun ini dalam 30 hari (email keamanan tetap lolos); redaksi `/api/v1/email/webhooks/mailketing/*` di log proxy |

Kredensial provider email konkret (mis. `EMAIL_<PROVIDER>_API_TOKEN`)
ditambahkan begitu adapter provider tersebut benar-benar diimplementasikan —
tidak didaftarkan di muka.

### Data lifecycle (target)

Direncanakan modul System Foundation untuk registry tabel bervolume tinggi
lintas modul dan mesin lifecycle (retensi/partisi/arsip/legal
hold/purge aman) — relevan untuk data finance/transaksi ERP yang bervolume
tinggi dan punya kewajiban retensi/audit jangka panjang.

| Var                                | Wajib | Default                        | Sensitif    | Fungsi                                                                                                                                                                                                                                   |
| ---------------------------------- | ----- | ------------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` | –     | `./var/data-lifecycle-archive` | –           | Root filesystem tempat local/offline archive adapter menulis artefak arsip. Harus diisi (persisten, dicadangkan), dan root-nya harus memuat berkas `.awcms-archive-store`, agar riwayat append-only diarsipkan dan dihapus (Issue #1397) |
| `WORKFLOW_PURGE_DATABASE_URL`      | –     | kosong                         | Ya (secret) | Login `workflow:purge` sebagai role `awcms_workflow_purge` (`sql/792`, `sql/947`); TANPA fallback dan tanpa login bersama di sampingnya; khusus job (Issue #1818, ADR-0185)                                                              |
| `WORKFLOW_PURGE_ENABLED`           | –     | `false`                        | –           | Kunci kedua purge workflow: job menghapus hanya dengan `--commit` DAN nilai ini tepat `true`; `--commit` tanpanya ditolak (Issue #1818)                                                                                                  |

### Titik kontak crm_leads (ADR-0153, Issue #1166, #1683)

| Var                            | Wajib | Default | Sensitif    | Tujuan                                                                                                                                                                                                                                                                                                         |
| ------------------------------ | ----- | ------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CRM_LEADS_ENCRYPTION_KEYS`    | –     | kosong  | Ya (secret) | Ring `keyId:base64` yang mengenkripsi setiap titik kontak lead (AES-256-GCM); kunci pertama menulis, semua membaca; tidak berbagi kunci dengan ring hash; khusus job `crm-leads:contacts:rekey` dan web; sebuah produk boleh menambah satu job pemberitahuan penghapusannya (#2378), yang hanya butuh ring ini |
| `CRM_LEADS_HASH_KEYS`          | –     | kosong  | Ya (secret) | Ring `keyId:base64` yang mengunci hash titik kontak per tenant; aturan sama; khusus job `crm-leads:contacts:rekey` dan web                                                                                                                                                                                     |
| `CRM_LEADS_REKEY_DATABASE_URL` | –     | kosong  | Ya (secret) | Login `crm-leads:contacts:rekey` sebagai role `awcms_crm_lead_rekey` (`sql/954`, dikirim `NOLOGIN`); TANPA fallback dan tanpa login bersama di sampingnya; khusus job (Issue #1683)                                                                                                                            |

Rotasi key ring kanal (Issue #2352, ADR-0148 bagian 5):

| Var                                  | Wajib | Bawaan | Sensitif    | Fungsi                                                                                                                                                                                                                                      |
| ------------------------------------ | ----- | ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHANNEL_SECRETS_REKEY_DATABASE_URL` | –     | kosong | Ya (secret) | Login `channel-accounts:secrets:rekey` sebagai role `awcms_channel_secret_rekey` (`sql/1086`, dikirim `NOLOGIN`); TANPA fallback dan tanpa login bersama di sampingnya; dari berkas secret milik job itu, tidak pernah dari environment web |

### WhatsApp: saklar opsional (ADR-0133, Issue #2347, #2359)

Variabel `WHATSAPP_*` lainnya ada di `.env.example` dan README modul.

| Var                                   | Wajib | Default | Sensitif | Fungsi                                                                                                                                                                                                                                    |
| ------------------------------------- | ----- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WHATSAPP_USER_ID_RECIPIENTS_ENABLED` | –     | `false` | –        | Tepat `true` membolehkan modul mengirim ke orang yang disebut Meta hanya dengan business-scoped user id. Dibaca saat pesan diantrekan. Nyalakan setelah `sql/1065` dijalankan dan aplikasi web DAN job menjalankan versi yang mengenalnya |
| `WHATSAPP_MEDIA_FETCH_ENABLED`        | –     | `false` | –        | Tepat `true` membolehkan modul meminta berkas yang dikirim orang. Dibaca proses web dan job. Nyalakan setelah `whatsapp:media:fetch` dijadwalkan dan `lookaside.fbsbx.com` bisa dijangkau                                                 |

### ERP & integrasi bisnis — placeholder

Belum ada env var spesifik modul ERP (finance/accounting, inventory/
warehouse, procurement, manufacturing, HR/payroll) maupun integrasi bisnis
eksternal (payment gateway, marketplace, tax/Coretax, logistics provider) di
repo ini — **belum ada modul yang diimplementasikan** (lihat status di atas).

Saat modul-modul tersebut mulai dibangun, env var-nya akan didokumentasikan
di sini mengikuti pola yang sama seperti section lain di atas: flag
`*_ENABLED` default `false`, kredensial hanya dari environment/secret
manager (tidak pernah kolom DB tenant-controlled kecuali accepted-risk yang
didokumentasikan eksplisit), circuit breaker + timeout per provider,
degradasi anggun saat provider off (transaksi tetap tercatat, sinkronisasi
ke provider tertunda — bukan gagal total), dan cross-field validation lewat
`config:validate`/`security:readiness`. Lihat
[`templates/module-proposal-template.md`](templates/module-proposal-template.md)
dan
[`templates/module-admission-decision-checklist.md`](templates/module-admission-decision-checklist.md)
untuk proses admission modul baru, termasuk checklist khusus provider
eksternal.

## Feature flag

```mermaid
flowchart LR
  Boot[Boot] --> Val[Validasi env]
  Val --> Flags{Feature flags}
  Flags -->|R2 off| L[Storage lokal]
  Flags -->|EMAIL_ENABLED off| Q0[Email module - outbox menunggu, dispatcher tidak jalan]
  Flags -->|Sync off| LanOnly[LAN-only]
  Flags -->|Provider ERP eksternal off| Q1[Transaksi tetap tercatat - sinkronisasi ke provider tertunda]
```

Aturan: fitur off tidak menghentikan operasional inti (pencatatan transaksi);
pesan/objek/dokumen tetap masuk queue dan menunggu fitur diaktifkan.

## `.env.example` lengkap (rekomendasi, target)

```env
# Inti
APP_ENV=development
APP_URL=http://localhost:4321
LOG_LEVEL=info
AUDIT_LOG_RETENTION_DAYS=730
FORM_DRAFT_RETENTION_DAYS=30

# Database
DATABASE_URL=postgres://awcms:awcms_password@localhost:5432/awcms
DATABASE_POOL_MAX=20
DATABASE_STATEMENT_TIMEOUT_MS=15000
DATABASE_PGBOUNCER=false

# Auth
AUTH_SESSION_TTL_MIN=120
AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN=60
AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN=720
AUTH_COOKIE_SECURE=true
AUTH_LOGIN_MAX_ATTEMPTS=5
AUTH_REAUTH_MAX_FAILURES_PER_SESSION=3
AUTH_LOGIN_RATE_LIMIT_MAX=20
AUTH_LOGIN_RATE_LIMIT_WINDOW_SEC=60
AUTH_PASSWORD_RESET_TOKEN_TTL_MIN=30
AUTH_PASSWORD_RESET_RATE_LIMIT_MAX=5
AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC=900
AUTH_ONLINE_SECURITY_ENABLED=false
AUTH_ONLINE_SECURITY_PROFILE=disabled
TURNSTILE_ENABLED=false
TURNSTILE_VERIFY_TIMEOUT_MS=5000
AUTH_PASSKEY_ENABLED=false
AUTH_MFA_ENABLED=false
AUTH_MFA_TOTP_ISSUER=AWCMS
AUTH_MFA_TOTP_PERIOD_SEC=30
AUTH_MFA_TOTP_DIGITS=6
AUTH_MFA_CHALLENGE_TTL_SEC=300
AUTH_MFA_RATE_LIMIT_MAX=5
AUTH_MFA_RATE_LIMIT_WINDOW_SEC=300
AUTH_GOOGLE_LOGIN_ENABLED=false
AUTH_GOOGLE_REDIRECT_PATH=/api/v1/auth/providers/google/callback
AUTH_SSO_ENABLED=false
AUTH_SSO_DISCOVERY_TIMEOUT_MS=5000
AUTH_SSO_MAX_PROVIDERS_PER_TENANT=20

# Sync
AWCMS_SYNC_ENABLED=false
AWCMS_SYNC_HMAC_SECRET=change-me
AWCMS_SYNC_MAX_SKEW_SEC=300
SYNC_HMAC_ALLOW_LEGACY=false

# Storage
OBJECT_SYNC_UPLOAD_TIMEOUT_MS=10000
OBJECT_SYNC_LOCAL_ROOT_PATH=./var/object-sync
R2_ENABLED=false

# Email (notifikasi)
EMAIL_ENABLED=false
EMAIL_FROM_NAME=AWCMS
EMAIL_SEND_TIMEOUT_MS=10000
EMAIL_SEND_MAX_RETRIES=5

# ERP & integrasi bisnis (belum ada — lihat §ERP & integrasi bisnis di atas)
```

## Profil per-environment

| Environment         | Karakteristik                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| development         | Semua provider off, DB lokal, cookie tidak secure                                                              |
| production (online) | HTTPS, secret manager, backup+restore teruji, sync opsional                                                    |
| **offline/LAN**     | Tanpa internet; sync/R2/provider eksternal off atau tertunda; operasional inti tetap penuh jalan; backup lokal |

Tiga, bukan empat: `staging` dihapus dari kosakata profil deployment
([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)
sebagaimana diamandemen). Kontrak isolasinya tidak ikut hilang — ia berlaku
untuk environment kedua apa pun yang seseorang dirikan, dan tertulis di
[`environments.md`](environments.md) §Kontrak isolasi environment kedua.
`test` tetap nilai `APP_ENV` yang diterima untuk eksekusi test otomatis; itu
bukan profil deployment.

## Topologi deployment LAN-first

```mermaid
flowchart TB
  subgraph LAN["Kantor / Gudang / LAN"]
    P1[Aplikasi Operasional 1]
    P2[Aplikasi Operasional 2]
    A1[Admin]
    Srv[AWCMS - Bun/Astro]
    DB[(PostgreSQL)]
    Bak[Backup lokal]
    Srv --- DB
    Srv --- Bak
    P1 --- Srv
    P2 --- Srv
    A1 --- Srv
  end
  Srv -. saat online .-> Cloud[(Server pusat / R2 / provider ERP eksternal)]
```

- Satu server LAN menjalankan aplikasi + PostgreSQL; klien via jaringan lokal.
- Provider eksternal & sync hanya saat online; operasional inti tidak
  bergantung padanya.
- Deployment: `deploy/systemd`, `deploy/nginx`, `deploy/pgbouncer`,
  `deploy/backup` (rencana, mengikuti pola awcms-mini).

## Validasi konfigurasi saat boot

- Var wajib hilang → gagal start dengan pesan jelas (tanpa membocorkan nilai).
- Flag aktif tanpa kredensial (mis. `R2_ENABLED=true` tanpa key) → gagal start.
- Secret tidak pernah masuk log (redaction).

## Acceptance criteria (target)

- Boot memvalidasi env; var wajib hilang menghentikan start dengan pesan aman.
- Provider off tidak menghentikan operasional inti; pesan/objek/dokumen masuk queue.
- Secret hanya dari env; tidak ada di kode/commit/log/response.
- Preferensi tenant (locale/theme) dari `awcms_tenants`, bukan hardcode.
- Profil offline/LAN berjalan penuh tanpa internet.

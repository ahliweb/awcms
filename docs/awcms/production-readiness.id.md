🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](production-readiness.md)

<!-- i18n-source-hash: sha256:f5dc6a4abdc4a0473eacaab7a7bee8c39b9c31f59533749ba5196722c5e1a234 -->

# Production Security Readiness

> **Status dokumen (AWCMS, tahap foundation-rebuild).** Dokumen ini
> mengadaptasi standar `security:readiness`/`production:preflight` yang
> diwarisi dari base `awcms-mini`. Di AWCMS, tiga dari empat skrip inti
> **SUDAH diimplementasikan dan nyata**: `config:validate`
> (`scripts/validate-env.ts`, 255 baris — validasi env var terhadap
> registry konfigurasi, `tests/validate-env.test.ts`), `db:pool:health`
> (`scripts/db-pool-health.ts`, 104 baris — cek agregat pool/work-class/
> circuit-breaker) dan `security:readiness` (`scripts/security-readiness.ts`,
> 1560 baris — pemeriksaan RLS/RBAC-ABAC/secret/fail-closed sungguhan,
> diverifikasi `tests/security-readiness-*.test.ts`). Yang **belum
> diimplementasikan** adalah `production:preflight` — orkestrator yang
> akan menjalankan ketiganya sebagai satu urutan gated go/no-go plus
> tahap `database:capacity`/`db:connectivity`/`migration:plan` (lihat
> [`production-preflight-runbook.md`](production-preflight-runbook.md)
> untuk detail status). Seluruh tabel "Status implementasi" di bawah
> tetap perlu dibaca hati-hati: baris yang merujuk `production:preflight`
> atau tahap-tahap yang khusus dimilikinya menjelaskan **target mekanisme
> yang belum dibangun**, sedangkan baris yang merujuk ketiga skrip di
> atas menjelaskan mekanisme yang sudah berjalan hari ini.

Dokumen ini mencatat standar readiness keamanan produksi untuk AWCMS
(diwarisi dari base `awcms-mini`, selaras governance docs, ADR RLS/RBAC-
ABAC/soft-delete AWCMS, dan threat model yang akan disusun).

## Ringkasan

```mermaid
flowchart LR
  Pre[bun run production:preflight] --> Cfg[config:validate]
  Cfg --> Mig[db:migrate]
  Mig --> Spec[api:spec:check]
  Spec --> Test[bun test]
  Test --> Build[build]
  Build --> Probe{Server reachable?}
  Probe -->|ya| Pool[db:pool:health]
  Probe -->|tidak| Skip[skip - dicatat, bukan gagal]
  Pool --> Sec[security:readiness]
  Skip --> Sec
  Sec --> Gate{Critical finding?}
  Gate -->|ya| Block[GO-LIVE DIBLOKIR]
  Gate -->|tidak| Ready[GO-LIVE DIIZINKAN]
```

`config:validate` dijalankan **paling pertama** dalam alur target di
bawah — config harus valid sebelum tahap manapun mencoba konek database
atau menjalankan migration. Urutan ini adalah kontrak yang
`scripts/production-preflight.ts` (belum ada) akan tegakkan begitu
orkestrator itu dibangun; hari ini `config:validate` sudah bisa
dijalankan sendiri kapan saja.

Empat skrip inti — tiga SUDAH nyata, satu (orkestrator) masih target:

| Perintah                       | Skrip                             | Status                 | Fungsi                                                                        |
| ------------------------------ | --------------------------------- | ---------------------- | ----------------------------------------------------------------------------- |
| `bun run config:validate`      | `scripts/validate-env.ts`         | **Implementasi nyata** | Validasi env var terhadap registry konfigurasi                                |
| `bun run db:pool:health`       | `scripts/db-pool-health.ts`       | **Implementasi nyata** | CLI wrapper `GET /api/v1/database/pool/health`                                |
| `bun run security:readiness`   | `scripts/security-readiness.ts`   | **Implementasi nyata** | Menjalankan checklist keamanan otomatis, exit non-zero bila ada critical fail |
| `bun run production:preflight` | `scripts/production-preflight.ts` | **Belum ada**          | Orkestrasi seluruh tahap preflight + verdict go/no-go akhir                   |

Ketiga skrip nyata di atas murni CLI/script — perubahan pada standar ini
tidak dengan sendirinya membutuhkan perubahan OpenAPI/AsyncAPI (tidak ada
endpoint atau event baru).

## 1. `db:pool:health`

Memanggil endpoint `GET /api/v1/database/pool/health`
(`src/pages/api/v1/database/pool/health.ts`, lihat
[`database-pooling.md`](database-pooling.md)) dari base URL yang bisa
dikonfigurasi lewat env `APP_URL` (default `http://localhost:4321`).
Semantik exit code mengikuti 3-tier status endpoint tersebut:

- `"healthy"` atau `"degraded"` → exit `0` (degraded tetap dianggap lulus —
  hanya peringatan untuk diselidiki sebelum go-live).
- `"unhealthy"` → exit non-zero (hard failure).
- Fetch gagal total (server belum jalan, connection refused) → **juga** hard
  failure dengan pesan error yang jelas — tidak pernah terlihat seperti lulus
  diam-diam.

## 2. `security:readiness`

Menjalankan daftar tetap check bernama, masing-masing menghasilkan:

```ts
{
  name: string;
  severity: "critical" | "warning" | "info";
  status: "pass" | "fail";
  evidence: string;
}
```

Exit non-zero bila **ada satu saja** check `critical` berstatus `fail`.

### Pemetaan checklist doc 07 → target implementasi

| Item checklist doc 07                              | Target implementasi                                                                                                                                                                                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No hardcoded secret                                | **Otomatis** (critical) — heuristik grep `src/`, `scripts/`, config file yang di-track git                                                                                                                                                                            |
| `.env` tidak dikomit                               | **Otomatis** (critical) — `git ls-files` tidak boleh memuat `.env`                                                                                                                                                                                                    |
| Password hash modern                               | **Otomatis** (critical) — memanggil `hashPassword()` sungguhan, memeriksa awalan `$argon2id$`                                                                                                                                                                         |
| Login lockout                                      | **Otomatis** (critical) — memanggil `evaluateLoginAttempt()` dengan skenario 5x gagal                                                                                                                                                                                 |
| RLS aktif                                          | **Otomatis** (critical) — query langsung `pg_class.relrowsecurity` per tabel `awcms_%`                                                                                                                                                                                |
| ABAC aktif (default deny)                          | **Otomatis** (critical) — memanggil `evaluateAccess()` dengan permission kosong                                                                                                                                                                                       |
| Audit log aktif                                    | **Otomatis** (critical) — `SELECT to_regclass('awcms_audit_events')`                                                                                                                                                                                                  |
| Soft delete/restore/purge audit aktif              | **Otomatis** (warning) — cek seed permission + grep `recordAuditEvent` di endpoint profile                                                                                                                                                                            |
| Sync HMAC bila hybrid                              | **Otomatis** (warning/info) — cek env secret bukan placeholder `.env.example`, skip bila sync off                                                                                                                                                                     |
| Error tidak expose stack trace                     | **Best-effort otomatis** (warning/info) — butuh server hidup; `info` bila tidak bisa dicek                                                                                                                                                                            |
| Restore/purge berizin dan diaudit                  | Tercakup di baris "soft delete/restore/purge audit aktif" di atas (satu check gabungan)                                                                                                                                                                               |
| Tax data masking                                   | **Menjadi in-scope untuk AWCMS** — berbeda dari base generik `awcms-mini`, AWCMS memang punya modul tax/Coretax sebagai bagian skop produk (lihat ADR-0001); check ini perlu diimplementasikan begitu modul tax ada, bukan didokumentasikan sebagai "out of scope"    |
| Payroll/HR data masking (NIK, rekening bank, gaji) | **Baru untuk AWCMS** — belum ada padanan di base generik; perlu ditambahkan sebagai check baru saat modul HR/payroll dibangun                                                                                                                                         |
| AI read-only                                       | **Tergantung skop** — hanya relevan bila modul AI analyst diaktifkan di AWCMS; lihat §Item di luar cakupan                                                                                                                                                            |
| PostgreSQL tidak public                            | **Manual** — lihat §Item di luar cakupan                                                                                                                                                                                                                              |
| Least-privilege DB user                            | **Otomatis sebagian** (critical, cakupan connection role) + **manual** untuk provisioning grant/role menyeluruh                                                                                                                                                       |
| Backup aktif / restore tested                      | **Manual** (SOP + skrip target: `deploy/backup/{backup,restore}-postgres.sh` dengan enkripsi + manifest bertanda tangan + checksum-before-restore + restore drill terjadwal — lihat `deploy/backup/README.md` begitu diporting)                                       |
| PostgreSQL version sesuai target                   | **Manual** — versi di-pin di `docker-compose.yml`, tidak diverifikasi ulang dari kode aplikasi                                                                                                                                                                        |
| Build pass / migration pass / API spec valid       | **Otomatis** — via `production:preflight`, tahap `build`/`db:migrate`/`api:spec:check`                                                                                                                                                                                |
| Setup wizard locked                                | Target: singleton `awcms_setup_state`; belum ada implementasi                                                                                                                                                                                                         |
| Role default tersedia                              | Target: seed role bawaan (owner/admin/operator ERP); belum ada implementasi                                                                                                                                                                                           |
| Logging aktif                                      | Target: `src/lib/logging/logger.ts`, diperkuat lint gate `bun run logging:lint:check` (bagian `bun run check`) yang menggagalkan build kalau ada pola `console.error`/`console.warn` dengan raw error/`.message`/`.stack` tidak tersanitasi di path admin/API/scripts |
| Index utama / partial index soft delete            | Diverifikasi lewat test migration per modul; belum ada modul untuk diverifikasi                                                                                                                                                                                       |
| Pool sehat / slow query monitoring                 | **Otomatis** via `db:pool:health` (pool); slow query monitoring tetap di luar cakupan (butuh `pg_stat_statements`/APM eksternal)                                                                                                                                      |
| Security response headers (CSP/HSTS/dst.)          | **Otomatis** (warning) — hit server nyata, cek `content-security-policy`/`x-content-type-options`/`x-frame-options`/`referrer-policy`/`permissions-policy` di respons `GET /login`                                                                                    |
| Login rate limiting (sumber+tenant)                | **Otomatis** (warning) — `checkRateLimit()` murni, menegaskan percobaan ke-4 ditolak setelah `maxAttempts=3`                                                                                                                                                          |
| Email provider config lengkap bila diaktifkan      | **Otomatis** (critical) — `checkEmailProviderConfigReady` menggunakan ulang `checkEmailConfig`; skip (pass) bila `EMAIL_ENABLED` bukan `"true"`                                                                                                                       |

### Login basis data

Login untuk `bun run security:readiness` adalah role aplikasi: `DATABASE_URL` yang
dipakai aplikasi (`awcms_app`), bukan URL migrasi atau superuser. Pemeriksaan
"App DB connection role does not bypass RLS" memeriksa login itu.

Grant milik role lain dibaca dari katalog `pg_*` (`scripts/lib/catalog-grants.ts`,
Issue #2421), bukan dari `information_schema`, karena view hak aksesnya hanya
menampilkan grant kepada anggota role pemberi atau penerima. Jadi setiap login
mendapat jawaban yang sama untuk grant tersebut.
`tests/integration/security-readiness-documented-login.integration.test.ts`
membandingkan status setiap pemeriksaan antara `awcms_app` dan superuser. Hanya
pemeriksaan role koneksi dan dua pemeriksaan "probe berjalan" yang boleh berbeda.

Tidak ada role aplikasi yang boleh membaca tabel batas retensi workflow, sehingga
dengan login ini barisnya dilaporkan tidak diperiksa
(`probeWorkflowRetentionFloorRows`). Sebelumnya, pemeriksaan retensi workflow gagal
di sana dengan "permission denied".

#### Login probe

Probe perilaku di bawah tidak bisa berjalan dengan login aplikasi. Isi
`SECURITY_READINESS_PROBE_DATABASE_URL` dengan login istimewa (superuser) ke
**basis data yang sama** untuk satu perintah itu saja:

```bash
SECURITY_READINESS_PROBE_DATABASE_URL='postgres://<superuser>:<secret>@<host>:5432/awcms' \
  bun run security:readiness
```

- Login itu dipakai untuk probe perilaku yang di-rollback, dan untuk melaporkan
  probe mana yang bisa berjalan. Semua pemeriksaan lain tetap memakai login
  aplikasi, sehingga "App DB connection role does not bypass RLS" tetap menilai
  `awcms_app`.
- Login itu harus mencapai server, basis data, dan skema yang sama dengan
  `DATABASE_URL`. Bila tidak, atau tidak bisa tersambung, pemeriksaan "The probe
  login reaches the database under check" gagal (critical) dan login itu tidak
  dipakai.
- Ini rahasia: URL dan kata sandinya dihapus dari laporan. Jangan menaruhnya di
  environment aplikasi atau job (`config:validate` menolak login runtime di
  dalamnya, dan runner job tidak pernah menyalinnya).
- Pernyataannya dibatasi `statement_timeout` 30 detik dan `lock_timeout` 5 detik.
  Pernyataan yang terpotong oleh salah satunya, atau oleh deadlock, membuat
  pemeriksaan login probe gagal: jalankan lagi saat basis data tidak menahan
  lock tersebut. Arahkan langsung ke PostgreSQL, bukan PgBouncer.
- Bila kosong, probe dilaporkan dilewati, dan itu memblokir go-live di produksi.

### Probe perilaku: probe yang dilewati adalah kegagalan bernama di produksi (Issue #1837)

Banyak check mengunci bentuk katalog yang persis (ekspresi policy, grant) **dan**
menjalankan _probe perilaku_: transaksi ber-rollback yang menyemai baris dan
mengambil alih role yang diperiksa, sehingga pin tidak bisa hijau sementara database
berperilaku lain. Probe membutuhkan koneksi superuser, atau anggota role yang
diprobe; login `awcms_app` milik aplikasi bukan keduanya. Probe semacam itu dulu
menjawab "tidak berjalan" dan laporan tetap hijau hanya dengan pin.

Setiap pelewatan kini melalui `skipProbe` (`scripts/lib/readiness-probe-skips.ts`),
yang mencatat probe itu dengan namanya, dan check **"No behavioural probe was
skipped"** membaca catatan itu setelah semua check yang memakai probe selesai:

| `APP_ENV`                    | Sebuah probe tidak dapat berjalan                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `production` (strict)        | **Kegagalan `critical` yang menyebut setiap probe yang dilewati: `GO-LIVE DIBLOKIR`**. Isi login probe (di atas) |
| selain itu (development, CI) | Kegagalan `warning` yang menyebut setiap probe yang dilewati; diizinkan, dan terlihat di setiap run              |

Check agregat "Behavioural probes of the dedicated DB roles ran" naik tingkat dengan
cara yang sama. Laporan mencetak baris `Behavioural probes skipped: none.` (atau
jumlah dan nama) pada **setiap** run. Mode strict adalah `APP_ENV=production` dan
tidak ada yang lain: tidak ada saklar yang mematikan gerbang ini. Jalankan
readiness produksi dengan login probe terisi; deployment yang tidak dapat
menyediakannya adalah pengecualian yang dicatat, bukan lolos diam-diam.

`tests/security-readiness-probe-skips.test.ts` memerahkan `return { ran: false }` /
`return null` telanjang (setiap jalan keluar awal wajib melalui `skipProbe`), dan
`tests/integration/security-readiness-probe-skips.integration.test.ts` menjalankan probe
sungguhan sebagai `awcms_app` dan sebagai superuser.

### Item di luar cakupan atau perlu penyesuaian skop AWCMS

Dicetak eksplisit di laporan `security:readiness` sebagai bagian "Out of
scope" — **tidak** disembunyikan atau dipaksakan jadi check palsu:

| Item                      | Alasan                                                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI read-only              | Hanya relevan bila modul AI analyst/tool-calling diaktifkan — belum ada modul ini di AWCMS pada tahap fondasi.                                                                |
| PostgreSQL tidak public   | Concern deployment profile — eksposur jaringan nyata bergantung konfigurasi operator saat deploy, tidak bisa diverifikasi dari kode aplikasi saja. Manual.                    |
| Least-privilege DB user   | Role/grant DB diprovisi saat deploy. Connection role aplikasi sendiri (bukan superuser/bypass-RLS) diverifikasi otomatis (lihat check di atas); grant/role lain tetap manual. |
| Backup/restore tested     | Skrip backup/restore perlu diporting dan dijalankan sungguhan terhadap environment terprovisi untuk membuktikan hasil restore. Manual.                                        |
| PostgreSQL version pinned | Version pin ada di `docker-compose.yml`, bukan diverifikasi dari kode aplikasi. Manual — konfirmasi versi server nyata (`SELECT version();`).                                 |

Berbeda dari base generik `awcms-mini` (di mana tax masking/CRM opt-out/AI
read-only adalah concern domain aplikasi turunan yang eksplisit di luar
cakupan base), untuk AWCMS **tax data masking dan payroll/HR data masking
adalah in-scope produk** karena modul tax/Coretax dan HR/payroll adalah
bagian skop AWCMS sendiri (ADR-0001) — keduanya perlu check
`security:readiness` khusus begitu modulnya dibangun, bukan didokumentasikan
sebagai "domain turunan yang tidak ditangani base."

## 3. `production:preflight`

Mengorkestrasi tahap berikut sebagai child process (`Bun.spawn`), berurutan,
mencatat pass/fail per tahap, lalu mencetak verdict akhir:

1. `bun run config:validate` — **paling pertama**: config harus valid
   sebelum tahap manapun mencoba konek database atau menjalankan migration.
2. `bun run db:migrate`
3. `bun run api:spec:check`
4. `bun test`
5. `bun run build`
6. `bun run db:pool:health` — **hanya bila** probe `GET /api/v1/health`
   menunjukkan ada server yang menjawab; bila tidak, tahap ini dicatat
   `skipped` (bukan `failed`) dengan alasan eksplisit di laporan. Ini
   keputusan desain yang disengaja: `production:preflight` bisa dijalankan
   di CI/lingkungan tanpa server berjalan tanpa memblokir seluruh preflight
   pada satu tahap yang memang butuh server hidup.
7. `bun run security:readiness`

`bun install` **sengaja tidak** dijalankan oleh skrip ini — itu langkah
setup environment (mengambil dependency), bukan readiness check, dan di
luar tanggung jawab skrip ini.

Semua tahap tetap dijalankan meskipun tahap sebelumnya gagal (bukan
fail-fast) — laporan akhir mendaftar **seluruh** tahap yang gagal, bukan
hanya yang pertama, supaya satu kegagalan tidak menyembunyikan masalah lain.

Verdict akhir: `GO-LIVE DIIZINKAN` (exit 0) jika tidak ada tahap `fail`,
`GO-LIVE DIBLOKIR` (exit non-zero) jika ada.

## Cara menjalankan sebelum go-live

```bash
bun install
bun run config:validate
bun run db:migrate
bun run api:spec:check
bun test
bun run build
bun run preview &            # atau `bun run dev` — perlu server hidup untuk db:pool:health
bun run db:pool:health
bun run security:readiness
bun run production:preflight
```

Atau cukup `bun run production:preflight` setelah server (opsional) sudah
hidup — skrip ini menjalankan seluruh tahap di atas kecuali `bun install`.

## Test

Target: `tests/security-readiness.test.ts` menutup logika murni yang tidak
butuh koneksi DB/server sungguhan: heuristik `scanLineForHardcodedSecret`
(termasuk kasus negatif — placeholder, member-expression, baca dari
`process.env`), `checkAbacDefaultDeny`, `checkLoginLockoutImplemented`, dan
`checkSyncHmacSecretNotDefault` (ketiga cabang: sync off, sync on dengan
placeholder, sync on dengan secret asli).

Check yang butuh Postgres sungguhan (`checkRlsEnabled`,
`checkAuditLogTableReachable`, sebagian `checkSoftDeletePermissionsSeededAndAudited`)
**tidak** di-unit-test dengan DB palsu — itu akan menguji mock, bukan query
sungguhan. Pembuktiannya perlu ada di verifikasi live begitu skrip ini
diimplementasikan, termasuk skenario RLS sengaja dimatikan untuk membuktikan
gate benar-benar memblokir, bukan sekadar skrip yang selalu mencetak "pass".

## Gap yang belum ditutup

- Belum ada implementasi kode sama sekali untuk mekanisme di dokumen ini —
  ini adalah gap utama pada tahap fondasi AWCMS saat ini, di luar gap
  teknis yang diwarisi dari base (lihat poin-poin di bawah, yang berlaku
  begitu porting selesai).
- Slow query monitoring (`pg_stat_statements`/APM) tidak diverifikasi
  otomatis — butuh tooling observability eksternal di luar cakupan base ini.
- `checkErrorsDontLeakStackTraces` best-effort: hanya menguji satu bentuk
  request terhadap satu daftar substring stack-trace yang umum; bukan
  jaminan menyeluruh seluruh endpoint.
- Item deployment (PostgreSQL tidak public, least-privilege user menyeluruh,
  backup/restore, version pinned) tetap verifikasi **manual** terhadap
  environment terprovisi.
- Security headers hanya dicek **kehadirannya** (nama header ada di
  respons), bukan validitas isi CSP secara mendalam.
- Rate limiter login in-memory per-proses, tidak dibagi antar instance pada
  deployment multi-instance.
- Tax data masking dan payroll/HR data masking (checks baru untuk AWCMS,
bukan warisan langsung dari base) belum punya implementasi rujukan sama
sekali — perlu didesain dari nol saat modul tax/Coretax dan HR/payroll
dibangun.
</content>

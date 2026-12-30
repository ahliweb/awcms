🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](20_threat_model_security_architecture.md)

<!-- i18n-source-hash: sha256:79711502d0b793d00098b87cc0a37bc6cd79ecbb232d1323b782ad5bef1a6926 -->

# Bagian 20 — Threat Model dan Arsitektur Keamanan

> **Potret era-desain (ditulis sebelum modul pertama ada; repo kini memuat
> 21 modul).** Status kontrol yang **hidup dan ter-verifikasi** ada di
> [`standar-performa-dan-keamanan.md`](standar-performa-dan-keamanan.md) —
> baca dokumen itu untuk keadaan kini; dokumen ini tetap berguna sebagai
> model ancaman dan alasan desainnya.

> **Status dokumen — PENTING.** Repo `awcms` baru pada tahap fondasi ulang
> ([ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md)) —
> **belum ada satu pun modul ERP yang diimplementasikan**, belum ada
> migrasi SQL, belum ada endpoint. Dokumen sumber (awcms-mini) menjelaskan
> kontrol yang **sudah terimplementasi nyata dan diverifikasi live** di
> base tersebut (audit kepatuhan 2026-07-06, referensi path
> file/fungsi/query konkret). Dokumen ini **mengadaptasi mekanisme dan
> pola arsitektur yang sama** sebagai **desain target/rencana** untuk
> awcms — setiap klaim "✅ terpenuhi" pada dokumen sumber diturunkan di
> sini menjadi **"direncanakan, akan diverifikasi ulang"** begitu modul
> terkait benar-benar dibangun. Path file/fungsi yang disebut adalah
> **rencana lokasi** mengikuti pola base, bukan kode yang sudah ada.
> Bagian yang murni spesifik-CMS pada dokumen sumber (mis. epic visitor
> analytics pengunjung web) **dihapus** karena tidak relevan untuk skop
> ERP; sebagai gantinya, dokumen ini **menambah** permukaan ancaman
> spesifik-ERP (integritas data finansial, PII payroll, double-posting/
> double-payment, dan pemalsuan webhook integrasi eksternal) — lihat
> §Ancaman spesifik ERP di bawah.

Dokumen ini merangkum **model ancaman** dan **arsitektur keamanan** AWCMS sebagai base ERP. Kebijakan pelaporan kerentanan ada di [`SECURITY.md`](../../SECURITY.md); keputusan yang mendasari ada di [`docs/adr/`](../adr/README.md).

## Aset yang dilindungi

| Aset                           | Contoh                                                         | Sensitivitas          |
| ------------------------------ | -------------------------------------------------------------- | --------------------- |
| Kredensial autentikasi         | password hash, token sesi, JWT secret                          | Critical              |
| Identifier sensitif            | NPWP, NIK, email, nomor HP (hash + mask)                       | High                  |
| Data payroll & PII karyawan    | gaji, komponen upah, data kependudukan, rekening bank karyawan | Critical              |
| Data finansial                 | jurnal, buku besar, saldo akun, rekonsiliasi bank              | Critical (integritas) |
| Data lintas-tenant             | seluruh baris tenant-scoped                                    | High                  |
| Kredensial integrasi eksternal | API key payment gateway/marketplace/Coretax/logistik           | Critical              |
| Jejak audit & security event   | audit log, decision log, jejak posting/approval                | High (integritas)     |
| Secret provider/infra          | kunci object storage, HMAC sync, DB URL, webhook secret        | Critical              |
| Kontrak & standar              | OpenAPI/AsyncAPI, migration                                    | Medium (integritas)   |

## Batas kepercayaan (trust boundaries)

```mermaid
flowchart TB
  subgraph Untrusted["Untrusted"]
    C[Client / browser]
    EXT[Provider eksternal - payment/marketplace/tax/logistik]
    NODE[Sync node lain]
  end
  subgraph Edge["Trust boundary: edge"]
    MW[Auth - Tenant - ABAC - Idempotency - Audit - Webhook verify]
  end
  subgraph Trusted["Trusted (server)"]
    SVC[Service + Repository]
    DB[(PostgreSQL + RLS)]
    SEC[(Secrets - environment)]
  end
  C -->|HTTPS + token| MW
  EXT -->|Webhook signed/HMAC| MW
  NODE -->|HMAC signed| MW
  MW --> SVC --> DB
  SVC -. outbox worker .-> EXT
  SVC --> SEC
```

Prinsip: **semua input dari zona untrusted divalidasi dan tidak dipercaya**; nilai tenant/identitas berasal dari auth middleware, bukan header publik mentah. Untuk ERP, ini mencakup eksplisit **payload webhook dari payment gateway/marketplace/Coretax/logistik** — payload tersebut adalah input untrusted sampai signature/HMAC-nya diverifikasi, sama seperti request dari browser.

## Model ancaman (STRIDE ringkas)

| Ancaman                    | Contoh                                              | Mitigasi direncanakan                                                                                     |
| -------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | Menyamar sebagai user/tenant/node/provider          | Auth token tervalidasi; sync HMAC + anti-replay; webhook signature verify; tenant context dari middleware |
| **Tampering**              | Ubah data/koreksi retroaktif, manipulasi ledger     | Immutability data posted (jurnal/transaksi finansial); audit append-only; RLS `FORCE`                     |
| **Repudiation**            | Menyangkal aksi (mis. approval PO/pembayaran)       | Audit high-risk + decision log dengan correlation ID                                                      |
| **Information disclosure** | Bocor lintas-tenant / data payroll / data finansial | RLS berlapis + filter `tenant_id`; masking/redaction PII & data gaji; error tanpa stack trace             |
| **Denial of service**      | Menjenuhkan DB/pool, banjir webhook palsu           | Pool work-class + backpressure → `503 DATABASE_BUSY`; statement timeout; rate limit webhook inbound       |
| **Elevation of privilege** | Naik hak akses, approval tanpa SoD                  | ABAC default-deny, deny overrides allow; role DB non-superuser; self-approval & SoD ditolak               |

## Kontrol keamanan berlapis

```mermaid
flowchart LR
  Req[Request] --> Auth[Auth]
  Auth --> Tenant[Tenant context + RLS SET LOCAL]
  Tenant --> ABAC[ABAC default deny + SoD]
  ABAC --> Valid[Validasi input]
  Valid --> Idem{High-risk mutation finansial?}
  Idem -- Ya --> Key[Idempotency-Key wajib]
  Idem -- Tidak --> Svc[Service + Transaction]
  Key --> Svc
  Svc --> Audit[Audit high-risk]
  Audit --> Mask[Mask sensitive - safe DTO]
  Mask --> Res[Response helper]
```

1. **Transport & sesi** — HTTPS di produksi, cookie `HttpOnly`/`Secure`/`SameSite`, TTL sesi, lockout login.
2. **Otorisasi** — RBAC + ABAC default-deny + segregation of duties (SoD) untuk alur finansial, ditambah RLS.
3. **Integritas data** — transaksi, idempotency (wajib untuk posting jurnal/pembayaran/PO), immutability, soft delete.
4. **Kerahasiaan** — hash+mask identifier & data payroll, redaction log/audit, secret hanya dari environment.
5. **Ketersediaan** — pooling/backpressure, offline-first outbox, circuit breaker per-provider integrasi eksternal.
6. **Rantai pasok** — Bun-only, Dependabot, SAST OpenGrep + gitleaks (`keamanan.yml`, ADR-0173), lockfile terkunci.
7. **Integritas integrasi eksternal** — verifikasi signature/HMAC pada setiap webhook inbound, idempotency pada setiap callback yang bisa memicu efek finansial (lihat §Ancaman spesifik ERP).

## Penanganan secret

- Secret hanya dari **environment**; `.env` di-ignore, `.env.example` hanya placeholder.
- Kredensial integrasi eksternal (payment gateway, marketplace, Coretax, logistik) mengikuti pola sama: hanya dari environment/tenant-scoped secret store, tidak pernah di-hardcode atau dikembalikan mentah ke response DTO.
- Boot memvalidasi konfigurasi (fail-fast); flag aktif tanpa kredensial → gagal start.
- Redaction wajib untuk key sensitif (termasuk kunci API integrasi, data payroll) sebelum masuk log/audit.
- CI menolak berkas `.env` yang ter-commit dan tooling non-Bun.

## Data sensitif & privasi

- Identifier sensitif (NPWP/NIK/email/telepon) disimpan sebagai `value_hash` (lookup/dedup) + `masked_value` (tampilan); nilai mentah tidak disimpan mentah di luar kebutuhan operasional yang eksplisit.
- Data payroll (gaji, komponen upah, rekening bank karyawan) diperlakukan sebagai kelas sensitivitas tertinggi bersama kredensial: akses dibatasi role `hr_payroll`/`payroll_admin`, wajib masking pada laporan lintas-role, dan audit akses read pada data payroll individual dipertimbangkan sebagai kontrol tambahan (bukan hanya audit pada mutasi).
- Klasifikasi data & retensi akan didokumentasikan di `04_erd_data_dictionary.md` (belum ditulis) begitu skema data ERP dirancang.
- Data yang di-soft-delete tetap tenant-scoped, tetap terkena RLS, dan tetap masuk retensi/legal hold — termasuk data finansial dan payroll yang di-arsip.

## Automasi keamanan repositori

| Kontrol                                                             | Lokasi (rencana)                                                                 |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Secret scanning + push protection                                   | GitHub (setelan repo)                                                            |
| Dependabot alerts + updates                                         | `.github/dependabot.yml`                                                         |
| SAST (OpenGrep) + pindai rahasia per perubahan (gitleaks)           | `.github/workflows/keamanan.yml`                                                 |
| Lint + docs-check + typecheck + unit test + Bun-only/no-`.env` gate | `.github/workflows/ci.yml`                                                       |
| Berkas data yang umum ditolak dari Git (batasnya: `SECURITY.md`)    | `bun run data-files:check` di rantai `check`; commit sebuah PR di `keamanan.yml` |
| Private vulnerability reporting                                     | `SECURITY.md`                                                                    |

## Batasan (yang belum tercakup)

Kontrol di dokumen ini adalah **desain, bukan status implementasi** — belum ada satu modul pun yang dibangun di awcms saat dokumen ini ditulis. Setiap kontrol harus diverifikasi ulang secara konkret (test otomatis + live verification, sama seperti pola `security-readiness.ts` di base awcms-mini) saat modul terkait dibangun. Yang tetap di luar cakupan base ini secara desain (tanggung jawab lapisan deployment/aplikasi turunan): WAF, rate limiting di edge/proxy, manajemen secret terpusat (vault), pengerasan host, provisioning sertifikat TLS nyata, dan monitoring/SIEM terpusat.

## Matrix kepatuhan OWASP / ASVS / ISO 27001 — target, belum diverifikasi

Struktur matrix di bawah mengikuti pola audit kepatuhan base awcms-mini (memetakan kontrol proyek ke kerangka standar industri untuk kesiapan audit eksternal). **Berbeda dari dokumen sumber, kolom "Bukti" di sini berisi rencana mekanisme, bukan path file/fungsi yang sudah ada** — karena belum ada kode. Legenda status: 🎯 direncanakan (belum ada kode untuk diverifikasi) · ⚠ gap yang diketahui akan perlu ditutup · ➖ di luar scope base generik ini.

### OWASP Top 10 (2021)

_Kolom:_ # — Kategori — Status — Rencana mitigasi

- **A01**
  - Kategori: Broken Access Control
  - Status: 🎯
  - Rencana mitigasi: ABAC default-deny + deny-overrides + SoD untuk alur finansial (doc 17); RLS `ENABLE`+`FORCE` pada seluruh tabel tenant-scoped; role app DB non-superuser/non-BYPASSRLS; setiap query tenant-scoped lewat helper `withTenant()` setara.
- **A02**
  - Kategori: Cryptographic Failures
  - Status: 🎯
  - Rencana mitigasi: Password argon2id; token sesi opaque (hash-only at rest); identifier sensitif & data payroll `value_hash`+`masked_value`; cookie `HttpOnly`+`SameSite`+`Secure`.
- **A03**
  - Kategori: Injection
  - Status: 🎯
  - Rencana mitigasi: Seluruh query lewat tagged template parametrik; tidak ada string-concat SQL; output HTML di-escape otomatis oleh Astro.
- **A04**
  - Kategori: Insecure Design
  - Status: 🎯
  - Rencana mitigasi: Threat model ini sendiri (STRIDE); immutability data posted (jurnal/transaksi finansial); idempotency mutation high-risk; self-approval & SoD workflow ditolak; fail-closed default tenant context.
- **A05**
  - Kategori: Security Misconfiguration
  - Status: 🎯
  - Rencana mitigasi: Secret hanya dari `process.env`; CI menolak `.env` ter-commit; error tanpa stack trace; security response headers (CSP/HSTS/X-Frame-Options/dst.) direncanakan sejak awal, bukan ditambal belakangan seperti temuan gap di base.
- **A06**
  - Kategori: Vulnerable/Outdated Components
  - Status: 🎯
  - Rencana mitigasi: Bun-only, dependency minimal; Dependabot + analisis statik (CodeQL sampai ADR-0173, OpenGrep sesudahnya) aktif sejak awal.
- **A07**
  - Kategori: Identification & Auth Failures
  - Status: 🎯
  - Rencana mitigasi: Lockout **per-principal** — satu penghitung per manusia, lintas seluruh tenant ([ADR-0086](../adr/0086-the-lockout-counter-is-global.md), menutup #430) — + rate limit sumber+tenant sejak awal (bukan ditambal setelah insiden seperti di base); anti-enumeration pada login/forgot-password; sesi TTL + revoke eksplisit saat logout.
- **A08**
  - Kategori: Software & Data Integrity Failures
  - Status: 🎯
  - Rencana mitigasi: Checksum objek sync/upload; audit append-only; migration checksum di runner; SAST OpenGrep (ADR-0173).
- **A09**
  - Kategori: Logging & Monitoring Failures
  - Status: 🎯
  - Rencana mitigasi: Audit high-risk + decision log (append-only ditegakkan di tingkat privilege untuk audit trail, decision log, riwayat event access-policy dan business-scope, serta outbox domain-event: `sql/408`, `sql/409`) + correlation ID; redaction wajib (termasuk data payroll/finansial) sebelum log/audit.
- **A10**
  - Kategori: SSRF
  - Status: 🎯
  - Rencana mitigasi: URL provider eksternal (payment gateway/marketplace/Coretax/logistik) selalu dari konfigurasi tenant/env tervalidasi; circuit breaker per-provider; kasus tenant-configured URL (mis. OIDC issuer, endpoint webhook custom) diperlakukan sebagai accepted-risk terdokumentasi eksplisit, bukan diam-diam dianggap aman — mengikuti pola keputusan #603 di base.

### OWASP ASVS (L1/L2 relevan)

| Area                            | Status | Rencana mitigasi                                                                                                                                                                                                          |
| ------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V2 Auth                         | 🎯     | Hashing modern (argon2id), lockout + rate limit, token sesi baru tiap login, logout mencabut sesi (hapus baris DB).                                                                                                       |
| V3 Session                      | 🎯     | Cookie `HttpOnly`+`SameSite`+`Secure` (prod); token opaque server-side; TTL sesi.                                                                                                                                         |
| V4 Access Control               | 🎯     | Default deny, dicek per-request; RLS defense-in-depth; IDOR dicegah via tenant-context helper konsisten; SoD untuk alur finansial (khas ERP, lihat doc 17).                                                               |
| V5 Validation/Encoding          | 🎯     | Validasi input tiap endpoint; output encoding otomatis Astro; CSRF via `checkOrigin` bawaan.                                                                                                                              |
| V7 Error/Logging                | 🎯     | Error tanpa detail internal; log tanpa data sensitif (redaksi wajib).                                                                                                                                                     |
| V9 Communications               | 🎯/➖  | TLS di produksi (template deploy, provisioning sertifikat tanggung jawab operator); HMAC untuk sync mesin-ke-mesin dan webhook inbound.                                                                                   |
| V12 Files                       | 🎯     | Checksum diverifikasi sebelum upload; path/objek tak pernah dari input tak tepercaya.                                                                                                                                     |
| V14 HTTP Security Configuration | 🎯     | CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS — direncanakan sejak modul pertama dibangun, dijadwalkan dalam gate CI/readiness, bukan ditambal reaktif setelah insiden. |

### ISO/IEC 27001:2022 Annex A (relevan-kode)

| Kontrol                           | Status | Rencana mitigasi                                                                                                                                                                                                 |
| --------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A.5.15 Access control             | 🎯     | ABAC default-deny + RLS FORCE + SoD finansial.                                                                                                                                                                   |
| A.5.17 Authentication information | 🎯     | Password hash argon2id; token sesi hash-only.                                                                                                                                                                    |
| A.8.2 Privileged access rights    | 🎯     | Role DB terpisah (app/worker/setup/migration), least-privilege, tak satupun superuser.                                                                                                                           |
| A.8.5 Secure authentication       | 🎯     | Lockout + rate limit + hashing modern + CSRF checkOrigin.                                                                                                                                                        |
| A.8.12 Data leakage prevention    | 🎯     | Masking/redaction identifier sensitif & data payroll.                                                                                                                                                            |
| A.8.15 Logging                    | 🎯     | Audit trail dan ledger append-only (role runtime hanya SELECT + INSERT, `sql/408`, `sql/409`; DELETE retensi hanya sebagai `awcms_worker`) + decision log + correlation ID; retensi eksplisit + purge terjadwal. |
| A.8.16 Monitoring                 | ⚠      | Log terstruktur direncanakan; agregasi/alerting terpusat (SIEM) tanggung jawab lapisan operasional/deployment turunan.                                                                                           |
| A.8.24 Cryptography               | 🎯     | Argon2id (password), SHA-256 (token, checksum, hash CSP), HMAC (sync & webhook).                                                                                                                                 |
| A.8.28 Secure coding              | 🎯     | Guardrail coding standard (belum ditulis, doc 10) akan menegakkan tagged-template query, response helper standar, ABAC/RLS/audit/idempotency per endpoint; SAST OpenGrep (ADR-0173).                             |
| A.8.31 Separation of environments | 🎯     | `APP_ENV` menggerbang perilaku sensitif; role DB app vs migrasi terpisah.                                                                                                                                        |

Matrix di atas **akan diaudit ulang secara faktual** (dengan bukti path file/fungsi konkret, sama seperti dokumen sumber) setiap kali sekelompok modul selesai dibangun — bukan diklaim terpenuhi di muka.

## Ancaman spesifik ERP

Bagian ini **baru** dibanding dokumen sumber — awcms-mini adalah CMS/POS-oriented dan tidak membahas permukaan ancaman finansial-berat berikut. Skop ERP (finance/accounting, inventory, procurement, manufaktur, payroll, plus integrasi payment gateway/marketplace/pajak/logistik) memperkenalkan kelas risiko dengan konsekuensi lebih tinggi dan lebih langsung (kerugian finansial nyata, kepatuhan pajak, kebocoran PII karyawan) dibanding threat model generik CMS.

### Integritas data finansial (manipulasi ledger)

| Risiko                                             | Mitigasi rencana                                                                                                                                                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jurnal/transaksi diubah retroaktif                 | Entri jurnal yang sudah **posted** bersifat append-only/immutable; koreksi hanya lewat entri pembalik (reversing entry) yang tercatat sebagai transaksi baru, tidak pernah `UPDATE`/`DELETE` pada baris posted. |
| Saldo akun dimanipulasi lewat akses langsung DB    | RLS `FORCE` + role DB non-superuser mencegah bypass aplikasi; checksum/hash rantai pada batch posting dipertimbangkan sebagai kontrol tambahan (deteksi tamper) untuk buku besar.                               |
| Approval matrix dilewati untuk posting nilai besar | ABAC policy #6 (doc 17: approval threshold) + SoD (policy #5) — pembuat jurnal tidak boleh merangkap approver; approval di atas ambang nominal wajib role approval eksplisit.                                   |
| Audit trail finansial dipalsukan/dihapus           | Audit append-only dengan correlation ID; setiap posting/approval/reversal finansial masuk kategori high-risk yang wajib tercatat di decision log.                                                               |

### Double-posting dan double-payment

| Risiko                                                                       | Mitigasi rencana                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retry client memicu posting jurnal/pembayaran duplikat                       | `Idempotency-Key` wajib untuk seluruh mutasi finansial high-risk (posting jurnal, pembayaran, penerimaan/pengeluaran kas) — pola yang sama diwajibkan base untuk mutasi high-risk apa pun, di ERP cakupannya diperluas eksplisit ke semua endpoint finansial. |
| Webhook callback dari payment gateway dikirim ulang (at-least-once delivery) | Idempotency di sisi consumer webhook (dedup berdasarkan `provider_event_id`, bukan hanya `Idempotency-Key` sisi client) — status pembayaran diperbarui secara idempotent, bukan menambah efek finansial setiap kali callback diterima ulang.                  |
| Race condition dua request approval PO/pembayaran bersamaan                  | Row-level lock (`SELECT ... FOR UPDATE`) atau compare-and-swap pada state transition finansial, mengikuti pola perbaikan regresi MFA/TOTP di base awcms-mini (SELECT-lalu-UPDATE terpisah di bawah READ COMMITTED terbukti rentan race).                      |

### Kebocoran/penyalahgunaan data payroll & PII

| Risiko                                                                       | Mitigasi rencana                                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data gaji/rekening bank karyawan bocor lintas-role                           | ABAC policy #8 (doc 17: tax/PII masking) — hanya role `payroll_admin`/`hr_payroll` yang melihat data gaji penuh; role lain melihat versi masked/aggregate.                            |
| Export payroll tanpa approval                                                | ABAC policy #10 (doc 17: export approval) diperluas ke export payroll, bukan hanya Coretax.                                                                                           |
| Akses read massal ke data payroll individual disalahgunakan (insider threat) | Dipertimbangkan: audit akses read (bukan hanya mutasi) untuk data payroll individual, mengingat sensitivitasnya setara kredensial autentikasi.                                        |
| Data payroll dicatat ke log/audit tanpa redaksi                              | Redaction wajib (key sensitif payroll ditambahkan ke daftar redaction key generik: gaji, `bank_account`, NIK, dst.) sebelum masuk log/audit — memperluas pola redaction generik base. |

### Pemalsuan integrasi/webhook dari provider eksternal

| Risiko                                                                                                                | Mitigasi rencana                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook payment gateway/marketplace/Coretax/logistik dipalsukan (spoofed)                                             | Setiap webhook inbound wajib verifikasi signature/HMAC sesuai skema provider **sebelum** payload dipercaya atau memicu efek finansial apa pun — ABAC policy #12 (doc 17: webhook integrity) menegakkan default-deny untuk webhook tanpa signature valid.                           |
| Webhook direplay untuk memicu efek finansial berulang                                                                 | Dedup berdasarkan `provider_event_id`/nonce provider, ditambah idempotency di sisi consumer (lihat §Double-posting).                                                                                                                                                               |
| Provider eksternal outage/lambat mengunci transaksi bisnis lain                                                       | Panggilan provider selalu di luar transaksi DB; circuit breaker per-provider (payment gateway, marketplace, Coretax, logistik masing-masing independen) — outage satu provider tidak boleh mengunci proses bisnis tak terkait.                                                     |
| Kredensial integrasi (API key payment/marketplace/Coretax) bocor                                                      | Kredensial hanya dari environment/tenant-scoped secret store; tidak pernah dikembalikan mentah ke response DTO; redaction wajib di log.                                                                                                                                            |
| SSRF via URL callback/webhook yang dikonfigurasi tenant                                                               | URL callback/webhook custom yang dikonfigurasi tenant diperlakukan sebagai kasus accepted-risk terdokumentasi (mengikuti pola keputusan OIDC issuer_url di base) — bukan diam-diam dianggap aman; direkomendasikan validasi hostname/allow-list bila skema integrasi memungkinkan. |
| Marketplace/tax/logistik mengembalikan data yang memicu state finansial salah (mis. status pesanan/pembayaran keliru) | Validasi state transition di sisi aplikasi (mis. status pembayaran tidak boleh mundur dari `paid` ke `pending` tanpa jalur eksplisit); reconciliation job terjadwal untuk mendeteksi drift antara state lokal dan state provider.                                                  |

### Ingestion enrollment/poll/result/heartbeat worker OMES (ahliweb/omes#199, ADR-0122)

`POST /api/v1/omes/worker/{enroll,poll,result,heartbeat}` (`src/modules/omes-control/`) adalah satu-satunya rute di codebase ini yang **sengaja tidak terautentikasi sesi** namun tetap mencapai transaksi database ber-scope tenant: pemanggilnya adalah pull worker host OMES (arsitektur outbound-pull ADR-0027 — tidak ada listener privileged publik di host, tidak ada kepercayaan browser-ke-host), bukan pengguna AWCMS.

_Kolom:_ Risiko — Mitigasi

- **Orang asing melakukan poll/mengirim result/heartbeat untuk tenant/server/worker yang tidak dikuasainya:** Setiap request setelah enrollment diautentikasi dengan signature Ed25519 atas string kanonik dari **`signature_scheme` tersimpan** worker (ADR-0177: `omes-worker-legacy` di `X-Omes-Worker-Signature` yang mengikat method/path/tenant/server/worker/timestamp/nonce/hash-body; `omes-worker-sig-v1/v2` di `X-OMES-Signature`, bentuk `OMES-WORKER-SIG-V1` produsen dengan `X-OMES-Worker-Id` sama dengan `worker_id` body, atau v2 dengan baris tenant/server/worker eksplisit; skema tidak pernah diambil dari request, dan hash body mencakup byte yang diterima), diverifikasi terhadap public key tersimpan milik worker yang sudah enrolled (`domain/worker-identity.ts`, `verifyWorkerEnvelope` di `application/worker-envelope-guard.ts`, satu-satunya chokepoint yang dipanggil ketiga rute non-enroll sebelum pekerjaan ber-efek-samping lain). Kegagalan APA PUN — tenant salah, worker tak dikenal, identitas dicabut, signature salah — menjawab dengan respons netral `re-enroll_required`/`rejected` yang identik; tidak satu pun dibedakan dalam balasannya.
- **Replay dari request bertanda tangan valid yang direkam:** Penyimpanan nonce atomik dan persisten (`awcms_omes_worker_nonces`, unik `(tenant_id, worker_id, nonce)`, dikonsumsi lewat `INSERT ... ON CONFLICT DO NOTHING RETURNING id` — tidak pernah baca-lalu-tulis) ditambah jendela timestamp terbatas (5 menit, kedua arah) menolak amplop yang direkam lalu di-replay kemudian atau disajikan dengan timestamp masa depan.
- **Challenge ditukar dua kali (dua worker berlomba pada challenge enrollment yang sama):** Penukaran adalah compare-and-set level-DB sungguhan — `SELECT ... FOR UPDATE` lalu `UPDATE` pada baris terkunci yang sama di transaksi yang sama (`application/worker-enrollment-exchange.ts`), sehingga penukaran kedua yang konkuren terblokir pada row lock dan mengamati `status <> 'pending'` begitu tidak terblokir lagi. Diuji dengan integration test request konkuren sungguhan yang menegaskan pada hitungan baris hasil, bukan hanya status HTTP.
- **Challenge enrollment yang dicuri/diamati ditukar oleh seseorang yang tidak memegang private key yang cocok:** Enrollment tambahan mewajibkan signature dengan public key yang disajikan (`X-Omes-Enrollment-Signature`) — bukti kepemilikan — atas challenge mentah untuk `omes-worker-legacy` atau atas string pengikat-konteks `OMES-WORKER-ENROLL-V1` (challenge, tenant, server, key) untuk `omes-worker-sig-v1/v2`; diperiksa setelah lookup challenge (bentuk bukti bergantung pada skema baris) dan sebelum penulisan apa pun.
- **Hasil job yang dilaporkan sendiri oleh worker disajikan sebagai sukses yang dikonfirmasi independen:** Setiap baris `awcms_omes_worker_results` diberi cap `source = 'worker_reported'` / `reconciled = false`; tidak ada yang di dalam cakupan issue ini yang membalik `reconciled` menjadi `true`. Respons 2xx dari `/worker/result` adalah pengakuan penerimaan, tidak pernah putusan.
- **Pengiriman result yang dicoba ulang/diduplikasi menerapkan transisi state job dua kali:** Idempotent berdasarkan `(tenant_id, server_id, idempotency_key)` lewat pola atomik `INSERT ... ON CONFLICT DO NOTHING RETURNING id` yang sama dengan penyimpanan nonce; update state job hanya pernah terpicu untuk insert yang menang. Diuji dengan test request konkuren sungguhan yang menegaskan tepat satu baris result dan satu transisi state job.
- **Heartbeat yang hilang/ditekan dibaca sebagai "server sehat":** Staleness adalah fungsi murni dari `now` yang dihitung pada SETIAP BACA dari umur `last_heartbeat_at` (`domain/staleness.ts`) — tidak pernah flag tersimpan yang bisa lupa dibersihkan endpoint ini. Heartbeat server `decommissioned` diakui dan dicatat tetapi tidak pernah membalikkan statusnya kembali ke `online`.
- **Referensi lintas-tenant lewat tabel nonce/results:** FK komposit `(tenant_id, worker_id)` pada tabel nonce / `(tenant_id, server_id, idempotency_key)` pada tabel results (pemeriksaan RI berjalan melewati RLS — GHSA-r7cx-c4jh-cvvw), bukan FK kolom tunggal biasa, ditambah RLS `FORCE` pada kedua tabel baru.
- **Volume request tak terbatas/abusif terhadap permukaan tak terautentikasi:** Body request dibatasi (`readCappedText`, batas ukuran streaming sama yang dipakai `readJsonBody`), ditambah DUA lapis rate limit pada keempat rute: per-(tenant, worker) sesuai klaim di body (membatasi penyalahgunaan satu identitas nyata, tapi direset oleh penyerang yang sekadar mengganti identitas yang diklaim tiap request — keterbatasan yang didokumentasikan jujur, bukan celah diam-diam) dan per-IP sumber (`resolveClientIp`, batas volume agregat yang sesungguhnya, lebih longgar agar toleran terhadap NAT/host bersama yang menjalankan beberapa proses worker).

Status: pull worker OMES kini menandatangani dengan `OMES-WORKER-SIG-V1`, diverifikasi di sini sebagai `omes-worker-sig-v1`. Bentuk wire enrollment-nya masih berbeda dari kontrak ter-vendor, jadi enrollment ujung-ke-ujung worker bikinan produsen menunggu re-sync kontrak (README modul, Keputusan terbuka). Modul ini tidak melonggarkan verifikasi untuk stub mana pun.

### Retensi outbox domain event (Issue #1694)

`awcms_domain_events` dihapus oleh satu job (`domain-events:events:purge`) yang berjalan sebagai `awcms_worker`, satu-satunya role dengan DELETE atasnya (`sql/993`; `awcms_app` tetap SELECT dan INSERT). Lantainya ada di database, bukan hanya di job: sebuah policy RESTRICTIVE dan trigger `BEFORE DELETE` masing-masing menolak baris yang lebih muda dari 120 hari atau yang masih dinamai baris delivery. `security:readiness` mem-pin grant, policy, dan trigger itu, dan tes integrasi membuktikan masing-masing sendirian beserta batas umurnya (100 hari ditolak, 121 hari diizinkan).

Fakta sisa yang dicatat, tidak disembunyikan:

- **Lantai itu bergantung pada adanya baris delivery; ia tidak mengkodekan "tanpa dead letter dan tanpa replay".** `awcms_worker` sudah memegang UPDATE dan DELETE atas `awcms_domain_event_deliveries` (`sql/022`, `sql/097`), karena dispatcher dan purge delivery membutuhkannya. Kredensial worker yang bocor karena itu bisa menghapus baris delivery, termasuk yang `dead_letter`, lalu menghapus event yang lebih tua dari lantai 120 hari. Ini tetap di dalam apa yang sudah dipercayakan kepada role worker dan bukan eskalasi baru; menyempitkan grant deliveries adalah keputusan terpisah dan tidak diambil di sini.
- **Node sinkron yang diaktifkan kembali setelah event-nya dipurge butuh sinkron penuh.** Event bertipe replikabel (`SYNC_REPLICABLE_EVENT_TYPES`, kosong hari ini) ditahan hanya selama node _aktif_ belum menariknya; menandai node `inactive` melepaskannya, dan event itu dipurge pada run berikutnya.
- **Tidak ada batas berapa lama node aktif yang macet boleh menahan event** selama daftar itu kosong. Batas harus diputuskan sebelum tipe event apa pun ditambahkan ke sana.

### Berkas kiriman orang asing lewat WhatsApp (Issue #2359, adendum ADR-0133 dan ADR-0150 tanggal 27 Desember 2026)

`whatsapp:media:fetch` mengunduh berkas kiriman orang asing sambil memegang ring kunci kredensial pengirim setiap tenant. Bawaan mati, dan tidak ada yang diambil kecuali sebuah modul memintanya.

- **Token terkirim ke host lain (SSRF):** host berkasnya satu konstanta, dibandingkan sebagai nama utuh sebelum token dipasang (`isMetaFileAddress`); hanya https, tanpa pengalihan, DNS dipatok, tidak ada yang bisa dikonfigurasi.
- **Tenant mengambil berkas tenant lain:** nomornya dibaca di bawah RLS, tokennya sendiri yang dipakai, dan Meta hanya menjawab untuk berkas yang dikirim ke nomor itu.
- **Berkas jahat menyerang job:** berkasnya tidak dibuka. Berkas di-hash, dibandingkan dengan hash yang diumumkan webhook, dan dua belas byte dibaca untuk menentukan jenisnya. Paling banyak 16 MB, satu per satu, dengan batas waktu.
- **Berkas atau orang muncul di log:** hanya kode dan id milik kita; tanpa alamat, token, id Meta, nama berkas, atau teks galat penerima. Sebuah uji mencari masing-masing di setiap baris log dan setiap tabel.
- **Banjir permintaan:** 1.000 berkas menunggu per tenant, satu permintaan per berkas, lima percobaan.
- **Disimpan terlalu lama:** tidak ada berkas yang disimpan di sini. Permintaan kehilangan id dan hash berkasnya ketika berakhir, dihapus setelah delapan hari, dan penghapusan orang membatalkannya.

Fakta sisa: modul yang menerima berkas berjalan di dalam job ini, jadi modul yang mendeklarasikan penerima perlu tinjauan keamanan; tidak ada pemindaian malware di sini; dan berkas yang sudah diserahkan harus dihapus oleh modulnya.

### Pemberian peran dan eskalasi hak (ADR-0191)

Orang yang boleh membagikan peran tidak boleh membagikan lebih dari yang ia pegang, dan tidak seorang pun menentukan aksesnya sendiri. Dua aturan di `identity_access`: **batas pemberi** (`application/granter-bounds.ts`) dan **penolakan pemberian ke diri sendiri** (`SELF_ASSIGN_DENIED`). Batas itu berada di balik `IDENTITY_ACCESS_GRANTER_BOUND_MODE` (`off` / `report` / `enforce`, bawaan `report`); penolakan pemberian ke diri sendiri tidak berada di balik saklar itu.

_Kolom:_ Risiko: Mitigasi

- **Eskalasi hak: pemegang `access_control.assign` membagikan peran yang lebih luas dari pegangannya (ke orang, grup, atau peran kustom):**
  - Kunci permission yang diberikan target harus subset dari pegangan tenant-wide pemberi yang sedang berlaku (langsung atau lewat grup); pegangan yang dibatasi pada satu business scope tidak dihitung (ADR-0080). Pemberi yang memegang peran sistem `owner` dibatasi oleh apa yang boleh dipegang sebuah peran tenant. Bila tidak, 409 `ROLE_NOT_WITHIN_HOLDINGS`, tanpa kunci permission di respons maupun baris audit (hanya jumlah).
  - Jalur yang tercakup: menetapkan peran ke orang, menetapkan peran ke grup, menambah orang lain ke grup yang memegang peran, menambah permission ke peran kustom, membuat undangan yang menyebut peran, mengirim ulang undangan (dibatasi oleh pengirim ulang; ADR-0191 Amandemen 2), membuat grant terdelegasi, menyetujui permintaan registrasi, dan memulihkan peran yang dihapus lunak (pemulih harus memegang setiap permission peran itu; ADR-0191 Amandemen 1).
- **Eskalasi hak: pemberi memberikan ke rekannya business scope, atau peran pada sebuah scope, yang tidak ia pegang (ADR-0191 Amandemen 4, issue #2176):**
  - Aturan kunci: kunci peran harus berada dalam kunci tenant-wide pemberi ditambah kunci grant bercakupan miliknya pada scope yang ditetapkan atau leluhurnya. Peran pada penetapan scope hari ini tidak memberi kunci apa pun (ADR-0080), jadi aturan ini tidak menghapus akses yang sudah ada.
  - Aturan cakupan: pemberi yang dibatasi pada beberapa scope hanya memberikan scope yang ia pegang atau yang ada di bawahnya, bila tidak 409 `SCOPE_NOT_WITHIN_HOLDINGS`; pemberi yang tidak dibatasi dan `owner` tenant-wide bebas. Inilah aturan yang membatasi akses hari ini. Baris auditnya memuat tipe scope, tidak pernah id scope.
  - Hanya scope yang ter-resolve beserta leluhurnya yang dipakai; scope yang tidak ter-resolve ditolak sebelum pemeriksaan. Kedua aturan berada di balik saklar yang sama, jadi pada `report` dan `off` celahnya tetap terbuka.
  - Sisa risiko: dua orang yang dibatasi dapat saling menetapkan scope miliknya (kedua barisnya ada di jejak audit). Pemeriksaannya sesaat dan tidak membandingkan tanggal akhir dengan penetapan milik pemberi sendiri.
  - Pencabutan (ADR-0191 Amandemen 5): orang yang dibatasi tidak mengakhiri pembatasan berlaku terakhir seseorang, miliknya sendiri maupun orang lain, bila tidak 409 `LAST_SCOPE_ASSIGNMENT`; orang yang tidak dibatasi dan `owner` tenant-wide bebas, seperti pada aturan cakupan. Yang terakhir adalah yang berakhir paling akhir: pembatasan lain hanya dihitung bila berakhir tidak lebih awal, jadi admin yang dibatasi tidak dapat mengganti pembatasan permanen dengan yang bertanggal akhir; owner atau orang yang tidak dibatasi yang melakukannya. Pembatasan berlaku dikunci lebih dulu dan baru dibandingkan sesudahnya, dengan jam basis data. Saklarnya sama, jadi pada `report` dan `off` tidak ada yang ditolak. Kedaluwarsa bukan pencabutan: tanggal akhir ditentukan saat penetapan dibuat.
  - Sisa risiko: aturan pencabutan membandingkan tanggal akhir dan tidak membandingkan cakupannya: pembatasan lain di cakupan mana pun dihitung bila berakhir tidak lebih awal.
- **Eskalasi hak: pelaku memberi dirinya akses, langsung atau lewat grup:** Peran tidak pernah ditetapkan ke tenant user yang sedang bertindak, termasuk `owner`; peran tidak pernah ditetapkan ke grup yang dimasuki pelaku (lokal maupun dikelola direktori); pelaku tidak dapat menambahkan dirinya ke grup yang memegang pemberian peran aktif. Ketiganya 409 `SELF_ASSIGN_DENIED`, ditolak sebelum tulis apa pun dan di luar saklar; masing-masing menulis satu event audit `grant_self_assign_refused` yang ter-commit (severity `warning`; atribut `rule: self_assign`, `path` dan id peran bila peran diberikan; tanpa kunci permission; PR #2178). Pemeriksaan grup dan keanggotaan mengambil row lock pada grup lebih dulu, sehingga keduanya tidak bisa lolos bersamaan.
- **Eskalasi hak: jalur pemberian baru masuk tanpa batas:** Gerbang statis `bun run access:granter-bounds:check` (dalam `bun run check`) gagal bila berkas sumber yang menulis tabel pemberian atau memanggil fungsi pemberian tidak memanggil `assertRolesWithinGranterBounds` dan bukan pengecualian bernama berikut alasannya. `tests/granter-bounds-writers-gate.test.ts` mengunci tiap fungsi yang dibatasi berdasarkan nama, karena gerbang itu berbutir berkas.
- **Risiko peluncuran: beralih ke `enforce` memutus pemberi yang memegang kurang dari yang ia bagikan:** Pada `report` pemeriksaan berjalan dan menulis event audit `grant_bound_would_refuse` (severity `warning`; `grant_bound_refused` pada `enforce`) tanpa menolak. Laporan dampak `bun run identity-access:granter-bounds:report -- --tenant <uuid>` hanya-baca dan mendaftar, per tenant, pemberi yang pemberian terbarunya akan ditolak serta undangan yang masih tertunda (yang kedaluwarsa dihitung terpisah, karena kirim ulang menghidupkannya kembali) dan grant terdelegasi yang belum ditebus yang melebihi pegangan pembuatnya, dan diakhiri baris VERDICT. Penetapan business scope aktif yang melebihi pegangan pemberinya saat ini didaftar sebagai informasi dan tidak mengubah verdict. Nilai saklar tak dikenal yang tidak kosong jatuh tertutup ke `enforce`.

Pengecualian bernama (tetap terlihat di gerbang):

- **Bootstrap.** `bootstrapPlatformTenant` dan `createTenantWithOwner` menanam `owner` pertama sebuah tenant tanpa tenant user yang bertindak.
- **Jalur penebusan (keputusan pemilik B, 2026-12-17).** Penerimaan undangan dan penebusan delegated-access menerapkan peran yang dipilih dan dibatasi sebelumnya; keduanya tidak diperiksa ulang saat ditebus. Artefak yang dibuat sebelum `enforce` karena itu didaftar oleh laporan dampak, untuk dicabut dan diterbitkan ulang sebelum saklar dinyalakan.
- **Job kedaluwarsa business scope.** Ia mengakhiri penetapan yang tanggal akhirnya sudah lewat dan tidak punya administrator yang bertindak. Penetapannya sendiri dibatasi di tempat ia dibuat; ADR-0030 juga menolak penetapan ke diri sendiri.

Risiko sisa, dicatat dan tidak diklaim hilang:

- **Pemeriksaan sesaat.** Batas dievaluasi saat pemberian dibuat. Penurunan akses pemberi sesudahnya tidak merambat ke pemberian yang sudah dibuat, dan artefak tertunda tidak diperiksa ulang saat ditebus.
- **Kondisi ABAC tidak dibandingkan.** Batas adalah himpunan kunci RBAC; kebijakan allow dan deny adalah kondisi, dan keputusan ABAC saat dipakai tidak berubah. Pemberian peran juga dapat mengubah `subject.roles` dan fakta SoD, itulah sebabnya uji subset tidak pernah menggantikan penolakan pemberian ke diri sendiri.
- **`report` adalah bawaan.** Sampai pemilik menaikkan saklar ke `enforce` (keputusan pemilik yang masih terbuka), pemberian di atas pegangan pemberi diaudit tetapi diterima.
- **Flag `assignable` tidak mencerminkan `SELF_ASSIGN_DENIED`.** Flag pada `GET /api/v1/roles` bersifat penasihat, dihitung dari batas saja; peran yang ditandai dapat di-assign tetap bisa ditolak karena targetnya pelaku sendiri atau grup yang dimasukinya.

### Business-scope hierarchy (Issue #180)

Lapis authorization scope organisasi generik (ADR-0030). Referensi generik `(scope_type, scope_id)` di-resolve lewat `BusinessScopeHierarchyPort` yang disediakan aplikasi turunan; base mengirim resolver no-op.

_Kolom:_ Risiko — Mitigasi

- ****Privilege expansion** — aktor menaikkan cakupan aksesnya dengan meng-assign dirinya scope lebih tinggi:** Self-grant (grantor == subject) ditolak di application layer. Coverage descendant/ancestor hanya dari hierarki ter-resolve server-side, bukan `scopeId` klien. Assignment adalah high-risk (audit `warning`/`critical`), butuh permission `business_scope_assignments.create`/`.revoke` default-deny. Cross-tenant subject/role ditolak FK komposit `(tenant_id, …)` + RLS FORCE.
- ****Stale cache / hierarki basi** — scope dihapus/dipindah tetapi assignment lama masih mengizinkan aksi:** Tidak ada cache authz jangka panjang: fakta scope di-resolve fresh tiap keputusan (`resolveBusinessScopeFacts` + effective dating dievaluasi terhadap `now`). `resolved: false` (scope tak lagi resolve) → coverage descendant/ancestor hilang, dan exact-match aksi high-risk ditolak (fail-closed). Revocation/expiry berdampak segera tanpa menunggu job.
- ****Hierarchy cycle / depth-bomb** — graph siklik atau sangat dalam menggantung resolver atau meledakkan biaya:** Kontrak port mewajibkan setiap adapter bounded (batas node/depth) + cycle-safe (visited set); resolver dummy fixture membuktikannya (uji cycle/depth). `resolved: false` dari adapter tak pernah diperlakukan "tanpa batasan".
- ****Scope spoofing** — klien mengirim `scopeId` palsu sebagai fakta otorisasi:** `scopeId` dari request **tidak pernah** dipercaya sebagai fakta otorisasi: divalidasi server-side lewat capability port (tenant-scoped) saat create; coverage di `evaluateAccess` hanya membandingkan required scope terhadap fakta subjek yang sudah ter-resolve. Unknown scope type/unresolved → default-deny.

### Segregation of duties (Issue #181)

Lapis pembatas SoD generik (ADR-0031) — deteksi konflik + exception/override, di atas business-scope hierarchy #180. Rule generik kode-only dari aplikasi turunan (base tak men-hardcode rule domain); enforcement dua titik (assignment-time + action-time fail-closed).

_Kolom:_ Risiko — Mitigasi

- ****Privilege accumulation** — satu subjek mengumpulkan kedua sisi konflik lintas waktu/role hingga menguasai siklus:** Fakta konflik menggabung DUA sumber (assignment business-scope + grant RBAC biasa), jadi tak buta terhadap role yang memegang kedua sisi. Ditolak `sod_conflict` saat assignment DAN `SOD_CONFLICT` (403) saat aksi high-risk dijalankan (fail-closed, deny-overrides-allow). Setiap deny masuk decision log append-only + counter; pemeriksaan SoD high-risk berjalan sebelum penulisan decision log, sehingga blokir SoD tercatat sebagai deny (`matched_policy = 'sod_conflict'`), tidak pernah sebagai allow. Pemeriksaan saat assignment mencakup assignment bertanggal-depan yang periodenya beririsan dengan assignment baru.
- ****Collusion** — pembuat & penyetuju bersekongkol melewati pemisahan:** Rule maker/checker generik memisahkan create vs approve. Override hanya via exception yang: butuh permission approve **khusus** (≠ create), **tidak boleh self-approved** (approver ≠ requester, dicek-ulang dari baris DB), audit `critical`. Rule bisa melarang exception sama sekali (`allowed: false`) — mis. atas mekanisme override itu sendiri (rekursif dicegah).
- ****Stale exception** — override yang kadaluarsa/dicabut masih dipakai untuk melewati konflik:** Gerbang otoritatif = `effective_to` vs `now` (status hanya cache): exception `approved` yang lewat masa berlaku **atau** telah di-revoke segera tak berlaku pada keputusan berikutnya, tanpa menunggu job expiry. Tidak ada cache authz jangka panjang; fakta di-resolve fresh tiap keputusan.
- ****Self-approval** — requester menyetujui exception-nya sendiri:** `approveSoDConflictException` menolak bila `requested_by == actor` (dibaca dari baris, bukan body). CAS `WHERE status='pending'` membuat approve/revoke race-safe (uji konkurensi: tepat satu sukses).
- ****Cross-tenant exception** — exception tenant A dipakai menutup konflik di tenant B:** FK komposit `(tenant_id, …)` (RI check melewati RLS — GHSA-r7cx-c4jh-cvvw) + RLS `FORCE`; query lookup difilter tenant. Dibuktikan di bawah role non-superuser `awcms_app` (tenant B: 0 baris tenant A).
- ****DoS via evaluasi mahal** — subjek dengan ratusan permission/assignment membuat cek konflik meledak (N+1):** Evaluasi bounded: fakta di-resolve dalam jumlah SELECT tetap (dua), exception lookup batch satu query, deteksi in-memory ter-index. Jumlah query tak tumbuh dengan ukuran subjek (uji query-count: kecil == besar). Short-circuit murah bila requested key tak dirujuk rule mana pun.

### Passkey dan WebAuthn (ADR-0168, Issue #1405 dan #1608)

Bagian ini adalah threat model dan matriks izin yang oleh amandemen A11 ADR-0168 dijadikan artefak Definition-of-Ready sebelum slice endpoint pertama (S3). Yang ada hari ini: verifier murni (S1, tanpa I/O), tabel kredensial dan challenge (S2b, `sql/472`), dan prasyarat sisi database dari #1608 (`sql/550`, `sql/551`). Belum ada endpoint, flag, maupun layar; semua yang ditambahkan S3 dikirim di balik `AUTH_PASSKEY_ENABLED=false`. Kontrol bertanda **S3** adalah kewajiban slice endpoint, bukan klaim tentang kode yang sudah ada.

_Kolom:_ Ancaman (STRIDE) — Kontrol

- ****Spoofing** — halaman tiruan merelai faktor kedua (kelemahan TOTP yang hendak dihapus fitur ini):** Assertion diikat ke origin oleh authenticator. Verifier memeriksa allow-list origin string-persis, `rpIdHash` terhadap `rp_id` yang disimpan per kredensial, `crossOrigin` dan `topOrigin`. Endpoint ceremony hanya dilayani di host `APP_URL` (A5), sehingga domain kustom tenant tidak pernah menjadi origin autentikasi.
- ****Elevation of privilege** — "phish recovery code, daftarkan kunci penyerang, bertindak seketika":** Recovery code tidak dapat memenuhi gerbang yang mewajibkan passkey; satu-satunya kuasanya membuka sesi yang boleh mendaftar. Kredensial baru membawa `gate_eligible_at`, cool-down yang dievaluasi **di gerbang**, dinaikkan paling tidak ke jam database saat INSERT dan sesudahnya hanya boleh diperpanjang (`sql/472`, A2/Q6). Begitu principal memegang faktor apa pun, challenge `register` butuh sesi `aal2` (diperiksa database). **S3:** faktor pertama lewat `reauthenticateForEnrollment` (A8) — database menerima sesi `aal1` untuk faktor pertama karena tak dapat melihat bukti tingkat aplikasi itu.
- ****Elevation of privilege** — mendaftarkan kredensial untuk principal lain, atau lewat ceremony tenant lain:** INSERT kredensial butuh `registration_challenge_id` yang menunjuk challenge `register` dari **konteks tenant saat ini**, dikonsumsi dalam 15 menit, yang identitasnya milik principal yang sama; id-nya unik, jadi satu ceremony menghasilkan satu kredensial (`sql/472`, audit M1 PR #1592). Challenge ber-scope tenant tidak dapat ditukar menjadi sesi di tenant lain.
- ****Denial of service / tampering** — principal menumpuk kredensial, atau memacu registrasi paralel melewati batas:** Paling banyak **10 aktif** (tidak revoked) kredensial per principal, ditegakkan trigger BEFORE INSERT yang lebih dulu mengambil `FOR NO KEY UPDATE` pada baris principal baru kemudian menghitung, sehingga registrasi bersamaan mengantre dan yang kesebelas selalu menghitung sepuluh (`sql/550`, #1608). Dibuktikan dengan 16 koneksi serentak yang masing-masing menahan transaksinya terbuka sampai semuanya menyisipkan. 10 adalah langit-langit database; konfigurasi S3 boleh memilih lebih rendah.
- ****Tampering** — authenticator tiruan, atau counter yang diputar mundur membuka kembali jendela replay:** `sign_count` tidak pernah turun (trigger) dan dimajukan lewat compare-and-set atomik. `clone_suspected_at` hanya berlaku saat BE = 0 dan tidak pernah dihapus (A7: tanpa admin clear). Baris revoked dibekukan dan tetap ada, sehingga `credential_id`-nya yang unik global tidak pernah bisa dipasang lagi, ke orang yang sama maupun orang lain.
- ****Elevation of privilege** — kredensial revoked atau diduga clone menaikkan sesi atau handoff code **baru**:** Gerbang membaca sendiri `revoked_at`, dan sebagai pertahanan berlapis database menolak INSERT atau pengalihan baris sesi/handoff yang menyebut kredensial revoked atau diduga clone (`sql/550`, #1608). Guard hanya menyala saat passkey atau identitas sebuah baris berubah, sehingga me-revoke passkey tidak pernah membuat sesi yang dinaikkannya tak bisa di-revoke. **S3/S4:** konsumsi handoff yang passkey-nya di-revoke setelah diterbitkan ditolak dengan `23514` dan harus dijawab sebagai "step-up lagi", bukan sebagai galat server.
- ****Repudiation / tampering** — challenge diputar ulang, atau dipurge saat ceremony-nya masih terbuka:** Challenge sekali pakai dan selebihnya immutable (trigger), TTL dibatasi 15 menit terhadap jam database saat INSERT, disimpan hanya sebagai digest SHA-256. Purge retensi berjalan sebagai `awcms_worker` di bawah policy RESTRICTIVE, khusus worker, khusus DELETE: ia hanya boleh menghapus challenge yang kedaluwarsa **lebih dari satu hari** lalu, sehingga floor berlaku di database dan bukan hanya di deskriptor purge (`sql/550`). `security:readiness` mem-pin policy ke ekspresi kanoniknya yang persis **dan** memprobenya dalam transaksi ber-rollback. `awcms_app` tak punya DELETE.
- ****Information disclosure** — UUID principal, e-mail atau login id berakhir di setiap authenticator dan sinkronisasi credential manager:** `user.id` WebAuthn adalah `webauthn_user_handle` per principal: 32 byte acak yang dibangkitkan database saat INSERT (nilai yang dikirim ditimpa), unik, `octet_length BETWEEN 32 AND 64`, tidak pernah berubah, dan tak terbaca role mana pun selain runtime (`sql/551`, A11). Ia melekat pada principal karena setiap kredensial satu akun harus membawa handle yang sama. `user.name` dan `displayName` adalah PII yang disinkronkan ke vendor platform dan masuk analisis privasi. **S3:** tidak ada `allowCredentials` dikembalikan sebelum autentikasi.
- ****Information disclosure** — public key COSE, credential id atau digest challenge bocor lewat API, log, atau worker:** `public_key` tidak pernah meninggalkan modul store (invarian proyeksi) dan `identity:principal-access:check` menjaga tabelnya dengan allow-list kosong sampai S3 memperdebatkan entrinya. Credential id muncul di audit hanya sebagai digest pendek. Worker memegang `SELECT (id, tenant_id, expires_at)` khusus kolom pada challenge — tidak pernah digest-nya — dan tidak ada apa pun pada tabel kredensial atau principal.
- ****Spoofing** — authenticator hostil mengklaim `BE = 1` untuk menghindari karantina clone, atau melaporkan AAGUID menguntungkan (`attestation: none`):** Dengan `none`, flag tidak tercakup tanda tangan apa pun saat registrasi dan `fmt` serta `attStmt` tidak pernah dipercaya, sehingga `backup_eligible` adalah pernyataan sendiri dan AAGUID adalah telemetri yang tidak pernah masuk kebijakan (README L1). Kredensial tersinkron (BE = 1) dengan counter tak maju ditolak dan diaudit pada level `high`. **S3:** nyatakan kebijakan ini dalam teks pendaftaran dan event audit.
- ****Spoofing** — kunci Ed25519 berorde campuran (komponen orde kecil di atas komponen orde prima besar):** Hanya kunci orde-kecil murni dan encoding non-kanonik yang ditolak (S1, #1456). Kunci berorde campuran diterima, yang dapat membuat lebih dari satu untai byte tanda tangan terverifikasi untuk pesan yang sama. Kunci dipilih authenticator milik pendaftar dan terikat ke kredensial itu saja, sehingga dampaknya tetap di dalam kredensial pendaftar. **Aturan untuk S3 dan #1407:** byte tanda tangan tidak pernah menjadi pengenal atau kunci replay; digest challenge-lah yang demikian.
- ****Denial of service** — verifikasi mahal, penyelidikan algoritma kunci pada permintaan pertama, atau pengecualian dilaporkan sebagai salah pengguna:** Input dibatasi (kedalaman CBOR 4, sekitar 16 KiB, tanpa panjang tak-terhingga). **Selesai (#1608):** `warmPasskeyCapabilities()` menjalankan probe algoritma (pembangkitan kunci sinkron 40 sampai 70 ms) sekali per proses dari composition root web `src/middleware.ts`, saat `AUTH_PASSKEY_ENABLED=true`, tidak pernah malas di dalam upacara (dan mencatat satu error bila runtime tidak dapat memverifikasi ES256); pengecualian yang bukan akibat input klien adalah kelas alasan tersendiri `internal`, dicatat sekali sebagai `webauthn.verifier.internal_error` (tersanitasi, tanpa kredensial, challenge, atau origin) dan dihitung bersama setiap hasil lain di `webauthn_verification_total{operation,outcome}`. **S3:** pertahankan batas laju `AUTH_PASSKEY_*` per principal dan per sumber, jawab setiap kegagalan verifikasi seragam dengan kerja setara, dan beri alarm pada setiap `internal` bukan-nol (cacat di kode atau data kita, tidak pernah input bermusuhan); lonjakan `malformed` adalah input.
- ****Elevation of privilege** — reset administratif ber-scope tenant yang diam-diam me-revoke kredensial untuk setiap tenant milik orang itu:** Hari ini reset me-revoke untuk semua dan `disabled_by_tenant_id` mencatat siapa yang memerintahkan (fail closed). Izin reset ber-scope platform (A3). Overlay per tenant adalah keputusan terbuka S5 dan tidak diklaim di sini.

#### Matriks izin (ADR-0168 bagian 6 sampai 8, A3, A11)

_Kolom:_ Aktor — Boleh melakukan — Gerbang yang harus berlaku

- **Pengunjung anonim**
  - Boleh melakukan: Memulai ceremony `authenticate` hanya dengan MFA challenge dari verifikasi password yang diselesaikannya; tak ada challenge tanpa username.
  - Gerbang yang harus berlaku: Tenant eksplisit dan bucket laju per sumber; tidak ada `allowCredentials` sebelum autentikasi; galat seragam (**S3**). Skema membuat challenge tanpa identitas terikat tidak dapat direpresentasikan.
- **Principal terautentikasi (diri sendiri)**
  - Boleh melakukan: Melihat, mengganti nama dan me-revoke passkey **miliknya sendiri**; mendaftarkan satu lagi.
  - Gerbang yang harus berlaku: Principal dan identitas berasal dari sesi, tidak pernah dari body. Registrasi dan revoke berisiko tinggi: `Idempotency-Key`, audit dengan redaksi, step-up `aal2` begitu faktor ada, dan langit-langit database 10 kredensial aktif. Daftar tidak pernah memuat materi kunci. Kode izin di-seed oleh migrasi S3.
- **Administrator tenant**
  - Boleh melakukan: Menetapkan kebijakan tenant seperti `passkey_required` (S5); melihat bahwa seseorang punya faktor.
  - Gerbang yang harus berlaku: `authorizeInTransaction`, default deny. Tak ada endpoint yang membiarkan role tenant membaca, mengganti nama atau me-revoke kredensial orang lain, dan tak ada role tenant yang boleh memegang izin reset di bawah.
- **Operator platform**
  - Boleh melakukan: Mereset passkey sebuah principal (`identity_access.passkey_admin.reset`).
  - Gerbang yang harus berlaku: Izin ber-scope platform (ADR-0053, A3), `requireStepUp`, alasan wajib, maker/checker wajib, audit `critical` dengan `crossTenantReach`, cool-down yang sama untuk pendaftaran berikutnya. Tidak di-seed ke role tenant.
- **Role runtime `awcms_app`**
  - Boleh melakukan: Membaca kredensial; INSERT dan UPDATE pada **kolom bernama** `awcms_principal_passkeys`; menerbitkan dan mengonsumsi challenge; membaca handle.
  - Gerbang yang harus berlaku: Tanpa DELETE pada kedua tabel. Tanpa UPDATE pada pemilik, credential id, kunci, algoritma, `backup_eligible`, `rp_id` atau AAGUID. Setiap aturan nilai adalah trigger, karena grant kolom tak bisa berkata "hanya naik".
- **Role worker `awcms_worker`**
  - Boleh melakukan: Memurge challenge kedaluwarsa.
  - Gerbang yang harus berlaku: DELETE hanya melewati floor satu hari, `SELECT (id, tenant_id, expires_at)` khusus kolom, tak ada apa pun pada tabel kredensial atau principal.
- **`awcms_setup`, `awcms_principal_ensure`**
  - Boleh melakukan: Tidak ada apa pun pada kredensial maupun user handle WebAuthn.
  - Gerbang yang harus berlaku: Tanpa privilege pada `awcms_principal_passkeys`; grant principal mereka tidak menyebut kolom handle maupun SELECT atasnya. Hal yang sama berlaku bagi SETIAP role selain runtime, pemilik tabel, dan superuser, termasuk role yang ditambahkan kemudian: `security:readiness` memindai `pg_roles` dengan `has_column_privilege`.

**Kewajiban yang diserahkan kontrol database kepada S3 dan S4** (audit PR #1707):

- `23514` dari owner guard pada INSERT sesi atau handoff berarti "passkey sudah di-revoke atau dikarantina": jawab sebagai "step-up lagi", jangan sebagai galat server. Ini mencakup konsumsi handoff yang passkey-nya di-revoke setelah kode diterbitkan.
- Batas 10 menghitung setiap kredensial yang tidak revoked, jadi yang diduga clone tetap memegang slot sampai orangnya me-revoke; sediakan revoke itu.
- Urutan lock adalah baris principal dulu, baru baris kredensial: trigger batas mengunci principal, owner guard mengunci kredensial `FOR SHARE`. Jalur yang mengunci kredensial lalu principal-nya dapat deadlock dengan registrasi.
- Me-restore atau mengimpor principal dengan trigger menyala (`pg_restore --data-only` tanpa `--disable-triggers`, `INSERT ... SELECT` ke instance lain) membangkitkan ulang setiap user handle WebAuthn dan mematikan semua passkey terdaftar; lihat [`restore-drill.md`](restore-drill.md).

**Kewajiban kontrak verifier untuk S3 (#1608 butir 4, 6, 7; kodenya `src/modules/identity-access/domain/webauthn-verifier.ts` dan `webauthn-cose.ts`):**

- **Server menentukan setiap input yang bukan jawaban klien.** S3 harus membaca `allowCredentialIds` dan seluruh kredensial tersimpan (`credentialId`, `publicKeyCose`, `alg`, `signCount`, `backupEligible`, `rpId`) dari basis data, di dalam transaksi ber-tenant, dan tidak boleh mengambilnya dari permintaan, cookie, atau header. Satu-satunya nilai dari klien adalah JSON `PublicKeyCredential` itu sendiri. Kredensial dicari dengan `rawId` respons **dan** principal pemiliknya, sehingga kredensial principal lain hanyalah "tidak ditemukan" dan tidak pernah diberikan ke `verifyAssertion`. Algoritma selalu dari baris tersimpan, tidak pernah dari respons (A6.7), dan `allowCredentialIds` adalah daftar yang dibawa options untuk upacara ini, dibaca kembali dari catatan challenge di server, tidak pernah dibangun ulang dari permintaan. Verifier tidak dapat menegakkan ini: ia memercayai argumen `expected` dan `stored` yang diberikan.
- **`attestation: none` berarti persis ini.** Saat registrasi `fmt` diabaikan dan `attStmt` tidak pernah diverifikasi, sehingga flag authenticator (UP, UV, BE, BS) **tidak tercakup tanda tangan apa pun**: `backup_eligible` adalah pernyataan diri authenticator dan AAGUID adalah telemetri yang tidak pernah masuk kebijakan. Tidak ada kepercayaan attestation dan tidak ada daftar izin authenticator. S3 harus menyatakannya di teks pendaftaran (orang itu mendaftarkan kunci yang tidak dapat diatestasi layanan) dan menuliskannya di event audit registrasi (`attestation: none`, `fmt` sebagaimana dilaporkan, AAGUID sebagai nilai buram), agar tinjauan kemudian tidak mengira AAGUID adalah bukti jenis perangkat. Kebijakan yang butuh kelas authenticator teratestasi adalah ADR tersendiri, bukan sakelar.
- **Perilaku kofaktor Ed25519.** Pemeriksaan tanda tangan adalah milik runtime (BoringSSL milik Bun, verifikasi gaya RFC 8032; repositori ini tidak punya aritmetika kurva sendiri, G1, dan tidak ada tes yang membangun kunci orde-campuran, jadi persamaan persisnya adalah perilaku terdokumentasi runtime, bukan sesuatu yang dibuktikan di sini). Verifier menolak kunci orde-kecil murni (identitas dan titik orde 2, 4, 8, dicocokkan tanpa bit tanda) dan pengkodean non-kanonik `y >= p` yang kalau tidak akan diterima runtime. Kunci **orde-campuran** (titik orde-prima ditambah titik orde-kecil) diterima. Akibatnya: untuk kunci itu lebih dari satu byte string tanda tangan dapat terverifikasi untuk pesan yang sama, tetapi hanya pemegang skalar privat yang dapat membuat salah satunya, dan kunci terikat pada kredensial pendaftarnya sendiri, jadi tidak ada principal lain yang beruntung. Aturan untuk S3, #1407, dan audit: byte tanda tangan tidak pernah dipakai sebagai pengenal, kunci dedup, atau kunci replay (kunci replay adalah digest challenge); jangan anggap "dua tanda tangan berbeda terverifikasi" sebagai bukti dua upacara; jangan menambah cek kofaktor dengan matematika kurva sendiri (G1 melarang aritmetika kurva buatan sendiri; jawabannya adalah mengeluarkan `-8` dari algoritma yang diiklankan lewat kebijakan `algorithms` pada `RegistrationExpectation`, bukan menambal cek).
- **`internal` berarti cacat kita, bukan klien.** Segala yang salah pada ekspektasi yang dibangun pemanggil (digest bukan 32 byte, origin kosong atau bukan string, `userHandle` yang diharapkan di luar 1 sampai 64 byte, RP ID yang bukan host huruf kecil persis) atau pada kredensial TERSIMPAN di jalur assertion (kunci yang tidak ter-parse, algoritma yang tidak cocok dengan kunci atau yang tidak dapat diverifikasi runtime) dilaporkan sebagai `internal`, karena itu data sisi server. `parseCoseKey` hanya mengubah penolakan runtime atas materi kunci (`ERR_CRYPTO_INVALID_JWK`, `ERR_OSSL_*`, diukur di Bun 1.4.3) menjadi penolakan kunci; pengecualian runtime lain merambat dan juga `internal`. Registrasi (input klien) mempertahankan `algorithm` dan `malformed`.
- **Log `internal` perlu sampling setelah S3 terpasang.** Verifier mencatat setiap hasil `internal` (`webauthn.verifier.internal_error`, dengan error tersanitasi dan rantai penyebabnya). Selama belum ada yang memanggilnya itu gratis. Begitu sebuah endpoint memanggilnya, cacat sisi server yang menetap (kunci tersimpan rusak, ekspektasi salah konfigurasi) akan menulis satu baris error per percobaan; volume log-nya adalah volume cacat itu, bukan buatan penyerang, tetapi tetap perlu dibatasi. S3 harus memasang sampling atau pembatas laju per proses pada baris log itu (counter tetap persis) sebelum endpoint dirilis.
- **Login discoverable (tanpa nama pengguna) di luar kontrak.** Verifier hanya mendukung alur non-discoverable: principal diketahui lebih dulu, `allowCredentialIds` adalah daftar tak-kosong yang dibawa options, dan daftar kosong tidak pernah lolos (`credential` atau `internal`). Mode discoverable di masa depan tidak punya daftar untuk berpegang, sehingga HARUS mewajibkan `userHandle` dan menentukan principal darinya; itu ADR, bukan pelonggaran kontrak ini.
- **RP ID adalah host `APP_URL` persis (ADR-0168 Q2).** `resolvePasskeyRpConfig(env)` (`domain/passkey-rp-config.ts`) adalah satu-satunya fungsi yang dipakai `config:validate` dan S3; tidak ada variabel override RP ID. Origin tambahan (`AUTH_PASSKEY_EXTRA_ORIGINS`) harus host itu atau subdomain batas-titiknya, bentuk origin kanonik persis, https kecuali localhost di luar produksi. Uji public-suffix-nya hanya daftar bawaan pendek sebagai pertahanan berlapis, bukan Public Suffix List penuh; aturan host persis adalah pertahanan sebenarnya.
- **Bit flag cadangan diabaikan, dengan sengaja.** WebAuthn L3 bagian 6.1 mewajibkan authenticator mengatur RFU1 (bit 1) dan RFU2 (bit 5) ke nol dan tidak mendefinisikan langkah Relying Party yang menolaknya (bagian 7.1 dan 7.2); menolaknya akan merusak authenticator masa depan yang memberi arti pada bit itu, dan pada `attestation: none` bit itu toh tidak tertanda tangan. `tests/webauthn-s3-prerequisites.test.ts` mengunci ini.
- **Aturan `userHandle`.** `userHandle` yang absen, `null`, atau string kosong berarti "tanpa user handle" dan diterima (authenticator atau pustaka klien dapat menserialisasi "tidak ada" sebagai `""`); nilai tak-kosong harus base64url ketat dan sama dengan `webauthn_user_handle` principal. S3 tidak perlu memetakan string kosong lebih dulu.

## Pola arsitektur generik yang diwarisi dari base (ringkas)

Pola berikut dari awcms-mini bersifat generik dan reusable langsung untuk awcms; detail penuh (nama fungsi/file, nomor issue) tidak direproduksi di sini karena spesifik-implementasi awcms-mini yang belum tentu identik strukturnya di awcms — akan didokumentasikan ulang dengan bukti konkret saat modul terkait dibangun:

- **Pemisahan role DB** (app/worker/setup/migration), masing-masing least-privilege sesuai jalur kode yang benar-benar dipakainya, termasuk tabel global (non-RLS) yang harus dipersempit eksplisit dari default `ALTER DEFAULT PRIVILEGES` yang terlalu luas.
- **Kolom kredensial tidak terbaca oleh role worker** (Issue #1078, `sql/304`). `awcms_worker` tidak memegang `SELECT` pada kolom kredensial mana pun (hash password, hash token/kode/PIN/challenge, rahasia MFA, client secret): `awcms_identities` kini di-grant per kolom ke enam kolom yang dibaca job (`id, tenant_id, profile_id, status, login_identifier, created_at`), dan tabel-tabel pembawa token dipersempit ke kolom yang dibaca purge retensi. Alasannya, RLS memercayai `app.current_tenant_id`, sehingga siapa pun yang bisa menjalankan SQL sebagai worker (skrip job yang diretas, SQL injection pada query worker) bisa membaca kredensial setiap tenant. Pemeriksaan `security:readiness` "Worker roles cannot read credential columns" (`critical`) menanyakan `has_column_privilege` untuk setiap kolom dalam daftar pusat `CREDENTIAL_COLUMNS`, dan juga gagal bila ada kolom bernama mirip kredensial yang belum diklasifikasi. Dua pengecualian terdokumentasi (`awcms_push_subscriptions.auth_secret`, `awcms_omes_repository_progress_config.secret_ref`) adalah materi kunci atau rujukan yang tanpanya job tak bisa bekerja. Pemindaian nama sengaja luas (`_hash`, ciphertext, encrypted, verifier, OTP, seed, salt, nonce), sehingga setiap kolom baru berbentuk itu wajib diklasifikasi, dan satu pemeriksaan `critical` kedua mewajibkan setiap role pemilik fungsi `SECURITY DEFINER` berstatus NOLOGIN dan tanpa anggota. Role setup satu-kali juga tercakup (Issue #1082, `sql/310`): `awcms_setup` kehilangan `SELECT` tingkat-tabel pada `awcms_identities` dan kini hanya memegang `SELECT (id, principal_id)` / `UPDATE (principal_id)` di sana, dan tanpa privilege langsung pada `awcms_principals` (find-or-create principal adalah SECURITY DEFINER `awcms_ensure_principal_id`); tautan identitas bersifat satu-arah (trigger plus policy restriktif), yaitu persis yang dibaca dan ditulis `POST /api/v1/setup/initialize`. Pemeriksaan (kini bernama "Worker and setup roles cannot read credential columns") mencakup `awcms_setup` dengan daftar pengecualian kosong secara eksplisit, sehingga pengecualian worker tidak berlaku baginya, dan `SETUP_COLUMN_GRANTS` mengunci grant kolomnya dua arah. `tests/integration/setup-role-credential-columns.integration.test.ts` menjalankan bootstrap sungguhan sebagai `awcms_setup`. Enkripsi `awcms_push_subscriptions.auth_secret` saat disimpan (Issue #1089, `sql/314`) berada di fase pertamanya yang aman-backfill: kolom ciphertext di bawah `PUSH_AUTH_SECRET_ENCRYPTION_KEYS` (AAD tenant + hash endpoint), pendaftaran gagal-tertutup tanpa cincin, dispatcher mendekripsi dan membaca plaintext lama hanya untuk baris tanpa ciphertext, `bun run push:auth-secret:backfill` mengonversi sisanya, `security:readiness` melaporkan berapa baris plaintext yang tersisa, dan `UPDATE` worker pada tabel dipersempit serta dipin. Kolom plaintext beserta pengecualian worker-nya dihapus pada migrasi berikutnya setelah setiap deployment melaporkan nol; lihat `docs/awcms/push-notifications.md`.
- **Tidak ada role terbatas yang dapat CREATE di schema maupun database, dan setiap policy isolasi tenant mempertahankan bentuk kanoniknya** (Issue #1279, audit #1274). Setiap fungsi SECURITY DEFINER dan guard trigger mengunci `search_path = public, pg_temp`, sehingga role yang memegang `CREATE` pada schema `public` dapat menanam objek yang kemudian di-resolve oleh badan fungsi itu; dan fungsi definer yang membaca tabel tenant atas nama role khusus hanya terkurung per tenant oleh policy isolasi tabel tersebut. Keduanya senyap di gerbang: `GRANT CREATE ON SCHEMA public TO awcms_social_dispatch` dan `ALTER POLICY awcms_blog_posts_tenant_isolation ... USING (true)` masing-masing membiarkan seluruh `security:readiness` tetap hijau. Kini dua cek `critical` menutupnya. "No restricted role can CREATE in the schema or the database" membaca ACL schema dan database (termasuk `PUBLIC`) serta hak efektif setiap role non-superuser yang bisa LOGIN, setiap role `awcms_*`, setiap pemilik definer terdokumentasi, setiap pemilik fungsi SECURITY DEFINER, dan role penyambung, sehingga grant lewat keanggotaan tertangkap; allow-list-nya eksplisit (pemilik schema/database, dan role yang disebut di `SECURITY_READINESS_MIGRATOR_ROLES`), dan pemilik hanya dikecualikan selama ia sendiri bukan role terbatas: `ALTER SCHEMA public OWNER TO awcms_worker` atau `ALTER DATABASE ... OWNER TO awcms_app` (yang juga menjadikannya anggota `pg_database_owner`, pemilik `public` sejak PG15) dilaporkan. TEMP tidak dilaporkan sebagai hak karena PostgreSQL memberikannya ke `PUBLIC` secara bawaan dan `pg_temp` berada paling akhir di setiap `search_path` yang dikunci; premis itu justru ditegakkan: setiap fungsi SECURITY DEFINER wajib persis `search_path=public, pg_temp`. Kedua cek memakai schema literal `public`, bukan `current_schema()`, dan pin policy gagal bila menemukan nol tabel FORCE-RLS. Pada probe, role terdaftar yang superuser atau BYPASSRLS adalah temuan (tidak pernah dilewati diam-diam), tiap pembacaan berjalan dalam savepoint sendiri, dan evidence menyebut role yang benar-benar diprobe; peringatan agregat "Behavioural probes of the dedicated DB roles ran" kini juga mendaftar probe ini bila koneksi bukan superuser. View dicakup cek terpisah, lihat di bawah (Issue #1347). "Every FORCE-RLS table keeps its canonical tenant isolation policy" bersifat generik, bukan satu pin per tabel: setiap tabel FORCE-RLS wajib punya policy permissive `*_tenant_isolation` FOR ALL TO PUBLIC yang USING-nya (dan WITH CHECK bila ada) salah satu dari tiga ejaan fail-closed yang sudah ditinjau (`pg_get_expr`, spasi dilipat, cocok persis), dan setiap policy permissive LAIN wajib salah satu pengecualian ber-role yang sudah ditinjau (`REVIEWED_PERMISSIVE_POLICIES` di `scripts/lib/schema-create-and-tenant-policy-readiness.ts`), dikunci persis; pengecualian usang juga dilaporkan. Probe perilaku yang di-rollback menambahkan satu baris per tenant di `awcms_blog_posts` dan `awcms_news_media_objects` dan membuktikan `awcms_app` serta pemilik `awcms_social_source_check` hanya melihat baris tenantnya sendiri (berjalan pada koneksi superuser; selain itu pin persis yang menjaga dan evidence menyebutnya). Policy permissive ber-role baru karena itu butuh entri di daftar itu dalam perubahan yang sama. `tests/security-readiness-schema-create-and-tenant-policy.test.ts` memutasi database terigrasi (kedua cek merah, role LOGIN least-privilege sungguhan tetap hijau).
- **Role khusus job yang membalas** (Issue #2333, `sql/1005`). `awcms_channel_reply` hanya melihat token akses Page Facebook atau akun profesional Instagram yang terhubung, dengan kapabilitas `reply` granted dan grant yang masih hidup. NOLOGIN, `SELECT` per kolom saja, tanpa tulis, tanpa fungsi, empat kebijakan RESTRICTIVE yang disematkan dan diuji `security:readiness`. Risiko sisa setelah diaktifkan: job yang disusupi dan mengeset tenant bisa membaca token itu untuk semua tenant.
- **Role web dan rahasia kanal** (Issue #2352, `sql/1085`, `sql/1086`). Proses web membaca rahasia tanda tangan webhook lewat satu fungsi dan tidak membaca rahasia kanal lain; rotasi kunci berjalan sebagai role sendiri, yang hanya boleh memindahkan baris ke kunci lain. Kedua role, fungsi itu, dan penjaga tujuan sebuah rahasia disematkan dan diuji `security:readiness`. Sejak `sql/1340`, `awcms_app` tidak membaca ciphertext apa pun dari tabel. Risiko sisa: ia tetap membaca rahasia tanda tangan webhook tenant yang ia set, dan bisa menimpa atau menghapus kredensial.
- **Login khusus job sender-verify** (Isu #1479, ADR-0162 O1/K19.1, `sql/460`/`sql/461`). `email:senders:verify` berjalan sebagai `awcms_email_senders_verify`, terdaftar bersama job ber-role khusus lain (`awcms_social_dispatch`, `awcms_telegram_engagement_dispatch`): NOLOGIN sampai operator memberi LOGIN, grant hanya per kolom, policy RESTRICTIVE pada pandangan secret (hanya `api_token` akun ESP Mailketing yang hidup) dan pada tulisannya (per baris dan per nilai, termasuk `checked_at`/`updated_at` = `now()`), guard trigger pada transisi akun, tanpa fallback ke `DATABASE_URL`/`WORKER_DATABASE_URL`, serta pin `security:readiness` (ekspresi persis, bukan SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB/REPLICATION, tanpa keanggotaan role) ditambah probe ber-rollback sebagai role itu. Risiko residual: job yang terkompromi dapat membaca token ESP Mailketing semua tenant dan memindahkan akun serta sender Mailketing yang hidup antara pending, connected, dan degraded, termasuk `pending -> connected` (database tidak dapat melihat vonis penyedia), yang dapat memicu klaim external-id global ADR-0170.
- **Tidak ada view atau materialized view yang mem-bypass RLS pada tabel FORCE-RLS** (Issue #1347, tindak lanjut #1279). View berjalan sebagai pemiliknya kecuali `security_invoker`, dan `FORCE ROW LEVEL SECURITY` tidak mengikat pemilik superuser atau BYPASSRLS, sehingga view semacam itu atas tabel FORCE-RLS terbaca tanpa RLS oleh siapa pun yang memegang SELECT; materialized view tidak punya RLS maupun `security_invoker` sama sekali. Semua cek sebelumnya membaca `relkind IN ('r', 'p')`, sehingga view tak terlihat, termasuk oleh matriks grant runtime. Satu cek `critical`, "No view or materialized view bypasses RLS on a FORCE-RLS table" (`scripts/lib/view-rls-bypass-readiness.ts`), membaca setiap relkind v/m di setiap schema non-sistem, mengikuti `pg_depend` secara transitif lewat view bersarang, dan menggagalkan SETIAP view relkind-v yang menjangkau tabel FORCE-RLS tanpa `security_invoker = true`, siapa pun pemiliknya (di-grant atau tidak: view definer milik role non-bypass seperti `awcms_principal_reach` membaca lewat policy permissive `USING (true)` role itu yang sudah ditinjau, mis. pada `awcms_identities`), materialized view (yang tak bisa `security_invoker`) milik superuser atau BYPASSRLS, serta materialized view atas tabel FORCE-RLS yang dapat di-SELECT role terbatas mana pun (termasuk pemiliknya). Grant pada view masuk ke matriks fail-closed `REVIEWED_VIEW_GRANTS` (setiap view berkunci `format('%I.%I', nspname, relname)`, selalu berkualifikasi schema, sehingga `public."rep.v"` dan `rep.v` tak pernah bertabrakan; kosong hari ini, repo ini tidak mendefinisikan view): setiap hak yang dipegang role non-superuser dan non-BYPASSRLS (apa pun namanya, selain pemilik view) atau `PUBLIC` atas view, langsung, lewat keanggotaan role (juga NOINHERIT), atau lewat grant tingkat kolom, dan tidak dideklarasikan persis adalah temuan, entri usang juga. `ALTER DEFAULT PRIVILEGES` (sql/021) memberi `awcms_app` DML pada setiap relasi baru, jadi view baru butuh `REVOKE` atau entri yang sudah ditinjau dalam perubahan yang sama. Batas yang diketahui: view yang menjangkau tabel FORCE-RLS hanya lewat badan fungsi tidak terlihat di `pg_depend`. `tests/security-readiness-view-rls-bypass.test.ts` memutasi database terigrasi (view milik superuser atas `awcms_blog_posts` yang di-grant ke `awcms_app` menjadi merah; schema bersih tetap hijau).
- **Hardening auth online** (rate limit + lockout, MFA/TOTP, SSO/OIDC dengan break-glass wajib, circuit breaker per-provider yang tidak menyamakan 4xx valid dengan kegagalan transport) — berlaku sama untuk awcms bila/ketika fitur online-auth serupa dibangun.
- **Pertahanan request smuggling/Content-Length** pada endpoint upload/objek besar.
- **Observability**: audit trail terstruktur, correlation ID, retensi + purge terjadwal, titik pemasangan sink log/audit eksternal (no-op default) untuk aplikasi turunan.
- **Integritas arsip/replay event domain**: checksum pada artifact arsip, UPSERT idempotent pada job rollup/agregasi, pencegahan SQL injection lewat nama tabel/kolom dinamis (allowlist registry-validated, bukan dari input request).

Setiap pola di atas akan diadaptasi dan diverifikasi ulang secara konkret (fungsi/file/test nyata) begitu modul yang membutuhkannya benar-benar dibangun di awcms.

## Standar tambahan dipicu dynamic ABAC policy evaluator (Issue #179, epic #177)

Menghubungkan kebijakan `awcms_abac_policies` tersimpan ke chokepoint `authorizeInTransaction` (default-deny, [ADR-0033](../adr/0033-abac-dynamic-policy-evaluator.md)) memperluas permukaan otorisasi dari "kode + permission peran" menjadi "kode + permission peran + **data kebijakan yang bisa di-author admin**". Ancaman baru yang diakui dan kontrolnya:

_Kolom:_ Ancaman (STRIDE) — Kontrol

- ****Elevation of Privilege** — kebijakan `allow` dipakai untuk memberi permission yang tak dimiliki:** Model precedence (ADR-0033): permission RBAC **tetap wajib**; kebijakan `allow` hanya **mempersempit** (constraint) permission yang sudah dimiliki, tak pernah menciptakan. Diuji `evaluateAccess`: allow-policy + granted-set kosong → `default_deny`.
- ****Tampering** — injeksi kode/SQL lewat kondisi kebijakan:** Evaluator adalah **interpreter murni** atas AST terbatas — tanpa `eval`/`new Function`/dynamic import/SQL bertemplat. Attribute dari allow-list tertutup (own-property, anti prototype-chain); operator dari set tetap. Tidak ada string kebijakan yang pernah dieksekusi/di-interpolasi ke SQL.
- ****Tampering** — atribut subject dipalsukan lewat body request:** `subject.*` di-resolve **hanya** dari `TenantContext` terautentikasi, tak pernah dari body. `resource.*` wajib diisi endpoint dari resource terverifikasi (kepemilikan dicek terhadap baris nyata). `env.*` server-derived; `env.ipTrusted` default `false` (fail-closed).
- ****Information Disclosure** — kebijakan/keputusan lintas tenant:** Evaluator tak pernah baca lintas tenant: load kebijakan selalu di `withTenant` (RLS + peran `awcms_app` non-superuser, FORCE RLS), cache **tenant-keyed**. Diuji integrasi cross-tenant.
- ****Information Disclosure** — subjek asing di-enumerasi via simulasi:** Simulasi subjek hipotetis = kapabilitas `analyze`; mensimulasikan tenant user **berbeda yang ada** me-resolve grant nyata → **juga** butuh `identity_access.access_control.read` (AWCMS tak punya modul `user_management`), jika tidak → `403`. Id subjek yang di-probe direkam audit. Diuji integrasi.
- ****Information Disclosure** — PII bocor ke decision log / preview:** Decision log hanya mencatat kode kebijakan + versi + reason statis; nilai atribut resource/subject tak pernah ditulis. Simulasi hanya mengembalikan boolean struktural per-kebijakan. Diuji integrasi ("decision log tanpa PII").
- ****Denial of Service** — kondisi patologis (nesting dalam / node banyak):** Parser membatasi kedalaman AST (`MAX_DEPTH=32`) dan jumlah node (`MAX_NODES=512`); di luar batas → invalid. Body request dibatasi ukurannya.
- ****Bypass** — kebijakan invalid/error diam-diam mengizinkan:** Fail-closed dua lapis: (1) authoring — hanya DSL valid yang tersimpan/aktif; (2) evaluasi — kebijakan aktif invalid, versi DSL terlalu baru, atau error evaluasi apa pun → DENY. **Mutation test** membuktikan: membalik default "unknown → deny" menjadi "allow" membuat test merah (+17 test prototype-key).
- ****Bypass** — mengubah kebijakan lewat CRUD flat #171 tanpa efek:** Permukaan flat `/api/v1/abac/policies` (#171) menulis tabel yang sama, tetap memanggil `invalidatePolicyCache` setelah commit (kini no-op defensif) — bukan jalan mem-bypass evaluator.
- ****Denial of Service** — `deny` flat #171 mem-brick seluruh tenant (lockout tanpa pemulihan):** **Dimitigasi (struktural).** Permukaan flat tak bisa men-scope/mengkondisikan kebijakan, sehingga sebuah `deny` flat dulu = wildcard + selalu-benar = men-deny SETIAP request (termasuk `access_control.configure` operator sendiri → tanpa pemulihan in-band). Diskriminator `is_dsl_managed` (`sql/031`, default `false`) membuat baris flat **tidak pernah dikonsumsi** evaluator (`policy-cache.ts` memfilter `is_dsl_managed`); **hanya** permukaan DSL menyetel `true`. Migrasi deploy-safe (baris flat inert tak diaktifkan). Part B (validator DSL) menolak `deny` unscoped+unconditional. Residual: `deny` di-scope/berkondisi = kapabilitas admin disengaja (self-inflicted DoS), pemulihan via admin lain. Diuji: regression integrasi "flat deny INERT" + unit Part B (ADR-0033 §3).

### Batasan yang dicatat, bukan diabaikan (ABAC evaluator)

- **Invalidasi cache per-proses.** Deterministik dalam satu instance; deployment multi-instance butuh sinyal lintas-instance (LISTEN/NOTIFY atau TTL pendek) — dicatat, bukan diasumsikan hilang.
- **`env.ipTrusted` default `false`.** Sampai deployment memasang resolver jaringan tepercaya, kebijakan yang bergantung padanya berperilaku fail-closed.
- **`resource.*` benar hanya jika endpoint mengisinya dari resource nyata.** Endpoint yang meng-echo input klien tanpa verifikasi melemahkan cek kepemilikan — konvensi ini ditegakkan lewat review + header DSL, bukan mekanisme runtime di base.
- **Business-scope hierarchy (#180) & SoD (#181)** tetap child issue terpisah; evaluator ini tak melemahkan guard SoD/business-scope yang ada.

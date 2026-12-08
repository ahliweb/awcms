🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](mfa-totp-step-up.md)

<!-- i18n-source-hash: sha256:223ea250df6946f6f2b23eb8d6c248d23aebc8c74191cc351c24c08b25ee499b -->

# MFA TOTP, recovery codes, dan step-up authentication

Referensi implementasi Issue #184 (epic #177). Modul: `identity-access`. ADR: [ADR-0027](../adr/0027-mfa-totp-session-assurance-step-up.md) dan [ADR-0087](../adr/0087-mfa-moves-to-the-principal.md). Skema: `sql/024_awcms_mfa_totp_schema.sql` + `sql/114_awcms_principal_mfa.sql`.

> **Sejak `sql/114` (ADR-0087) faktornya milik MANUSIA, bukan identitas per-tenant.**
> `awcms_principal_mfa_factors` dan `awcms_principal_mfa_recovery_codes` ber-kunci
> `principal_id`, GLOBAL dan tanpa RLS — satu enrolment mengautentikasi setiap tenant
> yang orang itu ikuti. Enkripsi `sql/024` **tidak berubah**. Yang tetap tenant-scoped
> di bawah FORCE RLS: `awcms_mfa_challenges` (satu percobaan login di satu tenant) dan
> `awcms_tenant_mfa_policies` (keputusan produk sebuah tenant). **Faktornya milik
> manusia; kewajibannya milik tenant.** Tabel `awcms_identity_mfa_*` lama dipertahankan
> sebagai sejarah, hak `awcms_app` diturunkan ke `SELECT`. Seluruh alur di bawah tidak
> berubah bentuknya — permukaan HTTP tetap `(tenant, identity)`; hanya penyimpanannya
> yang global.

## 1. Ringkasan alur (auth flow)

### 1.1 Enrollment

```
POST /api/v1/auth/mfa/totp/enroll/start   { currentPassword }   (sesi valid + autentikasi ulang, atau grant pendaftaran; AUTH_MFA_ENABLED=true)
  -> SESI harus autentikasi ulang (#1004): kata sandi SAAT INI (kredensial principal, jika tidak hash identitas - aturan login), atau sesi SSO yang dibuat <= 5 menit lalu bila orangnya tak bekerja di tenant lain
  -> faktor pending terikat pada sesi/grant ini dan hidup 10 menit
  -> generate secret 20 byte (CSPRNG), simpan factor `pending` (secret terenkripsi)
  -> balas { secret (base32), otpauthUri }   # ditampilkan SEKALI
POST /api/v1/auth/mfa/totp/enroll/verify  { code }
  -> verifyTotpCode; bila valid -> factor `active`, last_used_step = matchedStep
  -> generate 10 recovery code, simpan hash-only
  -> balas { activated, recoveryCodes }       # ditampilkan SEKALI
```

Memulai ulang `enroll/start` sebelum verify membuang secret pending sebelumnya — hanya QR terakhir yang valid dikonfirmasi. `enroll/start` menolak bila sudah ada factor `active` (`409 MFA_ALREADY_ACTIVE`).

### 1.2 Login dua tahap

```
POST /api/v1/auth/login  { loginIdentifier, password }
  -> password valid + factor aktif:
       reset failed_login_count, buat challenge (TTL AUTH_MFA_CHALLENGE_TTL_SEC),
       audit mfa_challenge_issued, balas 401 MFA_REQUIRED + { mfaChallengeToken, expiresAt }
  -> password valid + tanpa factor + policy REQUIRED (lihat 1.5):
       balas 401 MFA_ENROLLMENT_REQUIRED + { mfaEnrollmentToken, expiresAt } — TANPA sesi
  -> password valid + tanpa factor + policy optional: sesi aal1 seperti biasa
POST /api/v1/auth/mfa/totp/verify  { mfaChallengeToken, code | recoveryCode }   # PUBLIK
  -> verifyMfaChallenge (replay-safe), buat sesi aal2, audit mfa_challenge_verified
  -> balas { token, expiresAt, assuranceLevel: "aal2" } + cookie
```

Cabang MFA di `login.ts` hanya tercapai **setelah** password valid → tidak ada oracle enumerasi baru (identifier tak dikenal / locked / password salah sudah kolaps ke satu respons sebelum titik ini). Endpoint verify diautentikasi oleh kepemilikan `mfaChallengeToken` (belum ada sesi), sama seperti reset password. Semua jalur deny challenge kolaps ke `MFA_CHALLENGE_INVALID` (respons & waktu identik untuk challenge tak dikenal / kedaluwarsa / sudah dipakai / kode salah / factor terkunci / factor nonaktif).

### 1.3 Step-up (aksi high-risk)

```
POST /api/v1/auth/mfa/step-up  { code | recoveryCode }   (sesi valid)
  -> verifyStepUpFactor (replay-safe)
  -> sesi aal1: revoke lama + buat sesi aal2 baru (rotasi, anti-fixation), balas token baru
  -> sesi aal2: refresh stepped_up_at di tempat
```

Endpoint high-risk memanggil `requireStepUp(tx, tenantId, tokenHash, now)` **setelah** `authorizeInTransaction`. Gate mengembalikan `403 STEP_UP_REQUIRED` bila sesi bukan aal2 atau step-up sudah basi (> `AUTH_MFA_STEPUP_TTL_SEC`). Contoh pemakaian:

```ts
const auth = await authorizeInTransaction(tx, tenantId, tokenHash, now, GUARD);
if (!auth.allowed) return auth.denied;
const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);
if (!stepUp.ok) return stepUp.denied;
// ... aksi high-risk ...
```

Aksi high-risk milik modul MFA yang **sudah** dijaga `requireStepUp`: self-service `disable`, `recovery-codes/regenerate`, `admin/reset`, dan `PUT policy`. Untuk aplikasi ERP turunan, panggil `requireStepUp` pada aksi sensitif turunannya (posting, override, exception SoD) — pola integrasi #179/#181.

### 1.4 Self-service & admin

- `GET /api/v1/auth/mfa/status` — status enrollment identity sendiri.
- `POST /api/v1/auth/mfa/totp/disable` — matikan MFA sendiri (audit `warning`; **butuh step-up segar** — re-autentikasi faktor).
- `POST /api/v1/auth/mfa/recovery-codes/regenerate` — batalkan semua recovery code lama, terbitkan 10 baru sekali tampil (**butuh step-up segar**).
- `POST /api/v1/auth/mfa/admin/reset` `{ identityId, reason }` — reset MFA user lain; guard `identity_access.mfa_admin.reset`, **butuh step-up segar**, audit `critical`, self-reset dilarang. **Sejak ADR-0087 aksi ini MENJANGKAU KELUAR tenant yang bertindak**: faktornya milik manusia, jadi mereset di tenant A juga mencabut authenticator yang orang itu pakai di tenant B. Ini satu-satunya tempat di repo tempat tindakan admin tenant mengubah state yang disandari tenant lain, dan ia dicatat sebagai `crossTenantReach: true` pada baris audit `critical` plus `disabled_by_tenant_id` pada baris faktornya — **menyatakan bahwa ia menjangkau keluar, tanpa menyebut ke mana**. Daftar tenant sengaja tidak dibuat: ia akan menjadi oracle keanggotaan lintas-tenant bagi pemegang permission reset, dan FORCE RLS juga membuat baris audit di tenant seberang mustahil ditulis.
- `GET`/`PUT /api/v1/auth/mfa/policy` — baca/set enforcement level tenant (`PUT` guard `identity_access.mfa_admin.configure` + **step-up segar**).

### 1.5 Enforcement policy tenant (F1)

Policy tenant (`awcms_tenant_mfa_policies`, default `optional`) benar-benar ditegakkan di login:

- `optional` — MFA tersedia, tak pernah dipaksa.
- `required_for_all` — setiap user tenant wajib MFA.
- `required_for_privileged` — wajib bagi user yang memegang permission **non-read** apa pun (`isPrivilegedFromPermissionKeys`; klasifikasi luas = fail-closed).

Bila policy mewajibkan MFA untuk seorang user yang password-nya valid tetapi **belum punya factor**, login **tidak** menerbitkan sesi penuh. Sebagai gantinya ia mengembalikan `401 MFA_ENROLLMENT_REQUIRED` + `mfaEnrollmentToken` (baris `awcms_mfa_challenges` `purpose='enrollment'`). Token itu **hanya** mengotorisasi `enroll/start`/`enroll/verify` (dikirim via header `X-AWCMS-MFA-Enrollment-Token`, bukan sesi umum); begitu enrollment selesai, grant dikonsumsi dan sesi `aal2` diterbitkan. Fail-closed tetapi **self-recoverable** — tak ada lockout admin. Enforcement digerbangi `isMfaFeatureEnabled()`: bila enrollment dimatikan, policy inert (mustahil membuat MFA yang diwajibkan).

### 1.5b Masuk tenant lewat pemilihan atau perpindahan (ADR-0088)

Sejak `sql/115` ada dua jalan lain masuk ke sebuah tenant: menukar token seleksi
(`POST /api/v1/auth/session/tenant`, setelah login tanpa header tenant) dan
berpindah (`POST /api/v1/auth/session/switch`). **Keduanya menjalankan gerbang
policy di §1.5 secara utuh** lewat `evaluateTenantEntry` — `MFA_REQUIRED` +
challenge bila orangnya punya faktor, `MFA_ENROLLMENT_REQUIRED` + grant bila
tenant tujuan mewajibkan MFA dan ia belum punya.

Itu bukan kehati-hatian berlebih: tanpa gerbang tersebut, seseorang yang login
di tenant A yang longgar bisa berpindah ke tenant B yang mewajibkan MFA dan
mendarat sebagai sesi `aal1` — perpindahan tenant menjadi **bypass MFA**, dan
yang paling dirugikan justru tenant berpostur paling ketat. Sejak ADR-0087
faktornya milik manusia, jadi authenticator yang sama memenuhi tuntutan tenant B
tanpa enroll ulang.

**Assurance tidak ikut berpindah**: sesi hasil pemilihan/perpindahan selalu lahir
`aal1`, bahkan dari sesi `aal2`. Step-up adalah bukti segar untuk SATU tenant.

### 1.6 Lockout per-factor (F4)

Selain rate limit per-sumber dan cap `failed_attempts` per-challenge, tiap factor punya `failed_verify_count`/`locked_until` kumulatif (independen source IP dan rotasi challenge, meniru lockout password). Setelah `AUTH_MFA_MAX_VERIFY_ATTEMPTS` verify gagal, factor terkunci `AUTH_MFA_LOCKOUT_MINUTES` menit; verify sukses mereset. Pada login challenge, factor terkunci kolaps ke `MFA_CHALLENGE_INVALID`; pada step-up, mengembalikan `MFA_LOCKED` (429).

**Sejak ADR-0087 lockout itu GLOBAL**, karena penghitungnya menempel pada faktor dan faktornya pindah — konsekuensi yang sama yang ADR-0086 ambil untuk password: penyerang yang tahu password seseorang bisa mengunci authenticator orang itu di semua tenant sekaligus. Aturan ADR-0086 berlaku penuh, jadi trade-off itu diambil bersama **ketiga** tuas pemulihannya yang kini juga global: recovery code, `disable` mandiri + enroll ulang, dan reset administratif. Sebelumnya lockout faktor di tenant A tidak bisa dibatalkan admin tenant B; sesudahnya siapa pun dari ketiga jalur itu memulihkan orangnya sepenuhnya — pemulihannya lebih baik dari sebelumnya, bukan lebih buruk.

### 1.7 Izin yang mewajibkan faktor terdaftar (ADR-0141)

Step-up bersifat **bersyarat** (§1.3): orang tanpa faktor tidak dimintai faktor, karena `requireStepUp` tanpa syarat akan mengunci semua orang yang belum mendaftar. Akibatnya orang tanpa faktor melakukan aksi berisiko tinggi tanpa faktor kedua sama sekali. Modul menutupnya untuk izin yang penting dengan mendeklarasikannya di descriptor:

```ts
permissions: [
  {
    activityCode: "runs",
    action: "approve",
    description: "…",
    requiresMfaEnrolment: true
  }
];
```

`authorizeInTransaction` lalu menolak izin itu, **setelah** allow biasa dan hanya sebagai penolakan, dengan `403 MFA_ENROLMENT_REQUIRED` (`details.reason`: `not_enrolled`, `enrolment_unavailable`, atau `machine_credential`) bagi siapa pun tanpa faktor **aktif**. Ia menanyakan apakah faktor ada; tidak pernah menuntut bukti baru. Modul tetap memegang step-up bersyaratnya sendiri di atasnya, yang kini selalu berlaku bagi orang yang diloloskan gerbang.

**Bootstrap — tenant tanpa pemegang terdaftar tidak terkunci.** Pendaftaran (`POST /auth/mfa/totp/enroll/start` lalu `/verify`) butuh sesi dan tanpa izin, dan berada di luar chokepoint. Jadi: owner (atau pemegang mana pun) membuka `/admin/account`, mendaftar, dan permintaan berikutnya langsung dilayani — tanpa restart, tanpa tindakan administrator, tanpa perubahan kebijakan tenant. Semua yang tak bertanda berfungsi sepanjang waktu, itulah yang membuat mereka dapat mencapai layar itu. Prasyarat: `AUTH_MFA_ENABLED=true` dan `AUTH_MFA_SECRET_ENCRYPTION_KEY`; tanpanya penolakannya `enrolment_unavailable` untuk **semua orang** (fail-closed) dan `security:readiness` gagal pada pemeriksaan `critical` "Pendaftaran MFA tersedia saat sebuah izin mewajibkan faktor terdaftar". Pemegang tunggal yang kehilangan perangkatnya memakai kode pemulihan (§4), lalu mendaftar ulang.

**Autentikasi ulang sebelum pendaftaran (#1004, ADR-0141 §7).** Sesi saja tak dapat memulai pendaftaran: `currentPassword` wajib (`400 PASSWORD_REQUIRED` / `INVALID_CREDENTIALS`, `403 REAUTHENTICATION_REQUIRED` untuk sesi SSO-saja yang basi, dibatasi laju per sumber). Jalur grant pendaftaran saat login tidak berubah. Saat aktivasi pemilik akun diemail `system.security_notice` (butuh template bawaan di-seed: `bun run email:templates:seed-defaults`) dan peristiwa audit `critical` `mfa_enrolled` ditulis; menonaktifkan faktor juga memberi notifikasi. Pemegang kata sandi masih dapat mendaftar (ia mengajukan kata sandi yang sama) tetapi tak lagi dapat melakukannya diam-diam. `enroll/verify` dibatasi lajunya (per sumber dan per sesi/grant), hanya menerima sesi atau grant yang memulai pendaftaran, dan menghancurkan secret pending setelah 5 kode salah (`429 MFA_ENROLLMENT_EXHAUSTED`). Notifikasi hanya dikirim ke kotak surat akun di tenant tempat pendaftaran.

**Menemukan orangnya sebelum mereka menemukan penolakannya.** `bun run security:readiness` mendaftar, per tenant yang modulnya dapat dipakai, pemegang (dari sumber grant mana pun) yang tak punya faktor aktif — hanya id dan jumlah. Ini `warning`: mereka ditolak, bukan kerentanan, dan masing-masing diminta mendaftar sekali.

**Yang tidak dibuktikan gerbang.** Ia membuktikan faktor ada pada akun, bukan bahwa pemilik akun yang memegangnya: pemegang kata sandi pemegang yang belum terdaftar masih dapat mendaftarkan authenticator miliknya lebih dulu (sesi saja tak lagi dapat, dan pemilik diberi tahu lewat jalur lain; lihat §1.1 dan ADR-0141 §7). Jalankan laporan pemegang **sebelum mengaktifkan modul yang menandai izin** agar pemegang yang sah mendaftar lebih dulu.

Ini tuas yang berbeda dari §1.5. Kebijakan tenant menentukan siapa yang harus mendaftar **untuk login**; ini menentukan **izin** mana yang tidak dapat dijalankan tanpa pendaftaran. Keduanya berpadu dan tidak saling menggantikan.

## 2. Referensi konfigurasi / environment

| Variabel                         | Default                | Keterangan                                                                                               |
| -------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `AUTH_MFA_ENABLED`               | `false`                | Menggerbangi permukaan **enrollment** saja. Challenge/disable/step-up digerakkan state DB (fail-closed). |
| `AUTH_MFA_SECRET_ENCRYPTION_KEY` | — (wajib bila enabled) | 32 byte base64 (`openssl rand -base64 32`). **Tidak ada default key.**                                   |
| `AUTH_MFA_TOTP_ISSUER`           | `AWCMS`                | Label issuer pada `otpauth://`.                                                                          |
| `AUTH_MFA_TOTP_PERIOD_SEC`       | `30`                   | Panjang timestep.                                                                                        |
| `AUTH_MFA_TOTP_DIGITS`           | `6`                    | 6 atau 8.                                                                                                |
| `AUTH_MFA_TOTP_WINDOW_STEPS`     | `1`                    | Toleransi drift ± timestep; dibatasi `[0, 10]`.                                                          |
| `AUTH_MFA_CHALLENGE_TTL_SEC`     | `300`                  | Umur challenge login.                                                                                    |
| `AUTH_MFA_STEPUP_TTL_SEC`        | `300`                  | Freshness step-up; pendek & server-controlled.                                                           |
| `AUTH_MFA_MAX_VERIFY_ATTEMPTS`   | `5`                    | Lockout per-factor: kunci setelah N verify gagal (independen source IP & challenge).                     |
| `AUTH_MFA_LOCKOUT_MINUTES`       | `15`                   | Durasi kunci factor setelah lockout tercapai.                                                            |
| `AUTH_MFA_RATE_LIMIT_MAX`        | `5`                    | Batas verifikasi per sumber; juga cap `failed_attempts` per-challenge.                                   |
| `AUTH_MFA_RATE_LIMIT_WINDOW_SEC` | `300`                  | Window rate limit verifikasi.                                                                            |

`config:validate` dan `security:readiness` menolak deployment dengan `AUTH_MFA_ENABLED=true` tetapi key kosong/placeholder/bukan 32 byte.

## 3. Runbook rotasi encryption key

Format ciphertext berversi (`v1:iv:tag:ct`). Skema rotasi zero-downtime butuh dukungan multi-key (belum ada); prosedur saat ini:

1. **Persiapan** — hasilkan key baru `openssl rand -base64 32`.
2. **Rotasi terjadwal (window maintenance)** — karena hanya satu key aktif, mengganti key **meng-invalidasi** semua secret tersimpan (verifikasi TOTP akan gagal `MFA_MISCONFIGURED`). Prosedur aman: (a) umumkan window, (b) set key baru, (c) minta semua user MFA **enroll ulang** (factor lama otomatis tak bisa diverifikasi; admin dapat `admin/reset` massal bila perlu), atau (d) sebelum rotasi, jalankan disable massal terkontrol. Untuk deployment besar, tunggu dukungan multi-key (roadmap) sebelum rotasi rutin.
3. **Verifikasi** — `bun run security:readiness` harus PASS untuk cek key; sampel satu login MFA end-to-end.

Jangan pernah men-commit key. Simpan di secrets manager / env deployment, bukan repo.

## 4. SOP recovery admin

**Kapan:** user kehilangan perangkat TOTP dan kehabisan recovery code.

1. **Verifikasi identitas out-of-band** (bukan lewat aplikasi) sesuai kebijakan organisasi — konfirmasi ini benar-benar user tersebut.
2. Admin ber-permission `identity_access.mfa_admin.reset`, dengan sesi yang **sudah** ber-MFA sendiri (larangan self-reset menegakkan admin tak bisa mereset dirinya), memanggil `POST /api/v1/auth/mfa/admin/reset` `{ identityId, reason }`. `reason` **wajib** dan tercatat di audit `critical`.
3. Factor user di-disable + recovery code dihapus. User kini bisa login dengan password (sesi aal1) dan **enroll ulang** MFA. **Efeknya global** (ADR-0087): karena faktornya milik manusia, reset ini juga mencabut MFA orang itu di setiap tenant lain tempat ia bekerja. Sampaikan itu saat verifikasi out-of-band — orangnya perlu enroll ulang satu kali, dan enrolment itu berlaku lagi untuk semua tenantnya.
4. **Break-glass:** simpan minimal satu identitas admin ber-MFA aktif per tenant agar reset selalu bisa dilakukan; dokumentasikan pemegangnya. Jangan pernah menonaktifkan MFA seluruh admin sekaligus.
5. Tinjau audit `mfa_admin_reset` secara berkala (severity `critical`) untuk mendeteksi penyalahgunaan reset.

## 5. Threat model

| Ancaman                       | Mitigasi                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Password curian**           | Faktor kedua (TOTP) diwajibkan sebelum sesi penuh; login password valid + factor aktif hanya menerbitkan challenge, bukan sesi.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Session fixation**          | Kenaikan aal1→aal2 (login challenge & step-up) merotasi sesi: token baru diterbitkan, sesi lama di-revoke.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Replay kode TOTP**          | `last_used_step` strictly-monotonic; advance via compare-and-swap sehingga dua request konkuren pada timestep sama hanya satu yang menang. Window drift dibatasi.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Replay recovery code**      | Konsumsi via UPDATE `... AND used_at IS NULL RETURNING` — dua request konkuren dengan kode sama hanya satu berhasil; hash-only, single-use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Backup DB bocor**           | Secret TOTP terenkripsi AES-256-GCM dengan key di luar DB; tanpa key, backup tak menghasilkan secret. Recovery code hanya hash.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Account enumeration**       | Cabang MFA tercapai hanya setelah password valid; semua deny challenge kolaps ke satu kode/pesan; jalur login mempertahankan dummy-hash anti-timing dan deny reason kolaps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Reset abuse**               | Admin reset butuh permission khusus (default-deny), reason wajib, audit `critical`, larangan self-reset, dan break-glass terdokumentasi.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Brute-force challenge**     | Tiga lapis: rate limit per sumber (`AUTH_MFA_RATE_LIMIT_*`), cap `failed_attempts` per-challenge, dan lockout kumulatif per-factor (`AUTH_MFA_MAX_VERIFY_ATTEMPTS`/`AUTH_MFA_LOCKOUT_MINUTES`) yang mengunci penyerang ber-password yang mencetak challenge baru + merotasi IP.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Cross-tenant akses factor** | Tabel MFA yang **tenant-scoped** (`awcms_mfa_challenges`, `awcms_tenant_mfa_policies`, plus kedua tabel `awcms_identity_mfa_*` yang kini sejarah) RLS `ENABLE`+`FORCE` dengan policy `tenant_id = current_setting('app.current_tenant_id')`; app connect sebagai `awcms_app` (non-superuser). Kedua tabel **principal** sengaja tanpa RLS (ADR-0087) — tak ada `tenant_id` untuk dibandingkan, karena satu manusia memang satu faktor untuk semua tenantnya. Penggantinya: empat kontrol ADR-0085 (hak dipersempit, gerbang bentuk-baca per-call-site `bun run identity:principal-access:check`, `secret_ciphertext` tak pernah meninggalkan modul store, batas otorisasi tidak bergerak), plus hop identitas→principal ber-kunci `(tenant_id, id)` sehingga id identitas dari tenant lain tidak me-resolve apa pun. |
| **MFA disabled diam-diam**    | `security:readiness` `critical` gagal bila `AUTH_MFA_ENABLED=true` tanpa key valid.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## 6. Mapping standar

**OWASP ASVS v4 (Authentication):**

- V2.1 (password) — dipertahankan dari #147 (argon2id, lockout, anti-timing).
- V2.2.1 (anti-enumeration) — respons/timing seragam; challenge kolaps.
- V2.8 (OTP verifier) — RFC 6238 TOTP, HMAC-SHA1, single-use per timestep (anti-replay), window terbatas, constant-time compare.
- V2.10 (service auth secrets) — key enkripsi dari env/secrets manager, tanpa default.
- V3 (session) — opaque token, rotasi saat privilege rise (anti-fixation), assurance level.
- V6.2 (kriptografi) — AES-256-GCM (authenticated), IV acak per operasi.

**ISO/IEC 27001/27002 (Annex A / kontrol):**

- A.5.17 / A.9.4 (authentication information & akses) — MFA untuk akun berprivilege, step-up aksi sensitif.
- A.8.5 (secure authentication) — faktor kedua, assurance level.
- A.8.24 (kriptografi) — enkripsi secret at-rest, manajemen key.
- A.8.15 / A.5.28 (logging & bukti) — audit `mfa_*` termasuk `critical` untuk admin reset.

### Status faktor di bawah kunci verifikasi

Kunci baris verifikasi per faktor memeriksa ulang `status = 'active'`. Faktor yang dinonaktifkan di antara pembacaan tanpa kunci dan penguncian diperlakukan sebagai tidak cocok (`MFA_CHALLENGE_INVALID` / `MFA_INVALID_CODE`), dan tidak dihitung sebagai kegagalan lockout. Compare-and-swap replay-guard mensyaratkan faktor aktif; konsumsi recovery code mensyaratkan principal masih punya faktor aktif bertipe apa pun (kode milik principal sejak `sql/442`, ADR-0168 A1).

**Metode step-up (`sql/443`, ADR-0168 A2).** Setiap sesi mencatat bagaimana ia mencapai `aal2` di `stepped_up_method` (`totp`, `recovery_code`, atau `passkey`; NULL tepat untuk `aal1`, ditegakkan CHECK). Challenge login, penyelesaian enrolment, penebusan handoff, dan `POST /auth/mfa/step-up` semuanya menulis metode kredensial yang benar-benar cocok, dan refresh mengganti metode sebelumnya. Event audit `mfa_challenge_verified` dan `mfa_step_up_succeeded` membawa nilai yang sama sebagai `stepUpMethod` (jenis faktor saja, tidak pernah kodenya).

**Handoff tidak pernah menyegarkan kesegaran step-up (`sql/446`).** Kode handoff mencatat `stepped_up_at` sesi penerbit di samping level dan metodenya, dan sesi hasil penebusan dicetak dengan instan ASLI itu, dibatasi tidak melewati instan penebusan. Step-up yang sudah basi sebelum lompatan tetap basi sesudahnya, sehingga `requireStepUp` meminta step-up baru. Hanya jalur yang memverifikasi faktor di request yang sama (challenge login, penyelesaian enrolment, `POST /auth/mfa/step-up`) yang mencap `now`. `SessionAssuranceGrant` menjadikan `steppedUpAt` field wajib pada setiap grant `aal2`, sehingga tidak ada penerbit yang bisa jatuh ke "segar" karena lupa. Sesi yang sudah `aal2` sebelum migrasi dicap `recovery_code`, metode terlemah yang konsisten dengan bukti. Sejak `sql/472` (ADR-0168 S2b) step-up passkey hanya bisa disimpan bila `stepped_up_passkey_id` menyebut kredensial yang ada (FK, ditambahkan `NOT VALID` karena setiap baris sebelumnya NULL) milik principal sesi itu sendiri (`awcms_session_passkey_owner_guard`); belum ada yang memproduksinya (S4).

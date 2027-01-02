🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:4bc89201b8bea2841bb4ba6a1ca0ac628064d78e46f11db4870d5a131d59fb57 -->

# Identity & Access

Login identity, sesi, tenant user membership, dan RBAC/ABAC dasar.

## Schema

- `awcms_identities` — `login_identifier` unik per tenant, `password_hash` (Bun native argon2id, tidak pernah diekspos), lockout (`failed_login_count`/`locked_until`).
- `awcms_tenant_users` — membership identity di tenant, `status` (active/inactive).
- `awcms_sessions` — token buram: hanya `token_hash` (SHA-256) yang disimpan; token mentah dikembalikan sekali saat login.
- `awcms_permissions` — katalog `(module_key, activity_code, action)`, diseed lewat migration.
- `awcms_roles`/`awcms_role_permissions`/`awcms_access_assignments` — role per tenant + permission per role + assignment tenant_user->role.
- `awcms_abac_policies` — belum dipakai evaluator (evaluator generik di `domain/access-control.ts`); disiapkan untuk Sprint 3.
- `awcms_abac_decision_logs` — setiap keputusan allow/deny tercatat.

Skema: `sql/004_awcms_identity_login_schema.sql`, `sql/005_awcms_abac_access_control_schema.sql`.

## Retensi tabel identitas dan tata kelola (Issue #1687, epik #1397)

Keputusan pemilik 6 Desember 2026 (komentar di #1397). Tujuh tabel di bawah **tidak dihapus berdasarkan umur**; masing-masing membawa pengecualian beralasan di `module.ts` (`exemptions.boundedByDesign`) yang menyatakan kelas dan dasarnya, dan sudah keluar dari ledger retensi warisan.

| Kelas              | Tabel                                                                                                                              | Kebijakan                                                                                                                                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identitas dan akun | `awcms_identities`, `awcms_tenant_users`, `awcms_external_identities`                                                              | Ditahan selama akun aktif; dianonimkan 90 hari setelah dinonaktifkan (ADR-0094). Tautan identitas eksternal milik penyedia SSO yang dihapus ikut dihapus setelah 180 hari (`sql/1620`), kecuali ditahan legal hold atas data identitas (`sql/1630`). |
| Bukti tata kelola  | `awcms_sod_conflict_exceptions`, `awcms_sod_conflict_evaluations`, `awcms_business_scope_assignments`, `awcms_machine_credentials` | Bukti retensi audit, pengecualian beralasan, tanpa purge berbasis umur. Pertumbuhan log evaluasi SoD tanpa batas waktu, sesuai keputusan.                                                                                                            |

**Anonimisasi 90 hari setelah penonaktifan (Issue #1834, ADR-0184 Diterima).** Jamnya adalah `awcms_tenant_users.deactivated_at` (`sql/880`): trigger BEFORE menurunkannya dari `status` pada setiap insert dan update (distempel saat akun menjadi nonaktif, dipertahankan selama tetap nonaktif sehingga tidak ada statement yang bisa memundurkan atau mengatur ulangnya, dikosongkan saat diaktifkan kembali); baris yang sudah nonaktif saat rilis itu mulai menghitung dari waktu migrasi. Job terjadwal `data-lifecycle:retention-anonymization:propose` (`sql/881`, modul `data_lifecycle`) **mengusulkan** permintaan penghapusan ADR-0094 `pending_approval` untuk setiap akun yang jatuh tempo (nonaktif 90 hari menurut jam basis data, bukan administrator terakhir, tanpa legal hold yang menjangkau kelas ini, belum dihapus), dan **checker manusia memutuskannya** lewat endpoint decide biasa, yang memeriksa ulang bahwa akun masih jatuh tempo dan hanya mengeksekusi deskriptor `identity_access` dan `profile_identity`; `awcms_tenant_users.id` tidak pernah ditulis ulang. Job itu tidak menghapus apa pun. **Keputusan pemilik 2026-12-07** (ADR-0184): checker TIDAK dihapus (satu manusia menyetujui; usulan tidak punya maker, sehingga aturan SoD maker-bukan-checker tidak terlibat), dan akun nonaktif sebelum rilis mulai dihitung dari waktu migrasi. Penghapusan yang disetujui hanya menulis baris yang MILIK orang itu (kolom `kind: "subject"`, kontrak 4.22.0): baris yang sekadar mereka stempel (`created_by`, `invited_by_tenant_user_id`...) dibiarkan. Keempat tabel kredensial sementara punya bagian sendiri di bawah. `awcms_tenant_auth_policies` dicakup bagian setelahnya.

## Undangan dan permintaan pendaftaran lama milik orang yang dibatasi

Selama permintaan pembatasan pemrosesan data seseorang berstatus `requested` atau `applied`
(ADR-0203, #2463), purge menurut umur menyimpan undangan yang diterima akun itu dan
permintaan pendaftaran disetujui yang menjadi asal akunnya. Penghapusan akun yang sudah
selesai meloloskan keduanya. Undangan yang tidak pernah diterima dan permintaan tanpa akun
hanya memuat alamat: keduanya tetap ada selama alamat itu identitas login atau identifier
email milik orang yang dibatasi (tanpa spasi tepi, huruf kecil, `sql/1300`). Alamat yang
sudah diganti terlewat, dan alamat bersama disimpan lebih lama.

## Retensi kebijakan autentikasi tenant (Issue #1687, epik #1397)

Keputusan pemilik 7 Desember 2026: `awcms_tenant_auth_policies` **bounded by design** dan tidak dihapus berdasarkan umur. Satu baris per tenant (`tenant_id` adalah primary key), ditulis hanya oleh endpoint kebijakan SSO tenant yang diaudit, sehingga tumbuh sebanyak jumlah tenant dan hidup selama tenantnya. Ia membawa penolakan beralasan di `module.ts` (`exemptions.boundedByDesign`) dan telah keluar dari ledger retensi warisan (84 menjadi 83). Satu-satunya kolom pribadi, `break_glass_identity_ids`, tidak dihapus berdasarkan umur: penghapusan subjek ADR-0094 mengeluarkan orang itu dari daftar. Tidak ada kode yang menghapus baris ini, dan `tests/tenant-auth-policies-retention.test.ts` memerah bila ada. Umur tenant itu sendiri (`awcms_tenants`) keputusan terpisah, ditahan menunggu konfirmasi hukum. Tanpa perubahan skema, API, event, atau perilaku runtime.

## Retensi kredensial sementara (Issue #1833, epik #1397)

Keputusan pemilik 6 Desember 2026, kelas "Kredensial sementara": **hapus 30 hari setelah kedaluwarsa**. `awcms_sessions`, `awcms_mfa_challenges`, `awcms_session_handoff_codes` dan `awcms_oidc_auth_requests` dipurge oleh mesin `data_lifecycle` generik (`bun run data-lifecycle:archive-purge`, berjalan sebagai `awcms_worker`), masing-masing lewat descriptor `generic` di `module.ts` pada `expires_at` dengan default **dan** batas bawah 30 hari, dan sudah keluar dari ledger retensi warisan (`sql/860`).

- **Jamnya adalah `expires_at`.** NOT NULL, diisi sekali saat INSERT, tidak pernah diubah oleh jalur kode mana pun, dan tidak dapat ditulis oleh role yang mempurge. Sesi yang dicabut sebelum kedaluwarsa dipurge 30 hari setelah `expires_at`-nya, bukan setelah `revoked_at`: `revoked_at` bukan umur yang stabil (beberapa jalur menyetelnya, pencabutan berikutnya dapat menimpanya), keterlambatannya dibatasi umur sesi (`AUTH_SESSION_TTL_MIN`, 120 menit secara bawaan), dan baris yang dicabut sudah ditolak oleh setiap lookup. Challenge yang terpakai, kode handoff yang sudah ditukar, dan permintaan OIDC yang terpakai mengikuti pembacaan yang sama: hanya kedaluwarsa yang memulai 30 hari itu.
- **Hanya baris kedaluwarsa, per tenant, dalam batch.** Mesin menghapus `WHERE tenant_id = ? AND expires_at < now - 30 hari`, yang tertua dulu, 5000 baris per putaran, putaran diulang sampai habis; kredensial aktif tidak pernah dipilih.
- **Database menahan garisnya saat mesin dilewati.** `awcms_worker` memegang `DELETE` dan `SELECT` per kolom `id, tenant_id, expires_at` pada tiap tabel (tidak pernah `token_hash`, `challenge_token_hash`, `code_hash`, `state_hash`, `nonce` atau `code_verifier`), tanpa `INSERT` dan tanpa `UPDATE`, dan terikat kebijakan RESTRICTIVE `FOR DELETE` `<tabel>_worker_retention_floor` (`expires_at < now() - interval '30 days'`, jam database). `security:readiness` mem-pin keempat kebijakan itu pada ekspresi kanoniknya yang persis dan memprobanya sebagai worker pada baris bertanggal mundur (`DELETE` tanpa syarat, kontrol positif, baris tenant lain).
- **Tidak ada yang bergantung pada baris ini.** Tidak ada foreign key yang merujuk keempat tabel; `awcms_session_handoff_codes.issued_by_session_id` dan `awcms_passkey_challenges.session_id` / `.mfa_challenge_id` memang referensi lunak. RLS FORCE, kebijakan isolasi tenant, dan hak role runtime tidak berubah; perilaku sesi, MFA, dan OIDC tidak berubah.
- **Diputuskan (pemilik, 8 Desember 2026, #1837 F3): sesi yang dicabut lebih awal tetap dipurge pada `expires_at + 30 hari`**, bukan `revoked_at + 30 hari`. Tanpa kolom baru dan tanpa fungsi purge sendiri: `revoked_at` bukan umur yang stabil, dan baris yang dicabut sudah ditolak setiap lookup. Yang tersimpan selama itu (hash token, pseudonim IP, label browser) karenanya disimpan paling lama sebesar umur sesi ditambah 30 hari.
- **Batas itu hanya sebaik plafon umur sesi (#1837 F2).** `AUTH_SESSION_TTL_MIN` dibatasi 10080 menit (7 hari, `MAX_SESSION_TTL_MIN`): `bun run config:validate` menolak nilai lebih besar saat start, dan di runtime nilai lebih besar kembali ke default 120 menit dengan peringatan, sehingga kasus terburuk sesi yang berakhir adalah 7 + 30 hari, tidak pernah tak terbatas dan tidak pernah "tidak dipurge karena `expires_at` bertahun-tahun lagi". Kedua angka dipin bersama oleh `tests/validate-env.test.ts`. Keempat descriptor membawa `retentionMaxDays: 30` (sama dengan batas bawah dan default): lantai SQL `sql/860` adalah 30 hari dan angkanya bukan tuas, jadi batas atas yang lebih besar hanya menyesatkan.

## Access-management reads (admin, read-only — Issue #166)

`application/access-directory.ts` mengekspos tiga list bertenant, semua di-gate
`identity_access.access_control.read` dan dipakai oleh endpoint JSON **dan**
layar admin SSR (`src/pages/admin/{users,roles,abac-policies}.astro`):

- `listTenantUsers` → `GET /api/v1/users` — user tenant + kode role yang
  di-assign. `login_identifier` **selalu ter-mask** via `maskIdentifierValue`
  (PII tak pernah dikembalikan mentah di list).
- `listRoles` → `GET /api/v1/roles` — role tenant non-deleted + jumlah permission.
- `listAbacPolicies` → `GET /api/v1/abac/policies` — policy ABAC tenant
  (default seeded-kosong; evaluator generik memakai aturan built-in).

Semua bounded `LIMIT 100` (config low-cardinality, tanpa cursor), tenant-filtered,
dan berjalan di dalam `withTenant` (RLS FORCE batas nyata).

## Access-management writes (admin — Issue #171)

Layar admin `roles`/`abac-policies`/`users` kini punya aksi tulis, masing-masing
di-gate default-deny oleh `authorizeInTransaction` di dalam `withTenant`; gate
UI hanya UX, endpoint-lah otoritasnya. Setiap tulis adalah high-risk →
menulis audit event (severity `warning`) SETELAH tulis sukses (tak ada audit
di jalur 409/404).

**Catatan permission (penting).** Katalog `awcms_permissions` (`sql/005`)
menyemai aktivitas `identity_access.access_control` HANYA dengan
`read`/`assign`/`configure` — TIDAK ada `create`/`update`/`delete`. Owner
di-grant seluruh baris katalog saat bootstrap, jadi guard pada action
tak-ter-seed akan men-deny bahkan owner. Karena itu semua tulis di sini memakai
action ter-seed:

- `POST /api/v1/roles`, `PATCH`/`DELETE /api/v1/roles/{id}`,
  `POST /api/v1/roles/{id}/restore`, `POST`/`DELETE /api/v1/roles/{id}/permissions`
  (`application/role-admin.ts`) — buat/rename/soft-delete/restore role + grant/
  revoke permission. Gate **`configure`** ("Manage roles and role permissions").
  Role sistem (`is_system`) tak bisa di-soft-delete (409). Duplikat role code /
  duplikat grant → 409 di dalam `withTenant`.
- `POST /api/v1/abac/policies`, `PATCH /api/v1/abac/policies/{id}`
  (`application/abac-admin.ts`) — author + edit + enable/disable policy. Gate
  **`configure`** (administrasi access-control). Duplikat `policyCode` → 409.
- `PATCH /api/v1/users/{id}` (`application/user-admin.ts` `setTenantUserStatus`)
  — activate/deactivate (tak ada `deleted_at`; `status` `active`/`inactive`).
  Gate **`configure`**.
- `POST`/`DELETE /api/v1/access/assignments` (`application/user-admin.ts`
  `assignRole`/`unassignRole`) — assign/unassign role↔user. Gate **`assign`**.
  Assign idempotent di unique index `(tenant_id, tenant_user_id, role_id)`
  (23505→409); target tak ada → 404 sebelum tulis (anti existence-oracle).
  Aturan pemberian (penolakan pemberian ke diri sendiri, batas pemberi, flag
  `assignable`) dijelaskan sekali, di "Batas pemberi dan penolakan pemberian ke
  diri sendiri" di bawah.

Klien admin memakai helper `sendJson(method, url, body?)`
(`src/lib/ui/admin-form-client.ts`) untuk PATCH/DELETE — script eksternal
(CSP-safe).

## Batas pemberi dan penolakan pemberian ke diri sendiri (ADR-0191)

Orang yang boleh membagikan peran tidak dapat membagikan lebih dari yang ia pegang, dan tidak seorang pun menentukan aksesnya sendiri.

- **Penolakan pemberian ke diri sendiri (`409 SELF_ASSIGN_DENIED`).** Ditolak sebelum tulis apa pun, di luar saklar, termasuk `owner`:
  - menetapkan peran ke tenant user yang sedang bertindak (`POST /api/v1/access/assignments`, sebelum query apa pun);
  - menetapkan peran ke grup yang dimasuki tenant user yang sedang bertindak, lokal maupun dikelola direktori (`assignRoleToGroup`);
  - tenant user yang sedang bertindak menambahkan dirinya ke grup yang memegang pemberian peran yang belum dicabut dan belum kedaluwarsa, termasuk pada peran yang dihapus lunak atau yang belum dalam jendela (`POST /api/v1/user-groups/members`).
  - Kedua pemeriksaan grup mengambil row lock pada grup lebih dulu, sehingga tidak bisa lolos bersamaan. Menambahkan diri ke grup kosong, dan menambahkan orang lain, tetap diizinkan.
  - Setiap penolakan mencatat event audit `grant_self_assign_refused` (`warning`; atribut `rule: self_assign`, `path`, dan id peran bila ada peran yang diberikan; subjeknya orang atau grup; tidak pernah kunci permission, email, atau nama). Route menangkap penolakan di dalam transaksi, sehingga barisnya ter-commit.
- **Batas pemberi (`409 ROLE_NOT_WITHIN_HOLDINGS`).** `assertRolesWithinGranterBounds` (`application/granter-bounds.ts`): kunci permission yang diberikan harus subset dari yang dipegang pemberi lewat grant tenant-wide yang sedang berlaku, langsung atau lewat grup. Pegangan yang dibatasi pada satu business scope tidak dihitung, kecuali untuk penetapan business scope (di bawah). Pemberi yang memegang peran sistem `owner` dibatasi oleh apa yang boleh dipegang sebuah peran tenant. Kondisi ABAC tidak dibandingkan. Respons maupun baris audit tidak mendaftar kunci permission (hanya jumlah). Baris peran target dikunci `FOR SHARE` selama pemeriksaan (`FOR UPDATE` di `grantPermissionToRole`; baris grup `FOR SHARE` saat menambah anggota).
  - Jalur yang tercakup: `assignRole`, `assignRoleToGroup`, `grantPermissionToRole` (`POST /api/v1/roles/{id}/permissions`), `addUserGroupMember` untuk orang lain (setiap peran hidup milik grup harus berada dalam pegangan pelaku; menambah ulang anggota yang sudah ada adalah no-op), `createInvitation` (dibatasi oleh pengundang), `resendInvitation` (dibatasi oleh pengirim ulang), `approveRegistrationRequest` (dibatasi oleh peninjau), `POST /api/v1/access/delegated-grants` (dibatasi oleh penyetuju, di route, sebelum savepoint-nya) dan `restoreRole` (`POST /api/v1/roles/{id}/restore`: pemulih harus memegang setiap permission peran itu).
  - Pengecualian bernama: bootstrap platform (`bootstrapPlatformTenant`, `createTenantWithOwner`); penerimaan undangan dan penebusan delegated-access, yang menerapkan peran yang dibatasi di tempat ia dipilih dan TIDAK diperiksa ulang saat ditebus (ADR-0191 Amandemen 1, keputusan B); job kedaluwarsa business scope, yang tidak punya administrator yang bertindak.
- **Penetapan business scope (ADR-0191 Amandemen 4).** `createBusinessScopeAssignment` menerapkan dua aturan, setelah scope ter-resolve dan sebelum evaluasi pemisahan tugas:
  - Aturan kunci (`409 ROLE_NOT_WITHIN_HOLDINGS`): kunci peran harus berada dalam kunci tenant-wide pemberi ditambah kunci grant bercakupan miliknya pada scope itu atau leluhurnya. Peran pada penetapan hari ini tidak memberi kunci apa pun (ADR-0080). Peran kosong tidak punya kunci untuk dibandingkan.
  - Aturan cakupan (`409 SCOPE_NOT_WITHIN_HOLDINGS`, `assertScopeWithinGranterBounds`): pemberi yang dibatasi pada beberapa scope hanya memberikan scope yang ia pegang, atau yang ada di bawahnya. Pemberi tanpa penetapan scope sendiri yang belum berakhir, yang memegang permission create secara tenant-wide, tidak dibatasi; ia dan `owner` tenant-wide bebas. Pembatasan yang belum mulai tetap membatasi dan tidak memegang apa pun. Baris auditnya memuat `rule: scope_not_within_holdings` dan tipe scope, tidak pernah id scope.
  - Pencabutan (`409 LAST_SCOPE_ASSIGNMENT`, `assertLastConfinementKept`, ADR-0191 Amandemen 5): orang yang dibatasi tidak mengakhiri pembatasan berlaku terakhir seseorang, miliknya sendiri maupun orang lain, karena itu mengangkat batasnya. Yang terakhir adalah yang berakhir paling akhir: pembatasan lain hanya dihitung bila berakhir tidak lebih awal, jadi admin yang dibatasi tidak dapat mengganti pembatasan permanen dengan yang bertanggal akhir; owner atau orang yang tidak dibatasi yang melakukannya. Orang yang tidak dibatasi dan `owner` tenant-wide bebas, dengan definisi yang sama seperti pada aturan cakupan (`isLimitedByConfinement`). Pembatasan berlaku milik orang itu dikunci lebih dulu dan baru dibandingkan sesudahnya, dengan jam basis data. Baris auditnya memuat `rule: last_confinement`.
  - Kedaluwarsa bukan pencabutan: tanggal akhir ditentukan saat penetapan dibuat. Tidak ada jalur yang mengubah tanggal, scope, atau orang pada penetapan yang sudah ada, atau menghapusnya. Menonaktifkan seseorang atau menghapus kantor membiarkannya aktif.
  - Id dibandingkan dalam bentuk ternormalisasi (`_shared/uuid-text.ts`).
- **Saklar.** `IDENTITY_ACCESS_GRANTER_BOUND_MODE` = `off` / `report` (bawaan) / `enforce`. Pada `report` event audit `grant_bound_would_refuse` dicatat (severity `warning`) dan pemberian dilanjutkan; pada `enforce` event audit `grant_bound_refused` dicatat dan permintaan ditolak. Nilai tak dikenal yang tidak kosong jatuh tertutup ke `enforce` (dicatat sekali). Penolakan pemberian ke diri sendiri tidak berada di balik saklar. Pemeriksaan memakai beberapa query di jalur administratif, bukan di otorisasi permintaan.
- **Gerbang statis.** `bun run access:granter-bounds:check` gagal bila berkas sumber yang menulis tabel pemberian atau memanggil fungsi pemberian tidak memanggil helper dan bukan pengecualian bernama berikut alasannya. Gerbang itu alarm, bukan bukti: ia hanya membaca teks berkas TypeScript di bawah `src`, dan berbutir berkas; `tests/granter-bounds-writers-gate.test.ts` mengunci tiap fungsi yang dibatasi berdasarkan nama.
- **Laporan dampak (runbook enforce).** `bun run identity-access:granter-bounds:report -- --tenant <uuid> [--days 30] [--max 200] [--json]` hanya-baca dan hanya mencetak jumlah dan id yang disamarkan:
  - pemberi yang punya baris `grant_bound_would_refuse` dalam jendela, dan baris paling awal (untuk memastikan mode `report` mencakup jendela itu);
  - setiap undangan yang masih tertunda (yang kedaluwarsa dihitung terpisah, karena kirim ulang menghidupkannya kembali) dan setiap grant terdelegasi yang belum ditebus yang perannya melebihi pegangan pembuatnya SAAT INI; `--max` (1 sampai 5000) membatasi artefak tertunda yang diperiksa per jenis, yang belum kedaluwarsa lebih dulu;
  - sebagai informasi saja, penetapan business scope aktif yang perannya melebihi pegangan pemberinya saat ini pada scope itu (`--max` berlaku);
  - baris VERDICT, yang tidak aman selama saklar `off`.
  - Cabut dan terbitkan ulang yang terdaftar, atau perluas pegangan pemberi, jalankan ulang sampai verdict aman, lalu beralih ke `enforce`, dan pertahankan saklar satu rilis lagi sebagai rollback.
- **`assignable` pada daftar peran.** `GET /api/v1/roles` (dan `listRoles` / `listRolesPage` bila diberi tenant user yang bertindak) menambah boolean penasihat `assignable` pada tiap peran: false untuk peran sistem, dan false bila peran itu memberi kunci di luar pegangan tenant-wide pemanggil (pengecualian `owner` termasuk). Ia memakai ulang `countKeysOverGranterBound` (`application/role-assignability.ts`: satu query untuk kunci peran satu halaman ditambah pegangan pelaku sekali; pembacaan tidak mengunci, jalur tulis memeriksa ulang dengan `FOR SHARE`) dan dihitung di setiap mode saklar. Ia tidak mencerminkan `SELF_ASSIGN_DENIED`. Pemilih peran di `/admin/users`, `/admin/invitations`, `/admin/registrations`, dan `/admin/partners` MENANDAI peran yang tidak dapat di-assign alih-alih menyembunyikannya: hanya pada `enforce` peran itu dinonaktifkan (dengan alasan yang terlihat); pada `report` dan `off` peran tetap aktif dengan catatan peringatan yang terlihat, karena server masih menerima pemberiannya (ADR-0191 Amandemen 3). Peran sistem tidak ditawarkan.
- **Risiko sisa.** Pemeriksaan sesaat (perubahan akses pemberi sesudahnya tidak merambat); kondisi ABAC tidak dibandingkan; dan penolakan pemberian ke diri sendiri diaudit (`grant_self_assign_refused`, PR #2178; dijelaskan pada butir assignments di atas). Lihat threat model, `docs/awcms/20_threat_model_security_architecture.md`.

## Auth flow

`POST /api/v1/auth/login` — header `X-AWCMS-Tenant-ID` wajib, rate limit per `clientIp:tenantId` (backstop di luar lockout per-identity), verifikasi password, set cookie httpOnly (`awcms_session`/`awcms_tenant_id`) + kembalikan token untuk klien API. `POST /api/v1/auth/logout` merevoke sesi. `GET /api/v1/auth/me` hanya menerima bearer token.

**Biaya sebuah kredensial sebelum terverifikasi** (`lib/auth/presented-credential.ts`, pembaruan ADR-0066 2026-12-26). `resolveAuthInputs`, halaman admin, dan setiap tempat lain yang membaca sesi atau kredensial mesin memeriksa BENTUKNYA dulu: nilai yang bukan token sesi 43 karakter dan bukan token mesin yang utuh dijawab seperti token yang tidak ada (`401 AUTH_REQUIRED`, atau alihan ke `/login`) sebelum transaksi dibuka. Kredensial yang bentuknya benar tetapi ternyata tidak dikenal dihitung untuk alamat asalnya, juga bila jawabannya bukan `401`: stream yang berakhir dengan penolakan, atau `403 TENANT_SUSPENDED` dari rute swalayan (sesi hidup milik tenant yang ditangguhkan tidak dihitung). Setelah 30 kali dalam 60 detik, kredensial TAK DIKENAL berikutnya dari alamat itu dicari satu per satu, dengan paling banyak 20 yang menunggu sampai 2 detik; di atas itu jawabannya `429 RATE_LIMITED` dengan `Retry-After: 1`. Kredensial yang diverifikasi proses ini untuk tenant yang sama dalam 15 menit terakhir tidak pernah menunggu dan tidak pernah ditolak, apa pun yang dilakukan alamat itu; login baru di sana mendapat gilirannya di antrean. Halaman admin yang harus menunggu menjawab `429` dengan `Refresh` dan membiarkan cookie. Penghitungnya per proses, karena yang dilindungi adalah pool koneksi proses itu. Kode baru yang membaca kredensial wajib lewat `presentCredential` (atau `isCredentialShaped` bila kredensialnya opsional), dan kueri yang menemukan sesi hidup lewat hash tokennya wajib memanggil `verifyPresentedCredential`; bila tidak, `tests/presented-credential.test.ts` gagal.

`POST /api/v1/auth/sessions/revoke-all` (swalayan "keluarkan saya dari semua sesi lain") **diaudit** sejak #1643: `revokeOtherOwnSessions` menulis satu entri `identity_access` / `own_sessions.revoked_all` (`severity: info`, `resource_type: identity`, aktor = tenant user pemanggil sendiri) di transaksi yang sama dengan pencabutannya, juga saat tidak ada sesi lain yang hidup. Atributnya hanya id dan hitungan — `revokedCount`, `revokedSessionIds` (paling banyak 100) dan `revokedSessionIdsTruncated`; tidak pernah token, hash token, IP, atau User-Agent. Mencabut satu sesi sendiri (`DELETE /api/v1/auth/sessions/{id}`) tetap tidak diaudit.

Pembagian layer login: `domain/login-policy.ts` murni fungsi keputusan (`evaluateLoginAttempt`); `application/login-policy.ts` memegang bagian yang bergantung environment/infra — ambang dari env (`resolveLoginPolicyConfig`), argon2id verify (`verifyPasswordOrDummy`), dan bentuk response tiap deny reason (`resolveLoginDenyResponse`) — sehingga route tetap tipis dan aturannya bisa diuji tanpa database.

### Audit & pengerasan login (Issue #145, #147)

- **Audit** — login menulis `login_succeeded`/`login_failed` ke `awcms_audit_events` (`module_key: identity_access`, `resource_type: identity`). Baris `login_failed` ditulis di transaksi yang sama dengan UPDATE `failed_login_count` sehingga ikut commit; bila transaksi rollback, recorder out-of-band menulis ulang `reason: internal_error` di transaksi baru lalu error asli tetap dilempar. Ini yang membuat reset `failed_login_count = 0` saat login sukses tidak lagi menghapus jejak brute-force yang mendahuluinya.
- **Atribut audit** — hanya `method`, `reason`, `ipHash`, `userAgent`. **Tidak pernah** IP mentah (`redactSensitiveAttributes` akan mengubahnya jadi `[REDACTED]` — kolom kosong permanen) dan **tidak pernah** `loginIdentifier` (umumnya email/PII, dan menyimpan string dari penyerang pada percobaan gagal justru menciptakan kebocoran enumerasi). `ipHash` = HMAC-SHA256 ber-key dari `src/lib/security/client-fingerprint.ts`: stabil untuk pengelompokan per sumber, tapi tidak reversible.
- **Lockout dan pembendungan sesi (#1641, S3 dari #1531; keputusan pemilik 2026-12-01, opsi A)** — dipisah menurut asal kegagalan.
  - **Login** (dengan atau tanpa header tenant): lockout memblokir login baru dan **tidak** mengakhiri sesi apa pun serta tidak menaikkan epoch, karena siapa pun yang tahu alamatnya bisa memicunya. Sebagai gantinya `countLoginFailure` (`application/lockout-containment.ts`, satu-satunya pemanggil `recordPrincipalLoginFailure`) mengirim satu email `system.security_notice` lewat outbox email ("dikunci setelah N percobaan gagal; bukan Anda? akhiri semua sesi" dengan tautan halaman akun tempat end-everywhere (#1644)), paling sering sekali per jam per identity, tanpa IP dan tanpa identifier. Opt-in seperti setiap pemberitahuan keamanan: tenant tanpa template aktif tidak mengirim apa pun. Setiap kunci diaudit sebagai `login_lockout.notice` (`enqueued` | `no_template` | `rate_limited` | `no_member`); kunci bersamaan diserialkan dengan advisory lock. Login tanpa tenant tidak mengirim pemberitahuan.
  - **Pemeriksaan kata sandi saat ini** (`verifyCurrentPassword`: ganti kata sandi swalayan, re-autentikasi enrolmen MFA dari sesi) punya anggaran **per sesi** sendiri: `awcms_sessions.reauth_failed_count` (`sql/486`), `AUTH_REAUTH_MAX_FAILURES_PER_SESSION` (default 3, rentang 1–10). Bila habis, sesi peminta dicabut, credential epoch principal dinaikkan (semua sesi, semua tenant) dan `session.reauth_budget_exhausted` diaudit; pemanggil mendapat `401`. Kata sandi yang benar mereset anggarannya. Jalur ini tidak pernah menulis counter login, sehingga tidak ada yang bisa mengisi counter seseorang agar salah ketiknya sendiri menguncinya.
  - Kata sandi **benar** pada identity atau keanggotaan nonaktif tidak lagi dihitung sebagai login gagal.
  - **Keputusan terbuka:** jalur grant enrolmen MFA (tanpa sesi) tidak punya anggaran per sesi; ia dibatasi umur grant dan rate limit per sumber di rute.
- **Anti-enumerasi** — identifier tak dikenal tetap membayar satu argon2id verify melawan dummy hash konstan (menghapus oracle timing ~75 ms vs ~0 ms), dan deny reason `locked` menjawab persis sama dengan `invalid_credentials`. `tenant_inactive` sengaja tetap dibedakan (tenant disebut caller di header, jadi tidak membocorkan identity mana yang ada).
- **argon2id di luar transaksi (#1962)** — login (dengan maupun tanpa header tenant) dan reset kata sandi berjalan dalam tiga fase: transaksi baca-saja singkat menentukan kredensial (atau tautan reset) yang dikerjakan; verify atau hash argon2id berjalan **tanpa transaksi terbuka**, sehingga tidak menahan koneksi pool, slot work-class `interactive`, maupun kunci baris token reset; transaksi kedua membaca ulang semua yang diputuskannya dan bertindak hanya bila keadaannya masih berlaku. Login mengambil baris principal dengan `FOR NO KEY UPDATE` (`lockPrincipalByEmail`) dan menerima kata sandi hanya bila kredensial yang dibaca ulang sama dengan yang diverifikasi, sehingga reset, ganti sandi, atau kunci yang terjadi di antaranya ditolak seperti kata sandi salah (dan dihitung); reset mengambil ulang kunci `FOR UPDATE` token dan memeriksa ulang tautan, identity, kebijakan khusus-SSO, dan kebijakan kata sandi sebelum menulis hash yang dibuat di antaranya (`hashNewPassword` mengikat hash itu ke plaintext-nya). Setiap panggilan argon2id yang berjalan di luar transaksi (`hashPassword`, `verifyPassword`: login dan reset kata sandi) melewati gerbang `auth_hash` (`src/lib/auth/password-hash-gate.ts`): konkurensi = vCPU / `APP_PROCESS_COUNT`, antrean FIFO berbatas 4× itu, batas tunggu antrean 2 dtk, dan pemanggil yang mengantre keluar saat kliennya terputus. Gerbang penuh menjawab `503 AUTH_BUSY` + `Retry-After: 2` + `Cache-Control: no-store` sebelum kata sandi apa pun diperiksa, sama persis untuk identifier yang dikenal maupun tidak, dan tidak mencatat percobaan gagal. Gerbang ini **berlingkup proses, bukan per tenant atau per sumber**: ia membatasi CPU dan memori, dan mengandalkan pembatas laju login per IP dan per tenant di depannya untuk keadilan antarpemanggil (banjir yang lolos pembatas itu tetap dapat memenuhinya, lalu dijawab `503`, bukan 500: middleware memetakan `PasswordHashBusyError` yang lolos ke jawaban yang sama). Sisa titik argon2id mengikuti aturan yang sama (irisan kedua): ganti sandi sendiri, re-autentikasi sandi saat ini (`verifyCurrentPassword`: pendaftaran MFA, end-everywhere), penerimaan undangan, provisioning tenant, dan wizard setup. Handler yang memegang `tx` mengembalikan `OutsideTransactionWork` (`lib/auth/outside-transaction-work.ts`) alih-alih memverifikasi atau me-hash; `runWithOutsideWork` (dipakai `defineTenantRoute` / `defineSelfServiceTenantRoute` dan rute tulisan tangan) menjalankannya tanpa transaksi terbuka lalu memanggil handler lagi dengan hasilnya sebagai `proof`. Lintasan pertama tidak menulis apa pun; lintasan kedua mengambil baris principal `FOR NO KEY UPDATE` LEBIH DULU (`lockPrincipalById`, urutan yang sama dengan login dan reset, yang juga mengakhiri deadlock lama ganti-sandi-sendiri vs login, ketika ganti sandi menulis baris identity sebelum principal), membaca ulang kredensial, dan menghitung bukti hanya bila masih hash yang diverifikasi. Sandi yang diganti saat verify berjalan ditolak seperti sandi salah dan dibebankan ke anggaran re-autentikasi sesi; sandi baru pada ganti sandi di-hash hanya setelah sandi saat ini cocok dan kebijakan menerimanya, terikat ke plaintext-nya (`hashNewPassword`), dan kebijakan dijalankan ulang di lintasan kedua dengan status MFA saat itu. Persetujuan pendaftaran, provisioning SSO, dan keanggotaan tenant kedua menyimpan `generateUnusablePasswordHash()` (string argon2id valid berisi 32 byte acak yang tidak dipetakan oleh sandi apa pun, jadi tanpa proses argon2id). Pada rute `defineTenantRoute`, otorisasi berjalan di kedua transaksi, sehingga `POST /api/v1/tenants` menulis dua baris decision-log `allowed` per permintaan yang berhasil (satu bila replay idempotensi atau penolakan mengakhirinya di lintasan pertama). `tests/password-hash-outside-transaction.test.ts` gagal pada setiap panggilan hash atau verify di dalam transaksi, kecuali di dalam `new OutsideTransactionWork(...)`.
- **Ambang env** — dibaca lewat `parsePositiveIntEnv`: nilai non-numerik/nol/negatif jatuh ke default disertai `log("warning", ...)`, bukan `NaN` yang membuat `failedLoginCount >= NaN` selalu false dan mematikan lockout secara diam-diam.
- **Env baru** — `TRUSTED_PROXY_ENABLED` (default `false`): `X-Forwarded-For` hanya dipercaya sebagai kunci rate limit bila di-set `true`; selain itu `clientAddress` yang dipakai, supaya penyerang pada topologi terekspos-langsung tak bisa memalsukan header per request untuk selalu dapat bucket baru. `TRUSTED_PROXY_HOP_COUNT` (default `1`) menentukan entri mana yang dibaca: dihitung **dari kanan** sejauh angka itu, karena entri di kiri hop tepercaya Anda ditulis oleh sesuatu yang tidak Anda kendalikan (#438) — sebelumnya entri paling kiri yang dibaca, dan di belakang proxy yang MENAMBAH (bukan menimpa) header itu penyerang bisa memilih bucket-nya sendiri kembali. `AUTH_IP_HASH_SECRET` (opsional) meng-key HMAC `ipHash`; bila kosong/placeholder, kunci acak per proses dipakai (tetap non-reversible, tapi `ipHash` tak bisa dibandingkan lintas restart/instance) dan satu warning ditulis.

### Batas inaktivitas sesi (#1642, S4 dari #1531)

Sebuah sesi berakhir setelah periode tanpa aktivitas, selain pada `expires_at` absolutnya. Batasnya bergantung pada `assurance_level` sesi: **60 menit pada `aal2`** (angka AAL2 NIST SP 800-63B-4) dan **720 menit pada `aal1`**, dapat dikonfigurasi lewat `AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN` (5–60) dan `AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN` (5–1440) — `application/session-idle-policy.ts`. Nilai di luar rentangnya menggagalkan `bun run config:validate` dan jatuh ke default saat runtime (tidak pernah ke "tanpa batas").

- **Ditegakkan dari database di setiap permintaan.** Pemeriksaannya ada di fragmen bersama `sessionCredentialCurrent` yang sudah disematkan setiap pembaca sesi hidup (digerbangi `identity:session-readers:check`), sehingga autentikasi, SSR, daftar sesi sendiri, daftar sesi admin, introspeksi, step-up, pindah tenant, handoff, dan penebusan terdelegasi menolak sesi menganggur dengan cara yang sama. Assurance level selain `aal1` mendapat batas `aal2` yang lebih ketat. Tidak ada cache.
- **Stempel aktivitas bergeser.** `awcms_sessions.last_seen_at` (`sql/484`, `NOT NULL DEFAULT now()`, sehingga baris yang hidup saat deploy memulai jam menganggurnya pada instan migrasi) ditulis ulang oleh `resolveActiveSession` paling sering sekali per menit, dengan jam database di kedua sisi, lewat `FOR UPDATE SKIP LOCKED` sehingga sebuah permintaan tidak pernah mengantre di belakang permintaan lain dari sesi yang sama.
- **Permintaan latar tidak dihitung.** Tick SSE (`tenant-route.ts`, `progress-sse-route.ts`) dan permintaan ber-header `x-awcms-background: 1` (dikirim klien polling admin; ditandai di `src/middleware.ts` lewat `withoutSessionActivity`, `application/session-activity.ts`) tetap diperiksa liveness-nya tetapi tidak menggeser `last_seen_at`; `resolveActiveSession` juga menerima `{ countsAsActivity: false }`.
- **Penolakan idle distempel.** Bila lookup tidak menemukan apa pun, baris belum-dicabut dengan token itu yang menganggur menurut batas saat ini mendapat `revoked_at` (satu pernyataan `SKIP LOCKED` di transaksi permintaan), sehingga melonggarkan env kemudian tidak menghidupkannya kembali.
- **Batasan.** Sesi yang tidak pernah dipakai lagi setelah menganggur tidak distempel, dan batas yang dilonggarkan akan menghidupkannya. Klien yang memegang sesi tanpa memakainya (misalnya BFF di antara kunjungan) mendapat `401` setelah batasnya dan harus masuk lagi.

### Akhiri semua sesi saya di setiap tenant (#1644, S6 dari #1531)

`POST /api/v1/auth/sessions/end-everywhere` mengakhiri setiap sesi hidup orang yang memanggil di **setiap tenant** tempat ia menjadi anggota, kecuali sesi pemanggil, tanpa mengubah kredensial. Swalayan (tanpa body, tanpa parameter yang bisa menyebut orang lain); `Idempotency-Key` wajib (pengulangan memutar ulang jawaban pertama); bila orangnya punya faktor kedua terdaftar, step-up segar diwajibkan (`403 STEP_UP_REQUIRED`, ADR-0058), dan tanpa faktor kedua `currentPassword` wajib dikirim dan diverifikasi (`verifyCurrentPassword`, pola enrolmen #1004). Token pemilihan tenant yang tertunda dibersihkan, dan `sql/485` hanya menerima pemanggil dengan sesi yang epoch-nya terkini. Jawabannya satu angka, `revokedCount`, lintas semua tenant: tidak ada id, nama, atau jumlah keanggotaan tenant yang sampai ke pemanggil, dan token tak dikenal maupun token tenant lain mendapat `401` yang sama.

- `application/end-sessions-everywhere.ts`: menaikkan `awcms_principals.credential_epoch` (setiap sesi lain di setiap tenant ditolak sejak permintaan berikutnya), menstempel ulang sesi pemanggil, lalu memanggil `awcms_end_own_sessions_everywhere` (`sql/485`, dibuat ulang oleh `sql/580`), dengan meneruskan kedua batas idle dari `resolveSessionIdlePolicy()` dalam detik.
- `sql/485`: SECURITY DEFINER, **terikat pada pemanggil** (principal diturunkan dari sesi hidup di tenant transaksi yang hash tokennya diberikan). Untuk setiap identity orang itu ia memindah `app.current_tenant_id` ke tenant tersebut (policy isolasi tenant yang sudah ada mengatur setiap tulis), menstempel `revoked_at` pada sesi hidup kecuali sesi pemanggil, dan menulis satu baris audit `identity_access` / `own_sessions.ended_everywhere` di sana (`revokedCount`, `initiatedHere`; tidak pernah dari mana asalnya), lalu memulihkan tenant pemanggil. Pemilik `awcms_session_containment`: NOLOGIN, tanpa anggota, hanya grant kolom, satu policy baca lintas-tenant yang ditinjau pada `awcms_identities (id, tenant_id, principal_id)`; EXECUTE hanya untuk `awcms_app`. Dipin oleh `security:readiness` (hash body, eksekutor, setelan, grant kolom, policy yang ditinjau, pemilik definer).
- `sql/580` (#1650): lookup pemanggil di dalam definer kini juga menolak sesi yang **idle**, dengan aturan yang sama seperti `sessionCredentialCurrent` di tempat lain (`last_seen_at > now() - batas`; `aal1` memakai batas aal1, level lain memakai batas aal2 yang lebih ketat). Definer tidak bisa membaca environment, sehingga batas operator tiba sebagai dua parameter integer (detik) dan **divalidasi di dalam fungsi** terhadap rentang yang ditegakkan aplikasi (aal1 300-86400, aal2 300-3600; NULL atau di luar rentang kembali ke default 43200 / 3600, tidak pernah ke "tanpa batas"): pemanggil boleh memilih nilai yang lebih ketat, tidak pernah lebih longgar dari batas atas, dan tidak bisa mematikan pemeriksaan. Karena itu signature berubah, dan `sql/580` menghapus overload `(text, text)` dari `sql/485` (ia akan menjadi pintu masuk tanpa cek idle); `security:readiness` gagal bila ada overload lain bernama sama, mem-pin hash body baru, dan role pemilik hanya mendapat SELECT kolom `assurance_level` dan `last_seen_at`. Pemanggil idle mendapat `{0, 0}` yang sama dengan token yang sudah dicabut atau tak dikenal. Jalur aplikasi sudah menolak sesi idle sebelum pemanggilan, sehingga ini pertahanan berlapis.
- **Keputusan terbuka:** sesi pemanggil dipertahankan (seperti `revoke-all`; `POST /auth/logout` mengakhirinya); orang tanpa faktor kedua melakukan re-autentikasi dengan kata sandi. Belum ada tombol di layar admin.

## RBAC/ABAC

`domain/access-control.ts` — `evaluateAccess()`: default deny, deny overrides allow, permission diidentifikasi `module_key.activity_code.action`. `application/access-guard.ts` — `authorizeInTransaction()` adalah satu-satunya chokepoint yang dipanggil setiap route terproteksi.

Status disabled sebuah modul bukan sekadar sinyal UI: `authorizeInTransaction` mengecek `resolveModuleEnabled(tx, tenantId, guard.moduleKey)` (`auth-context.ts`) **sebelum** permission di-lookup, sehingga modul yang dinonaktifkan untuk sebuah tenant ditolak `403 MODULE_DISABLED` apa pun permission yang dipegang aktor, dan penolakannya tetap tercatat di decision log (`matchedPolicy: "module_disabled"`). Karena guard ini dipakai setiap endpoint terproteksi, satu cek ini menutup seluruh endpoint milik modul nonaktif tanpa menyentuh tiap route. `module_management` sendiri `isCore` (tidak bisa dinonaktifkan), jadi tenant tak pernah terkunci dari mengaktifkannya kembali.

## Dynamic ABAC policy evaluator (Issue #179)

Sampai Issue #179, `evaluateAccess` tidak pernah membaca baris `awcms_abac_policies` — otorisasi hanya RBAC + guard bawaan (dan CRUD flat #171 di `/api/v1/abac/policies` menulis tabel yang tak pernah dievaluasi). Issue ini menghubungkan **kebijakan tersimpan** ke chokepoint `authorizeInTransaction` secara **default-deny** tanpa melemahkan guard yang ada. Keputusan penuh (DSL, precedence, cache, dua permukaan) ada di **[ADR-0033](../../../docs/adr/0033-abac-dynamic-policy-evaluator.md)**; ringkasannya:

- **DSL (`domain/abac-policy.ts`).** `conditions` = AST jsonb terbatas: node `allOf`/`anyOf`/`not` dan leaf `{attr, op, value}` atau `{attr, op, valueAttr}` (attr-ke-attr untuk cek kepemilikan). Attribute dari **allow-list server-side** (`subject.*` dari context terautentikasi — bukan body klien; `resource.*` dari `request.resourceAttributes` yang wajib diisi endpoint dari resource nyata; `action`; `env.*` server-derived, `env.ipTrusted` default `false`). Operator: `eq/ne/in/nin/lt/lte/gt/gte/exists` (perbandingan hanya numeric/date). `dsl_version` mulai 1. Parser/validator **fail-closed**; keanggotaan allow-list **own-property saja** (`hasOwnProperty`) agar key prototype (`__proto__`/`constructor`/…) tak lolos.
- **Evaluator (`domain/abac-evaluator.ts`).** Interpreter **murni** atas AST — tanpa `eval`/`new Function`/dynamic import/SQL. `evaluateAccess` memperoleh param opsional ke-5 `abac?: { policies, env }` (setelah `businessScopeFacts` param ke-4); bila absen/kosong → ABAC no-op (semua call site lama ≤4 argumen tak terpengaruh).
- **Precedence (fail-closed).** Setelah guard bawaan (tenant isolation, self-approval, force-decision, business-scope #180) dan filter applicability (nullable = wildcard): (1) **DENY eksplisit menang** — `deny` terpenuhi, kebijakan aktif invalid, atau error evaluasi apa pun → DENY, **sebelum** cek RBAC; (2) **permission RBAC tetap wajib** — `allow` tak pernah menciptakan permission; (3) `allow` sebagai **constraint** — bila ada yang applicable, minimal satu harus terpenuhi, jika tidak → DENY (`abac_allow_unsatisfied`). Enforcement SoD #181 tetap additif setelah keputusan ini.
- **Cache (`application/policy-cache.ts`).** Kebijakan aktif **DSL-managed** dikompilasi sekali per tenant, di-cache in-process **tenant-keyed**, di-invalidasi **di setiap proses** oleh database (Issue #1482, `sql/432`): trigger SECURITY DEFINER pada `awcms_abac_policies` menulis nilai sequence baru ke `awcms_abac_policy_versions` dalam transaksi yang sama dengan setiap INSERT/UPDATE/DELETE/TRUNCATE, siapa pun pelakunya; chokepoint membaca versinya pada query principal (tanpa round trip tambahan) dan hanya menyajikan snapshot cache bila versinya sama. `invalidatePolicyCache` (setelah commit) tinggal optimasi lokal. `queryAndCompile` memfilter `is_active AND is_dsl_managed` — hanya kebijakan DSL yang dievaluasi. Load selalu di `withTenant` (RLS + `awcms_app`). Role runtime hanya bisa membaca tabel versi, tak pernah menulisnya; `security:readiness` mematok trigger, badannya, dan grant serta mem-probe penaikannya.
- **Dua permukaan authoring — hanya DSL yang dikonsumsi.** Baru (DSL, #179): `GET/POST /api/v1/access/policies`, `GET/PUT /api/v1/access/policies/{id}`, `POST /api/v1/access/policies/{id}/{enable,disable}` (guard `identity_access.abac_policies.{read,configure}`, DSL penuh, audited) + `POST /api/v1/access/policies/simulate` (guard `.analyze`, read-only, audit tanpa decision log; subjek asing juga butuh `access_control.read`) + `POST /api/v1/access/evaluate` (mencerminkan keputusan nyata). Permission di-seed `sql/032`, kolom DSL `sql/031`. Lama (#171): `/api/v1/abac/policies` flat — hanya `effect`/`description`/`is_active`, **tak bisa** di-scope/dikondisikan. **Diskriminator `is_dsl_managed`** (`sql/031`, default `false`): baris flat **tidak pernah dibaca evaluator** (kalau tidak, sebuah `deny` flat = wildcard + selalu-benar = men-deny SETIAP request = brick tenant tanpa pemulihan in-band); **hanya** permukaan DSL menyetel `is_dsl_managed = true` (INSERT + UPDATE). Baris flat tetap inert (perilaku pra-#179); invalidasi cache-nya kini no-op defensif; migrasi `sql/031` deploy-safe. **Part B**: validator DSL (`validateAbacPolicyInput`) menolak `deny` yang unscoped + unconditional (`{allOf:[]}`) — footgun deny-semua ditutup di kedua permukaan. Lihat [ADR-0033](../../../docs/adr/0033-abac-dynamic-policy-evaluator.md) §3.
- **Contoh (bukan base).** Base **tidak** menyertakan kebijakan domain. Lima contoh ERP ada di `fixtures/abac-example-policies.json` untuk di-author lewat API.

## Business-scope hierarchy (Issue #180)

Lapis authorization organisasi **generik** di atas tenant + role — membatasi akses berdasarkan hierarki organisasi (legal entity, branch, office, department, cost center, project) tanpa memasukkan entitas domain ERP nyata ke base. Diport dari awcms-mini (Issue #746), **dilucuti** dari segregation-of-duties (SoD, itu Issue #181). Detail penuh: [ADR-0030](../../../docs/adr/0030-business-scope-hierarchy-generic-authorization-layer.md).

- **Referensi generik + capability port.** `scope_type`/`scope_id` adalah referensi generik (bukan FK ke tabel organisasi). Validitas/ancestry di-resolve lewat `BusinessScopeHierarchyPort` (`_shared/ports/business-scope-hierarchy-port.ts`, ADR-0011) yang disediakan sebuah **modul penyedia** capability tersebut. Sejak [ADR-0060](../../../docs/adr/0060-business-scope-hierarchy-provided-by-tenant-admin.md) penyedianya adalah **`tenant_admin`** (`office-scope-hierarchy-port-adapter.ts`): scope type `office` di-resolve terhadap `awcms_offices` (hanya baris hidup — bukan soft-deleted, bukan `inactive` — milik tenant sendiri; berbatas kedalaman/jumlah dan aman-siklus), scope type lain tetap `resolved: false`. Sebelumnya base mengirim resolver **no-op** yang menunggu aplikasi turunan; ADR-0034 menghapus jalur itu, sehingga create assignment menolak `scope_unresolved` untuk SEMUA input di SEMUA deployment. Scope type tenant-wide (`tenant`) tak pernah menyentuh port: service me-resolve-nya intrinsik dan **mewajibkan `scope_id` = id tenant itu sendiri**. `identity_access` tetap mendeklarasikan `capabilities.consumes` `business_scope_hierarchy` (`optional: true` — tenant tanpa office tetap jalan, fail-closed); fixture `tests/fixtures/example-domain-modules/` mengirim resolver dummy untuk ancestry heterogen.
- **Skema (`sql/027`, seed `sql/028`)** — dua tabel tenant-scoped RLS `FORCE`: `awcms_business_scope_assignments` (subject→scope, role opsional, effective dating, `is_temporary`, status active/expired/revoked, grantor/approver/revoker) + `awcms_business_scope_assignment_events` (lifecycle **append-only**). Setiap FK subject/role/actor adalah **FK komposit `(tenant_id, …)`** — RI check PostgreSQL melewati RLS (GHSA-r7cx-c4jh-cvvw/sql/020), jadi FK single-column bisa lintas-tenant walau FORCE aktif; komposit + RLS menutupnya (dibuktikan `tests/integration/business-scope.integration.test.ts` di bawah `awcms_app`).
- **Integrasi `evaluateAccess`.** Parameter ke-4 opsional `businessScopeFacts` (backward-compatible — call site lama tak berubah). Request opt-in lewat `resourceAttributes.requiredScopeType`/`.requiredScopeId` (+ `requiredScopeRelations`, subset `exact`/`descendant`/`ancestor`, default `["exact"]`). Relasi didukung: **exact, descendant, ancestor, tenant-wide** (`scopeType === "tenant"`). Fakta subjek di-resolve dulu (`business-scope-facts.ts`) agar evaluator tetap murni. `authorizeInTransaction` menerima `options.hierarchyPort` opsional untuk me-resolve + thread fakta.
- **Fail-closed.** Unknown scope type / unresolved / stale hierarchy → default-**DENY** untuk aksi high-risk. `resolved: false` ≠ "resolved dengan ancestor kosong": coverage descendant/ancestor hanya dari fakta `resolved`, dan exact-match aksi high-risk butuh `resolved: true` (predikat mutation-tested RED).
- **Effective dating & revocation segera.** `isBusinessScopeAssignmentCurrentlyActive(row, now)` adalah gerbang otoritatif (status = cache). Revoke/expiry berdampak pada keputusan authz berikutnya **tanpa** menunggu job. Job terjadwal `identity-access:business-scope:expiry` (worker) membalik `status` + tulis event/audit sebagai housekeeping.
- **Endpoint** — `GET`/`POST /api/v1/identity/business-scope/assignments` (list/create; create high-risk, `Idempotency-Key` wajib, self-grant ditolak), `POST …/{id}/revoke`. Guard `identity_access.business_scope_assignments.{read,create,revoke}` default-deny; create/revoke/expire diaudit.

## Segregation of duties (SoD, Issue #181)

Lapis pembatas SoD **generik** di atas business-scope hierarchy #180 — deteksi konflik pasangan/kelompok permission + exception/override, default-deny, audit-ready. Diport dari awcms-mini (Issue #746), mengisi seam yang #180 tinggalkan. Detail penuh: [ADR-0031](../../../docs/adr/0031-segregation-of-duties-conflict-enforcement.md).

- **Rule descriptor code-only (#178/#181).** `SoDRuleDescriptor` (`_shared/module-contract.ts`) dideklarasikan `module.ts` modul pemilik (`sodRules`) — pasangan `conflictingPermissionKeys` (≥2), `scopeApplicability` (`same_scope_only`/`global_within_tenant`/`any`), `severity`, `exceptionPolicy`. **Base tidak men-hardcode rule domain**; rule mengalir lewat `listModules()` dari modul domain. Contoh ilustratif (≥5) hidup di fixture test-support `tests/fixtures/example-domain-modules/`, **bukan** modul base. Gate `bun run identity-access:sod-registry:check` (`domain/sod-rule-registry.ts`) memvalidasi registry; drift (duplicate ruleKey/owner mismatch) → CI merah.
- **Matcher murni + dua sumber fakta.** `domain/sod-conflict-evaluation.ts` (tanpa I/O) mendeteksi konflik; fakta subjek di-resolve `business-scope-facts.ts` (`resolveSoDAssignmentFacts`), **menggabung** permission dari assignment business-scope **dan** grant RBAC biasa (`awcms_access_assignments`). `same_scope_only` hierarchy-aware (fakta di ancestor/descendant scope dihitung match); tanpa `requestedScope` → INDETERMINATE (default-deny).
- **Enforcement dua titik.** Assignment-time: `createBusinessScopeAssignment` menolak `sod_conflict`. Action-time (**fail-closed**): `high-risk-sod-guard.ts` di-wire ke `authorizeInTransaction` untuk setiap aksi high-risk (deny-overrides-allow) — konflik diperiksa saat **eksekusi**, bukan hanya assignment.
- **Exception = administrative override tersanksi (`sql/029`).** `awcms_sod_conflict_exceptions` (RLS FORCE): scope-bound, time-bound (`effective_to` NOT NULL), revocable, audit `critical`. **Tidak boleh self-approved** (approver ≠ requester, dicek-ulang dari baris; permission approve khusus). Expired/revoked **segera** tak berlaku (`isSoDConflictExceptionCurrentlyValid`: `effective_to` vs `now`, status hanya cache). FK komposit `(tenant_id, …)` + RLS → exception tenant A tak bisa dipakai tenant B (dibuktikan di bawah `awcms_app`).
- **Decision log append-only.** `awcms_sod_conflict_evaluations` merekam setiap cek (proyeksi aman, tanpa payload). Evaluasi bounded/non-N+1 (query count tetap terhadap ukuran subjek). Job expiry membalik exception `approved` yang lewat menjadi `expired`.
- **Endpoint** — `GET /api/v1/identity/business-scope/conflicts` (preview/log, keyset), `GET`/`POST …/exceptions` (list/request; create `Idempotency-Key` wajib), `POST …/exceptions/{id}/approve|reject|revoke`. Guard `identity_access.business_scope_conflicts.read` + `business_scope_exceptions.{read,create,approve,reject,revoke}` default-deny (seed `sql/030`).

## MFA TOTP, recovery codes, dan step-up (Issue #184)

Diport dari awcms-mini, diadaptasi: mini menggerbangi MFA di balik gate "full-online" (#587) yang **tidak ada** di base ini, jadi feature switch di sini adalah `AUTH_MFA_ENABLED` saja — dan itu hanya menggerbangi permukaan **enrollment**. Challenge login, disable, dan step-up digerakkan **state database** (baris factor `active`), bukan flag, sehingga mematikan flag tak pernah bisa membuat identity yang sudah enroll melewati faktor kedua (fail-closed).

- **Skema (`sql/024`, dipindahkan `sql/114`)** — sejak [ADR-0087](../../../docs/adr/0087-mfa-moves-to-the-principal.md) faktor dan recovery code milik **manusia**: `awcms_principal_mfa_factors` (secret TOTP terenkripsi AES-256-GCM — konstruksi `sql/024` dipakai apa adanya, `status` pending/active/disabled, `last_used_step` untuk anti-replay, `disabled_by_tenant_id` untuk jejak reset administratif) dan `awcms_principal_mfa_recovery_codes` (hash sha256, single-use), keduanya **GLOBAL tanpa RLS** ber-kunci `principal_id`, berdiri di atas empat kontrol pengganti ADR-0085 dan gerbang `bun run identity:principal-access:check`. Tetap tenant-scoped RLS `FORCE`: `awcms_mfa_challenges` (jembatan efemeral password→sesi — satu percobaan login di satu tenant) dan `awcms_tenant_mfa_policies` (keputusan produk sebuah tenant). Kedua tabel `awcms_identity_mfa_*` lama dipertahankan sebagai sejarah, hak `awcms_app` diturunkan ke `SELECT`. Plus kolom assurance di `awcms_sessions` (`assurance_level` aal1/aal2, `last_authenticated_at`, `stepped_up_at`).
- **Persiapan passkey, slice S2 ADR-0168 (`sql/442`, `sql/443`, Issue #1405)** — belum ada permukaan passkey; slice ini hanya mengubah pijakan passkey nanti. **A1:** recovery code milik principal dan tidak menyebut faktor (`factor_id` beserta cascade-nya dihapus); sebuah kode dapat dipakai selama principal punya faktor aktif bertipe apa pun, set-nya diganti saat enrolment faktor pertama dan saat regenerate, dan dihapus hanya bila tak ada faktor tersisa. Migrasinya mempertahankan tepat kode yang dapat dipakai sebelum migrasi berjalan. **A2:** `awcms_sessions` dan `awcms_session_handoff_codes` mencatat `stepped_up_method` (`totp|recovery_code|passkey`, NULL tepat untuk aal1) dan `stepped_up_passkey_id`; `createSessionWithAssurance` menerima `SessionAssuranceGrant`, sehingga sesi aal2 tidak bisa dicetak tanpa menyebut buktinya, dan `stepUpSession` mengganti metode saat refresh. **Q7:** `origin_auth` menerima `passkey`, tidak diproduksi apa pun dan tercantum di `NON_SWITCHABLE_ORIGIN_AUTH`. Tabel kredensial ditunda ke S2b (di bawah), yang menambahkan FK pada `stepped_up_passkey_id` dan menghapus `awcms_sessions_passkey_step_up_unavailable` dalam migrasi yang sama.
- **Tabel passkey, slice S2b ADR-0168 (`sql/472`, Issue #1405)** — hanya skema: masih tanpa endpoint, flag, layar, atau pemanggil (S3 dan seterusnya). **`awcms_principal_passkeys`** GLOBAL tanpa RLS (kredensial milik manusia, ADR-0087) dan berdiri di atas empat kontrol ADR-0085; `awcms_app` memegang `SELECT` plus `INSERT`/`UPDATE` **tingkat kolom** saja dan tanpa `DELETE`, sehingga pemilik, credential id, kunci COSE, algoritma, `backup_eligible` (A6.5), `rp_id`, AAGUID, dan `created_at` tidak pernah bisa berubah setelah registrasi. Trigger penjaga `awcms_principal_passkeys_guard` mencegah `sign_count` turun (lantai di bawah compare-and-set A7, README M2), hanya pernah memperpanjang `gate_eligible_at` (A2/Q6, dinaikkan minimal ke jam DB saat INSERT), tidak pernah menghapus `clone_suspected_at` (A7: tanpa admin clear; CHECK hanya mengizinkannya untuk BE = 0), membekukan baris yang dicabut, dan mencap `created_at`/`updated_at`/`revoked_at`/`clone_suspected_at` dari jam database. `credential_id` unik global, termasuk baris yang dicabut. Sejak audit keamanan PR #1592, kredensial hanya diterima dengan `registration_challenge_id` yang menyebut challenge `register` milik **konteks tenant saat ini**, dikonsumsi dalam 15 menit terakhir, yang identitasnya milik principal yang sama (unik: satu seremoni, satu kredensial), dan `gate_eligible_at` tidak boleh dikosongkan. **`awcms_passkey_challenges`** tenant-scoped di bawah FORCE RLS, terikat ke `identity_id` (bukan `principal_id`: deskriptor tenant-scoped tidak boleh menyebut principal global, ADR-0094) plus sesi yang di-step-up (`step_up`), verifikasi kata sandi yang dituntaskannya (`authenticate`, A9), atau tepat satu dari keduanya (`register`, A8) — jadi challenge tanpa username tidak dapat direpresentasikan (Q3). Saat INSERT penjaga memeriksa setiap rujukan di bawah RLS dan dengan predikat tenant eksplisit: identitasnya milik tenant challenge; sesi masih hidup dan milik identitas itu; challenge MFA masih hidup, milik identitas itu, dan jenisnya cocok (`register` ↔ `enrollment`, `authenticate` ↔ `login`); dan `register` lewat sesi memerlukan `aal2` begitu principal sudah memegang faktor (§5.5; faktor pertama mengikuti re-autentikasi lapisan aplikasi A8). `session_id`/`mfa_challenge_id` adalah rujukan lunak, bukan FK, sehingga menghapus induknya tidak pernah menghapus challenge yang sudah dikonsumsi. Trigger penjaganya membuat challenge sekali-pakai dan selain itu tak dapat diubah, menolak mengonsumsi challenge kedaluwarsa, dan membatasi TTL 15 menit terhadap jam DB saat INSERT. `awcms_app` tidak dapat menghapus challenge; `awcms_worker` membersihkannya berdasarkan `expires_at` (lantai satu hari, di atas plafon TTL) dengan `SELECT` per kolom yang tidak mencakup digest. **Sesi/kode handoff:** FK `…_stepped_up_passkey_fk` (ditambahkan `NOT VALID`: setiap baris sebelumnya NULL) membuktikan kredensialnya ada dan `awcms_session_passkey_owner_guard` membuktikan kredensial itu milik principal baris itu sendiri; ia hanya menyala ketika passkey atau identitasnya berubah, sehingga mencabut passkey tidak pernah membuat sesi yang dinaikkannya tak bisa dicabut (§7). `identity:principal-access:check` menjaga tabel baru dengan allow-list **kosong** sampai S3 menambahkan modul store-nya; `security:readiness` mengunci tiga fungsi, enam trigger (hanya status aktif `O`, dan tanpa trigger lain pada keempat tabel itu), dan grant kolom yang persis (`checkPasskeyStoreGuards`). **Keputusan terbuka:** (1) kalimat A3 "reset tenant-scoped hanya menonaktifkan kredensial untuk tenant pelaku" menuntut penonaktifan per-tenant yang tak dapat diwakili satu kolom `disabled_by_tenant_id`; sampai S5 memutuskan, CHECK membacanya seperti `sql/114` (hanya ada pada baris yang dicabut oleh `admin_reset`, yaitu dicabut untuk semua). (2) dan (3) dari tinjauan S2b — batas kredensial per principal dan handle WebAuthn `user.id` — diselesaikan oleh `sql/550` dan `sql/551` (entri berikutnya).
- **Prasyarat S3 passkey, Issue #1608 (`sql/550`, `sql/551`)** — kontrol database yang diminta tinjauan S2b sebelum endpoint pertama ada; masih tanpa endpoint, flag, layar, maupun pemanggil. **Floor purge:** `awcms_passkey_challenges_worker_purge_floor` adalah policy RESTRICTIVE, khusus `awcms_worker`, khusus DELETE, `USING (expires_at < now() - interval '1 day')`, di-AND dengan policy tenant, sehingga floor retensi A9 berlaku di database dan bukan hanya di deskriptor purge; `security:readiness` mem-pin-nya ke ekspresi kanonik yang persis dan memprobenya (DELETE oleh worker atas challenge yang masih hidup, yang berumur 23 jam, dan yang berumur dua hari, dalam transaksi ber-rollback). **Batas kredensial:** paling banyak **10 aktif** (tidak revoked) passkey per principal, lewat trigger BEFORE INSERT `awcms_principal_passkeys_limit`, yang mengambil `FOR NO KEY UPDATE` pada baris principal sebelum menghitung sehingga registrasi bersamaan mengantre (dibuktikan dengan 16 koneksi paralel); 10 adalah langit-langit database dan konfigurasi S3 boleh memilih lebih rendah. **User handle WebAuthn (A11):** `awcms_principals.webauthn_user_handle` — 32 byte yang dibangkitkan database saat INSERT hanya dari fungsi inti `pg_catalog` (SHA-256 dari tiga `gen_random_uuid()`; tanpa `pgcrypto`, sehingga berfungsi di skema mana pun tempat ekstensi itu berada) (nilai yang dikirim ditimpa), `NOT NULL`, `UNIQUE`, `octet_length BETWEEN 32 AND 64`, immutable bagi semua role lewat trigger, di-backfill untuk setiap principal yang ada, hanya terbaca oleh runtime; ia melekat pada principal (bukan pada kredensial) karena semua kredensial satu akun harus membawa handle yang sama, dan menggantikan UUID principal sebagai `user.id` WebAuthn. **Owner guard:** `awcms_session_passkey_owner_guard` kini juga menolak passkey revoked atau diduga clone pada baris sesi atau handoff BARU, membacanya `FOR SHARE` menurut kunci sehingga step-up yang berpacu dengan revoke berserial di belakangnya (konsumsi handoff yang passkey-nya di-revoke setelah diterbitkan gagal dengan `23514`: S3/S4 harus menjawabnya sebagai "step-up lagi"). **Catatan S3/S4:** batas 10 menghitung setiap kredensial non-revoked, jadi yang diduga clone tetap memegang slot sampai orangnya me-revoke; dan urutan lock adalah baris principal dulu, baru baris kredensial (trigger batas mengunci principal, owner guard mengunci kredensial), sehingga jalur yang mengunci kredensial lalu principal-nya dapat deadlock dengan registrasi. Kedua migrasi memakai `SET LOCAL lock_timeout = '5s'`: gagal cepat lalu dijalankan ulang, bukan membuat semua login mengantre di belakang transaksi yang menganggur. Me-restore atau mengimpor principal dengan trigger menyala membangkitkan ulang semua handle dan mematikan semua passkey (lihat `docs/awcms/restore-drill.md`). `docs/awcms/20_threat_model_security_architecture.id.md` memuat threat model dan matriks izin passkey (A11). **Masih terbuka, sengaja di luar perubahan ini:** penghapusan kredensial revoked (K16: kolom digest dan transisi khusus-penghapusan), overlay per tenant A3/Q6 (S5), serta penegakan dan tes S3 atas `reauthenticateForEnrollment` untuk faktor pertama pada `aal1` (A8).

  Permukaan HTTP dan setiap fungsi yang diekspor `application/mfa.ts` **tetap** ber-parameter `(tenantId, identityId)`: yang pindah penyimpanannya, bukan modelnya — Anda bertindak sebagai anggota sebuah tenant. Hop identitas→principal ber-kunci `(tenant_id, id)`, sehingga id identitas dari tenant lain tidak me-resolve apa pun.

- **Enkripsi secret** — `AUTH_MFA_SECRET_ENCRYPTION_KEY` (32 byte base64), **tanpa default key**: `resolveMfaEncryptionKey` mengembalikan `null` bila hilang/invalid → semua path fail-closed `MFA_MISCONFIGURED`. Backup DB saja tak cukup untuk memperoleh secret. Recovery code berukuran 80 bit (`XXXX-XXXX-XXXX-XXXX`), disimpan satu arah sebagai HMAC-SHA256 di bawah cincin pepper sisi server (`AUTH_MFA_RECOVERY_PEPPER_KEYS`, Issue #1960; tanpa default, fail-closed `MFA_MISCONFIGURED`), diverifikasi via UPDATE CAS, single-use, regenerable, ditampilkan sekali. Kode sebelum #1960 (8 karakter, sha256 tanpa kunci) tetap berlaku sampai diregenerasi.
- **Anti-replay concurrency-safe** — `verifyTotpCode` mengembalikan step absolut; hanya diterima bila `step > last_used_step` DAN advance-nya compare-and-swap (`WHERE ... AND last_used_step < ${step}`). Dua request konkuren pada timestep sama: yang kalah meng-UPDATE nol baris → ditolak sebagai replay. Recovery code dikonsumsi dengan CAS `used_at IS NULL` yang sama. Window drift dibatasi (`AUTH_MFA_TOTP_WINDOW_STEPS`, maks 10).
- **Challenge login dua tahap** — di `login.ts`, cabang MFA hanya tercapai **setelah** password valid (blok deny sudah `return`), jadi tak ada oracle enumerasi baru: penyerang tanpa password tak pernah sampai. Password valid + factor aktif → `401 MFA_REQUIRED` + `mfaChallengeToken` (bukan sesi). `POST /auth/mfa/totp/verify` (publik, diautentikasi kepemilikan token challenge) menyelesaikannya → sesi **aal2**. Semua jalur deny challenge kolaps ke `MFA_CHALLENGE_INVALID`.
- **Enforcement policy tenant (nyata)** — `optional` (default) / `required_for_privileged` (memegang permission non-read apa pun) / `required_for_all` via `PUT /api/v1/auth/mfa/policy` (guard `configure`). Bila policy mewajibkan MFA untuk user yang password-nya valid tapi **belum punya factor**, login tidak menerbitkan sesi penuh: ia mengembalikan `401 MFA_ENROLLMENT_REQUIRED` + `mfaEnrollmentToken` (grant `awcms_mfa_challenges` `purpose='enrollment'`) yang **hanya** mengotorisasi `enroll/start`/`enroll/verify` (header `X-AWCMS-MFA-Enrollment-Token`); enrollment selesai → grant dikonsumsi + sesi `aal2`. Fail-closed tapi self-recoverable (tak ada lockout admin); digerbangi `isMfaFeatureEnabled()`.
- **Asal masuk tetap terbawa setelah faktor kedua** ([ADR-0088](../../../docs/adr/0088-tenant-selection-and-switching.id.md), `sql/1440`) — challenge login mencatat `origin_auth` (`password`, `sso`, atau `switch`), dan `mfa/totp/verify` menuliskannya ke sesi; grant enrolment melakukan hal yang sama lewat `enrollment_origin`. Karena itu masuk lewat SSO tetap menjadi sesi `sso` dan tidak bisa berpindah tenant. Challenge atau grant tanpa asal tercatat menghasilkan sesi `handoff`, yang juga tidak bisa berpindah. Jalur baru yang menerbitkan challenge wajib menyebut asalnya.
- **Faktor baru setelah pemulihan** ([ADR-0209](../../../docs/adr/0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.id.md), Issue #2437, `sql/1420`) — `awcms_principals.mfa_reenrollment_required_at` dipasang oleh replay perubahan MFA. Selama terpasang, login kata sandi, `session/tenant`, `session/switch`, dan callback SSO menjawab `MFA_ENROLLMENT_REQUIRED` dengan grant pendaftaran (asal `sso` untuk callback), apa pun kebijakan tenantnya, dan `403 MFA_DISABLED` bila `AUTH_MFA_ENABLED` mati. Grant `sso` tetap meminta kata sandi saat ini bila orangnya punya identitas di tenant lain. Grant yang terbit sebelum tanda dan tantangan MFA selama tanda terpasang ditolak, dan replay membuang pemilihan tenant yang tertunda. Hanya aktivasi faktor baru yang menghapusnya. Jalur baru yang menerbitkan sesi dari sebuah kredensial harus menerapkan pemeriksaan yang sama, di transaksi yang menulis sesinya.
- **Assurance & step-up** — sesi punya `assurance_level`. `requireStepUp` adalah gate reusable, dipanggil **setelah** `authorizeInTransaction`. `AUTH_MFA_STEPUP_TTL_SEC` pendek & server-controlled. Kenaikan aal1→aal2 **merotasi** sesi (anti-fixation). **Sudah di-wire** ke seluruh aksi high-risk modul ini: self-service `disable`, `recovery-codes/regenerate`, `admin/reset`, dan `PUT policy` (aplikasi ERP turunan memasang `requireStepUp` pada aksi sensitifnya sendiri, #179/#181).
- **Izin yang mewajibkan faktor terdaftar** ([ADR-0141](../../../docs/adr/0141-permissions-may-require-an-enrolled-mfa-factor.id.md), Issue #977 / temuan PS-13) — modul menandai izin `requiresMfaEnrolment: true` di descriptor-nya dan `authorizeInTransaction` lalu menolaknya `403 MFA_ENROLMENT_REQUIRED` bagi siapa pun tanpa faktor **aktif** (faktor yang masih pending tidak dihitung). Ia berjalan hanya setelah allow dan hanya pernah menolak; pemanggil yang tidak punya izinnya tetap menerima `ACCESS_DENIED` biasa. `details.reason` berisi `not_enrolled` (pesan menyebut `/admin/account`), `enrolment_unavailable` (`AUTH_MFA_ENABLED` mati — fail-closed, menyebut administrator), atau `machine_credential` (kredensial tidak pernah dapat memegang faktor). Satu baris decision-log (`mfa_enrolment_required`), status pendaftaran dibaca segar setiap kali (tidak pernah di cache baca otorisasi). Ia **bukan** step-up dan tidak pernah memanggil `requireStepUp`; modul pemilik tetap memegang step-up bersyaratnya. Tanpa migrasi: dideklarasikan di kode, seperti `scope`. Bukan penguncian — pendaftaran tidak butuh izin dan berada di luar chokepoint, dan semua izin tak bertanda tetap berfungsi. `bun run security:readiness` melaporkan pemegang yang belum punya faktor (`warning`) dan deployment tempat tak seorang pun dapat mendaftar (`critical`). Tidak ada modul base yang menyetel tanda; `hr_payroll` akan menyetelnya (daftar di `docs/awcms/hr-payroll.md` §17, PS-13).
- **Lockout per-factor** — `failed_verify_count`/`locked_until` kumulatif (independen source IP & rotasi challenge; `AUTH_MFA_MAX_VERIFY_ATTEMPTS`/`AUTH_MFA_LOCKOUT_MINUTES`), reset saat verify sukses. Factor terkunci kolaps ke `MFA_CHALLENGE_INVALID` (login) / `MFA_LOCKED` (step-up).
- **Pemilihan & perpindahan tenant** ([ADR-0088](../../../docs/adr/0088-tenant-selection-and-switching.md), `sql/115`) — login **tanpa** `x-awcms-tenant-id` menjawab `409 MEMBERSHIP_SELECTION_REQUIRED` + **token seleksi** (≤120 detik, sekali pakai, dua kolom di `awcms_principals`), ditukar di `POST /api/v1/auth/session/tenant` menjadi sesi pada tenant yang **disebut pemanggil** — tanpa daftar keanggotaan, karena membacanya menuntut scan lintas-tenant yang FORCE RLS tolak. `POST /api/v1/auth/session/switch` memindahkan sesi hidup; sesi ber-`origin_auth` `sso`/`handoff` **ditolak** (`SESSION_NOT_SWITCHABLE`), kalau tidak administrator IdP tenant B bisa meng-assert sebuah alamat lalu berpindah ke tenant A. Keduanya melewati `evaluateTenantEntry`, yang menerapkan ulang serviceability, keanggotaan, kebijakan auth, dan **kebijakan MFA tenant tujuan** — tanpa itu perpindahan tenant adalah bypass MFA. Assurance tidak ikut berpindah (sesi baru selalu `aal1`).
  - **Invarian yang wajib dipertahankan:** token seleksi TIDAK PERNAH mengautentikasi `authorizeInTransaction`. Jenisnya dibawa namespace hash (`pt-sha256:`) dan ditolak sebagai pernyataan PERTAMA di gerbang, tanpa satu query pun — `tests/principal-selection-token.test.ts` memerah bila penolakan itu dipindahkan ke bawah.

- **Admin reset** — `POST /api/v1/auth/mfa/admin/reset` guard `identity_access.mfa_admin.reset`, `reason` wajib, **step-up segar wajib**, audit `critical`, **self-reset dilarang**. **Sejak ADR-0087 ia menjangkau KELUAR tenant yang bertindak** (satu-satunya di repo ini): faktornya milik manusia, jadi reset di tenant A mencabut authenticator yang sama di tenant B. Dicatat sebagai `crossTenantReach: true` pada baris auditnya dan `disabled_by_tenant_id` pada baris faktornya — menyatakan BAHWA ia menjangkau keluar, bukan ke mana. Daftar tenant seberang sengaja tidak dibangun: mustahil dibaca di bawah FORCE RLS, dan ia oracle keanggotaan lintas-tenant.

Detail lengkap (auth flow, referensi env, SOP recovery admin, threat model, mapping OWASP ASVS/ISO): [`docs/awcms/mfa-totp-step-up.md`](../../../docs/awcms/mfa-totp-step-up.md), [ADR-0027](../../../docs/adr/0027-mfa-totp-session-assurance-step-up.md), dan [ADR-0087](../../../docs/adr/0087-mfa-moves-to-the-principal.md). Sebelum jendela deploy `sql/114`: `bun run identity:mfa-collisions:preflight` melaporkan setiap manusia yang memegang lebih dari satu faktor hidup, beserta mana yang dipertahankan.

## Verifier passkey (WebAuthn) — ADR-0168 slice S1 (Issue #1405)

**Dikirim mati.** Tiga berkas domain murni dan tidak lebih: tanpa endpoint, tanpa migrasi, tanpa UI, tanpa konfigurasi. Tak satu pun berkas di `src/` mengimpornya, dan `tests/webauthn-verifier.test.ts` memerah begitu ada yang mengimpor — saat itulah `AUTH_PASSKEY_ENABLED` (default `false`) dan review keamanan G7 wajib mendarat, bersama pemanggil pertama di S3. Passkey belum dapat dipakai di deployment ini.

- **`domain/webauthn-cbor.ts`** — subset CBOR yang dibutuhkan WebAuthn (A6.10): integer tak bertanda/negatif sampai 2^53 − 1, byte string dan text string (UTF-8 ketat), array dan map; kedalaman ≤ 4, input ≤ 16 KiB, tanpa panjang tak-tentu, tanpa tag, tanpa float atau simple value, kunci map hanya int/teks, kunci ganda ditolak, byte sisa ditolak. Tidak ada alokasi dari panjang yang dideklarasikan.
- **`domain/webauthn-cose.ts`** — parsing kunci COSE yang terikat ke tepat tiga algoritma (A6.7): −7 ES256 (EC2, P-256, koordinat 32 byte), −8 EdDSA (OKP, hanya Ed25519; y non-kanonik ≥ p ditolak lebih dulu, lalu kunci small-order dicocokkan dengan bit tanda dimasker — runtime sendiri menerima y ≥ p, dan y = p + 1 adalah identitas, #1456 G7 H1), −257 RS256 (RSA 2048–4096 bit, modulus minimal, e = 65537). Signature diserahkan ke `node:crypto`; ECDSA diverifikasi sebagai DER dengan `dsaEncoding: "der"` (A6.8). **Tidak ada aritmetika kurva atau big-integer buatan sendiri (G1)**: titik di luar kurva ditolak runtime saat impor. `supportedCoseAlgorithms()` menguji tiap algoritma lewat round trip sign/verify sungguhan, sehingga algoritma yang tak dimiliki runtime tidak pernah diiklankan. Ed25519 fully-specified (−19) belum didukung (opsional menurut K16 Low).
- **`domain/webauthn-verifier.ts`** — `verifyRegistration` / `verifyAssertion` atas bentuk `PublicKeyCredential.toJSON()`, menerapkan A6.1–A6.10, dan `evaluateSignCount` (A7: keduanya nol diterima; selain itu wajib lebih besar; tidak maju → `counter_quarantine` untuk BE = 0, `counter_synced` untuk BE = 1). Counter baru dinilai setelah signature, sehingga pemalsuan tidak dapat mengkarantina kredensial. `fmt` attestation apa pun diterima; `attStmt` wajib berupa map dan tidak pernah diverifikasi atau dipercaya, `fmt` dikembalikan hanya untuk telemetri.
- **Yang tetap milik pemanggil (stateful, S2+):** konsumsi challenge atomik (digest DAN purpose DAN tenant DAN principal/sesi dalam satu `UPDATE … WHERE`, memakai `challengeDigest` yang dikembalikan), pembaruan counter compare-and-set (`UPDATE … WHERE sign_count < $n RETURNING`), keunikan credential id global dengan galat duplikat seragam, dan galat klien seragam dengan kerja setara (A9). Nilai `reason` hanya untuk log internal dan audit, tidak pernah boleh sampai ke response.

**Gerbang (A10) pada slice ini.**

- **G1** — `tests/webauthn-vectors.test.ts` menegaskan Bun yang berjalan sama dengan pin CI (`1.5.0`) dan ketiga algoritma lulus round trip di sana.
- **G2** — vektor W3C WebAuthn L3 §16 ujung ke ujung (masing-masing dengan hasil kebijakan yang diharapkan, kebenaran signature dibuktikan di bawahnya), dan Wycheproof 100%: ECDSA P-256/SHA-256 DER 484 (174 valid diterima, 310 invalid ditolak, termasuk r = s = 0), Ed25519 210, RSA PKCS#1 v1.5 2048/SHA-256 259. "100%" berarti setiap vektor di berkas itu terklasifikasi benar, bukan bahwa berkas itu mencakup semua kunci lemah: Wycheproof Ed25519 hanya memuat enkode small-order **kanonik**, sehingga identitas non-kanonik (`eeff…7f`) yang ditemukan G7 (H1) tidak pernah teruji di sana; kelas itu punya tesnya sendiri. Asal-usul dan pemeriksaan proyeksi: `tests/fixtures/webauthn/README.md`.
- **G4** — matriks merah: 69 mutasi, masing-masing menghapus atau melemahkan satu cek, semuanya memerahkan minimal satu tes (daftar di PR untuk #1405).
- **G5** — fuzz/property test ber-seed atas dekoder CBOR dan kedua seremoni: tak ada exception yang lolos, tak ada assertion termutasi yang diterima, biaya rata-rata jauh di bawah 1 ms per input (dicetak oleh tes).
- **G6** — tiga berkas, nol dependensi.
- **G3 — BELUM DIVERIFIKASI.** Diferensial parsial dijalankan di luar repo terhadap `@simplewebauthn/server` 13.3.3 (73 kasus: matriks software authenticator plus vektor registrasi W3C). Ada 21 ketidaksepakatan, semuanya terjelaskan: 18 karena verifier ini lebih ketat sesuai kebijakan ADR (`crossOrigin`/`topOrigin`, perubahan BE, AT pada assertion, rawId vs credential id di authData, credential id > 1023, cek bentuk COSE dan kurva, kunci attestation tambahan, byte sisa setelah signature DER, `userHandle` asing), dan 3 karena referensi menolak sebab ia memverifikasi `attStmt` (`packed` dengan signature sampah, `tpm`, `android-key`), yang dilarang A6. **Oracle bukan kebenaran untuk kunci lemah:** setelah G7 H1, `@simplewebauthn/server` 13.3.3 di Bun 1.4.4 dijalankan ulang atas empat enkode Ed25519 non-kanonik — ia meregistrasi keempatnya dan menerima signature konstan R = B, S = 1 untuk 20/20 challenge acak (y = p + 1) dan 4–6/20 (y = p); verifier ini menolak keempatnya saat parsing kunci. Jadi ketidaksepakatan saat kita menolak kunci tidak otomatis harus dijelaskan sebagai kekeliruan kita, dan kesepakatan saat menerima tidak membuktikan kunci itu sah. **Yang masih kurang:** matriks CDP virtual authenticator dan perangkat nyata. Prosedur: di direktori kosong di luar repo, `bun add @simplewebauthn/server`; bangun seremoni dengan `tests/support/webauthn-authenticator.ts` (diimpor lewat path absolut) dan dengan CDP virtual authenticator (`WebAuthn.addVirtualAuthenticator`, ctap2 × internal/usb × UV hidup/mati × resident key hidup/mati) serta authenticator platform dan roaming nyata; berikan tiap response ke kedua verifier dengan ekspektasi yang sama; setiap ketidaksepakatan wajib dijelaskan oleh satu baris kebijakan ADR-0168, selain itu ia cacat. Tidak ada satu pun dari ini yang ditambahkan ke repo.
- **G7** — review orchestrator atas #1456: satu High (H1, kunci Ed25519 small-order non-kanonik diterima) diperbaiki di PR yang sama dengan tes yang memerah bila cek baru dihapus; temuan lainnya menjadi syarat S3 di bawah.

**Syarat S3 (dari review G7; tidak dikerjakan di S1).** S3 tidak boleh menyalakan `AUTH_PASSKEY_ENABLED` sebelum semua ini terpenuhi:

- **M1** — satu pemeta dari setiap `WebAuthnRejectReason` ke satu galat klien seragam dengan kerja setara (A9); panggil `supportedCoseAlgorithms()` saat startup, bukan malas pada permintaan pertama, dan turunkan `pubKeyCredParams` darinya.
- **M2** — predikat compare-and-set A7 wajib `(sign_count < $n) OR (sign_count = 0 AND $n = 0)`, bukan `sign_count < $n` saja (yang menolak setiap passkey tersinkron 0/0), dan wajib ada tes yang membuktikan challenge yang di-replay untuk kredensial 0/0 ditolak oleh konsumsi challenge, karena counter tidak bisa menangkapnya.
- **L1** — batasi dan sanitasi `fmt` sebelum dicatat ke log; `aaguid` tidak pernah menjadi masukan kebijakan (attestation tidak diverifikasi).
- **L2** — S3 memakai `challengeDigest` yang dikembalikan verifier untuk `WHERE` konsumsi; tidak pernah mem-parse ulang `clientDataJSON` dengan parser JSON lain.
- **L3** — signature ECDSA high-S diterima (seperti runtime), jadi bytes signature bukan token unik dan tidak boleh dipakai sebagai token (tidak untuk dedup atau kunci replay).
- **L4** — pin runtime produksi ke Bun CI, atau jalankan `tests/webauthn-*` di job floor CI, sebelum flag dinyalakan, agar G1/G2 berlaku untuk runtime yang benar-benar melayani permintaan.
- **G3 penuh** — matriks CDP virtual authenticator plus perangkat nyata, minimal: Windows Hello (RS256), passkey tersinkron iOS dan Android (BE = 1, counter 0), dan security key perangkat keras (BE = 0, menghitung).

## OIDC/SSO tenant-aware, account linking, dan break-glass (Issue #185)

Diport dari awcms-mini (Issue #590/#591), diadaptasi + dikeraskan. Feature switch `AUTH_SSO_ENABLED` menggerbangi flow login/callback/link/unlink (admin provider/policy CRUD selalu bisa). Konfigurasi provider adalah DATA per tenant, bukan env. Sukses OIDC mencetak **opaque session AWCMS** (bukan ID token sebagai session); authorization tetap lewat RBAC/ABAC/RLS.

- **Skema (`sql/025`)** — empat tabel tenant-scoped RLS `FORCE`: `awcms_auth_providers` (config provider; client secret ciphertext AES-256-GCM ATAU referensi env, tak pernah plaintext), `awcms_tenant_auth_policies` (password/SSO/JIT/break-glass, satu baris per tenant), `awcms_external_identities` (linking di-key `(tenant_id, provider_id, issuer, subject)` — immutable `sub`, tak pernah email; FK komposit terikat-tenant), `awcms_oidc_auth_requests` (jembatan efemeral: `state_hash` bearer, `nonce` + PKCE `code_verifier` plaintext single-use, `redirect_after` tervalidasi). Seed permission `sql/026`.
- **SSRF guard (`lib/auth/ssrf-guard.ts`)** — risiko #1: semua fetch discovery/JWKS/token HTTPS-only, blok private/loopback/link-local/ULA/CGNAT/metadata IPv4+IPv6 (termasuk IPv4-mapped/NAT64), validasi semua hasil DNS sebelum connect, redirect manual + re-validasi tiap hop, timeout + response-size cap. Escape hatch loopback hanya via `AUTH_SSO_ALLOW_INSECURE_HOSTS` (ditolak di produksi). Kebalikan keputusan risk-acceptance mini.
- **Auth Code + PKCE + state + nonce** — `state` bearer di-hash, single-use (`FOR UPDATE` + CAS), TTL pendek, terikat tenant sejak `start`. `code_challenge` S256; `code_verifier` server-side.
- **Validasi ID token fail-closed** (`domain/oidc-policy.ts` + `lib/auth/jwt-verify.ts`) — algorithm allow-list `{RS256, ES256}` yang cocok dengan tipe key (tolak `none` + alg-confusion), signature WebCrypto native (tanpa dependency `jose`), issuer + audience + `azp` + expiry + `iat` + nonce.
- **JWKS/discovery cache** — TTL terbatas + negative-TTL + circuit-breaker keyed `${tenantId}:${providerKey}`, **di luar** transaksi DB. Breaker hanya trip pada kegagalan transport/SSRF.
- **Account linking eksplisit + step-up** — `POST /sso/{providerKey}/link` & `unlink` butuh sesi valid **dan** `requireStepUp` (#184). Identity diambil server-side dari sesi ter-step-up. Tak auto-link hanya karena email sama.
- **Auto-link & JIT default OFF** — auto-link butuh master switch tenant + email verified + domain provider (dan domain policy bila diset). JIT membuat identity baru pada **privilege minimum** (tanpa role).
- **JIT menamai profil dari IdP, tak pernah dari email (Issue #1901).** `jitProvisionIdentity` dulu menulis email login sebagai `display_name`, kolom yang dirender dan dicari layar direktori (`/admin/profiles` ILIKE), padahal identifier di-mask di tempat lain. Kini ia memakai `name` token terverifikasi (atau `given_name` + `family_name`) setelah dinormalisasi `domain/sso-display-name.ts` (karakter kontrol menjadi spasi; semua karakter format seperti override bidirectional, soft hyphen, dan tag bahasa, combining grapheme joiner, dan filler Hangul dibuang, hanya ZWNJ dan ZWJ dipertahankan; spasi dirapatkan; paling banyak 200 karakter; minimal satu huruf atau angka harus tersisa), dan klaim yang memuat `@` ditolak mentah-mentah, diperiksa pada salinan terlipat NFKC sehingga mirip-@ fullwidth dan small ikut terhitung (nilai tersimpan tetap NFC); tanpa klaim yang layak, profil bernama konstanta placeholder `SSO user`. Profil yang tertulis sebelum perbaikan diperbaiki `bun run identity-access:sso-jit-display-name:backfill` (dry-run secara default, `--commit` untuk menulis, `--tenant <kode>` untuk bertahap; berjalan sebagai `awcms_app` di bawah RLS). Ia hanya menulis ulang profil hidup (tidak soft-delete) yang namanya masih sama dengan login identifier-nya (case-fold, trim), tidak pernah diedit (`updated_at = created_at`), akunnya punya tautan SSO yang dibuat dalam 10 menit dari pembuatan akun, dan akunnya TIDAK punya jejak jalur pembuatan lain: tanpa undangan (status apa pun) dan tanpa permintaan self-registration untuk identifier yang sama, dan tanpa permintaan yang menyebut identity yang dibuatnya. Hanya tenant `active` yang dikunjungi kecuali `--include-suspended` diberikan. Tenant yang gagal dilaporkan dengan kelas error dan SQLSTATE-nya, tak pernah pesan. Residual: baris undangan dan registrasi dihapus oleh purge data-lifecycle, jadi untuk akun yang jejaknya sudah hilang jendela 10 menit adalah satu-satunya penjaga. Satu baris audit per penulisan (`sso_jit_profile.display_name_neutralised`) tanpa nilai apa pun, dan job idempoten. Penulisannya sendiri ada di `profile_identity` (`neutraliseLoginIdentifierDisplayNames`, yang menegaskan ulang jaga nama dan belum-diedit di dalam `UPDATE`). **Keputusan terbuka:** placeholder berupa satu konstanta bersama, bukan per pengguna, karena sufiks apa pun harus diturunkan dari alamat atau subject IdP; dan nama IdP asli tak dapat dipulihkan untuk baris lama (hanya ada di token hidup), jadi pengguna mengganti namanya sendiri dari profilnya.
- **Satu normalizer nama tampilan untuk penulis yang tercantum di sini (Issue #1922).** Aturan murninya pindah ke `src/modules/_shared/display-name-normalizer.ts` (agar `profile_identity`, yang tidak boleh mengimpor modul ini, dapat memakainya; `domain/sso-display-name.ts` me-re-export nama lama). Tercakup: JIT SSO dan akses terdelegasi (#1901/#1908), rename mandiri, `PATCH`/`POST /api/v1/profiles` administratif (hanya `displayName`), `displayName` undangan (saat dibuat, dan koreksi invitee saat menerima), dan `displayName` registrasi mandiri PUBLIK (`POST /api/v1/auth/register`); batas 120 pada dua yang terakhir tetap berlaku di atasnya. Aturannya: karakter tak terlihat dan bidi dibuang (termasuk U+2800 dan filler Hangul; ZWJ/ZWNJ dipertahankan), wajib ada huruf atau angka, `@` dan tiruannya ditolak, nilai mentah di atas 1024 unit UTF-16 DITOLAK, bukan dipotong (untuk klaim IdP artinya placeholder), dan `400 VALIDATION_ERROR` dengan pesan tetap yang tidak menggemakan nilai. **Diperluas oleh Issue #1940** ke `legalName` (`party-validation.ts`), `ownerDisplayName` bootstrap tenant, dan `displayName` registri partner (`domain/partner-registration.ts`, batas 160), lewat `normalizeNameAllowingAt`: pembuangan karakter kontrol, bidi, dan tak terlihat yang sama, tetapi hanya nilai berbentuk alamat email yang ditolak dan `@` di tempat lain (nama merek) diterima. **Batas yang disengaja:** nama profil organisasi juga nama tampilan, sehingga `Cafe@Work` ditolak; baris lama yang sudah memuat `@` tidak dimigrasi, dan `PATCH` yang mengirim ulang nama lama itu mendapat `400` sampai nama diubah. Byline PUBLIK (`validatePublicBylineName`, ADR-0109) adalah satu-satunya varian yang disengaja, atas keputusan pemilik: seluruh karakter kontrol (kategori `Cc` penuh: C0, DEL, dan C1) ditolak, karakter bidi dan tak terlihat lainnya DIBUANG, dan hasilnya tetap harus memuat satu karakter dasar yang terlihat (nilai yang hanya berisi joiner, variation selector, tanda gabung, U+2800, atau filler ditolak, bukan dibaca sebagai "tanpa byline"; joiner dan variation selector dipertahankan di dalam nama sungguhan karena aksara, emoji, dan urutan variasi CJK membutuhkannya); nilai berbentuk alamat email (huruf, angka, atau `._%+-` tepat sebelum `@`, lalu domain bertitik, dicek setelah NFKC dan U+3002/U+FF61 dihitung sebagai titik) ditolak, sedangkan handle (`@budi`, `@budi.id`, `Budi (@budi.bsky.social)`) tetap boleh dan ejaan yang disamarkan (`nama (at) domain`) sengaja tidak ditangkap. `null` atau string kosong tetap berarti "tanpa byline"; batas 120 tidak berubah.
- **Akses terdelegasi dan rename mandiri mengikuti aturan yang sama (Issue #1908).** `redeemDelegatedAccess` dulu mengirim `displayName: principal.emailNormalized` ke `materializeMembership`, sehingga partner yang menebus kode tampil, dan bisa dicari, di direktori pelanggan dengan alamatnya. Kini ia menyimpan placeholder bersama `SSO_PLACEHOLDER_DISPLAY_NAME` (`SSO user`): baris principal global tak punya nama, dan menyalin nama profil tenant partner melintasi batas tenant adalah pengungkapan lintas-tenant yang belum diputuskan ADR mana pun. Job backfill mendapat sumber kedua, dipilih dengan `--source sso-jit | delegated | all` (default `all`): profil terdelegasi dipilih lewat `awcms_tenant_users.principal_kind = 'delegated'` sebagai ganti tautan SSO, dengan semua jaga lain sumber SSO tak berubah (profil person hidup, nama sama dengan login identifier, tidak pernah diedit, tanpa jejak undangan atau registrasi) dan aksi audit tanpa nilai `delegated_profile.display_name_neutralised`; baris grant tak diwajibkan karena purge lifecycle menghapusnya seiring waktu. `PATCH /api/v1/auth/profile` kini melewatkan nama lewat `normalizeOwnDisplayName` (normalizer SSO: karakter kontrol dan tak terlihat dibuang, minimal satu huruf atau angka, tanpa `@` atau mirip-@, paling banyak 200 karakter) dan menjawab `400 VALIDATION_ERROR` dengan satu pesan tetap tanpa menggemakan nilainya, sehingga orang tak bisa lagi mengetik alamatnya kembali ke kolom itu. **Keputusan terbuka:** placeholder terbaca `SSO user` juga untuk partner terdelegasi (satu konstanta bersama sesuai keputusan; label khusus adalah perubahan satu baris).
- **Break-glass** — di-enforce saat SAVE policy (`saveTenantAuthPolicy`): `sso_required`/`password_login_disabled` butuh ≥1 owner break-glass aktif, else `409 BREAK_GLASS_REQUIRED`. Login-time `isPasswordLoginDisabledForIdentity` (digerbangi `isSsoEnabled`, dijalankan **sebelum** cabang MFA) menolak password-login non-break-glass. Outage IdP tak memblok break-glass.
- **Break-glass, sisi kedua (drift setelah save).** Jaminan di atas adalah jaminan **saat simpan**, dan eligibility bukan properti policy — ia properti `awcms_identities`/`awcms_tenant_users`. Menonaktifkan identity itu lewat `PATCH /api/v1/users/{id}` (atau mencabut membership-nya) membuat policy yang tersimpan menjadi salah **tanpa policy-nya pernah disentuh**, lewat aksi administrasi user biasa yang tak terlihat berkaitan dengan SSO. `scripts/security-readiness.ts` `checkSsoBreakGlassReady` (critical) menutup itu: menurunkan ULANG eligibility tiap tenant aktif dengan `fetchEligibleBreakGlassIdentityIds` + `evaluateBreakGlassRequirement` yang **sama** (bukan salinan aturan), satu `withTenant` per tenant karena tabel policy FORCE RLS, tanpa cap. Terbukti lewat mutasi: mengganti hitungan eligible dengan `breakGlassIdentityIds.length` memerahkan 4 test integrasi. Lihat [`docs/awcms/oidc-sso.md`](../../../docs/awcms/oidc-sso.md) §4.
- **Admin & audit** — provider CRUD (`sso_providers.{read,create,update,delete}`) & policy (`sso_policy.{read,update}`), soft delete, audit high severity (link/unlink/provider/policy/JIT/login outcome) tanpa token/claim/secret mentah.

Detail lengkap (auth flow, setup provider, break-glass SOP, privacy mapping, threat model): [`docs/awcms/oidc-sso.md`](../../../docs/awcms/oidc-sso.md) dan [ADR-0028](../../../docs/adr/0028-oidc-sso-tenant-aware-account-linking-break-glass.md).

## Kebijakan kata sandi (Issue #1961, A-SEC-09)

Satu validator bersama, `validateNewPassword` di `src/lib/auth/password-policy.ts`,
memegang aturan untuk setiap jalur yang membuat atau mengganti kata sandi. Tidak
ada rute yang mengulang angkanya. Angkanya ada di
`src/lib/auth/password-requirements.ts` (`MIN_PASSWORD_LENGTH`, satu-satunya
definisi di bawah `src`, dan `MAX_PASSWORD_LENGTH`), yang boleh diimpor skrip
peramban tanpa ikut membundel daftar blokir.

- **Panjang** (keputusan pemilik 2026-12-12, mengacu NIST SP 800-63B-4): minimal
  **12** karakter untuk akun **tanpa** MFA, minimal **8** untuk akun **dengan**
  faktor MFA aktif, maksimal **128** untuk semua. Panjang dihitung dalam code point
  Unicode. Maksimum diperiksa pertama dan tanpa mengiterasi input, dan
  `hashPassword` sendiri menolak input di atas maksimum, sehingga argon2id tidak
  pernah menerima kata sandi berukuran berlebih.
- **Minimum mana yang berlaku** ditentukan status MFA akun, yang dinyatakan
  pemanggil secara eksplisit (`mfaEnrolled` adalah field wajib, tanpa nilai
  bawaan). Jalur yang tidak bisa menunjukkan faktor terdaftar memakai 12:
  setup tenant pertama dan pembuatan tenant platform
  (`validateSetupInitializeInput`), serta penerimaan undangan (akunnya belum ada;
  faktor MFA lintas-tenant milik orang yang sudah punya akun di tempat lain
  sengaja tidak ditanyakan). Reset kata sandi dan ganti kata sandi sendiri
  membaca `getMfaStatus` untuk akun yang teridentifikasi.
- **Ditolak juga**: kata sandi yang sama dengan identifier login akun
  (case-insensitive, setelah trim) dan kata sandi umum. Pemeriksaan kata sandi
  umum memakai daftar yang dibundel lokal (`src/lib/auth/password-blocklist.ts`,
  `Set` yang dibangun sekali saat dimuat, pencarian O(1), **tanpa panggilan
  jaringan**) ditambah aturan struktural: satu karakter berulang, deret berurutan
  (`12345678`, `abcdefgh`), blok pendek yang berulang (`abcabcabc`), baris
  keyboard, dan kata dasar dalam daftar yang hanya diikuti angka atau tanda baca
  (`dragon2024!`). Daftarnya adalah set awal tulisan tangan, bukan daftar top-N
  terbitan siapa pun; menggantinya hanya perubahan data.
- **Di mana tiap jalur menerapkannya**: setup dan pembuatan tenant di dalam
  `validateSetupInitializeInput` yang murni; reset di `completePasswordReset`,
  setelah token menyebut akunnya dan sebelum apa pun di-hash atau ditulis, jadi
  kata sandi yang ditolak tidak menghabiskan tautan; ganti kata sandi sendiri di
  `changeOwnPassword`, setelah kata sandi saat ini terbukti (teks penolakan
  menyebut minimumnya, jadi menjalankannya lebih awal akan membuat pemegang sesi
  yang tidak tahu kata sandinya bisa mengetahui apakah MFA aktif); penerimaan
  undangan di `acceptInvitation`, tempat pertama yang tahu identifier login yang
  diundang. Validator rute (`validateCompleteResetInput`,
  `validateCredentialChangeInput`, rute accept) hanya menjalankan
  `checkPasswordBounds` yang bebas-konteks (ada, paling banyak 128).
- **Satu bentuk galat**: setiap penolakan adalah `400 VALIDATION_ERROR` dengan
  entri `details` `{ field, message }` untuk field kata sandi, satu redaksi per
  alasan di semua jalur, tidak pernah menggemakan nilainya. Reset atau undangan
  yang tokennya hidup dan kata sandinya ditolak menjawab `VALIDATION_ERROR`,
  bukan galat tautan-tidak-valid yang generik, sehingga pembedaan itu terlihat
  oleh pemegang token yang hidup; halaman publik tidak membaca apa pun dari
  body dan menampilkan satu kalimat tetap yang benar untuk keduanya.
- **Registrasi** tidak punya kata sandi (akun dibuat dengan kata sandi yang tak
  bisa dipakai dan tautan reset dikirim), jadi tercakup lewat jalur reset.

## Password reset lewat email (Gelombang 2 delta auth)

Diadaptasi dari awcms-micro Issue #496. Dua endpoint publik + dua halaman:
`POST /api/v1/auth/password/forgot`, `POST /api/v1/auth/password/reset`,
`/forgot-password`, `/reset-password`.

- **Skema (`sql/073`)** — satu tabel tenant-scoped RLS `ENABLE`+`FORCE`:
  `awcms_password_reset_tokens` (`token_hash` sha256 dari 32 byte CSPRNG —
  token mentah TIDAK PERNAH disimpan, `expires_at`, `used_at` untuk single-use).
  Grant `awcms_worker` hanya `SELECT, DELETE` (mesin purge `data_lifecycle`
  `generic`; worker tak pernah menerbitkan maupun menebus token).
- **Aman terhadap enumerasi akun, secara konstruksi** — `requestPasswordReset`
  mengembalikan `outcome: "ineligible"` yang **identik** untuk identifier tak
  dikenal, identity/tenant-user non-aktif, tenant non-aktif, identity SSO-only,
  dan identifier yang bukan alamat email; route selalu membalas 200 dengan body
  yang sama. Perbedaannya hanya hidup di audit log (tenant-scoped, RLS,
  tak pernah jadi bagian response). `login.ts` sudah memakai prinsip yang sama
  untuk 401-nya. WAKTUNYA juga sama: akun yang memenuhi syarat memakan beberapa
  milidetik lebih lama, jadi jawaban dikirim pada kelipatan 500 ms
  (`ANSWER_STEP_MS`, `lib/security/paced-response.ts`), setelah transaksinya
  selesai.
- **Sisi gagal juga generik** — `PASSWORD_RESET_INVALID` untuk not-found,
  expired, already-used, identity dinonaktifkan setelah token terbit, dan
  password-login dimatikan setelah token terbit. Endpoint ini karena itu bukan
  oracle status token.
- **Jawaban sama untuk tenant tak dikenal.** Id tenant yang tidak ada mendapat,
  di rute undangan, pemulihan kata sandi, dan registrasi, status dan body yang
  didapat tenant yang dikenal untuk token atau alamat tak dikenal. Tidak ada tenant
  untuk mencatat auditnya, jadi kejadiannya masuk log sebagai `…unknown_tenant`
  (`application/public-auth-audit.ts`).
- **Single-use di DATABASE, bukan di JS** — pembacaan token memakai
  `FOR UPDATE`. Tanpa row lock, dua penebusan link yang sama sama-sama membaca
  `used_at IS NULL` dan **keduanya** berhasil me-reset password (terbukti merah
  saat mutasi di `tests/integration/password-reset.integration.test.ts`). Pola
  yang sama dengan counter anti-replay MFA (#184).
- **Menghormati policy SSO-only** — `isPasswordLoginDisabledForIdentity`
  dicek di JALUR PERMINTAAN **dan** dibaca ULANG saat penebusan, jadi link yang
  masih hidup tidak selamat dari tenant yang mematikan password login. Tanpa
  ini, reset password adalah cara resmi tanpa autentikasi untuk membuat password
  yang berfungsi pada tenant yang sengaja mematikannya.
- **Reset mencabut SEMUA sesi** — `revokeAllSessionsForIdentity`; sesi `aal2`
  ikut mati karena `mfa-session-assurance.ts` memperlakukan `revoked_at` sebagai
  hilang. Lockout (`failed_login_count`/`locked_until`) dibersihkan: pemegang
  link sudah membuktikan kendali atas mailbox.
- **Pengiriman lewat capability port** — `identity_access` TIDAK menulis ke
  `awcms_email_messages` (tabel milik `email`, ADR-0013 §6; original micro
  menulis langsung). Port `auth_notification`
  (`_shared/ports/auth-notification-port.ts`), adapter dimiliki `email`, di-wire
  di composition root (route). Bukan `dependencies`: `email` sudah bergantung
  pada `identity_access`, jadi arah sebaliknya akan menutup siklus.
  Tenant tanpa template `auth.password_reset` aktif → `delivery_unavailable`
  (warning di log + audit), response tetap generik.
- **Akun tanpa kotak surat** — operator mencetak tautan sekali pakai yang sama di
  server dengan `bun run identity:reset-link --tenant=<kode> --user=<id pengguna tenant>`
  (`issueOperatorResetLink`, ADR-0209). Penolakannya sama dengan rute publik, dan
  peristiwa audit `critical` `password_reset_link_issued` ditulis tanpa tautannya.
- **Link** — `${APP_URL}/reset-password?token=…&tenantId=…`, atau satu `?p=`
  opaque AES-256-GCM bila `AUTH_URL_PARAM_ENCRYPTION_KEY` diset
  (`lib/security/secure-url-params.ts`). Fallback plain bukan kelemahan: token
  sudah 256-bit CSPRNG dan tenant id bukan rahasia.
- **Rate limit + Turnstile** — per `clientIp:tenantId` pada KEDUA endpoint,
  dicek sebelum menyentuh DB; Turnstile memakai action `password_reset` sendiri
  (token dari form login tidak bisa di-replay ke sini).
- **Seam challenge (Issue #1353)** — Turnstile adalah provider pertama di
  belakang seam challenge form publik. Modul mendeklarasikannya di descriptor
  (`publicFormChallengeProviders`, `infrastructure/turnstile-challenge-provider.ts`),
  dan setiap rute pra-sesi (login x2, register, forgot, reset, terima undangan,
  setup) memanggil `enforcePublicFormCaptcha` alih-alih Turnstile langsung.
  Kontrak terbit tak berubah (`turnstileToken`, `TURNSTILE_REQUIRED` /
  `TURNSTILE_INVALID`); field netral `challenge*` ikut dibaca. Lihat
  `docs/awcms/public-form-challenge.md`.

## Self-registration ber-persetujuan admin (Gelombang 2 delta auth)

Diadaptasi dari awcms-micro. `POST /api/v1/auth/register` (publik) +
`/register`, antrean `/admin/registrations`, dan tiga endpoint admin
(`GET /api/v1/registration-requests`, `.../{id}/approve`, `.../{id}/reject`).

- **MATI secara default** (`AUTH_SELF_REGISTRATION_ENABLED`, `sql/074`–`075`).
  Endpoint publik yang selalu hidup dan menulis baris adalah permukaan spam yang
  akan diwarisi SETIAP deployment. Saat mati endpoint menjawab `404` — jawaban
  yang sama dengan rute yang tidak ada, jadi saklarnya tak bisa ditemukan lewat
  probing. Ini gerbang tingkat DEPLOYMENT (seperti `AUTH_MFA_ENABLED`), jadi
  menyalakannya membuka registrasi untuk SEMUA tenant; granularitas per-tenant
  adalah follow-up yang dicatat, bukan yang dipura-purakan ada.
- **Tidak pernah membuat akun.** Submit publik hanya menulis baris `pending` di
  `awcms_registration_requests`; ia menolak field privilese apa pun (`roleIds`,
  `status`, `tenantUserId`) dan TIDAK menerima password sama sekali.
  Validator mengembalikan tepat dua field, dan itu ditegakkan dua arah (runtime
  key-set + struktural "field apa saja yang dibaca dari body").
- **Alamatnya harus bisa dijangkau surel** (Issue #2260,
  `domain/new-account-address.ts`): yang diminta peramban dari
  `<input type="email">`, ditambah titik sebelum `@` hanya di antara karakter
  lain dan domain yang memuat titik. Undangan mengikuti aturan yang sama.
  Pemulihan kata sandi tetap memakai pemeriksaan yang lebih longgar
  (`isMailableLoginIdentifier`), jadi akun yang sudah memakai alamat bentuk lain
  tidak terkunci.
- **TIDAK menyimpan kredensial — menyimpang dari micro secara sengaja.** Versi
  micro menyimpan hash argon2id yang dipilih penyubmit anonim tak terverifikasi
  untuk akun yang mungkin tak pernah ada. Di sini approval membuat identity
  dengan **password tak terpakai** (hash dari 32 byte CSPRNG yang langsung
  dibuang) lalu menerbitkan link password-reset lewat jalur `requestPasswordReset`
  yang sama dengan `/forgot-password`. Pelamar membuktikan kendali mailbox
  sebelum bisa masuk; request yang ditolak/terbengkalai tak meninggalkan
  kredensial apa pun; dan banjir spam tak lagi berarti banjir hash argon2id.
- **Aman terhadap enumerasi.** Alamat yang sudah punya akun, request yang sudah
  pending, tenant non-aktif, dan request baru semuanya membalas 200 identik.
  "Alamat ini sudah terdaftar" adalah kalimat paling berguna yang bisa didapat
  penyerang di sini — justru itu tak pernah diucapkan. Audit mencatat mana yang
  terjadi (TANPA alamatnya, untuk submit yang gagal). Jawaban dikirim pada
  langkah 500 ms yang sama dengan `/password/forgot`.
- **`approve` dan `reject` permission TERPISAH** (`registration_requests.*`,
  activity baru — `access_control` adalah katalog RBAC, bukan otoritas menerima
  orang; `/api/v1/users` di repo ini read-only, jadi approval adalah jalur admin
  PERTAMA yang memunculkan identity). Hanya salah satunya membuat akun.
- **Approval anti-balapan.** Baris dikunci `FOR UPDATE` dengan predikat
  `status = 'pending'`. Tanpa lock, dua reviewer bersamaan memicu 23505 di
  tengah transaksi → 500 bagi reviewer yang tak salah apa-apa; dengan lock yang
  kedua dapat `not_found` → 404 yang bersih. Terbukti lewat mutasi.
- **`roleIds` opsional dan default kosong** — approval tak pernah memberi role
  diam-diam. Role tak dikenal menolak SELURUH approval, bukan memberi subset.
- **Reject tak memberi tahu siapa pun** — email penolakan mengonfirmasi ke
  penyubmit anonim bahwa tenant ini ada dan me-review mereka, yaitu justru
  pengungkapan yang ditolak endpoint publiknya.
- Baris ter-review dipurge mesin `data_lifecycle` GENERIC (default 90 hari,
  lantai 7 hari agar audit `registration_approved` masih menunjuk sesuatu);
  grant worker `SELECT, DELETE` saja.

## Layar admin `/admin/security` (Gelombang 2 delta auth)

Endpoint policy autentikasi sudah ada sejak #184/#185; **layarnya belum**, jadi
sampai sekarang satu-satunya cara mengubah policy tenant adalah `curl` tangan.

- **Tidak menambah enforcement apa pun.** Setiap mutasi mem-POST ke endpoint
  asli (`PATCH /api/v1/auth/sso-policy`, `PUT /api/v1/auth/mfa/policy`) dan
  mewarisi guard ABAC, aturan break-glass, serta baris auditnya. Pengecekan
  permission di halaman itu UX belaka.
- **Gate memakai kunci permission PERSIS milik endpoint**, termasuk
  `mfa_admin.reset` sebagai gate BACA MFA — terlihat seperti salah tapi memang
  itu yang diminta `GET /api/v1/auth/mfa/policy`. Mengarang `mfa_admin.read`
  yang tak di-seed migrasi mana pun = jebakan latent-authz yang sudah dua kali
  menggigit repo ini; `tests/admin-security-page-contract.test.ts` memerahkan
  3 test bila kunci halaman menyimpang dari kunci endpoint.
- **Postur deployment ditampilkan read-only** (profil online-security,
  Turnstile, saklar MFA/SSO). Tanpa itu, policy tenant tak bisa dinilai:
  `ssoRequired` saat `AUTH_SSO_ENABLED=false` menghasilkan tenant yang tak bisa
  login sama sekali — kontradiksi yang sekarang muncul sebagai peringatan,
  bukan diam. Tak ada nilai secret yang dirender.
- **Picker break-glass memakai IDENTITY id**, bukan tenant_user id (kolom
  policy menyimpan identity id; keduanya uuid, jadi salah pilih akan diterima
  endpoint lalu disaring jadi daftar kosong — no-op senyap tepat di tempat
  operator berusaha menjaga dirinya tetap bisa masuk). `listBreakGlassCandidates`
  memakai predikat yang identik dengan `fetchEligibleBreakGlassIdentityIds`;
  `tests/integration/admin-security-policy.integration.test.ts` mengikat
  keduanya (identity non-aktif, membership non-aktif, identity locked, lintas
  tenant).
- **`409 BREAK_GLASS_REQUIRED` ditampilkan spesifik**, bukan dikolaps jadi
  "gagal menyimpan": pemanggilnya admin terautentikasi yang sudah memegang
  `sso_policy.update`, jadi tak ada yang bocor — sementara pesan generik akan
  membuatnya mencoba ulang perubahan yang tak akan pernah diterima server.
- CRUD provider OIDC tetap API-only (daftar read-only di layar). Form yang
  mem-POST client secret layak jadi perubahan tersendiri.

## Kredensial mesin + introspeksi sesi (ADR-0049)

Fitur fondasi PERTAMA yang dirintis langsung di repo ini di bawah pembekuan
[ADR-0047](../../../docs/adr/0047-mini-micro-frozen-foundation-built-here.md) —
dan karenanya tercatat sebagai divergence di `awcms-family-compatibility.yaml`.
Skema: `sql/082` (tabel + kolom `machine_credential_id` pada decision log),
`sql/083` (permission).

**Masalah yang ditutupnya.** Satu-satunya bearer yang diterima repo ini adalah
token **sesi** ber-hash. Sebuah build tidak bisa memegangnya: sesi kedaluwarsa,
dicabut seluruhnya saat password reset (`sql/073`), dan dirotasi step-up MFA
(`sql/024`). Akibatnya `awcms-astro` tidak bisa menarik kontennya sendiri.

**Bentuknya.**

- `awcms_machine_credentials` — tenant-scoped, `FORCE` RLS, terikat komposit
  `(tenant_id, tenant_user_id)` ke satu **service account** yang sudah ada.
- Token: `awcmsm_<tenantIdHex32>_<rahasia>`; **membawa tenant-nya sendiri**,
  jadi klien build cukup satu env var dan header tenant tidak relevan untuknya
  (header yang berbeda diabaikan — token yang menang).
- Hash disimpan di ruang nama `mc-sha256:`. `hashSessionToken()`
  **men-dispatch** berdasarkan prefix token, sehingga 183 rute yang sudah
  memanggilnya di antara `resolveAuthInputs` dan `authorizeInTransaction`
  mendapat perilaku ini tanpa perubahan tanda tangan.
- **MENGAUTENTIKASI, tidak pernah MENGOTORISASI**: setelah prinsipal resolve,
  rantai module-enabled → RBAC → ABAC → decision log → SoD berjalan apa adanya.
- **Baca-saja**, ditegakkan SEBELUM izin dilihat: hanya action `read`. Token
  yang bocor tak bisa mengubah apa pun walau service account-nya `owner`.
- **Menyempitkan, tak pernah melebarkan**: izin efektif = irisan
  `allowed_permission_keys` dengan izin service account.
- `expires_at` wajib (maks 365 hari), pencabutan berlaku di permintaan
  berikutnya, `last_used_at` disegarkan paling sering sekali per jam.
- **Deaktivasi service account langsung mematikan kredensialnya** — jalur mesin
  mensyaratkan `awcms_tenant_users.status` DAN `awcms_identities.status` aktif,
  sengaja lebih ketat dari jalur sesi (yang tidak memeriksa keduanya, tetapi
  dibatasi masa berlaku sesi). Tanpa itu, "nonaktifkan akun ini" akan diam-diam
  meninggalkan kunci yang masih bekerja selama berbulan-bulan, karena tidak ada
  apa pun yang mencabut kredensial saat akun dinonaktifkan.
- Decision log mencatat **kredensial mana** yang bertindak, bukan hanya akunnya.

**Endpoint.** `GET`/`POST /api/v1/access/machine-credentials`,
`POST /api/v1/access/machine-credentials/{id}/revoke` (permission
`identity_access.machine_credentials.read`/`create`/`revoke`). Plaintext token
hanya muncul **sekali** saat penerbitan (respons 201-nya `private, no-store` —
satu-satunya respons di sistem ini yang badannya membawa kredensial hidup);
tidak ada endpoint yang bisa mengembalikannya lagi — dan penerbitan sengaja **tidak** ber-`Idempotency-Key`,
karena me-replay-nya berarti menyimpan token plaintext di
`awcms_idempotency_keys`.

**`GET /api/v1/auth/session`** — introspeksi sesi untuk BFF lintas-origin
(ADR-0045). Klaim aman saja (`identityId`, `tenantId`, `displayName`, `roles`,
`assuranceLevel`, `expiresAt`, `scopes`), **tanpa** identifier mentah yang
`GET /auth/me` kembalikan. Satu bentuk 401 untuk semua kegagalan — termasuk
saat kredensial mesin yang disodorkan, supaya endpoint ini tak bisa dipakai
mengklasifikasi bearer. `private, no-store` di setiap jalur, dibatasi laju
per sumber.

**Jebakan yang ditemukan saat membangunnya.** `Bun.SQL` **tidak** mem-bind array
JS sebagai array Postgres: `${["a","b"]}` sampai ke server sebagai teks `a,b`
(22P02 "malformed array literal"), dan bentuk satu elemen paling berbahaya
karena tiba sebagai `a` yang terlihat seperti string biasa. Pakai
`toPostgresTextArray(...)::text[]`.

## Handoff sesi untuk BFF (ADR-0050)

Skema: `sql/088` (`awcms_bff_clients` + `awcms_session_handoff_codes`).

**Masalah yang ditutupnya.** ADR-0049 menyelesaikan setengah pertanyaan: BFF
yang SUDAH memegang token sesi bisa menanyakan "sesi ini milik siapa". Yang
belum terjawab adalah dari mana token itu datang. Cookie `awcms_session` milik
origin `awcms`; browser di origin `awcms-astro` tidak akan pernah mengirimnya,
dan tidak boleh — itu batas origin yang bekerja, bukan celah yang perlu
ditambal.

Jalan pintas yang jelas (form login di `awcms-astro` yang mem-proksi
`POST /api/v1/auth/login`) ditolak dua kali: password melintasi repo yang bukan
identity store, dan **login di sini bukan satu langkah** — ia bisa membalas
`401 MFA_REQUIRED`, mengalihkan ke provider OIDC tenant, atau menuntut token
Turnstile. Mem-proksinya berarti salinan kedua dari alur MFA, callback OIDC, dan
widget Turnstile di repo kedua.

**Bentuknya.** Dua endpoint, dua prinsipal berbeda:

- `POST /api/v1/auth/session-handoff/issue` — **manusia yang sudah login**
  meminta kode sekali-pakai (≤60 detik). Self-service, bukan ber-permission:
  identitas dan assurance diambil dari SESI, tak pernah dari body, jadi pemanggil
  hanya bisa mencetak kode untuk dirinya sendiri. Mengarang permission di sini
  adalah jebakan latent-authz yang repo ini sudah kirim dua kali.
- `POST /api/v1/auth/session-handoff/redeem` — **klien terdaftar**, server-ke-server,
  dengan client secret. Satu-satunya endpoint di repo ini yang diautentikasi
  begitu (`defineClientCredentialTenantRoute`): ia adalah permintaan yang
  MEMPEROLEH sesi, jadi belum ada sesi untuk disodorkan. Bukan kredensial mesin
  juga — itu baca-saja secara konstruksi, dan prinsipal baca-saja yang bisa
  mencetak sesi manusia adalah jalur eskalasi.

**Yang mengikat keamanannya.**

- **Allow-list `redirect_uri` cocok-persis.** ADR-0050 menamai open-redirect di
  sini sebagai cara desain ini gagal. Bukan prefix (`https://app.example.com`
  ber-prefix-sama dengan `https://app.example.com.evil.test`), bukan pula
  origin (penyerang yang bisa memilih path di origin yang diizinkan sudah
  cukup). Query dan fragment DITOLAK, bukan dibuang.
- **Kode tidak membawa token.** Barisnya menyimpan `identity_id` + assurance
  yang login benar-benar CAPAI; redeem mencetak sesi baru lewat
  `createSessionWithAssurance`. Tidak ada kredensial hidup tersimpan selain
  hash satu-arah kodenya sendiri — dan assurance tak pernah naik, jadi login
  `aal1` tak bisa dicuci jadi sesi `aal2`.
- **Sekali pakai di bawah konkurensi.** Klaimnya `UPDATE … WHERE redeemed_at IS
NULL RETURNING …`, primitif mutual-exclusion tabel ini. Versi
  baca-lalu-tulis membiarkan dua redemption serentak dua-duanya berhasil —
  dibuktikan MERAH di `tests/integration/session-handoff.integration.test.ts`.
- **Baris terpakai DISIMPAN, tidak dihapus.** Replay dijawab dari bukti, bukan
  dari ketiadaan bukti: baris yang dihapus dan kode yang tak pernah ada tak
  bisa dibedakan.
- **Satu jawaban untuk semua kegagalan** (`401 HANDOFF_REJECTED`), termasuk body
  cacat. Bedanya dicatat di audit trail; memberikannya ke pemanggil memberi tahu
  pemegang kode curian apakah kode itu pernah sah.
- TTL ≤60 detik ditegakkan **CHECK database**, bukan hanya konstanta TypeScript.

**Jebakan yang ditemukan saat membangunnya.** `created_at` DEFAULT `now()`
adalah instant MULAI TRANSAKSI, sedangkan `expires_at` diturunkan dari jam
aplikasi — dua jam berbeda, sehingga CHECK `expires_at <= created_at + 60 detik`
menolak kode yang sepenuhnya normal begitu transaksi sudah terbuka sesaat.
Aplikasi menulis KEDUANYA dari satu jam. Ditemukan oleh integration test, bukan
oleh pembacaan.

**Yang masih milik `awcms-astro`:** rute `/internal/login`, penyimpanan sesi BFF
server-side, cookie portal, CSRF, dan pemanggilan introspeksi per permintaan.
Sisi `awcms` sudah lengkap.

## Undangan (Gelombang 4, ADR-0082)

Arah yang berlawanan dengan self-registration: registrasi adalah **tarik**
(orang asing meminta, admin memutuskan), undangan adalah **dorong** (admin
menawarkan, orang asing memutuskan). Keduanya tetap ada, masing-masing dengan
permission dan cerita auditnya sendiri.

- **Skema (`sql/106`, permission `sql/107`)** — `awcms_invitations` (tenant-scoped,
  RLS `ENABLE`+`FORCE`) menyimpan `token_hash` sha256 dari 32 byte CSPRNG —
  token mentah TIDAK PERNAH disimpan — plus `status`, `expires_at`,
  `resend_count` (CHECK `<= 5`), dan `skip_email_confirmation`.
  `awcms_invitation_policies` adalah grant yang dibawa tawaran itu.
- **Sebuah tawaran BUKAN grant.** `activeRoleGrants` tidak membaca tabel ini dan
  tak boleh diajari — subjek yang memegang peran karena sebuah baris menyatakan
  ia pernah diundang adalah jalur grant KEDUA yang ADR-0079 runtuhkan.
  Penerimaan memanggil `grantRolePolicy`, dan baris `awcms_access_policies`
  yang dihasilkannya adalah satu-satunya yang dilihat pembaca mana pun.
- **Mengundang dan MEMBERI PERAN dua otoritas.** Undangan ber-peran menuntut
  `invitations.create` DAN `access_control.assign` (pemisahan ADR-0081, dengan
  taruhan lebih tinggi: grant lewat undangan menjangkau orang yang belum ada).
  Penolakan `is_system` diperiksa saat dibuat DAN lagi saat diterima — peran
  bisa berubah di antara kedua momen itu.
- **Scope dipatok tenant-wide** oleh CHECK basis data. Kolomnya ada supaya
  pelebaran nanti satu `DROP`/`ADD CONSTRAINT`; CHECK-nya ada karena ADR-0080
  melarang mengirim penulis grant ber-scope sebelum rute menyatakan required
  scope-nya.
- **`skip_email_confirmation` PLATFORM-scoped** (`invitations.configure`,
  satu-satunya permission platform modul ini) kecuali alamatnya sudah memegang
  identitas aktif di tenant ini. Ia menghapus satu-satunya bukti kendali
  mailbox, dan setelah Gelombang 7 objek yang dicetaknya adalah principal
  GLOBAL.
- **Resend MEROTASI token** dan digerbangi `create`, bukan action tersendiri.
  Tanpa rotasi, "kirim ulang" adalah permukaan perbanyakan token: satu undangan
  menumbuhkan N tautan hidup dan mencabutnya berarti mencabut N rahasia yang tak
  seorang pun hitung.
- **Endpoint admin** — `GET`/`POST /api/v1/invitations` (list keyset + create,
  `Idempotency-Key` wajib), `POST /api/v1/invitations/{id}/revoke`,
  `POST /api/v1/invitations/{id}/resend`. Alamat SELALU ter-mask di list.
- **Endpoint publik** — `GET /api/v1/auth/invitations/{token}` (preview:
  nama tenant + nama pengundang, **tidak pernah** alamatnya) dan
  `POST …/accept`. Keduanya `checkAuthRateLimit`; accept ber-Turnstile action
  sendiri. Tak dikenal / tercabut / sudah diterima / kedaluwarsa / tenant salah
  semuanya **404** — bukan 410, yang akan memberi tahu pemegang token bahwa
  token itu pernah sah.
- **Penerimaan tidak menerbitkan sesi.** Sesi dari sini melangkahi kebijakan MFA
  tenant, `isPasswordLoginDisabledForIdentity` pada tenant SSO-only, dan rate
  limit login. Undangan mencetak AKUN; `/login` yang memutuskan sesi.
- **`materializeMembership()`** (`application/membership-materialization.ts`)
  adalah SATU fungsi dengan satu pemanggil, sengaja: Gelombang 7 butuh persis
  satu tempat untuk diarahkan ulang saat identity menjadi principal global.
- **Kunci baris load-bearing** — `acceptInvitation` membaca `FOR UPDATE`.
  Tanpanya dua penerimaan tautan yang sama sama-sama lolos cek status dan yang
  kalah menabrak `awcms_identities_tenant_login_key` di tengah transaksi
  (dibuktikan MERAH lewat mutasi di
  `tests/integration/invitations.integration.test.ts`).
- **Pengiriman lewat capability port** — `identity_access` tidak menulis
  `awcms_email_*` (ADR-0013 §6). `AuthNotificationPort` mendapat operasi KEDUA
  (`enqueueAuthAddressNotification`) karena undangan belum punya baris
  `awcms_tenant_users` untuk dialamati. Tenant tanpa template `auth.invitation`
  aktif → `delivery: "unavailable"` di respons (pemanggilnya admin
  terautentikasi; menyembunyikannya hanya membuatnya menunggu tautan yang tak
  akan pernah tiba).
- **Layar admin** — `/admin/invitations` menampilkan, membuat, mengirim ulang, dan
  mencabut (Issue #541); setiap keberhasilan memuat ulang halaman dan
  mengabarkannya lewat primitif flash bersama di
  `src/lib/ui/admin-form-client.ts`, yang hanya membawa kunci katalog melewati
  muat-ulang dan menampilkan kalimat terjemahan milik halaman itu sendiri.
  `/admin/users` menawarkan tautan "Undang pengguna" ke sana, hanya untuk
  pemanggil yang memegang KEDUA `invitations.create` dan `invitations.read`
  (tujuannya tak merender apa pun tanpa `read`). Hanya UX: endpoint yang
  memutuskan tiap permintaan.

## Belum tersedia (Sprint 3+)

Endpoint manajemen user/role lanjutan. Follow-up yang dicatat:
self-registration masih gerbang tingkat deployment (belum per-tenant), dan CRUD
provider OIDC masih API-only (daftar read-only saja di `/admin/security`).

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:f55b261b0e96808ba3d6c77925c71b6702db159f29f0f1fb4bcdc2cbf4951f0c -->

# Profile Identity

Profil person/organization sebagai identitas kanonik lintas modul.

## Schema

- `awcms_profiles` — `profile_type` (person/organization), `status`, `verification_status`, `risk_level`, `merged_into_profile_id`. Soft delete standar.
- `awcms_profile_identifiers` — identifier bertipe (email/phone/whatsapp/national_id/tax_id/external_code/other), disimpan sebagai `normalized_value` (bukan raw), `value_hash` (SHA-256, untuk dedup & resolve), `masked_value` (untuk ditampilkan); ditambah, untuk `national_id`/`tax_id` sejak ADR-0182 rilis N, `value_encrypted` dan `value_hash_keyed` (di bawah). Unique per `(tenant_id, identifier_type, value_hash)` selama belum soft-deleted.
- `awcms_profile_entity_links` — pemetaan generik profile -> entitas modul lain (`module_key`, `entity_type`, `entity_id`), diisi oleh modul lain (mis. HR/vendor) lewat kode, bukan endpoint publik di sini.

Skema: `sql/003_awcms_central_profile_schema.sql`.

### Masking

`maskIdentifierValue` (`domain/identifier.ts`) punya dua bentuk: nilai berbentuk email (ada `@` dengan local part tidak kosong) menyisakan domain + huruf pertama local part (`b***********@example.com`) supaya admin masih bisa membedakan baris di email outbox/suppression list; sisanya (phone/NIK/tax id/...) hanya menyisakan 4 karakter terakhir, dan tidak menyisakan apa pun bila nilainya <= 4 karakter. Cabang email dideteksi dari nilainya sendiri, bukan argumen tipe — modul email memakai fungsi ini untuk alamat yang tidak pernah jadi profile identifier dan tidak punya `IdentifierType` untuk dioper.

### Pengenal nasional dan pajak saat disimpan (ADR-0182, Issue #1704, rilis N dari 4)

`national_id` (NIK) dan `tax_id` (NPWP) **dilindungi**: disimpan sebagai amplop AES-256-GCM (`value_encrypted`, format `v2` dengan id kunci di dalamnya) ditambah hash berkunci (`value_hash_keyed`, `keyId:HMAC-SHA256`) di samping mask. `email`, `phone` dan `whatsapp` tetap seperti semula (ADR-0179 mengurus penerima pengiriman; enqueue WhatsApp membaca nomor telepon polos); `external_code` dan `other` tetap plaintext, risiko sisa yang disebut ADR.

**Apa yang dilakukan rilis N, dan yang tidak.** Rilis ini _expand + dual-write_: migrasi (`sql/690`) menambah dua kolom nullable, `CHECK` bentuk/pasangan/tipe-nya, dan indeks unik parsial pada hash berkunci; tipe terlindungi ditulis ke **kedua** bentuk (plaintext dan `value_hash` lama tanpa kunci seperti sebelumnya, ditambah ciphertext dan hash berkunci). **Pembacaan tetap memakai kolom lama** (peralihan baca = rilis N+2). Tidak ada backfill, scrub, atau kolom yang dihapus: baris yang ditulis sebelum rilis ini tetap seperti semula sampai job backfill rilis N+1.

- **Pengikatan.** Authenticated data ciphertext adalah `{ purpose, tenantId, rowId }` dengan `purpose = profile_identity.identifier.<type>`; ciphertext yang disalin ke baris, tenant atau tipe lain gagal terautentikasi. Id baris dibuat aplikasi sebelum insert. Hash berkunci dihitung atas `{ purpose, tenantId }`, sehingga NIK yang sama di dua tenant, atau sebagai `national_id` dan `tax_id`, menghasilkan hash yang tak berhubungan. `src/lib/security/identifier-protection.ts` adalah satu-satunya helper yang dipakai kedua dataset.
- **Dua cincin, tidak pernah satu** (ADR-0137 bagian 3): `PROFILE_IDENTIFIER_ENCRYPTION_KEYS` dan `PROFILE_IDENTIFIER_HASH_KEYS` (`keyId:base64`, kunci pertama menulis, semua membaca, masing-masing tepat 32 byte). Keduanya tidak boleh berbagi kunci (diperiksa saat runtime di `domain/identifier-protection.ts` dan oleh `config:validate`, yang juga melarang berbagi dengan pasangan procurement atau cincin lain mana pun). Dipegang `awcms_app` saja; tidak ada job yang menerimanya di rilis N.
- **Tanpa cincin, tanpa tulis.** Tipe terlindungi tanpa kedua cincin dijawab `503 IDENTIFIER_PROTECTION_UNCONFIGURED`, seragam (badan yang sama untuk setiap profil, tipe dan sebab), diputuskan **sebelum** profil dibaca, **tanpa fallback plaintext**. Tipe lain tidak pernah butuh cincin.
- **Catatan upgrade (sediakan cincin SEBELUM deploy rilis N).** Sediakan **keempat** cincin (`PROFILE_IDENTIFIER_*` dan `PROCUREMENT_IDENTIFIER_*`, lihat `.env.example`) sebelum rilis ini tayang. Deployment yang melewatkannya tetap menyala, tetapi sejak saat itu penulisan NIK/NPWP profil serta setiap tambah atau reveal pengenal pemasok dijawab `503 IDENTIFIER_PROTECTION_UNCONFIGURED`. `security:readiness` gagal (critical, hanya produksi) selama modul aktif dari keduanya kehilangan cincin, cincin separuh pasangan atau tak terurai, atau kedua dataset berbagi kunci; `config:validate` memperingatkan di produksi. Penolakan berbagi kunci juga ditegakkan saat runtime, lintas kedua dataset, bukan hanya di validator.
- **Panjang nilai.** Nilai dibatasi sebelum dienkripsi: paling banyak 512 byte UTF-8 untuk profil (`MAX_IDENTIFIER_VALUE_BYTES`, `domain/identifier-validation.ts`; yang lebih panjang adalah `400 VALIDATION_ERROR`, tidak pernah galat database), 200 karakter untuk pengenal pemasok (paling banyak 600 byte). Amplop sekitar 52 karakter ditambah 4/3 byte dan `CHECK` mengizinkan 4096, sehingga nilai terbesar yang diterima muat dengan margin lebar.
- **Duplikat lintas dua bentuk hash.** Kedua indeks unik tidak saling melihat bentuk lawannya (baris dari sebelum rilis N hanya punya hash lama; baris yang diberi kunci oleh kunci yang sudah dirotasi tidak cocok dengan kunci baru mana pun), jadi penulis mengambil advisory lock per tenant dan memeriksa hash lama **dan** satu kandidat berkunci per kunci cincin dalam satu pernyataan (`liveProfileIdentifierExists`) sebelum menyisipkan. Duplikat tetap `409 IDENTIFIER_ALREADY_EXISTS`.
- **Ekspor dan penghapusan.** Kedua kolom baru masuk `redactedColumns` dan `anonymizedColumns` deskriptor subject-data; `CHECK` format menerima sentinel eksekutor `[erased]` / `[erased]:<uuid>` sehingga penghapusan dapat menimpanya, dan `CHECK` tipe menerima PASANGAN sentinel itu (dan tidak ada campuran dengannya) pada setiap tipe pengenal, karena penghapusan menuliskannya ke setiap baris pengenal subjek, termasuk baris email, telepon dan WhatsApp (jika tidak, ia akan batal `23514` untuk profil yang memegang salah satunya). Ekspor subjek di rilis N masih belum membawa nilai polos (proyeksi ekspor adalah rilis berikutnya).
- **Tidak pernah di log, baris audit, event atau respons.** Atribut audit hanya memuat tipe; setiap respons memuat mask.

Tes: `tests/identifier-protection.test.ts` (murni) dan `tests/integration/identifier-protection.integration.test.ts` (database).

## Endpoint

- `GET/POST /api/v1/profiles`, `GET/PATCH/DELETE /api/v1/profiles/{id}` — guard `profile_identity.profile_management.{read,create,update,delete}`.
- `GET /api/v1/profiles/resolve?type=&value=` — resolve profile dari identifier (mis. email/NPWP), guard `read`.
- `POST /api/v1/profiles/{id}/identifiers` — tempel identifier baru ke profile, guard `create`. `503 IDENTIFIER_PROTECTION_UNCONFIGURED` untuk `national_id`/`tax_id` pada deployment tanpa cincin kunci (lihat di atas). `409 IDENTIFIER_ALREADY_EXISTS` bila identifier (tipe + nilai) sudah ada di tenant ini — ditemukan oleh pengecekan dua-bentuk di atas atau, sebagai cadangan, unique index-nya (`23505`) diterjemahkan jadi `DuplicateIdentifierError` di `application/identifier-directory.ts`, lalu dipetakan ke 409 **di dalam** `withTenant` (kalau lolos ke luar, error itu bukan `PostgresError` sehingga ikut menghitung circuit breaker database).
- `POST /api/v1/profiles/{id}/restore` — pasangan `DELETE` di atas, guard `restore`, `Idempotency-Key` wajib ([ADR-0058](../../../docs/adr/0058-unenforced-permissions-disposition.md) §A). Membersihkan `deleted_at`/`deleted_by` dan menstempel `restored_at`/`restored_by`; **`delete_reason` dipertahankan** — alasan penghapusan tetap benar setelah dipulihkan, dan `restored_at` yang menyatakan penghapusan itu tak lagi berlaku. Prasyaratnya ada di `WHERE … deleted_at IS NOT NULL`, bukan pada baca-lalu-tulis: dua restore bersamaan yang sama-sama membaca dulu akan sama-sama lanjut dan menulis dua baris audit untuk satu pemulihan. Profil yang tidak ada dan profil yang tidak terhapus menjawab **404 yang sama** — jawaban yang bisa dibedakan membuat rute ini jadi oracle id profil.
- `GET /api/v1/profiles/{id}/links` — baca entity link (kosong sampai modul lain menulis lewat kode).

Layar admin `admin/profiles.astro` kini punya form create profile ter-gate permission `profile_identity.profile_management.create` yang mem-POST ke `POST /api/v1/profiles` (cookie auth, script eksternal aman-CSP).

## Aturan nama (Issue #1922, #1940)

Nama profil ditulis lewat normalizer bersama (`_shared/display-name-normalizer.ts`), di `domain/party-validation.ts`:

- `displayName` memakai aturan nama tampilan: karakter kontrol, bidi, dan tak terlihat lain dibuang, huruf atau angka wajib ada, setiap `@` ditolak.
- `legalName` (buat dan ubah) memakai `normalizeNameAllowingAt`: pembuangan yang sama, minimal satu karakter terlihat, paling banyak 200 karakter, dan hanya nilai **berbentuk alamat email** yang ditolak (nama organisasi seperti `Kopi @ Corner` diterima). String kosong tetap berarti "tanpa nama hukum" (null).
- Setiap penolakan adalah `400 VALIDATION_ERROR` dengan satu pesan tetap; nilai yang dikirim tidak pernah digemakan. Baris yang ditulis sebelum aturan ini tidak dimigrasi.

Tes: `tests/display-name-writers.test.ts`, `tests/name-writers-1940.test.ts`.

## Profil untuk akun yang dibuat modul lain

`awcms_identities.profile_id` `NOT NULL` mereferensikan `awcms_profiles`, jadi
**membuat identity login secara struktural mengharuskan adanya profil**.
`application/person-profile.ts` `createPersonProfileForIdentity` adalah
satu-satunya jalan modul lain memperolehnya — modul ini tetap satu-satunya
penulis tabelnya (ADR-0013 §6), ditegakkan
`bun run modules:table-writes:check`.

Sebelumnya tiap jalur pembuat identity menulis barisnya sendiri, dan keduanya
**sudah menyimpang**: JIT provisioning SSO (#185) menyetel
`verification_status='verified'`, sementara approval self-registration (#276)
membiarkannya default — dua akun yang dibuat berselang menit mendapat postur
verifikasi berbeda tanpa ada yang pernah memutuskannya. Sekarang argumennya
eksplisit (`emailVerified`), dan `false` (default) berarti belum ada bukti
kendali atas alamat: pengakuan reviewer bukan bukti, link reset yang dikirim
approval itulah buktinya.

Fungsi ini sengaja **tidak** menulis audit event — `createParty` (saudaranya
untuk operator) melakukannya dan butuh `actorTenantUserId`; di sini pemanggilnya
yang memegang audit atas keputusan sebenarnya (`registration_approved`, JIT
login). `tenant_admin/application/platform-bootstrap.ts` **tidak** lewat sini
(pengecualian ber-alasan di gate: wizard sekali-jalan yang membuat tenant →
office → profil → identity → role dalam SATU transaksi, sebelum modul mana pun
bisa dipanggil lewat permukaan normalnya).

`neutraliseLoginIdentifierDisplayNames` (berkas yang sama, Issue #1901) adalah
separuh penulisan dari backfill JIT SSO (`identity_access`,
`bun run identity-access:sso-jit-display-name:backfill`): JIT dulu menyimpan
email login sebagai `display_name`. Pemanggil memilih profilnya; `UPDATE`-nya
sendiri menegaskan ulang bahwa nama masih sama dengan login identifier
(case-fold, trim) dan profil hidup (`deleted_at IS NULL`) serta tak pernah diedit (`updated_at = created_at`),
sehingga penggantian nama di antara SELECT pemanggil dan penulisan tak pernah
ditimpa. Ia hanya menulis `display_name` dan `updated_at`, dengan placeholder
dari pemanggil, dan mengembalikan id yang ia tulis ulang supaya pemanggil
mengaudit persis itu.

## Retensi (Issue #1688, epik #1397)

Keputusan pemilik 6 Desember 2026 (komentar di #1397), kelas "Identitas & akun": ketiga tabel profil ditahan selama akun aktif dan dianonimkan 90 hari setelah soft delete (ADR-0094). Tidak ada yang dihapus berdasarkan umur. `awcms_profiles` dan `awcms_profile_identifiers` membawa pengecualian beralasan di `module.ts` (`exemptions.boundedByDesign`); `awcms_profile_entity_links` punya satu sejak Issue #1678 (penulis pertamanya, `profile-entity-link-port-adapter.ts`, di balik port `profile_entity_link`): tautan DIHAPUS ketika berakhir, tidak pernah dicabut-lalu-disimpan, karena setiap barisnya menahan profil dari anonimisasi `sql/940`; soft-delete profil menghapus tautannya dalam transaksi yang sama (satu baris audit per tautan, hanya id, hingga 50, dan totalnya di baris audit penghapusan), sehingga tautan tidak pernah menahan profil melawan keputusan untuk menghapusnya. Ketiganya sudah keluar dari ledger retensi warisan.

**Langkah 90 hari (Issue #1834, ADR-0184 Diterima).** Untuk profil sebuah **akun**, langkah ini otomatis: ketika akun pemiliknya nonaktif 90 hari, pengusul retensi membuka permintaan penghapusan ADR-0094 (`data_lifecycle:retention-anonymization:propose`, lihat identity_access), checker manusia menyetujuinya, dan penghapusan yang sama menimpa nama profil dan setiap pengenal (pasca ADR-0182 rilis N kelima kolom nilai `normalized_value`, `value_hash`, `masked_value`, `value_encrypted`, `value_hash_keyed`, daftar yang dianonimkan deskriptor subject-data), dibuktikan di `tests/integration/retention-anonymization-decide.integration.test.ts`. **Otomatis sejak Issue #1843 (ADR-0188), tanpa checker (keputusan pemilik 2026-12-07):** profil tanpa akun (pelanggan, pemasok atau pihak lain terdaftar) yang di-soft-delete 90 hari, pengenal yang di-soft-delete sendiri, dan pengenal milik profil semacam itu, ditimpa oleh `data-lifecycle:retained-profile-anonymization:run` lewat satu fungsi SECURITY DEFINER berlantai (`sql/940`); profil yang dirujuk akun tidak pernah disentuhnya (penghapusan akun yang disetujui yang mencakupnya), dan legal hold pada kelas profile_identity menghentikannya. Sejak Issue #2405 orang dari profil semacam itu mendapat email sebelum dan sesudahnya.

## Belum tersedia

Merge workflow (`awcms_profile_merge_requests` — tabel belum dibuat), channel komunikasi & alamat efektif-tanggal, restore/purge endpoint (permission `restore` sudah di-seed tapi belum ada konsumen), duplicate-candidate detection.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.md)

<!-- i18n-source-hash: sha256:decb62099daf7770e07ae44d9d8d3e4ad27f0535c60b2aa5875afa27f09d6064 -->

# ADR-0182 — Pengenal nasional dan pajak disimpan sebagai ciphertext, hash berkunci, dan bentuk tersamar, dimigrasikan dalam empat rilis

- **Status:** Diterima
- **Tanggal:** 2026-12-06
- **Pengambil keputusan:** ahliweb (pemilik). **Arah** diputuskan pemilik pada 2026-12-06 dan dicatat di Issue #1704: simpan NIK/NPWP sebagai ciphertext AES-GCM dari key ring, hash berkunci (pencarian dan keunikan), dan bentuk tersamar (tampilan), mengikuti pola dua ring `crm_leads`; nilai asli tetap dapat dipulihkan untuk ekspor subjek data (ADR-0094) dan tampilan yang sah. Usulan di bawah arah itu (cakupan tipe, kolom, ring, fase, role backfill) **diterima pemilik pada 2026-12-07** (bagian Keputusan pemilik; dicatat di Issue #1704). Tanpa kode dan tanpa migrasi dalam perubahan ini.
- **Mengamandemen:** [ADR-0179](0179-stored-contact-identifier-hashes-use-a-keyed-hash-ring-where-the-table-holds-no-raw-value.id.md) §1 untuk baris 1 dan 2 inventarisnya (dua tabel yang ia biarkan pada hash tanpa kunci "sampai kolom mentah dienkripsi"). Inilah keputusan itu.
- **Terkait:** Issue [#1704](https://github.com/ahliweb/awcms/issues/1704), Issue #1663 (ADR-0179), [ADR-0137](0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md) §2-§4 (format ring, rotasi, reveal teraudit), [ADR-0128](0128-generic-procurement-supplier-receiving-transfer-module-admission.id.md) (desain pengenal pemasok yang digantikan ini), [ADR-0133](0133-generic-delivery-capability-whatsapp-promotion.id.md) §5.6 (ring penerima berkunci), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.id.md) (ekspor dan penghapusan), [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.id.md) (`anonymizedColumns`), [ADR-0123](0123-backup-encryption-manifest-authentication.id.md) (artefak backup).

## Konteks

Dua tabel menyimpan pengenal nasional (NIK) atau pengenal pajak (NPWP) sebagai plaintext, di sebelah SHA-256 **tanpa kunci** dari nilai yang sama. AGENTS.md menggolongkan NIK/NPWP sebagai data sensitif. NIK terdiri dari 16 digit dengan struktur yang dapat ditebak (kode wilayah, tanggal lahir, nomor urut) dan NPWP 15 atau 16 digit, sehingga hash tanpa kunci itu sendiri sudah menjadi oracle brute-force, dan plaintext di sebelahnya membuat hash itu sekadar hiasan. Siapa pun yang dapat membaca tabel, replika, atau backup membaca pengenalnya. Ini pengerasan data at rest: tabelnya tenant-scoped di bawah RLS `FORCE` dan ABAC, dan tidak ada yang dapat dieksploitasi lewat API.

### Inventaris (origin/main pada `bfa1443d`, diverifikasi, bukan diasumsikan)

Metode: `git grep -niE "\bnik\b|\bnpwp\b|national_id|tax_id|nationalId|taxId|business_id"` atas `sql`, `src`, `scripts`, `openapi`, `asyncapi`, `tests`, lalu setiap temuan dibaca. Batas kata penting: `nik` polos cocok dengan `unik` di empat migrasi yang tak berkaitan.

**Tabel dan kolom yang menyimpan NIK atau NPWP: tepat dua.**

_Kolom:_ # — Tabel — Kolom yang memuat nilai — Tipe yang dilindungi — Aturan unik — RLS dan role

- **1**
  - Tabel: `awcms_profile_identifiers` (`sql/003`)
  - Kolom yang memuat nilai: `normalized_value text NOT NULL` (plaintext, **semua** tipe), `value_hash text NOT NULL` (SHA-256 hex tanpa kunci), `masked_value text NOT NULL` (empat karakter terakhir). `identifier_type` adalah `national_id` (NIK) atau `tax_id` (NPWP) untuk baris sensitif; tabel yang sama juga memuat `email`, `phone`, `whatsapp`, `external_code`, `other`
  - Tipe yang dilindungi: `national_id`, `tax_id`. Tipe lain butuh plaintext (enqueue WhatsApp membacanya)
  - Aturan unik: unik parsial `(tenant_id, identifier_type, value_hash) WHERE deleted_at IS NULL`
  - RLS dan role: `FORCE` sejak `sql/017`; hanya `awcms_app` (tanpa grant worker, tanpa grant hitung lifecycle); `value_hash` ada di daftar kolom mirip-kredensial security-readiness, sehingga worker tak boleh membacanya
- **2**
  - Tabel: `awcms_procurement_supplier_identifiers` (`sql/174`)
  - Kolom yang memuat nilai: `normalized_value text NOT NULL` (plaintext), `value_hash text NOT NULL` (tanpa kunci), `masked_value text NOT NULL`, `classification` (`sensitive` dipaksa `CHECK` untuk `tax_id` dan `business_id`). Tipe: `tax_id` (NPWP), `business_id`, `payment_ref`, `contact_ref`, `other`
  - Tipe yang dilindungi: minimal `tax_id`, `business_id` (kelima tipe, Keputusan pemilik 1)
  - Aturan unik: `UNIQUE (tenant_id, supplier_id, identifier_type, value_hash)`; insert `ON CONFLICT DO NOTHING`
  - RLS dan role: `FORCE`; `awcms_app`; role hitung lifecycle hanya membaca `tenant_id, created_at` (`sql/303`)

Diperiksa dan **tidak** memuat NIK atau NPWP: tabel HR (header `sql/176` menyatakan tidak ada kolom NIK, NPWP, nama, atau kontak, keputusan pemilik O6); `billing-profile.schema.json` milik `omes-control` punya field `tax_id` tetapi itu skema kontrak dengan fixture sintetis dan tanpa tabel; migrasi `awcms_partners`, tenant selection, dan delegated-access (satu-satunya temuan adalah `unik`). Kolom teks bebas (`display_name`, `legal_name`, `external_code`, `other`) dapat berisi NIK bila seseorang mengetiknya; itu sisa risiko, bukan butir inventaris (lihat Risiko).

**Setiap pembaca dan penulis nilai, per tabel.**

Tabel 1, `awcms_profile_identifiers`:

_Kolom:_ Akses — Di mana — Yang disentuh

- **Tulis (satu-satunya penulis)**
  - Di mana: `addIdentifierToProfile` (`profile-identity/application/identifier-directory.ts`), `POST /api/v1/profiles/{id}/identifiers`, guard `profile_identity.profiles.create`; duplikat dipetakan ke `409` lewat jalur savepoint `23505`
  - Yang disentuh: menulis `normalized_value`, `value_hash`, `masked_value`; mengembalikan bentuk tersamar; audit hanya membawa `identifierType`
- **Cari menurut nilai**
  - Di mana: `resolveProfileByIdentifier`, `GET /api/v1/profiles/resolve?type=&value=`
  - Yang disentuh: menghitung `hashIdentifierValue` dan membaca `profile_id` menurut `value_hash`; tidak pernah membaca `normalized_value`
- **Dedupe**
  - Di mana: indeks unik parsial di atas
  - Yang disentuh: `value_hash`
- **Pembacaan `normalized_value` untuk tipe terlindungi**
  - Di mana: **tidak ada di kode aplikasi.** Tidak ada endpoint daftar, baca, atau reveal untuk pengenal profil
  - Yang disentuh: NIK/NPWP polos hari ini hanya-tulis
- **Pembacaan `normalized_value` untuk tipe lain**
  - Di mana: `whatsapp-delivery/application/whatsapp-enqueue.ts` (hanya tipe `whatsapp`, `phone`)
  - Yang disentuh: tetap plaintext secara desain
- **Ekspor dan penghapusan subjek (ADR-0094, ADR-0108)**
  - Di mana: descriptor `profile_identity.profile_identifiers`: `exportable`, `erasure: anonymize`, `redactedColumns [normalized_value, value_hash]`, `anonymizedColumns [normalized_value, value_hash, masked_value]`; executor memilih setiap kolom yang **tidak** ada di `redactedColumns` dan tidak punya langkah dekripsi
  - Yang disentuh: hari ini ekspor **tidak membawa nilai polos sama sekali**
- **Lifecycle dan readiness**
  - Di mana: `data-lifecycle-table-coverage-check.ts` (terdaftar), ledger FK tenant-scoped, daftar mirip-kredensial `security-readiness.ts` (`value_hash`)
  - Yang disentuh: deklarasi yang harus mengikuti setiap perubahan kolom

Tabel 2, `awcms_procurement_supplier_identifiers`:

| Akses            | Di mana                                                                                                                                                                   | Yang disentuh                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tulis            | `addIdentifier` (`procurement-supplier-directory.ts`), `POST /api/v1/procurement/suppliers/{id}/identifiers`; `prepareIdentifier` menghitung nilai, hash, mask            | `INSERT … ON CONFLICT (tenant_id, supplier_id, identifier_type, value_hash) DO NOTHING`; duplikat adalah **pengakuan yang sama** dan tidak diaudit |
| Hapus            | `removeIdentifier`, `DELETE …/identifiers/{identifierId}`                                                                                                                 | `DELETE` keras (diaudit)                                                                                                                           |
| Daftar           | `listIdentifiers`, `GET …/identifiers` dan `/admin/procurement`                                                                                                           | hanya bentuk tersamar                                                                                                                              |
| **Reveal**       | `revealIdentifier`, `POST …/identifiers/{identifierId}/reveal`, aksi HIGH-RISK, `no-store`, audit `warning` mencatat bahwa pengungkapan terjadi dan tidak pernah nilainya | **satu-satunya pembaca `normalized_value`** (semua tipe)                                                                                           |
| Ekspor subjek    | descriptor `exportable: false`, `erasure: retain_under_obligation`, `redactedColumns [normalized_value, value_hash, masked_value]`                                        | tidak ada yang keluar; pengenal milik pemasok                                                                                                      |
| Hitung lifecycle | role `awcms_procurement_lifecycle_count`, `SELECT (tenant_id, created_at)`                                                                                                | tidak melihat nilai                                                                                                                                |

**Salinan di tempat lain, diperiksa.** Baris audit dan log: penulis audit dan logger menyamarkan kunci `nik` dan `npwp` (`_shared/redaction.ts`) dan kedua penulis di atas hanya menaruh tipe di atribut. Event domain: tak ada produsen yang membawa nilai pengenal, tetapi validator envelope **tidak menolak data berbentuk NIK/NPWP** (komentarnya sendiri menyatakan PII biasa tidak ditolak), sehingga ketiadaannya bersandar pada konvensi. Replikasi sync menyamarkan kunci `nik`/`npwp`. Backup dan replika: plaintext sampai artefak backup yang memuatnya kedaluwarsa (ADR-0123); tidak ada di ADR ini yang dapat menjangkaunya. Tidak ada modul lain yang membaca atau menyalin kedua tabel.

## Keputusan

### 1. Tipe yang dilindungi

- **`awcms_profile_identifiers`:** `national_id` dan `tax_id`. `email`, `phone`, `whatsapp` tetap seperti sekarang (ADR-0179 mengurus penerima pengiriman; enqueue WhatsApp butuh nomor telepon polos). `external_code` dan `other` tetap plaintext, dengan sisa risiko yang disebut di bawah.
- **`awcms_procurement_supplier_identifiers`:** `tax_id` dan `business_id` (tipe yang sudah dipaksa skema menjadi `sensitive`) **ditambah** `payment_ref`, `contact_ref`, dan `other`, yaitu **setiap tipe**, sehingga tabel punya satu bentuk penyimpanan dan `reveal` satu jalur baca, bukan kolom bersyarat tipe. Ini melampaui kata-kata pemilik soal NIK/NPWP; pemilik menerimanya (Keputusan pemilik 1).

### 2. Bentuk penyimpanan: tiga kolom per nilai, tanpa plaintext, tanpa hash tanpa kunci

Untuk baris terlindungi, setelah migrasi selesai:

| Kolom                                 | Isi                                                                                                                                                                                                                                                                                        | Tujuan                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `value_encrypted`                     | envelope `encryptField` (AES-256-GCM, `v2:<keyId>:<iv>:<tag>:<ciphertext>`, id kunci di dalam nilai) dari **nilai ternormalisasi persis seperti yang tersimpan hari ini**                                                                                                                  | satu-satunya salinan yang dapat dipulihkan; dibaca oleh ekspor subjek, reveal, rekey |
| `value_hash_keyed`                    | `keyedHashPrimary` = `keyId:HMAC-SHA256(key, purpose, tenantId, value)`; `CHECK (~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$')` seperti `crm_leads`                                                                                                                                                    | hanya pencarian kesetaraan dan keunikan                                              |
| `masked_value` (sudah ada)            | tidak berubah: empat karakter terakhir, tidak ada untuk nilai sependek itu                                                                                                                                                                                                                 | satu-satunya bentuk yang dikembalikan daftar atau pembacaan normal                   |
| `normalized_value`, `value_hash` lama | **NULL** untuk baris terlindungi; keduanya dilonggarkan dari `NOT NULL`. Tabel 2: `normalized_value` dihapus sama sekali (semua tipe terlindungi); `value_hash` tetap sebagai nama lama kolom berkunci hanya bila mengganti nama lebih murah daripada menambah kolom, pilihan implementasi | hilang, itulah tujuannya                                                             |

- **Pengikatan.** Authenticated data ciphertext adalah `FieldContext` `{ purpose, tenantId, rowId }` dengan `purpose = "profile_identity.identifier.<type>"` (tabel 1) atau `"procurement.supplier_identifier.<type>"` (tabel 2). Ciphertext yang disalin ke baris, tenant, atau tipe lain gagal autentikasi. Id baris dibuat di aplikasi sebelum insert, sehingga diketahui saat enkripsi (ADR-0137).
- **Domain hash.** `HashDomain { purpose, tenantId }` dengan string purpose yang sama, sehingga NIK yang sama di dua tenant, atau sebagai `national_id` dan `tax_id`, menghasilkan hash tak berhubungan.
- **Keunikan berpindah, tidak hilang.** Indeks unik parsial baru pada kolom berkunci membawa predikat yang sama dengan hari ini: `(tenant_id, identifier_type, value_hash_keyed) WHERE deleted_at IS NULL AND value_hash_keyed IS NOT NULL`, dan `(tenant_id, supplier_id, identifier_type, value_hash_keyed)`. Indeks unik lama bertahan sampai fase kontrak dan, karena NULL tidak pernah sama, berhenti membatasi baris terlindungi secara otomatis setelah hash lamanya dinolkan.
- **Normalisasi tidak berubah di ADR ini.** `national_id`/`tax_id` hari ini hanya di-trim. Membuang titik dan strip dari NPWP akan membuat dua baris yang kini berbeda bertabrakan saat backfill. Normalisasi lebih ketat adalah keputusan terpisah dengan laporan tabrakannya sendiri.
- **Penghapusan** (`anonymizedColumns`) menimpa `value_encrypted`, `value_hash_keyed`, `masked_value`, dan plaintext yang tersisa. Executor memberi baris sentinel sendiri di bawah indeks unik; sentinel harus memenuhi `CHECK` format baru, atau `CHECK` harus mengakui keadaan terhapus eksplisit (pola `erased_at` dari `awcms_crm_lead_contact_points`). Memilih di antara keduanya adalah detail implementasi yang harus diuji slice.

### 3. Manajemen kunci: dua ring per dataset, tidak pernah satu

Mengikuti `crm_leads` (`crm-leads-config.ts`) dan ADR-0137 §3, per dataset ada **ring enkripsi** dan **ring hash** yang tidak berbagi kunci, ditegakkan saat runtime dan oleh `config:validate`:

| Dataset            | Ring enkripsi                            | Ring hash                          |
| ------------------ | ---------------------------------------- | ---------------------------------- |
| `profile_identity` | `PROFILE_IDENTIFIER_ENCRYPTION_KEYS`     | `PROFILE_IDENTIFIER_HASH_KEYS`     |
| `procurement`      | `PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS` | `PROCUREMENT_IDENTIFIER_HASH_KEYS` |

Format pasangan `keyId:base64` dipisah koma, **yang pertama menulis, semua membaca**, masing-masing tepat 32 byte acak (`parseKeyRing` dengan `STRICT_KEY_RING_OPTIONS`), `secret: true` di `scripts/validate-env.ts`, tanpa default, tanpa fallback plaintext, placeholder ditolak. Ring terpisah per dataset menjaga satu kunci bocor ke satu dataset (alasan setiap ring yang ada terpisah); itu juga berarti deployment yang tak pernah menyimpan NIK di procurement tak perlu memegang ring procurement.

- **Wajib hanya bila dibutuhkan.** `profile_identity` adalah modul fondasi dan instalasi offline/LAN tidak boleh dipaksa membawa rahasia untuk data yang tak pernah mereka simpan. Ring wajib **saat pengenal bertipe terlindungi ditulis atau di-reveal**. Tanpa ring, penulisan itu ditolak (`503 IDENTIFIER_PROTECTION_UNCONFIGURED`, seragam, tanpa data di body) dan modul melaporkan celahnya di `security:readiness`. Pengenal email, telepon, dan WhatsApp tidak terpengaruh. **Tidak ada fallback plaintext.**
- **Siapa memegang.** Hanya `awcms_app`. `awcms_worker` dan allow-list job generik tetap bebas kunci (`scripts/jobs-env-allowlist.ts` tidak diperluas). Job backfill dan rekey berjalan sebagai role khusus (bagian 8).
- **Rotasi.** (1) buat `k2`, taruh di depan kedua ring, deploy: tulisan baru memakai `k2`, baris lama tetap terbaca di bawah `k1` (pencarian menghitung satu kandidat per kunci ring, `keyedHashCandidates`); (2) **job rekey** mendekripsi tiap baris terlindungi lalu mengenkripsi dan menghash ulang di bawah kunci aktif, menulis `value_encrypted` dan `value_hash_keyed` bersama, batch terbatas, idempoten, dapat dilanjutkan; (3) `k1` dibuang dari ring hanya bila hitungan baca-saja atas prefiks id kunci tersimpan (`split_part(value_hash_keyed, ':', 1)` dan `envelopeKeyId(value_encrypted)`) nol di database **dan** di setiap backup yang disimpan. Berbeda dari baris tanpa nilai mentah di ADR-0179, **baris-baris ini dapat diganti kuncinya**, karena ciphertext dapat dipulihkan. Id kunci tidak pernah dihapus selama ada baris atau backup yang membawanya.
- **Bukan bagian keputusan ini:** KMS eksternal atau enkripsi envelope dengan kunci data (ditolak di bawah sebagai langkah kemudian). Resolusi ring tetap di balik `resolveKeyRing` sehingga penyedia berbasis KMS dapat menggantikan sumber env tanpa mengubah format tersimpan.

### 4. Jalur tulis

`addIdentifierToProfile` dan `addIdentifier` membangun, untuk tipe terlindungi: nilai ternormalisasi (tidak berubah), `value_encrypted`, `value_hash_keyed`, `masked_value`; untuk tipe tak terlindungi tidak ada yang berubah. Aturan duplikat tidak berubah: tabel profil `409`, tabel pemasok pengakuan yang sama tanpa audit. Body respons, atribut audit, log, dan event membawa tipe dan paling banyak mask, tidak pernah nilai, ciphertext, atau hash. Tes penjaga menegaskan kunci-kunci itu tak pernah muncul dalam tangkapan audit atau log kedua penulis ini.

### 5. Jalur baca dan cari

- **Cari menurut nilai** (`resolveProfileByIdentifier`, probe duplikat pemasok): hitung `keyedHashCandidates(value, domain, ring)` (selalu satu per kunci ring, sehingga waktu tidak mengungkap kunci mana yang menulis baris) lalu cocokkan `value_hash_keyed IN (candidates)`. Selama transisi fungsi yang sama juga menghitung SHA-256 lama dan mencocokkan `value_hash` untuk baris yang belum terlindungi (bagian 7). **Hanya kesetaraan.** Tidak ada pencarian prefiks, sufiks, atau parsial; pencarian menurut empat digit terakhir memakai mask tersimpan atau tidak ditawarkan. Dampak pada fitur hari ini nol: pencarian hari ini sudah kesetaraan-persis atas hash.
- **Reveal** (procurement, kontrak tidak berubah: HIGH-RISK, `no-store`, audit `warning` mencatat bahwa pengungkapan terjadi): mendekripsi `value_encrypted` dengan `FieldContext` baris itu. Kegagalan dekripsi dijawab dengan galat seragam dan menulis baris audit; tidak pernah jatuh ke kolom plaintext. Pola yang sama **tidak ditambahkan** ke profil dalam perubahan ini (tidak ada reveal di sana); menambahkannya adalah keputusan terpisah dengan permission, step-up, dan audit sendiri (ADR-0137 §4 adalah templatenya).

### 6. Ekspor dan penghapusan subjek (ADR-0094)

Keputusan pemilik menyatakan nilai asli tetap dapat dipulihkan untuk ekspor subjek data. Hari ini executor hanya dapat membuang kolom (`redactedColumns`); ia tidak dapat mendekripsi, dan titik kontak `crm_leads` diekspor **tersamar dengan ciphertext di-redact**, sehingga tidak ada preseden. Usulan:

- `value_encrypted`, `value_hash_keyed`, dan `masked_value` dideklarasikan di `redactedColumns` seperti setiap kolom sensitif yang ada: ekspor generik tidak pernah mendekripsi.
- Field descriptor opsional baru, sebuah **proyeksi ekspor** milik modul (fungsi tercek registry dari baris tersimpan dan ring ke nilai yang dihadapkan ke subjek), berjalan hanya di dalam otoritas ekspor yang ada, yang sudah dipisahkan ADR-0094 §3 dari setiap permission lain dan diaudit sebagai pengungkapan. Ini bump MINOR kontrak modul, dengan gerbang registry (`subject-data:registry:check`) yang menolak descriptor yang menyebut proyeksi yang tidak ada, dan tes bahwa keluaran proyeksi untuk tipe terlindungi adalah nilai polos sementara **pembacaan tabel mentah** tetap tidak mengembalikannya.
- **Hanya tabel 1.** Pengenal pemasok tetap `exportable: false` (milik organisasi pemasok).
- Pemilik memilih nilai polos (Keputusan pemilik 2); mekanismenya menjadikannya pilihan descriptor.
- Penghapusan: `anonymizedColumns` seperti bagian 2.

### 7. Migrasi: empat rilis, expand, dual-write, backfill, switch, contract

Tiap fase adalah PR sendiri, nomor migrasi sendiri dari rentang yang ditetapkan saat implementasi, dan masing-masing dapat dibalik sampai yang terakhir.

_Kolom:_ Rilis — Perubahan — Baca — Tulis — Gerbang keluar

- **N**
  - Perubahan: **Expand.** Migrasi menambah `value_encrypted` dan `value_hash_keyed` nullable beserta `CHECK` format, indeks unik parsial baru (`WHERE value_hash_keyed IS NOT NULL`), role khusus dan grant kolomnya. Kode menambah ring, validator, deklarasi readiness. Baris yang ada tidak disentuh.
  - Baca: plaintext (tidak berubah)
  - Tulis: **dual-write** untuk tipe terlindungi: plaintext dan hash lama seperti sebelumnya, ditambah ciphertext dan hash berkunci. Jalur insert memeriksa **kedua** bentuk hash sebelum insert, di bawah advisory lock per tenant, karena indeks unik lama tak melihat duplikat berkunci dan yang baru tak melihat duplikat lama
  - Gerbang keluar: baris baru membawa ciphertext dan hash berkunci (tes); readiness menghitung baris yang belum punya keduanya
- **N+1**
  - Perubahan: **Backfill.** Job `profile-identity:identifiers:protect` dan `procurement:identifiers:protect` (default dry-run, `--commit` menulis) mengenkripsi dan menghash-berkunci setiap baris terlindungi yang belum punya, **memverifikasi round trip dekripsi dan hitung ulang hash sebelum mencatat baris selesai**, satu tenant sekali jalan, batch keyset terbatas, satu baris gagal tidak menghentikan yang lain, jumlah di atas ukuran batch diuji. Job ini **belum** menolkan plaintext.
  - Baca: plaintext
  - Tulis: dual-write
  - Gerbang keluar: `security:readiness` melaporkan **nol baris terlindungi tanpa ciphertext** di setiap lingkungan
- **N+2**
  - Perubahan: **Switch baca.** Pencarian, dedupe, dan reveal membaca ciphertext dan hash berkunci; pencocokan hash lama dibuang; penulisan plaintext berhenti (penulisan tetap mengisi kolom `NOT NULL` lama dengan penanda tetap non-rahasia sampai kontrak, atau kolom dilonggarkan di rilis ini, pilihan implementasi). Saklar rollback **tidak** ditawarkan: itu akan menjadi fallback plaintext.
  - Baca: ciphertext / hash berkunci
  - Tulis: hanya ciphertext + hash berkunci
  - Gerbang keluar: satu siklus rilis penuh dengan switch hidup dan tanpa baris audit `IDENTIFIER_DECRYPT_FAILED`
- **N+3**
  - Perubahan: **Contract.** Job menolkan `normalized_value` dan `value_hash` lama dari setiap baris terlindungi (**job di bawah role khusus**, bukan DML di migrasi: migrasi ber-DML bertemu RLS `FORCE` dan dapat lolos di database CI kosong lalu gagal di produksi); lalu migrasi menambah `CHECK` yang membuat plaintext tak dapat direpresentasikan dan membuang indeks unik lama: profil `(identifier_type IN ('national_id','tax_id')) = (normalized_value IS NULL AND value_hash IS NULL AND value_encrypted IS NOT NULL AND value_hash_keyed IS NOT NULL)`; tabel 2 membuang `normalized_value` dan hash lama.
  - Baca: ciphertext / hash berkunci
  - Tulis: hanya ciphertext + hash berkunci
  - Gerbang keluar: **database** menolak NIK/NPWP plaintext baru (tes di bawah)

Butir acceptance "tes yang gagal bila NIK/NPWP baru tersimpan plaintext" punya dua bentuk jujur: sejak rilis N+2 tes perilaku pada kedua penulis, dan sejak N+3 tes tingkat database bahwa `INSERT` baris terlindungi dengan kolom plaintext ditolak **sebagai role aplikasi**.

**Yang tidak dapat dijangkau migrasi.** Plaintext yang sudah ada di artefak backup, arsip WAL, dan replika tetap di sana sampai kedaluwarsa atau dirotasi (ADR-0123). ADR ini tidak mengklaim penghapusan retroaktif; runbook harus menyatakan jendela backup dan pemilik memutuskan apakah akan dipersingkat.

### 8. Job backfill dan rekey berjalan sebagai role khusus

Job yang membaca plaintext dan memegang kunci ring adalah "job yang mendekripsi kredensial" menurut aturan audit program, sehingga ia **tidak** berjalan sebagai `awcms_app` dan **tidak** mewarisi `DATABASE_URL`/`WORKER_DATABASE_URL`:

- role login khusus (nama indikatif: `awcms_identifier_protect`) dengan `SELECT` tingkat kolom atas kolom pengenal dan `UPDATE` **hanya** atas kolom proteksi (dan, hanya di N+3, penolan plaintext), plus policy `RESTRICTIVE` baca **dan** tulis sehingga role tidak dapat memperluas pandangannya sendiri lewat UPDATE;
- kelas "dedicated-role job" di `scripts/jobs-env-allowlist.ts` (pola `telegram-engagement:dispatch` dan `awcms_social_dispatch`), cek `current_user` saat start, dan job ditahan dari runner generik;
- trigger yang membatasi **nilai**, bukan hanya kolom: role boleh mengisi kolom proteksi sekali dari NULL, boleh mengisi `normalized_value`/`value_hash` lama menjadi NULL hanya bila salinan berkunci ada dan id kuncinya ada di ring, dan tidak pernah menulis plaintext non-NULL (grant menyebut kolom mana, bukan nilai apa);
- pin `security:readiness` atas role dan policy yang mencocokkan ekspresi kanonik persis (`pg_get_expr`, ternormalisasi) **ditambah** probe perilaku dalam transaksi ber-rollback; pin substring tidak diterima;
- role yang sama kelak melayani job rekey.

### 9. Rencana tes (yang harus memerah saat kontrol dirusak)

| Mutasi (sementara)                                                               | Yang harus memerah                                                                                         |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| penulis menyimpan plaintext untuk tipe terlindungi (N+2 menyala)                 | tes perilaku penulis, kedua tabel                                                                          |
| buang satu `CHECK` dari N+3                                                      | tes penolakan insert tingkat database, sebagai `awcms_app`                                                 |
| pencarian menghash dengan purpose atau tenant yang salah                         | tes hash tak berhubungan lintas tenant dan lintas tipe                                                     |
| ciphertext dipindah ke baris, tenant, atau tipe lain                             | tes kegagalan AAD                                                                                          |
| cek duplikat hanya melihat satu bentuk hash selama N/N+1                         | tes duplikat-dalam-transisi (baris lama, lalu insert berkunci NIK yang sama)                               |
| rekey meninggalkan satu baris di `k1`                                            | tes hitungan prefiks dan tes idempotensi rekey                                                             |
| pasangan ring berbagi kunci / ring hilang                                        | penolakan validator dan runtime; `503` seragam, tidak ada yang tersimpan                                   |
| batch backfill tanpa pengurutan atau penyaringan di SQL                          | jalankan atas baris lebih banyak dari batch hingga selesai dan satu baris gagal tidak menghentikan sisanya |
| role khusus menulis nilai plaintext atau memperluas pandangannya lewat UPDATE    | tes penyalahgunaan login-sebagai-role (bukan `SET ROLE` dari superuser)                                    |
| proyeksi ekspor hilang atau mengembalikan nilai polos untuk tipe tak terlindungi | tes ekspor subjek dan gerbang registry                                                                     |
| tangkapan log atau audit memuat NIK/NPWP uji                                     | tes redaksi                                                                                                |

Plus: tes anggaran query bahwa pencarian tetap satu statement berapa pun ukuran ring, tinjauan keamanan independen (ini menyentuh `profile-identity`, modul sensitif), dan deklarasi lifecycle/readiness bersama diperbarui di migrasi yang sama.

### 10. Masking di tempat lain

Mask (`masked_value`) adalah satu-satunya bentuk tampilan di daftar, respons `POST`, layar admin, dan ekspor tabel lain. Nilai polos dapat dijangkau lewat tepat dua jalur: reveal procurement yang diaudit dan proyeksi ekspor subjek. Tidak ada log, baris audit, payload event, body galat, fixture anggaran query, atau ekspor dukungan yang membawa nilai, ciphertext, atau kedua hash. Dua penjaga ditambahkan: tes bahwa tangkapan audit/log kedua penulis tidak memuat deret 13 sampai 16 digit dari NIK/NPWP uji, dan pemeriksaan envelope event domain yang menolak payload berbentuk NIK/NPWP (diamnya envelope soal PII biasa adalah celah yang disebut di inventaris).

## Opsi yang ditolak

**A. Pertahankan plaintext dan hanya beri kunci pada hash.** Pemilik sudah memilih sebaliknya, dan ADR-0179 mencatat mengapa hash berkunci di samping nilai mentah tidak melindungi apa pun.

**B. Hash berkunci saja plus mask, tanpa ciphertext.** Perubahan terkecil dan tanpa rahasia yang dapat dipulihkan. Ditolak oleh syarat pemilik bahwa nilai tetap dapat dipulihkan untuk ekspor subjek dan tampilan sah, dan akan menghilangkan reveal procurement yang ada hari ini.

**C. Enkripsi deterministik atau dapat dicari (ciphertext adalah indeksnya).** Kesetaraan atas ciphertext tanpa hash terpisah. Ditolak: nilai sama menghasilkan ciphertext sama, sehingga frekuensi dan kesetaraan bocor ke siapa pun yang memegang tabel, penggunaan ulang nonce menjadi risiko tetap, dan ia mengikat pencarian pada kunci enkripsi sehingga satu kunci bocor juga mengalahkan indeks. Dua ring adalah jawaban yang sudah ada di repo.

**D. Satu ring bersama untuk kedua tabel, atau memakai ulang ring `crm_leads`/ADR-0179.** Satu kunci bocor akan membuka tiga dataset, dan ADR-0137 §3 melarang kunci hash yang juga kunci enkripsi. Pasangan ring per dataset hanya satu variabel lingkungan lagi masing-masing dan membatasi radius dampak.

**E. Tokenisasi dengan tabel vault atau layanan eksternal.** Menambah penyimpanan kedua dan dependensi yang harus dijalankan setiap instalasi, termasuk offline/LAN, untuk kelas data yang nilai polosnya tak pernah dibutuhkan aplikasi di luar dua jalur teraudit.

**F. KMS eksternal atau kunci data per baris sekarang.** Bentuk jangka panjang yang lebih baik (rotasi murah tanpa enkripsi ulang) tetapi dependensi baru dan model operasional yang tak dapat dipenuhi instalasi offline. Disimpan sebagai langkah kemudian di balik `resolveKeyRing`, dengan format tersimpan yang sudah membawa id kunci.

**G. Mengenkripsi setiap tipe pengenal di `awcms_profile_identifiers`.** Akan memaksa rahasia pada setiap instalasi, merusak enqueue WhatsApp (yang membaca nomor telepon polos), dan memperluas cakupan ke data yang tidak disebut pemilik. Penerima email dan telepon adalah pokok ADR-0179.

**H. Menolkan plaintext di migrasi.** DML di bawah RLS `FORCE` adalah jebakan yang sudah pernah dialami repositori ini (hijau di database CI kosong, gagal pada data nyata). Penolan adalah job di bawah role khusus, digerbangi readiness.

**I. Menawarkan saklar rollback kembali ke plaintext setelah N+2.** Itu tombol fail-open yang memunculkan kembali paparan yang dihapus ADR ini. Rollback sebelum N+3 adalah "deploy ulang N+1", karena plaintext masih ada.

## Konsekuensi

- Positif: NIK/NPWP tidak lagi terbaca dari tabel, replika, atau backup baru; oracle tebakan offline pada hash hilang; keunikan dan pencarian tetap bekerja; reveal dan ekspor subjek tetap memiliki akses ke nilai asli lewat dua jalur teraudit.
- Biaya: empat rahasia untuk disediakan (dua per dataset), dua job dan satu role khusus untuk dioperasikan, dua migrasi plus migrasi kontrak, bump MINOR kontrak modul untuk proyeksi ekspor, dan jalur empat rilis.
- Negatif: deployment tanpa ring tidak dapat menyimpan NIK/NPWP sampai menyediakannya (disengaja, `503` seragam); plaintext lama bertahan di backup yang disimpan; perlindungan `payment_ref`/`contact_ref` pemasok (bila diterima) memperluas pekerjaan.

## Risiko

- **Lubang dedupe saat transisi.** Antara N dan N+2 hash lama dan hash berkunci untuk satu nilai tidak bertabrakan di kedua indeks. Mitigasinya (periksa kedua bentuk di bawah advisory lock) bagian dari gerbang keluar N dan punya tes mutasi sendiri.
- **Backfill menemukan duplikat.** Normalisasi sengaja tidak berubah agar backfill tidak membuat tabrakan baru; tabrakan yang tetap muncul adalah cacat data yang dilaporkan dan dilewati job, tidak pernah diselesaikan diam-diam.
- **Kebocoran teks bebas.** NIK yang diketik ke `external_code`, `other`, atau kolom nama tetap plaintext. Pemeriksaan bentuk yang menolak nilai berbentuk NIK atau NPWP di luar tipe terlindungi adalah validasi lanjutan yang diterima pemilik (Keputusan pemilik 3); ia mengubah input yang diterima.
- **Kunci hilang adalah data hilang.** Kehilangan semua kunci yang menulis sebuah baris membuat ciphertext-nya tak dapat dipulihkan (hash juga). Runbook harus menyatakan ring dicadangkan dengan disiplin yang sama dengan `BACKUP_ENCRYPTION_KEY_FILE`, terpisah dari database.
- **Plaintext di backup** hidup lebih lama dari migrasi selama jendela retensi.
- **Biaya dekripsi di jalur panas.** Satu-satunya pembaca nilai polos adalah reveal dan ekspor subjek, keduanya jarang; pencarian memakai hash dan tidak pernah mendekripsi.

## Keputusan pemilik (2026-12-07)

Pemilik menjawab kelima pertanyaan terbuka pada 2026-12-07 (dicatat di Issue #1704) dan memilih:

1. **Cakupan procurement**: lindungi kelima tipe pengenal pemasok, dalam satu bentuk dan satu jalur reveal.
2. **Isi ekspor subjek**: ekspor subjek data membawa NIK/NPWP **polos**, lewat proyeksi ekspor milik modul, dengan bump MINOR kontrak modul.
3. **Penjaga teks bebas**: validasi lanjutan menolak nilai berbentuk NIK atau NPWP di `external_code` dan `other`, yang mengubah input yang diterima.
4. **Reveal untuk profil**: di luar slice ini; belum ada pembaca.
5. **Kadensi rilis**: empat rilis terpisah; gerbangnya bergantung data.

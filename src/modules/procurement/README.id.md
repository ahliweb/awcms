🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:c1f4386bc0d821d54eaf934b4187b9eba2e0f1703aab1799341f582a9fad9214 -->

# `procurement`

**Pemasok, penerimaan, retur pemasok, permintaan stok, dan transfer antarlokasi**
generik di atas buku besar inventori (Issue #888,
[ADR-0128](../../../docs/adr/0128-generic-procurement-supplier-receiving-transfer-module-admission.id.md)).
Paket desain lengkap (PRD-lite, state machine, ERD, matriks izin/RLS, kontrak
ledger, rekonsiliasi, rollback) ada di
[`docs/awcms/procurement.md`](../../../docs/awcms/procurement.id.md); berkas ini
adalah peta kodenya.

## Satu aturan

Procurement memiliki **dokumen**, tidak pernah **stok**. Finalise memposting
movement lewat `InventoryLedgerPort` (semua baris atau tidak sama sekali, satu
savepoint) dan reversal memposting movement kompensasi; tidak ada penulisan ke
tabel `awcms_inventory_*` di modul ini. State machine
(draft → submitted → finalised | cancelled, finalised → reversed) adalah trigger
database, sehingga dokumen finalised immutable dan tak ada yang pernah dihapus.

## Tata letak

| Path                                            | Isi                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `module.ts`                                     | Deskriptor: 17 izin, 2 event, 2 proyeksi reporting, `dataLifecycle` + `subjectData` untuk 8 tabel |
| `domain/procurement-types.ts`                   | Mode, status, tipe sumber ledger milik server — murni                                             |
| `domain/procurement-validation.ts`              | Validator request ketat (desimal eksak, tanpa status/total yang dinyatakan klien) — murni         |
| `domain/procurement-identifier.ts`              | Normalisasi dan klasifikasi identifier — murni                                                    |
| `domain/procurement-permissions.ts`             | Objek guard literal untuk `authorizeInTransaction`                                                |
| `domain/procurement-events.ts`                  | Konstanta tipe/versi event                                                                        |
| `application/procurement-posting.ts`            | Finalise dan reverse: satu-satunya kode yang menggerakkan stok (lewat port)                       |
| `application/procurement-document-directory.ts` | CRUD dokumen, submit, cancel, ambang persetujuan, `workflow_approval` opsional                    |
| `application/procurement-supplier-directory.ts` | Pemasok, label, identifier, reveal beraudit                                                       |
| `application/procurement-reporting.ts`          | Laporan live dan rekonsiliasi dokumen/ledger                                                      |
| `application/procurement-route-support.ts`      | Idempotensi, validasi body, dan pemetaan error bersama untuk route                                |
| `src/pages/api/v1/procurement/**`               | 16 berkas route tipis; masing-masing mengotorisasi lewat `defineTenantRoute`                      |

Status `active`: `/admin/procurement` (Issue #905) adalah layar admin yang disyaratkan
ADR-0021 kriteria 1, dan mendarat bersama entri `navigation`-nya (dijaga
`procurement.documents.read`). Cakupannya: pemasok (identifier ter-mask, reveal
ber-audit), dokumen semua mode dengan submit/finalise/cancel/reverse, ambang
persetujuan, laporan, dan rekonsiliasi. Menyunting draf di tempat
(`documents.update`) tidak ada di layar: batalkan lalu masukkan ulang.

**Ambang persetujuan:** berbasis biaya; hanya mencakup `receive` dan `supplier_return` (keduanya wajib `unitCost` per baris). `requisition` dan `transfer` tidak dibatasi biaya (gerbang berbasis mode/kuantitas adalah tindak lanjut tercatat).

**Batas presisi yang diterima pada fakta workflow (#1994).** Keputusan bahwa dokumen butuh persetujuan bersifat eksak: basis data menjumlahkan `line_total` dalam `numeric(30,6)` dan kode membandingkannya dengan ambang sebagai `numeric` di SQL (`procurement-document-directory.ts`, `${total}::numeric >= ${threshold}::numeric`). Hanya **fakta** `totalCost` yang diberikan ke workflow persetujuan berupa `Number(total)`, float64, karena mesin kondisi workflow hanya mengevaluasi `gt`, `gte`, `lt`, dan `lte` bila fakta dan literal graf sama-sama number (fakta string membuat setiap perbandingan berurutan bernilai `false`). Float64 membawa sekitar 15 sampai 16 digit signifikan, sehingga total di sekitar 10^15 kehilangan mikro-satuannya (`Number("1000000000000000.000001") === 1e15`), sedangkan total di sekitar 9x10^9 masih menyimpan keenam desimal. Ini **risiko yang diterima tanpa perubahan perilaku**: hanya dapat memengaruhi perutean antar tingkat di dalam workflow persetujuan untuk total di atas sekitar 10^9 yang juga berpecahan; tidak pernah menentukan apakah persetujuan diperlukan. Pengecualian terhadap "uang tidak lewat float" karena itu hanya fakta ini. Memperbaikinya berarti resolver kondisi desimal terdaftar dan `totalCost` string (definisi workflow, `facts_schema`, uji, Changeset); lakukan bila ada tenant yang merutekan pada nominal sebesar itu. `tests/procurement-validation.test.ts` memaku bentuknya (gerbang `numeric` SQL, satu-satunya pemakaian `Number(total)`) sehingga perubahan menjadi titik tinjauan yang disengaja.

## Pengenal saat disimpan (ADR-0182, Issue #1704, rilis N dari 4)

**Setiap** tipe pengenal pemasok (`tax_id`, `business_id`, `payment_ref`, `contact_ref`, `other`) **dilindungi**, sehingga tabel punya satu bentuk penyimpanan dan reveal ber-audit satu jalur baca (keputusan pemilik 1; lebih luas dari kata NIK/NPWP yang semula dipakai pemilik). Tiap baris membawa `value_encrypted` (amplop `v2` AES-256-GCM) dan `value_hash_keyed` (`keyId:HMAC-SHA256`) di samping mask.

**Rilis N adalah expand + dual-write.** `sql/691` menambah dua kolom nullable, `CHECK` format dan pasangan, serta indeks unik parsial pada `(tenant_id, supplier_id, identifier_type, value_hash_keyed)`. Pengenal baru ditulis ke **kedua** bentuk (`normalized_value` plaintext dan `value_hash` tanpa kunci seperti sebelumnya, ditambah ciphertext dan hash berkunci); daftar menampilkan mask dan reveal **masih membaca kolom lama** (peralihan baca = rilis N+2). Tidak ada backfill, scrub atau kolom yang dihapus di sini: baris dari sebelum rilis ini dilindungi oleh backfill rilis N+1.

- **Dua cincin, tidak pernah satu**, terpisah dari pasangan `profile_identity`: `PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS` dan `PROCUREMENT_IDENTIFIER_HASH_KEYS`, dideklarasikan di `environment.rules` modul sebagai rahasia, divalidasi `config:validate` (berpasangan, masing-masing 32 byte, tidak berbagi kunci dalam pasangan, dengan pasangan dataset lain atau cincin lain mana pun), hanya untuk web (tidak ada job yang menerimanya di rilis N). Kode: `domain/procurement-identifier-protection.ts`, dengan helper bersama `src/lib/security/identifier-protection.ts`.
- **Pengikatan.** AAD `{ purpose, tenantId, rowId }` dengan `purpose = procurement.supplier_identifier.<type>`; hash berkunci dihitung atas `{ purpose, tenantId }`. Id baris dibuat sebelum insert.
- **Tanpa cincin, tanpa tambah, tanpa reveal.** Tanpa kedua cincin, tambah **dan** reveal dijawab `503 IDENTIFIER_PROTECTION_UNCONFIGURED`, seragam, diputuskan sebelum pemasok atau pengenal dibaca (tanpa oracle keberadaan) dan tanpa fallback plaintext. Penolakan reveal di rilis N lebih ketat dari yang sebenarnya perlu (ia masih membaca plaintext); itu postur yang dibutuhkan peralihan baca, dan operator yang belum menyediakan cincin akan melihatnya begitu rilis N dideploy (`config:validate` memperingatkan di produksi).
- **Catatan upgrade (sediakan cincin SEBELUM deploy rilis N).** Sediakan **keempat** cincin (`PROFILE_IDENTIFIER_*` dan `PROCUREMENT_IDENTIFIER_*`, lihat `.env.example`) sebelum rilis ini tayang. Deployment yang melewatkannya tetap menyala, tetapi sejak saat itu penulisan NIK/NPWP profil serta setiap tambah atau reveal pengenal pemasok dijawab `503 IDENTIFIER_PROTECTION_UNCONFIGURED`. `security:readiness` gagal (critical, hanya produksi) selama modul aktif dari keduanya kehilangan cincin, cincin separuh pasangan atau tak terurai, atau kedua dataset berbagi kunci; `config:validate` memperingatkan di produksi. Penolakan berbagi kunci juga ditegakkan saat runtime, lintas kedua dataset, bukan hanya di validator.
- **Panjang nilai.** Nilai dibatasi sebelum dienkripsi: paling banyak 512 byte UTF-8 untuk profil (`MAX_IDENTIFIER_VALUE_BYTES`, `domain/identifier-validation.ts`; yang lebih panjang adalah `400 VALIDATION_ERROR`, tidak pernah galat database), 200 karakter untuk pengenal pemasok (paling banyak 600 byte). Amplop sekitar 52 karakter ditambah 4/3 byte dan `CHECK` mengizinkan 4096, sehingga nilai terbesar yang diterima muat dengan margin lebar.
- **Duplikat lintas dua bentuk hash**, sebagai pengecekan yang dijaga advisory lock (`supplierIdentifierExists`: hash lama **atau** kandidat berkunci mana pun, satu pernyataan) diikuti `INSERT` di dalam savepoint yang menelan pelanggaran unik (23505) indeks dedup lama atau berkunci dan tidak ada constraint lain (tabrakan primary key tetap muncul), sehingga balapan pada indeks mana pun adalah no-op senyap yang sama. Duplikat tetap berupa pengakuan `201` seragam yang sama, tanpa baris kedua dan tanpa baris audit.
- **Data subjek.** Pengenal pemasok tetap `exportable: false` dan `retain_under_obligation`; kedua kolom baru masuk `redactedColumns`.
- **Tidak pernah di log, baris audit, event atau respons**: atribut audit hanya memuat id pengenal, tipe dan klasifikasi.

Tes: `tests/identifier-protection.test.ts` dan `tests/integration/identifier-protection.integration.test.ts`; permukaan HTTP (`procurement-api.integration.test.ts`) berjalan dengan cincin terpasang.

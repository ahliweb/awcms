🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:e400f02512cda36608df1e681aa745179e99895bcd1473493bafc2333d20eaf9 -->

# `inventory`

**Buku besar stok** multi-lokasi generik yang dapat diaudit (Issue #887,
[ADR-0126](../../../docs/adr/0126-generic-multi-location-stock-ledger-module-admission.id.md)).

OTORITAS inventori bagi modul domain mana pun — commerce, POS, storefront — yang
hari ini menyimpan counter stoknya sendiri pada baris produk. Paket desain
lengkap (PRD-lite, ERD, kamus data, matriks izin/RLS, kontrak adapter konsumen,
jalur migrasi, rollback) ada di
[`docs/awcms/inventory-ledger.md`](../../../docs/awcms/inventory-ledger.id.md);
berkas ini adalah peta kodenya.

## Satu aturan

`awcms_inventory_movements` adalah kebenaran dan bersifat **append-only**.
`awcms_inventory_balances` adalah read model yang selalu sama dengan jumlahnya.
Tidak ada yang menulis `on_hand` selain `postLegs` di
`application/inventory-ledger.ts`, dalam transaksi yang sama dengan movement
yang mengubahnya. **Klien tidak pernah bisa menegaskan saldo**: tak ada endpoint
yang menerimanya, setiap body request divalidasi ketat, dan body yang menyebut
`onHand`/`balanceAfter` adalah `400`.

## Tata letak

| Path                                                  | Isinya                                                                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `module.ts`                                           | Deskriptor: 12 izin, 2 event, proyeksi `inventory.low_stock`, `dataLifecycle` + `subjectData` untuk setiap tabel                          |
| `domain/inventory-types.ts`                           | Tipe movement, tanda yang dimiliki masing-masing, kebijakan — murni                                                                       |
| `domain/inventory-quantity.ts`                        | Parsing/format desimal eksak di atas `BigInt` sejuta-an — tanpa float sama sekali                                                         |
| `domain/inventory-validation.ts`                      | Validator request ketat, fingerprint replay, penjaga bentuk-kredensial pada id buram                                                      |
| `domain/inventory-permissions.ts`                     | `INVENTORY_GUARDS` — objek guard literal (gerbang cakupan-penegakan hanya mengenalinya sebagai literal)                                   |
| `domain/inventory-events.ts`                          | Konstanta tipe/versi event                                                                                                                |
| `application/inventory-ledger.ts`                     | **Inti posting.** Identitas sumber idempoten, kunci baris urutan tetap, UPDATE terjaga, transfer, pembalikan, sinyal stok rendah          |
| `application/inventory-location-directory.ts`         | Lokasi dan kebijakan stok negatif                                                                                                         |
| `application/inventory-balance-directory.ts`          | Baca saldo, ambang, rekonsiliasi (irisan per lokasi), rebuild                                                                             |
| `application/inventory-reconcile-job.ts`              | Badan job beririsan yang dapat dilanjutkan di balik `inventory:balances:reconcile`; memanggil dua fungsi `sql/950`, tak pernah buku besar |
| `application/inventory-reconciliation-verdicts.ts`    | Membaca verdik tersimpan beserta umurnya; `never_verified` bukan `consistent`                                                             |
| `application/inventory-movement-directory.ts`         | Pembacaan buku besar dengan paginasi keyset                                                                                               |
| `application/inventory-route-support.ts`              | Pipa body/idempotensi dan pemetaan penolakan -> HTTP yang dipakai bersama 14 berkas route                                                 |
| `application/inventory-ledger-port-adapter.ts`        | `InventoryLedgerPort` konkret untuk konsumen in-process                                                                                   |
| `../_shared/ports/inventory-ledger-port.ts`           | Kontrak adapter konsumen — yang menjadi tumpuan konsumen, tidak pernah internal modul ini                                                 |
| `../../pages/api/v1/inventory/**`                     | 14 berkas route tipis; setiap satunya `defineTenantRoute` dan mengotorisasi lewat chokepoint ADR-0063                                     |
| `sql/169_awcms_inventory_schema.sql`                  | Lima tabel, RLS FORCE, FK komposit, trigger immutabilitas, constraint trigger tertunda untuk transfer seimbang                            |
| `sql/170_awcms_inventory_permissions.sql`             | Seed katalog izin (tidak memberi apa pun ke role mana pun)                                                                                |
| `sql/950_awcms_inventory_reconciliation_verdicts.sql` | Tabel verdik dan dua fungsi `SECURITY DEFINER` sempit untuk rekonsiliasi terjadwal (Issue #2098)                                          |
| `../../../scripts/inventory-balances-reconcile.ts`    | `bun run inventory:balances:reconcile` — entrypoint worker tipis di atas job runner bersama                                               |

## Invarian dan di mana masing-masing ditegakkan

| Invarian                                                | Ditegakkan oleh                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Movement append-only                                    | Trigger baris (`55000`) **dan** `REVOKE UPDATE, DELETE, TRUNCATE FROM awcms_app`                                         |
| Tak ada referensi melintasi tenant/lokasi               | RLS FORCE **dan** foreign key komposit `(tenant_id, id)` pada setiap referensi                                           |
| Transfer adalah pasangan seimbang                       | `postLegs` memvalidasi kedua leg sebelum menulis **dan** constraint trigger tertunda menolak COMMIT selain itu           |
| Tipe memiliki tanda                                     | `CHECK` pada `quantity_delta` per `movement_type`                                                                        |
| Stok tidak bisa negatif diam-diam                       | Baris terkunci + `UPDATE … WHERE on_hand + delta >= 0` terjaga + kebijakan lokasi/tenant                                 |
| Dua percobaan pada unit terakhir: satu menang           | Kunci baris; dibuktikan dengan 12 penjualan serentak atas satu unit                                                      |
| Replay mengembalikan yang asli                          | Unique `(tenant, source_type, source_id, source_line, operation)` + advisory lock yang menserialkan identitas            |
| `balance == SUM(movements)`                             | `GET …/balances/reconciliation` membuktikannya; `POST …/balances/rebuild` memperbaikinya dari buku besar                 |
| Verdik tersimpan menyebut umurnya                       | `checked_at` pada baris verdik, `ageSeconds` pada jam database di model baca; lokasi tanpa baris adalah `never_verified` |
| Satu opening per kunci; pembalikan paling banyak sekali | Partial unique index                                                                                                     |

## Status: `active`

Didaftarkan `experimental` selama masih hanya-API (seperti `push_delivery`,
ADR-0074), karena ADR-0021 kriteria 1 mewajibkan setiap modul `active` punya
layar admin. `/admin/inventory` (Issue #894) adalah layar itu — saldo dengan
sinyal stok rendah, riwayat pergerakan, penyesuaian dengan pembalikan (panel
alasan), transfer, lokasi, kebijakan stok negatif dan ambang, serta rekonsiliasi
baca-saja — dan hadir bersama entri `navigation`-nya, sehingga modul ini
`active`. Layar tidak pernah menegaskan saldo: setiap perubahan di dalamnya
adalah sebuah pergerakan.

## Rekonsiliasi: irisan per lokasi dan verdik tersimpan (Issue #2098)

Membuktikan `balance == SUM(movements)` berarti membaca buku besar, sehingga
biayanya tumbuh bersama umur tenant; dijalankan sebagai satu statement atas satu
tenant penuh, ia yang pertama mencapai statement timeout 15 dtk pada jutaan baris
buku besar. Pengukurannya ada di
catatan riset `inventory-reconcile-cost-2026-12-16` (PR #2136, di `docs/research/` setelah di-merge); keputusan
pemilik 16 Desember 2026 terdiri dari dua bagian, keduanya ada di sini, dan
**tanpa perubahan skema pada buku besar**:

1. **Skop per lokasi.** `reconcileBalances(tx, tenant, locationId)` membuktikan
   satu lokasi dengan satu statement terbatas; biayanya sebesar lokasi itu, dan
   planner dapat menjalankannya sebagai `GroupAggregate` index-only pada
   `awcms_inventory_movements_item_idx` (terukur pada 500.000 baris buku besar;
   lokasi kecil semurah seq scan). Lokasi
   dipatok dengan kesamaan, bukan `$1 IS NULL OR location_id = $1` (dijaga uji
   unit), karena bentuk `OR` membuat rencana berparameter tak memakai indeks
   penutup. **Panggilan tanpa skop tetap diizinkan** dan mengembalikan apa yang
   selalu dikembalikannya, kini sebagai penelusuran lokasi tenant dalam urutan
   kunci, satu statement terbatas per lokasi, dengan batas 500 kunci yang sama
   dipakai bersama antar irisan (jumlah kunci dan hitungan kebijakan tetap
   seluas skop penuh). Plafonnya dinyatakan, tidak disembunyikan: tiap statement
   dibatasi `DATABASE_STATEMENT_TIMEOUT_MS` dan ukuran SATU lokasi, dan jumlah
   statement dibatasi jumlah lokasi stok yang diberi nama tenant. Satu lokasi
   yang buku besarnya sendiri melebihi timeout tetap tak bisa dibuktikan lewat
   request. `rebuildBalances` mendeteksi drift dengan cara yang sama.
2. **Job terjadwal beririsan yang menyimpan verdik.**
   `bun run inventory:balances:reconcile` (harian, di luar jam sibuk)
   membuktikan satu lokasi demi satu untuk setiap tenant aktif dan menimpa satu
   baris per `(tenant, location)` di `awcms_inventory_reconciliation_verdicts`.
   **Kursornya adalah kebasian verdik tersimpan**: tiap langkah mengambil lokasi
   yang terakhir diverifikasi paling lama (yang belum pernah diverifikasi lebih
   dulu) dan belum dicoba run ini, sehingga run yang terpotong melanjutkan di
   tempat yang ditunjuk data, dan lokasi yang terus gagal (dilaporkan sebagai
   irisan gagal, hanya kelas galat) tak bisa membuat yang lain kelaparan.
   Isolasi kegagalan per tenant, `--dry-run` (membuktikan, tak menyimpan),
   telemetri JSON, dan statement timeout datang dari job runner bersama. Job
   dinyatakan **aktif**, bukan "tinjau-sebelum-run-pertama": tick pertamanya
   melakukan hal yang sama dengan tiap tick (membaca buku besar, menimpa baris
   turunan); tak ada yang dipublikasikan, dihapus, atau diperbaiki. Drift adalah
   **temuan, bukan kegagalan**: disimpan dan dihitung, run tetap sukses, dan
   perbaikannya adalah `POST …/balances/rebuild` yang diaudit.

Worker **tak memegang privilege apa pun pada buku besar maupun tabel verdik**
(batas payroll #978/#1014 tetap berlaku). Kedua langkah lewat dua fungsi
`SECURITY DEFINER` sempit milik role tanpa anggota `awcms_inventory_reconciler`
(`SELECT` per kolom, `EXECUTE` hanya untuk `awcms_worker`), yang menghitung
sendiri setiap angka tersimpan dari buku besar: pemanggil tak bisa memalsukan
verdik. Fungsi pembuktian HANYA mengembalikan hitungan, sebuah bendera, dan
jam, tak pernah referensi item atau kuantitas, sehingga bahkan dry run tak
memberi worker apa pun dari buku besar selain hitungan; contoh drift ada di
baris tersimpan. Argumen tenant harus sama dengan konteks sesi, tetapi itu
hanya menjaga dari bug pemanggil, **bukan batas tenant**: worker mengatur
konteksnya sendiri (seperti di `sql/200`); yang membatasi worker yang
dibobol adalah apa yang dapat dilakukan fungsinya. Verdik yang lebih baru tak
pernah ditimpa yang lebih lama. `awcms_app` hanya dapat `SELECT` tabelnya.

`GET /api/v1/inventory/balances/reconciliation/verdicts` (izin yang sama dengan
rekonsiliasi langsung) mengembalikan setiap lokasi beserta verdik tersimpannya,
yang paling basi dulu: `checkedAt`, `ageSeconds` pada jam database, hitungan, dan
paling banyak 25 contoh drift. Verdik basi **ditampilkan beserta umurnya, tak
pernah disembunyikan**, tak ada ambang yang mengubahnya menjadi "tidak diketahui",
dan lokasi yang belum dijangkau job adalah `never_verified`, bukan `consistent`.
Belum ada panel layar admin untuknya.

Di luar cakupan, sesuai keputusan: skema checkpoint-plus-delta atau kolom
sekuens per kunci pada buku besar append-only (butuh ADR tersendiri, termasuk apa
arti purge lifecycle bagi "jumlah seluruh buku besar").

## Yang TIDAK ada di sini

Layar untuk `inventory.movements.create` (aksi konsumen; `balances.rebuild`
punya aksi layar berpagar sejak Issue #901); reservasi/hold; konversi satuan;
costing/valuasi; posting atomik multi-baris; archive-lalu-purge dan partisi
(tidak ada yang mem-purge buku besar, dan deskriptor menyatakannya —
ADR-0126 §7).

## Tes

- `tests/inventory-validation.test.ts` — validator, aritmetika kuantitas, aturan
  "tak ada saldo yang ditegaskan klien", bentuk deskriptor modul (tanpa DB).
- `tests/integration/inventory-ledger.integration.test.ts` — inti posting
  terhadap PostgreSQL nyata sebagai `awcms_app` dengan RLS FORCE: konkurensi
  pada unit terakhir, atomisitas dan replay transfer, penyesuaian + pembalikan,
  append-only dari role runtime maupun pemilik tabel, isolasi lintas-tenant,
  rekonsiliasi/rebuild, sinyal stok rendah + proyeksi, event/outbox, port
  konsumen, query plan, dan uji beban.
- `tests/integration/inventory-api.integration.test.ts` — handler route nyata:
  default-deny, `Idempotency-Key`, penolakan, audit.
- `tests/integration/inventory-reconcile-job.integration.test.ts` — rekonsiliasi
  beririsan dan job terhadap PostgreSQL nyata: laporan tanpa skop sama dengan
  irisannya, batas 500 kunci bersama, verdik tersimpan per lokasi sebagai
  `awcms_worker` (yang tak memegang privilege tabel), kursor kebasian, isolasi
  kegagalan, `--dry-run`, fungsi definer menolak tenant lain, dan verdik tersimpan
  dibaca kembali beserta umurnya.
- `tests/inventory-reconcile-job.test.ts` — apa yang diberikan dan ditolak
  migrasi, pengaitan registri job, statement per lokasi yang kritis bagi planner
  (tanpa DB).

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](03-erd-data-dictionary.md)

<!-- i18n-source-hash: sha256:86098f3993b52e42c4b8b9545c3d7db568ee2cafb7ef7675ab8b88e723707054 -->

# 03. ERD, kamus data, state machine dan matriks akses

Langkah alur 5, 6 dan 7. Masukan: inventaris per layar di
[berkas 02](02-ux-flows.id.md) bagian 6 dan kebutuhan di [berkas 01](01-prd.id.md).
Sumber keputusan: ADR-0190 bagian 4 (berkas ini memperincinya, tidak mengubahnya).
Indeks: [README](README.id.md). **Tidak ada SQL yang ditulis di sini dan tidak
ada nomor migrasi yang dicadangkan**; nama tabel dan kolom adalah usulan untuk
ditinjau. Migrasi nyata mengikuti [`../database-migrations.md`](../database-migrations.md)
dan immutable setelah diterapkan.

## 1. Konvensi yang berlaku untuk setiap tabel

- Prefix `awcms_billing_` atau `awcms_payments_`; setiap tabel **tenant-scoped**:
  `tenant_id` not null, row level security `ENABLE` **dan `FORCE`**, policy pada
  variabel konteks tenant, foreign key tenant komposit, indeks untuk setiap kolom
  foreign key (`db:fk-index:check`), deskriptor `dataLifecycle` di **migrasi yang
  sama** (`data-lifecycle:table-coverage:check`).
- Waktu adalah `timestamptz`, diambil dari jam database bila menentukan suatu aturan.
- **Uang**: `*_amount_minor bigint` ditambah `currency char(3)` ditambah
  `currency_exponent smallint`, CHECK bahwa nominal tidak negatif bila negatif
  tidak bermakna, tanpa float, tanpa `numeric` (opsi I yang ditolak ADR-0190).
  Exponent IDR 0. DOKU: IDR tanpa desimal, `order.amount` paling banyak 12 digit,
  diperiksa sebelum memanggil.
- Soft delete hanya untuk baris ala katalog selama belum dirujuk; **baris posted
  atau final tidak pernah dihapus** (lihat bagian 5).
- Identifier adalah UUID yang dibangkitkan aplikasi; nomor invoice yang terbaca
  manusia terpisah dan tidak pernah menjadi kunci.
- Role worker yang melakukan dispatch atau sweep mendapat grant minimum pada
  kolom yang persis dibutuhkan; tes terikat-role login sebagai role itu, bukan superuser.

## 2. Tabel billing

| Tabel (usulan)                         | Tujuan dan kolom kunci                                                                                                                                                                              | Mutabilitas                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `awcms_billing_service_items`          | kode (unik per tenant), nama, jenis `one_off\|recurring\|metered`, status, kolom soft-delete.                                                                                                       | Dapat disunting; soft delete hanya selama belum dirujuk |
| `awcms_billing_price_versions`         | item, currency, exponent, `unit_amount_minor`, interval, `valid_from`, `valid_to` (setengah-terbuka), kategori pajak. **Exclusion constraint**: tanpa jendela tumpang tindih per item dan currency. | **Append-only**                                         |
| `awcms_billing_profiles`               | nama legal, alamat, e-mail dan telepon kontak, NPWP **terenkripsi + keyed hash** (pola ADR-0137), id party `profile_identity` opsional (rujukan, identitas tidak disalin).                          | Dapat disunting; soft delete                            |
| `awcms_billing_subscriptions`          | profil, item, state, tanggal jangkar; rujukan opsional ke `awcms_tenant_subscriptions` untuk kasus operator-menjual-ke-tenant (**hanya rujukan; billing tidak pernah menulisnya**).                 | State machine                                           |
| `awcms_billing_subscription_periods`   | langganan, jendela periode, versi harga yang dipakai, id snapshot pajak, id invoice, state.                                                                                                         | Insert, lalu state machine                              |
| `awcms_billing_invoices`               | profil, nomor (null sampai difinalisasi), seri, state `draft\|open\|paid\|void`, currency, subtotal, pajak, total, jatuh tempo, alasan void, waktu finalisasi.                                      | Draf dapat disunting; **beku sejak `open`**             |
| `awcms_billing_invoice_lines`          | invoice, item, versi harga, deskripsi, kuantitas, nominal satuan, id snapshot pajak dan nominal salinan.                                                                                            | Dapat disunting saat draf; **beku sejak `open`**        |
| `awcms_billing_invoice_counters`       | tenant, seri, kunci periode, nilai terakhir. Di-row-lock saat finalisasi; di balik seam `InvoiceNumberAllocator` agar ADR-0017 dapat menggantinya. Nomor unik per (tenant, seri).                   | Update terkunci                                         |
| `awcms_billing_credit_notes` (ditunda) | merujuk invoice, nomor sendiri, nominal; **didesain sekarang, tidak diaktifkan di irisan ini**.                                                                                                     | Append-only                                             |
| `awcms_billing_usage_events` (ditunda) | metering dengan kunci idempotensi sumber; **tidak diaktifkan di irisan ini**.                                                                                                                       | Append-only                                             |

Invoice **tidak** ditandai paid dengan menulis `state`: trigger database (pola
ADR-0128) hanya mengizinkan `open -> paid` bila alokasi untuk payable menutup
total, dan menolak update apa pun pada baris beku. `paid` karena itu adalah
akibat dari fakta alokasi, bukan masukan.

## 3. Tabel payments

| Tabel (usulan)                        | Tujuan dan kolom kunci                                                                                                                                                                                                                                                                                                                                        | Mutabilitas                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `awcms_payments_merchant_accounts`    | provider (`doku`; `duitku` dicadangkan), lingkungan `sandbox\|live`, label tampilan, **ciphertext kredensial** (terenkripsi, AAD = tenant, baris, tujuan), id kunci, **hash token webhook**, flag kapabilitas (hosted checkout, status inquiry, refund, recurring; **default mati**), status, kesehatan terakhir. Unik (tenant, provider, lingkungan, label). | Dapat disunting admin gateway; secret hanya-tulis |
| `awcms_payments_payables`             | `(payable_kind, payable_id)` opaque, nominal, currency, exponent, kunci konsumen (unik per tenant), state open/closed.                                                                                                                                                                                                                                        | Nominal beku setelah attempt pertama              |
| `awcms_payments_attempts`             | payable, akun, **referensi order provider** (opaque, unik per akun dan lingkungan), nominal, currency, kedaluwarsa yang diminta, kedaluwarsa yang dilaporkan provider, state (bagian 5), referensi provider, `idempotency_key_hash`. Tanpa instrumen pembayar.                                                                                                | State machine                                     |
| `awcms_payments_provider_event_inbox` | tenant, akun, provider, **hash body mentah persis**, id request provider, hasil verifikasi, kunci dedupe, waktu terima. Unik (tenant, akun, kunci dedupe). Body disimpan hanya selama rekonsiliasi membutuhkannya, diredaksi, menurut deskriptor.                                                                                                             | Append-only                                       |
| `awcms_payments_outbox`               | operasi (`create_checkout\|inquire_status\|refund`), attempt, lease klaim, jumlah percobaan, jenis outcome (taksonomi `provider-outcome`), waktu jalan berikutnya. Tabelnya sendiri, tidak pernah outbox domain-event generik.                                                                                                                                | Diklaim dan diperbarui dispatcher                 |
| `awcms_payments_settlements`          | attempt, `not_settled\|settled\|refunded\|partially_refunded`, referensi settlement provider, waktu. **Terpisah dari state pembayaran.**                                                                                                                                                                                                                      | State machine, riwayat append                     |
| `awcms_payments_allocations`          | attempt ke payable: nominal, waktu, aktor (sistem atau manusia). **Append-only; satu-satunya yang bisa membuat invoice paid.**                                                                                                                                                                                                                                | Append-only                                       |
| `awcms_payments_refunds` (skema, OFF) | attempt, nominal, alasan, rujukan persetujuan, outcome. Tidak ada endpoint yang diaktifkan; butuh kapabilitas per akun dan persetujuan.                                                                                                                                                                                                                       | State machine                                     |
| `awcms_payments_reconciliation_items` | tipe (`late\|duplicate\|amount_mismatch\|orphan_event\|unresolved_attempt`), rujukan, pemilik, state, resolusi dan alasan. Baris riwayat append-only.                                                                                                                                                                                                         | Riwayat append-only                               |
| `awcms_payments_pay_links`            | invoice (payable), **hash token** (acak 256-bit, tidak pernah disimpan polos), kedaluwarsa, waktu dicabut, terakhir dipakai. Resolve hanya ke satu payable.                                                                                                                                                                                                   | Dapat dicabut                                     |

ERD (hanya relasi):

```mermaid
erDiagram
  billing_profiles ||--o{ invoices : bills
  invoices ||--o{ invoice_lines : has
  service_items ||--o{ price_versions : priced_by
  price_versions ||--o{ invoice_lines : snapshot_of
  subscriptions ||--o{ subscription_periods : has
  subscription_periods ||--o| invoices : opens
  invoices ||--|| payables : "opaque ref (kind,id)"
  payables ||--o{ attempts : has
  merchant_accounts ||--o{ attempts : used_by
  merchant_accounts ||--o{ provider_event_inbox : receives
  attempts ||--o{ outbox : dispatched_by
  attempts ||--o| settlements : settles
  attempts ||--o{ allocations : allocates
  payables ||--o{ allocations : covered_by
  attempts ||--o{ reconciliation_items : raises
  payables ||--o{ pay_links : reached_by
```

`invoices -- payables` **bukan** foreign key dari payments ke billing: payable
bersifat opaque, disuplai lewat port netral di `src/modules/_shared/ports/`,
sehingga `payments` tidak mengimpor apa pun dari `billing` (`modules:dag:check`).

## 4. Klasifikasi dan retensi

Batas minimum hukum per kelas mengikuti pembacaan proyek atas hukum, dan itu bukan nasihat
hukum ([`legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md), bagian 4).
Nilai yang bergerbang adalah deskriptor tiap tabel; ia tidak boleh di bawah minimumnya.

- **Catatan keuangan:** 10 tahun sejak akhir tahun buku. Deskriptor dalam hari butuh
  sekurangnya 4.018 hari untuk itu.
- **Data pelanggan, pesanan, dan keluhan:** sekurangnya 5 tahun **sejak datanya
  diperoleh**, bila penerapannya penyelenggara perdagangan elektronik (PP 80/2019 Pasal
  25(1)(b)).
- **Profil penagihan:** sampai hubungannya berakhir, dan 5 tahun lagi untuk penyelenggara
  seperti itu. 5 tahun itu lebih panjang dari minimumnya: **usulan, pemilik yang memutuskan**,
  bukan hukum.
- **Identitas yang tercetak di invoice** tetap bersama invoice-nya. Field profil yang tidak
  pernah tercetak boleh hilang saat hubungannya berakhir, kecuali 5 tahun di atas berlaku.

| Data                                   | Klasifikasi      | Kelas retensi                                                                           | Ungkap / masking                                    |
| -------------------------------------- | ---------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Katalog, versi harga                   | internal         | catatan bisnis                                                                          | tidak ada                                           |
| Nama, alamat, kontak profil penagihan  | pribadi          | selama hubungan; lalu 5 tahun atau tidak sama sekali, lihat di atas                     | termasking di daftar; entri registri subject-data   |
| **NPWP**                               | **sensitif**     | seperti profil                                                                          | terenkripsi, keyed hash, termasking, ungkap diaudit |
| Invoice, baris, credit note            | catatan keuangan | **catatan keuangan, 10 tahun**                                                          | tidak ada; immutable                                |
| Attempt, alokasi, settlement           | catatan keuangan | catatan keuangan, 10 tahun                                                              | hanya referensi provider                            |
| Inbox event provider (hash, id, vonis) | operasional      | pendek; pesan yang membuktikan pembayaran dihitung sebagai catatan keuangan (inferensi) | tanpa body mentah di API mana pun                   |
| Baris outbox                           | operasional      | kelas operasional pendek setelah selesai                                                | tidak ada                                           |
| Item rekonsiliasi dan riwayat          | catatan keuangan | catatan keuangan, 10 tahun                                                              | termasking                                          |
| Kredensial merchant                    | **rahasia**      | sampai dirotasi atau dihapus, lalu crypto-erase                                         | hanya-tulis, tidak pernah dikembalikan              |
| Token pay link                         | keamanan         | sampai kedaluwarsa ditambah masa tenggang pendek                                        | hanya hash                                          |

Legal hold: sumber daya di bawah legal hold ditolak oleh purge manual (repo sudah
menolaknya untuk endpoint purge retensi). Registri subject-data mendapat entri
untuk field profil penagihan (ekspor DSAR); invoice dan fakta pembayaran
**dipertahankan karena alasan hukum dan tidak dapat dihapus atas permintaan**,
yang dinyatakan jujur di berkas 06.

## 5. State machine

Empat kolom state independen, masing-masing dengan transisi yang ditegakkan
database (trigger), seperti ADR-0190 bagian 7.

**Invoice** (`billing`): `draft -> open -> paid | void`. `open -> void` hanya
bila tidak ada attempt `pending` atau `unknown`, kecuali kedaluwarsa atau
pembatalan otoritatif atau resolusi yang disetujui menutupnya. `paid` dan `void`
terminal. `uncollectible` sengaja tidak ada di v1.

**Attempt** (`payments`):

```mermaid
stateDiagram-v2
  [*] --> created
  created --> pending: provider accepted checkout
  created --> failed_confirmed: provider refused (authoritative)
  created --> unknown: call outcome unknown
  pending --> paid_authoritative: verified notification or status inquiry
  pending --> expired: authoritative expiry
  pending --> cancelled: authoritative cancel
  pending --> failed_confirmed: authoritative failure
  pending --> unknown: inquiry unreadable
  unknown --> pending: inquiry resolves
  unknown --> paid_authoritative: inquiry resolves
  unknown --> expired: inquiry resolves
```

`paid_authoritative`, `expired`, `cancelled`, `failed_confirmed` terminal.
`pending` dan `unknown` **belum selesai** dan memblokir attempt pengganti untuk
payable yang sama.

**Settlement:** `not_settled -> settled -> refunded | partially_refunded`.
**Entitlement:** dimiliki `identity_access`, deny-only; tidak dimodelkan di sini.

**Status DOKU ke state attempt (pilihan desain kita, OQ-D10):**

| `transaction.status` DOKU    | Sumber                  | State attempt                           | Catatan                                                                     |
| ---------------------------- | ----------------------- | --------------------------------------- | --------------------------------------------------------------------------- |
| `SUCCESS`                    | notifikasi atau inquiry | `paid_authoritative`                    | Final menurut halaman. Hanya setelah autentikasi dan pengikatan.            |
| `PENDING`                    | inquiry                 | `pending`                               |                                                                             |
| `EXPIRED`                    | inquiry                 | `expired`                               | Final menurut halaman.                                                      |
| `FAILED`                     | notifikasi (Checkout)   | **diabaikan**                           | Halaman menyuruh mengabaikannya untuk Checkout.                             |
| `FAILED`                     | inquiry                 | tetap `pending`                         | Halaman: tidak final. Diselesaikan oleh kedaluwarsa atau status berikutnya. |
| `REFUNDED`                   | inquiry                 | settlement `refunded`                   | Final menurut halaman; jalur refund OFF, jadi juga direkonsiliasi.          |
| `TIMEOUT`, `REDIRECT`        | inquiry                 | `unknown` atau `pending` (dikonfirmasi) | Semantik belum terverifikasi (OQ-D10).                                      |
| `PARTIAL_REFUNDED`, `VOIDED` | inquiry (kartu)         | item rekonsiliasi                       | Hanya muncul di contoh (OQ-D10).                                            |
| apa pun yang tak dikenal     | apa saja                | `unknown` ditambah item rekonsiliasi    | Parse tidak ketat; tidak pernah default ke sukses.                          |

## 6. Idempotensi, locking dan outbox

- **`Idempotency-Key`** wajib pada: create attempt, buat atau finalisasi invoice,
  void invoice, credit note, refund, pembayaran manual, resolusi item
  rekonsiliasi, rotasi kredensial. Kunci disimpan sebagai hash bersama **hash
  request kanonik**; request dengan kunci sama dan body beda adalah `409`.
- **Referensi order provider**: dibangkitkan kita per attempt, opaque, dalam batas
  DOKU (maks 64 karakter, **maks 30 bila kanal kartu aktif**, sehingga desain
  memakai paling banyak 30), unik per (akun, lingkungan). Referensi baru per
  attempt menghindari ketergantungan pada OQ-D8.
- **Create checkout** menulis attempt (`created`) dan baris outbox dalam satu
  transaksi; dispatcher mengklaimnya dengan lease, memanggil DOKU **di luar
  transaksi mana pun**, mengklasifikasi hasil dengan `classifyProviderCall`,
  merutekan dengan `decideRouting` (kind `financial`), lalu mencatat outcome.
  `accepted` dan `unknown` tidak pernah diulang ke provider lain; untuk operasi
  finansial tidak diulang sampai rekonsiliasi menyelesaikannya.
- **Ingest webhook** menulis baris inbox (dedupe unik) dan mengambil **advisory
  lock pada (tenant, akun, kunci dedupe)** sehingga pengiriman identik konkuren
  menghasilkan satu efek. Pengulangan dijawab 2xx.
- **Alokasi (OQ-P2):** menyisipkan alokasi mengambil row lock pada **payable**,
  memeriksa `sum(allocations) + new <= payable.amount`, dan menyisipkan
  append-only. Trigger billing kemudian menurunkan `paid` untuk invoice di bawah
  row lock invoice hanya bila total tertutup. Dua pembayaran untuk satu payable
  tidak bisa sama-sama teralokasi penuh. Kelebihan di atas sisa menjadi item
  rekonsiliasi, bukan alokasi.
- **Sweep** (status inquiry untuk `pending` dan `unknown`, pemindaian
  rekonsiliasi) memfilter di SQL hanya baris yang akan diproses, mengurutkan agar
  setiap baris akhirnya tercapai, dan mengisolasi kegagalan tenant atau akun satu
  sama lain.
- **Alokasi nomor** mengunci baris counter saat finalisasi; finalisasi yang
  di-rollback **tidak menghabiskan nomor**, properti yang disengaja di balik seam.

## 7. Permission, ABAC dan RLS

Nama mengikuti bentuk `<module>.<resource>.<action>` repo (bandingkan
`tax.rules.read`) dan akan **di-seed oleh migrasi yang memperkenalkannya**;
permission yang tidak di-seed menolak bahkan owner (repo pernah kena dua kali).
Tanpa jalan pintas `.all`. Setiap handler melewati `authorizeInTransaction`
(`access:chokepoint:check`).

| Permission                                | Mengizinkan                                           | Role default (usulan)                           | Kondisi ABAC (tolak kecuali)                                                                |
| ----------------------------------------- | ----------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `billing.catalog.read/.manage`            | baca / tulis katalog dan versi harga                  | operator billing, admin                         | tenant cocok                                                                                |
| `billing.profiles.read/.manage`           | baca / tulis profil                                   | operator billing                                | tenant cocok                                                                                |
| `billing.profiles.reveal`                 | ungkap NPWP (diaudit, alasan wajib)                   | peninjau keuangan                               | tenant cocok; alasan ada                                                                    |
| `billing.invoices.read/.manage`           | baca / draf, finalisasi, void                         | operator billing                                | tenant cocok; `void` juga butuh persetujuan bila dikonfigurasi                              |
| `billing.subscriptions.read/.manage`      | baca / kelola langganan dan periode                   | operator billing                                | tenant cocok                                                                                |
| `payments.accounts.read/.manage`          | baca termasking / buat, rotasi, aktifkan kapabilitas  | admin gateway                                   | tenant cocok; **live** juga butuh flag pemilik                                              |
| `payments.attempts.read`                  | baca attempt                                          | operator billing, keuangan                      | tenant cocok                                                                                |
| `payments.attempts.create`                | memulai attempt dari invoice terbuka                  | operator billing (dan jalur pay-link, di bawah) | tenant cocok; invoice open; tidak ada attempt belum selesai                                 |
| `payments.reconciliation.read/.resolve`   | baca / selesaikan item                                | peninjau keuangan                               | tenant cocok; pemisahan tugas: penyelesai bukan orang yang membuat invoice (entri registri) |
| `payments.refunds.*`, `payments.manual.*` | **di-seed tetapi tak dipakai; flag kapabilitas mati** | tidak ada                                       | alur persetujuan terjangkau, bila tidak ditolak                                             |

**Jalur pay-link** adalah principal tak terautentikasi yang dibatasi pada satu
payable: token di-resolve ke `(tenant, payable)` dan hanya mengizinkan "baca
tampilan invoice minimal" dan "mulai atau lanjutkan attempt". Ia adalah route
pengecualian yang terdokumentasi (session-free di fragmen OpenAPI modul) dengan
bucket rate-limit sendiri, tidak pernah jalan untuk membaca hal lain.

**RLS:** setiap tabel `ENABLE` + `FORCE`; policy tenant pada variabel konteks
tenant. Ingest webhook dan dispatcher berjalan sebagai role worker yang menyetel
konteks tenant **setelah** me-resolve-nya dari token atau baris yang diklaim,
tidak pernah dari payload. **Tidak ada permission platform-scoped yang
dibutuhkan di irisan ini:** tidak ada aksi yang melintasi batas tenant (operator
menjual sebagai tenant-nya sendiri).

**Entitlement** boleh menolak (misalnya state belum bayar boleh menolak pemakaian
fitur); ia tidak pernah memberi otorisasi (ADR-0084,
`access:entitlement:deny-only:check`).

## 8. Matriks tes (langkah 7 dan 11)

Tes integrasi terikat-role (role worker nyata, RLS `FORCE`) dan tes mutasi;
setiap butir daftar mutasi harus **merah bila kontrolnya dilepas**. Daftar
lengkap dengan ID ancaman ada di [berkas 05](05-threat-model.id.md) bagian 4;
tes lapisan data khusus berkas ini:

| Tes                                                                                | Membuktikan                     |
| ---------------------------------------------------------------------------------- | ------------------------------- |
| Baca lintas tenant pada setiap tabel sebagai role aplikasi mengembalikan nol baris | RLS FORCE                       |
| Jendela harga tumpang tindih ditolak                                               | exclusion constraint            |
| Update invoice atau baris beku ditolak, bahkan oleh role owner                     | trigger immutability            |
| Menyetel `state = paid` langsung (tanpa alokasi) ditolak                           | `paid` diturunkan               |
| Dua alokasi konkuren untuk sisa nominal terakhir: tepat satu berhasil              | lock alokasi                    |
| Dua pengiriman webhook identik konkuren: satu efek                                 | lock dedupe                     |
| Finalisasi yang di-rollback tidak mengubah counter                                 | nomor tanpa celah di balik seam |
| Kunci idempotensi sama, body beda: `409`; body sama: replay respons                | idempotensi                     |
| Alokasi di atas sisa membuat item rekonsiliasi, tanpa alokasi                      | tanpa pemberian hak ganda       |
| Deskriptor `dataLifecycle` ada untuk setiap tabel                                  | gerbang cakupan retensi         |

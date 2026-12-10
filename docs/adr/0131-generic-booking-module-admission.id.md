🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0131-generic-booking-module-admission.md)

<!-- i18n-source-hash: sha256:1b2c6dc73b9735318c1411d91f21925949e97e77f8dd31716a3c7ebf65c6cbac -->

# ADR-0131 — Penerimaan modul booking generik (`booking`: resource, jadwal, reservasi)

- **Status:** Accepted
- **Tanggal:** 2026-10-08
- **Pengambil keputusan:** ahliweb
- **Men-extend:** [ADR-0011](0011-capability-ports-for-cross-module-collaboration.id.md) (konsumen bergantung pada port netral), [ADR-0034](0034-awcms-family-direct-use-templates-and-derived-pathway-removal.id.md) (modul domain ERP dibangun langsung di `src/modules/`), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.id.md) (setiap handler mengotorisasi lewat chokepoint), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.id.md) (setiap tabel menjawab pertanyaan subjek data), [ADR-0126](0126-generic-multi-location-stock-ledger-module-admission.id.md) (pola modul domain append-only, terekonsiliasi, di balik port), [ADR-0127](0127-generic-jurisdiction-neutral-tax-calculation-module.id.md) (jawaban trigger-plus-advisory-lock yang lebih awal untuk non-overlap, yang sengaja tidak diulang ADR ini)
- **Terkait:** Issue #915 (penerimaan ini); hilir `ahliweb/awcms-one#280` (epik) dan [ADR-0040-nya](https://github.com/ahliweb/awcms-one/blob/main/docs/adr/0040-aw-business-platform-capability-ownership-and-boundaries.md) (Accepted 8 Okt 2026, **hanya penempatan**) serta [`aw-business-platform-dor.md`](https://github.com/ahliweb/awcms-one/blob/main/docs/aw-business-platform-dor.md) (keputusan pemilik O1–O12, **masih terbuka**); Issue #916 / ADR-0132 (`hr_payroll`, yang mendefinisikan port ketersediaan tenaga kerja yang dikonsumsi modul ini); [`docs/awcms/booking.md`](../awcms/booking.id.md) (PRD-lite, state machine, ERD, matriks izin/RLS, catatan ancaman dan privasi, kontrak port, tes regresi wajib)

## Konteks

Hotel, vila, salon, klinik, toko persewaan, fasilitas, dan bengkel semuanya menjual hal yang sama: **klaim atas resource terbatas selama satu interval waktu**. Tanpa satu modul bersama, tiap konsumen membangun sendiri, dan tiap konsumen membangun cara yang berbeda untuk salah: check-then-insert yang dilewati dua pelanggan pada detik yang sama, tabel "slot" yang gridnya tidak bisa menyatakan layanan 90 menit dengan pembersihan 15 menit, datetime tanpa zona yang bergeser sejam dua kali setahun, hold yang tak pernah kedaluwarsa dan menahan kamar terakhir sampai ada yang sadar, flag pembayaran yang disalin ke reservasi dan berselisih dengan ledger pembayaran. ADR-0040 template hilir menempatkan domain ini **upstream lebih dulu** karena resource yang dapat dipesan tidak bergantung pada toko, dan tenant tanpa commerce sama sekali membutuhkannya. ADR itu hanya menetapkan penempatan; ia tidak menerima modul. ADR ini menerimanya.

Menurut `docs/awcms/21_module_admission_governance.md` §3 ini adalah **Modul Domain ERP** (§4.3): generik lintas industri yang menyewakan waktu, ruang, atau kapasitas, dapat dinonaktifkan per tenant, `type: "domain"`. Kelas kompatibilitas (§6): **offline-lan-safe** — tidak memanggil provider apa pun dan berjalan dengan semua integrasi eksternal mati.

## Keputusan

### 1. Satu modul, `booking`, mesin klaim-atas-waktu yang generik

`src/modules/booking/`, key `booking`, tabel `awcms_booking_*`. Ia memiliki resource, offering, jadwal, reservasi, dan alokasinya. Ia **tidak memiliki uang, stok, master pelanggan, master staf, atau notifikasi**: harga, pembayaran, deposit, refund, dan dokumen milik lapisan commerce yang dijalankan tenant; pelanggan milik `profile_identity`; shift staf milik kapabilitas tenaga kerja (`hr_payroll`, #916); pengiriman milik kapabilitas delivery generik. **Ia tidak bergantung pada `commerce`** — tidak di `dependencies`, tidak di `consumes`, tidak lewat import. Tenant tanpa toko memakainya apa adanya; tautan commerce adalah adapter hilir yang memanggil port dan mengonsumsi event (§9). `profile_identity` adalah kapabilitas lunak (referensi pelanggan opsional) dan port ketersediaan tenaga kerja adalah kapabilitas yang dikonsumsi secara **opsional** (`optional: true`, §5 doc 21): tanpanya, staf hanya dibatasi oleh aturan double-booking modul itu sendiri.

### 2. Double-booking dicegah oleh database, bukan handler

**Setiap klaim atas satu unit resource adalah satu baris, dan database menolak dua baris hidup yang tumpang tindih untuk unit yang sama.** Intinya satu constraint deklaratif pada `awcms_booking_resource_allocations`:

```
EXCLUDE USING gist (resource_unit_id WITH =, tstzrange(occupied_from, occupied_to, '[)') WITH &&)
  WHERE (released_at IS NULL)
```

- **Resource eksklusif** (kapasitas 1): satu unit, satu baris pada satu waktu.
- **Kapasitas N > 1** adalah **N baris unit, masing-masing di bawah constraint yang sama** — alokasi memilih unit kosong dengan urutan deterministik dan menyisipkan dengan `ON CONFLICT DO NOTHING … RETURNING`, mencoba unit berikutnya bila bentrok. "Kursi terakhir" jadi masalah yang sama dengan "satu-satunya kamar": paling banyak satu insert konkuren dapat memenangkan sebuah unit, dan yang kalah mencoba unit berikutnya atau melaporkan `SLOT_UNAVAILABLE`. Tidak ada counter yang dibaca, dibandingkan, lalu ditulis.
- **Staf** dibatasi dengan cara yang sama, lewat `EXCLUDE … (staff_ref WITH =, range WITH &&)` pada penugasan staf.
- **Bila kapasitas tetap harus dihitung** (batas konkurensi per-offering, batas seluruh pool, maksimum harian — apa pun yang tak bisa dinyatakan constraint eksklusi karena berupa agregat), aturannya: pemeriksaan dan penulisan terjadi dalam satu transaksi yang lebih dulu mengambil `SELECT … FOR UPDATE` pada **baris pool atau offering pemiliknya**, kunci diambil dalam urutan global tetap (id menaik, per byte), dan pemeriksaan dibaca ulang di bawah kunci. READ COMMITTED dengan kunci itu cukup dan SERIALIZABLE tidak dipakai. Kapasitas terhitung tanpa baris unit (N sangat besar) **tidak** diterima di v1.
- Constraint ini diverifikasi oleh **tes regresi wajib**: dua transaksi yang benar-benar konkuren memperebutkan slot terakhir dan paling banyak satu yang commit (dispesifikasikan di `booking.md` §8, diimplementasikan bersama modul — modul tidak dikirim tanpanya).

**Biaya `btree_gist`, terverifikasi.** Constraint ini butuh ekstensi `btree_gist` (kesamaan uuid di dalam indeks GiST). `sql/171` dan ADR-0127 §4 menolaknya sebagai "`CREATE EXTENSION` berhak-istimewa yang tak diminta migrasi mana pun di sini". Pernyataan itu premisnya sudah basi: `sql/001` (`pgcrypto`) dan `sql/064` (`pg_trgm`) sudah menjalankan `CREATE EXTENSION IF NOT EXISTS`, dan ketiganya adalah **ekstensi trusted** di PostgreSQL 13+, bisa dibuat pemilik database dengan `CREATE` pada database tanpa superuser. Profil deployment mem-pin `postgres:18.4`. Jadi biaya penerimaannya: **satu `CREATE EXTENSION IF NOT EXISTS btree_gist` di migrasi booking, kelas hak istimewa yang sama dengan dua yang sudah ada**, ditambah satu baris pra-pemeriksaan operator di runbook deploy (database terkelola yang peran migrasinya tak bisa membuat ekstensi trusted menggagalkan migrasi dengan jelas, sebelum tabel apa pun ada — tidak bisa setengah-terapan). Ini tidak bertentangan dengan ADR-0127, yang non-overlap-nya hanya butuh rentang tanggal per profil dan dilayani trigger; properti kebenaran booking jauh lebih adversarial dan layak mendapat jaminan deklaratif. `WITHOUT OVERLAPS` PostgreSQL 18 adalah sintaks di atas mesin GiST yang sama dan tidak menerima predikat `WHERE`, jadi tidak cocok untuk tabel yang barisnya dilepas, bukan dihapus.

### 3. Waktu itu eksplisit

Setiap instant adalah `timestamptz` UTC. Setiap interval **setengah-terbuka `[start, end)`**: awal inklusif, akhir eksklusif, sehingga booking yang berurutan berbagi batas dan tidak bentrok. Jadwal ditulis dalam **waktu dinding lokal dengan zona waktu IANA eksplisit** (`Asia/Pontianak`, bukan offset, bukan "lokal server"), dan diekspansi menjadi instant UTC oleh satu fungsi murni. Gap dan fold daylight-saving mengikuti RFC 5545 §3.3.5 (waktu lokal yang tak ada dipetakan dengan offset sebelum gap; yang ambigu mengambil kemunculan pertamanya). Reservasi tersimpan tidak pernah diturunkan ulang dari jadwal: **instant UTC-nya adalah fakta**, sehingga pembaruan basis data zona waktu atau edit jadwal tak bisa menggeser booking terkonfirmasi. Buffer setup dan clean-up disimpan per offering dan **disnapshot ke tiap alokasi** sebagai rentang `occupied` `[start − setup, end + cleanup)` yang diuji constraint; interval yang dilihat pelanggan tetap `[start, end)`.

### 4. Rekurensi adalah himpunan bagian tertutup, terbatas, deterministik dari RFC 5545

Jadwal dan seri reservasi memakai rekurensi **terstruktur** (frekuensi `DAILY` / `WEEKLY`, `INTERVAL`, `BYDAY`, `UNTIL` xor `COUNT`, `EXDATE`/`RDATE` sebagai pengecualian), divalidasi terhadap skema tertutup, diekspansi oleh fungsi murni dalam zona waktu jadwal, dengan batas keras (horizon, jumlah kemunculan, panjang seri). Tidak ada string RRULE dari klien yang di-parse, tidak ada `BYSETPOS`/`BYWEEKNO`/`BYYEARDAY`, tidak ada dependensi baru. Seri yang dipesan **dimaterialisasi** menjadi N reservasi independen yang berbagi `series_id`, dibuat semua-atau-tidak-sama-sekali.

### 5. Reservasi adalah state machine, dan pembayaran tidak ada di dalamnya

`held → confirmed → checked_in → completed`; `held → expired`; `held | confirmed → cancelled`; `confirmed → rescheduled` (terminal, digantikan reservasi baru); `confirmed → no_show`. Trigger `BEFORE UPDATE` mengizinkan persis transisi ini dan hanya kolom yang boleh diubah tiap transisi; status terminal itu terminal. **Tidak ada pembayaran, deposit, harga, atau saldo yang disimpan di sini**: deposit adalah pembayaran parsial pada order tertaut di lapisan commerce, dan konfirmasi adalah sesuatu yang diminta pemanggil (orang, atau adapter yang telah mengamati pembayaran). `confirmation_mode` offering (`immediate`, `hold_then_confirm`) memberi tahu modul apakah create mengembalikan `confirmed` atau `held`.

### 6. Hold kedaluwarsa pada jam database, dan hold yang belum disapu tak pernah menghalangi penjualan

Hold membawa `hold_expires_at`, diatur dari **jam database** (`clock_timestamp()`, bukan jam klien, dan bukan `now()`, yang adalah awal transaksi). Constraint eksklusi tak bisa membaca jam, sehingga kedaluwarsa adalah dua mekanisme yang bekerja sama: job yang mengedaluwarsakan hold dan melepas alokasinya (dan mengeluarkan event), **dan** lazy reclaim di setiap penulis — sebelum menyisipkan, transaksi melepas hold kedaluwarsa-tapi-belum-disapu yang tumpang tindih dengan unit target, di bawah kunci baris reservasi. Confirm memeriksa kedaluwarsa itu sendiri di bawah `FOR UPDATE` dan mengembalikan `409 HOLD_EXPIRED` meski job belum berjalan. Banjir hold adalah denial-of-service atas persediaan waktu, sehingga hold dibatasi per pelanggan dan per tenant dan punya umur maksimum (`booking.md` §9).

### 7. Reschedule adalah rantai, riwayat append-only

Reschedule membuat **reservasi baru** (`lineage_id` sama, `rescheduled_from_id` terisi) dan menandai yang lama `rescheduled` dengan `superseded_by_id`, dalam satu transaksi yang melepas alokasi lama lebih dulu lalu menyisipkan yang baru, sehingga reschedule ke waktu yang tumpang tindih tidak bentrok dengan dirinya sendiri dan reschedule yang ditolak di-rollback ke aslinya yang tak tersentuh. Interval reservasi karenanya immutable setelah dibuat: proyeksi, order tertaut, dan pesan pelanggan tak pernah melihat booking berubah diam-diam. Setiap transisi menambahkan baris ke `awcms_booking_reservation_events` (tanpa `UPDATE`, tanpa `DELETE`, ditegakkan trigger dan hak akses). Tidak ada yang dihapus keras di modul ini; kesalahan adalah pembatalan.

### 8. Idempoten, terotorisasi, teraudit, ber-event

Create, hold, confirm, cancel, reschedule, check-in, complete, dan no-show mewajibkan `Idempotency-Key` (komponen OpenAPI bersama, ADR-0129) **dan** idempoten lewat pemeriksaan status — tiga lapis, seperti ADR-0128: header menghilangkan duplikat request HTTP yang di-retry, pemeriksaan status menghilangkan duplikat aksi bisnis, dan constraint unik menghilangkan duplikat klaim. Penolakan di dalam aplikasi dikonversi menjadi throw di dalam savepoint dan kembali menjadi nilai di luarnya, sehingga handler yang mengembalikan 4xx tak bisa meng-commit setengah reschedule. Setiap handler adalah `defineTenantRoute` yang mengotorisasi lewat `authorizeInTransaction` (ADR-0063), default-deny; setiap tabel punya `tenant_id`, RLS `ENABLE`+`FORCE` dengan `USING` dan `WITH CHECK`, dan setiap referensi adalah FK komposit `(tenant_id, id)`. Aksi berisiko tinggi (`override` — booking di luar jadwal, dan perubahan kebijakan) diaudit pada `warning`/`critical` dengan correlation id; tidak ada baris audit, log, atau event yang membawa catatan, nama, atau kontak pelanggan. Event lewat outbox domain-event **dalam transaksi yang sama** (`awcms.booking.reservation.*`, nama provisional di paket; AsyncAPI diedit saat modul dibangun, bukan oleh ADR ini).

### 9. Batas adapter

Modul mengekspos `BookingPort` (`quote`, `hold`, `confirm`, `cancel`, `reschedule`) di `_shared/ports/` dan mengeluarkan event. Adapter commerce (hilir) memetakan offering ke produk, mengubah hold menjadi order, mengamati pembayaran dan memanggil `confirm`, dan membatalkan order saat hold kedaluwarsa. **Booking tak pernah memanggil commerce.** Proyeksi occupancy dan utilization berada di engine `reporting` dan dimiliki modul ini.

### 10. Retensi dan data pribadi

Reservasi, item, alokasi, penugasan staf, dan event adalah bukti di balik booking pelanggan dan dipertahankan selama umur tenant (didaftarkan ke `data_lifecycle` sebagai `delegated` dengan alasan itu, persis seperti ADR-0126 §7 dan ADR-0128 §7), dengan archive-then-purge sebagai tindak lanjut tercatat yang butuh ADR sendiri. Pelanggan adalah referensi nullable, bukan nama yang disalin; catatan teks bebas diklasifikasikan, dibatasi panjangnya, di-redact dari setiap ekspor, baris audit, dan event, serta di-null saat penghapusan. Bila sebuah vertikal (klinik) menaruh informasi kesehatan di catatan, itu adalah **data pribadi spesifik** menurut UU PDP 27/2022 dan merupakan keputusan pemilik (O2), bukan default.

## Konsekuensi

- Konsumen melakukan hold, confirm, cancel, dan reschedule lewat satu port; database, bukan handler tiap konsumen, yang menjamin satu klaim per unit per interval.
- **Biaya:** sekitar 13 tabel, ~29 izin, anggota `AccessAction` baru (`confirm`, `reschedule`, `check_in`, `complete`, `no_show`, dan `override` BERISIKO TINGGI), ekstensi `btree_gist`, satu job, satu port, 9 event, tiga proyeksi (dua saat ADR ini ditulis; diubah oleh [ADR-0143](0143-reporting-quantity-metrics-tie-safe-pages-and-booking-projections.id.md)). Pencarian ketersediaan (pembacaan) bisa mahal; dibatasi oleh jendela, halaman, dan rate per-principal (paket §9), dan tak pernah di-edge-cache (ia per-tenant secara alami).
- **Rollback** bersifat forward-only seperti setiap migrasi di sini: berhenti memanggil modul, pertahankan tabel (inert), dan setiap order hilir tetap valid. Menjatuhkan tabel adalah keputusan kelas restore. Setelah restore, rekonsiliasikan reservasi terhadap alokasi (paket §7).
- **Terbuka dan tidak diputuskan di sini:** keputusan pemilik O1, O2, O3, O5, O8, O9, dan O12 pada tracker DoR hilir (paket §11). O12 dan O2 memengaruhi skema (referensi pelanggan, kebijakan catatan, field vertikal pertama) dan **harus dijawab sebelum migrasi ditulis**; O8 hanya memengaruhi definisi proyeksi. ADR ini menerima modul dan menetapkan properti yang berlaku apa pun jawabannya.
- **Pembaruan (2026-10-10): jawaban pemilik dicatat.** Pemilik awcms-one menjawab O1–O12 pada 2026-10-10. Jawaban yang mengikat paket ini dicatat di [`booking.md`](../awcms/booking.id.md) §11 dan §7.2: O8 (occupancy tidak menghitung hold; jendela retensi 90 hari adalah KPI retensi pelanggan; net revenue adalah angka utama) dan O12 (commerce tetap otoritas pelanggan, sehingga v1 hanya membawa `external_customer_ref` yang buram dan tanpa `customer_profile_id`). O2 (vertikal pertama hotel / vila / rental) bertentangan dengan asumsi pack bahwa menginap per malam di luar v1; ia diselesaikan oleh [ADR-0135](0135-day-granularity-stays-admitted-into-booking-v1.id.md), yang mengubah ADR ini (Issue #931). Selebihnya ADR ini tidak berubah.
- **Tidak diterima di v1:** kapasitas terhitung tanpa baris unit, sinkronisasi kalender resource dengan kalender eksternal (iCal/Google), waitlist otomatis, harga dinamis, endpoint publik (anonim) (urusan BFF hilir), optimasi multi-resource (best-fit packing), turnaround bersama antar booking berurutan (buffer konservatif), dan layar admin (tindak lanjut tercatat; modul terdaftar `experimental` sampai layar pertamanya, seperti `inventory` dan `procurement`).

## Alternatif yang ditolak

Dinilai atas keamanan, performa, maintainability, skalabilitas, kompatibilitas, dan kompleksitas operasional.

**Di mana ia tinggal**

- **Di dalam `commerce`** (booking adalah produk "service"): mengikat reservasi pada toko sehingga tenant tanpa toko tak bisa memakainya; menyimpan flag pembayaran di samping klaim waktu; dan `commerce` milik template hilir, sehingga domain generik akan diturunkan ulang atau menyimpang (ADR-0040 aturan 5, 7, 8). Kompatibilitas dan maintainability gagal.
- **Di dalam `inventory`** (resource sebagai item stok): ledger menghitung kuantitas per lokasi; booking adalah interval pada sebuah unit. Tak satu pun soal movement, saldo, atau kebijakan stok negatif berlaku, dan memaksanya masuk memberi `inventory` invarian kedua yang tak terkait.
- **Modul per-vertikal** (hotel, klinik, salon): tiga salinan dari properti kebenaran tersulit di domain ini. Ditolak atas maintainability dan keamanan.
- **Modul upstream generik** (dipilih): satu tempat teruji untuk properti double-booking, tanpa tepi ke commerce, vertikal hanyalah konfigurasi tipis dan adapter.

**Cara double-booking dicegah**

_Kolom:_ Opsi — Putusan

- **Periksa lalu sisipkan, di handler (READ COMMITTED):** **Ditolak.** Balapannya adalah bug-nya. Kedua transaksi melihat slot kosong.
- **Isolasi `SERIALIZABLE`:** **Ditolak.** Benar tetapi membayar dengan lebar kunci predikat dan retry `40001` pada slot panas, menyebarkan kontrak retry ke setiap pemanggil, dan hanya melindungi transaksi yang ikut serta.
- **Advisory lock per resource + trigger pemeriksa (pola ADR-0127):** **Ditolak untuk booking.** Benar hanya selama **setiap** penulis mengambil kunci — sesi pemeliharaan, backfill, atau jalur kode mendatang yang lupa akan diam-diam double-book. Kunci adalah hash 32-bit (tabrakan hanya menserialisasi berlebih, tetapi itu invarian lain untuk diuji). Layak untuk jendela pajak yang diedit dua orang setahun; tidak untuk properti yang dibayar pelanggan.
- **Grid slot yang dimaterialisasi dengan kunci unik:** **Ditolak.** Mengunci granularitas, tak bisa menyatakan durasi variabel atau buffer, melipatgandakan baris sebesar resource × hari, dan perubahan jadwal menjadi migrasi data.
- **Baris counter `capacity` yang dibaca-dibandingkan-ditulis:** **Ditolak sebagai mekanisme**, dipertahankan hanya bila kapasitas adalah agregat terhitung dan itu **hanya di bawah `FOR UPDATE` baris pool** (§2).
- **`EXCLUDE USING gist` pada baris alokasi unit (dipilih):** Deklaratif: berlaku untuk setiap penulis, termasuk yang belum ada. Keamanan dan maintainability terbaik; performa satu probe GiST per insert dan indeks yang sama melayani pembacaan ketersediaan; skalabilitas dibatasi baris alokasi hidup (baris lampau adalah tindak lanjut arsip). Biaya: `btree_gist` (terverifikasi trusted, kelas sama dengan `pg_trgm`/`pgcrypto`), penanganan `23P01` (`errno`, bukan `code`, di Bun.SQL), dan kemungkinan deadlock antar penulis multi-item (§ paket 8) ditangani urutan kunci tetap plus retry terbatas.

**Lainnya**

- **Mengubah interval reservasi di tempat saat reschedule:** riwayat hanya hidup di event, proyeksi dan order tertaut bisa melihat interval berubah di bawah mereka, dan state machine butuh "confirmed → confirmed dengan waktu berbeda". Rantai menjaga setiap instant sebagai fakta.
- **Menyimpan status pembayaran atau deposit pada reservasi:** sumber kebenaran kedua di samping ledger pembayaran (ADR-0040 aturan 9); ia akan berselisih. Booking hanya mencatat status tentang klaim.
- **String RRULE penuh dan pustaka rekurensi:** permukaan parser besar yang diberi masukan klien, tidak deterministik antar pustaka dan versi tzdata, dan dependensi runtime baru di repo yang menjaga postur dua-dependensi. Himpunan bagian terstruktur tertutup mencakup jam buka mingguan dan seri.
- **Waktu lokal mengambang (tanpa zona) untuk jadwal:** booking akan bergeser sejam saat perubahan DST. Zona IANA eksplisit plus instant UTC tersimpan.
- **Menyalin nama dan kontak pelanggan ke reservasi:** sumber kebenaran kedua yang tak terjangkau penghapusan dan merge `profile_identity`.
- **Kedaluwarsa hanya lewat job:** job yang macet akan membiarkan kamar terakhir tertahan selamanya. Lazy reclaim di penulis membuat kebenaran tak bergantung pada kesehatan job; job untuk event dan kerapian.
- **Dependensi keras pada kapabilitas tenaga kerja:** memaksa `hr_payroll` pada setiap tenant yang memesan kamar. Port opsional; tanpanya, staf hanya dibatasi aturan modul sendiri.

## Addendum (Issue #1108, 2026-10-18): `BookingPort` tumbuh ke kontrak 1.1.0

Bagian 9 menyebut lima verba port. Adapter hilir pertama (adapter commerce dari toko turunan) membutuhkan transisi di tempat dan beberapa pembacaan, dan kapabilitas yang milik AWCMS dibangun di sini, bukan ditambal di consumer. Port bertambah, secara aditif, `checkIn`, `checkOut` (transisi `complete`) dan `markNoShow` dengan kontrak `confirm` (key idempotensi ber-namespace aktor menurut ADR-0145, reservasi `Targeted`, penolakan sebagai nilai, `transition()` yang sama sehingga event yang sama), dan empat pembacaan: `get`, `getOffering`, `listOfferings` dan `availability` tanpa aktor.

Diputuskan di sini: (1) kapabilitas `booking` masuk `CAPABILITY_CONTRACT_VERSIONS` pada `1.1.0` (`1.0.0` adalah bentuk implisit #941), perubahan MINOR karena tidak ada signature yang berubah dan `BookingRefusal` hanya bertambah `CHECK_IN_TOO_EARLY` dan `NO_SHOW_TOO_EARLY`; (2) pembacaan tidak pernah mengembalikan `external_customer_ref` atau kontak, catatan, atau aktor apa pun, lewat daftar kolom eksplisit yang dikunci tes, sehingga port tidak memperluas siapa yang dapat mengetahui seseorang; (3) malam terblokir dan malam terpesan adalah penolakan yang sama pada pembacaan anonim; (4) tidak ada route HTTP yang ditambahkan: route anonim, rate limit dan cache-nya milik consumer pemilik halaman, dan port membatasi sendiri pekerjaannya. Pembayaran dan harga tetap di luar port.

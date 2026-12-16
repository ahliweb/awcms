🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](inventory-reconcile-cost-2026-12-16.md)

<!-- i18n-source-hash: sha256:3ffd1a56aebe1b262c5e443879a539fb83f184b319ce1c54b8a72d56ad4dfc3a -->

# Biaya rekonsiliasi saldo inventaris — pengukuran dan opsi untuk #2098

## Metadata

- Versi: v1.0.0
- Terakhir diperbarui: 2026-12-16
- Changeset: catatan riset awal untuk #2098 (hanya dokumen dan skrip riset; tanpa perubahan perilaku, tanpa changeset).
- Status: pengukuran riset. Bukan ADR. Tidak ada opsi yang dipilih di sini; keputusan pemilik datang setelah catatan ini (lihat §7).
- Snapshot bukti: `main` di `1a3b5e2d` (2026-12-16), PostgreSQL 18.7 di container sekali pakai (`work_mem` bawaan 4 MB, `shared_buffers` 128 MB, 2 CPU), `sql/169_awcms_inventory_schema.sql` asli, role runtime `awcms_app` di bawah `FORCE ROW LEVEL SECURITY`.
- Melacak: [#2098](https://github.com/ahliweb/awcms/issues/2098), lanjutan #1989 / PR #2097 (batas rentang tanggal rekonsiliasi procurement). Konteks procurement: [procurement.md](../awcms/procurement.md) §7.

## 1. Pertanyaan

`GET /api/v1/inventory/balances/reconciliation` membuktikan `balances.on_hand == SUM(movements.quantity_delta)` per kunci. Rentang tanggal tidak bisa membuktikan itu, sehingga keputusan #1989 (bawaan 31 hari, maksimum 92) tidak berlaku, dan biayanya tumbuh seiring umur tenant. Berapa biayanya, mengapa, dan alternatif berbatas mana yang tetap bisa membuktikan saldo?

## 2. Apa yang dilakukan `reconcileBalances` per panggilan

`src/modules/inventory/application/inventory-balance-directory.ts`, tiga statement dalam satu transaksi tenant (rute: `workClass: "reporting"`, sehingga `DATABASE_STATEMENT_TIMEOUT_MS` bawaan 15 detik berlaku):

1. `findDrift`: CTE `ledger` yang menjalankan `SUM(quantity_delta)` dan `count(*)` atas SETIAP baris `awcms_inventory_movements` milik tenant (atau satu lokasi bila `?locationId=` diberikan), dikelompokkan per `(location_id, item_type, item_ref)`; CTE `stored` yang membaca setiap baris saldo; `FULL OUTER JOIN` pada kunci; `WHERE` yang hanya menyisakan ketidaksamaan; `ORDER BY 1,2,3 LIMIT 501`. `LIMIT` membatasi KELUARAN, bukan pekerjaan: agregat atas seluruh ledger harus selesai sebelum baris drift pertama bisa dikeluarkan.
2. Hitung kunci distinct (`UNION` kunci movement dan kunci saldo) untuk `checkedKeys`. Lintasan kedua atas indeks ledger.
3. Hitungan `negativeUnderForbid` atas saldo yang di-join ke lokasi. Hanya membaca saldo, sehingga skalanya mengikuti jumlah kunci, bukan baris ledger.

`rebuildBalances` memanggil `findDrift` lebih dulu (biaya sama), lalu mengambil satu `FOR UPDATE` per kunci yang drift dan menjumlah ulang kunci itu saja, dibatasi `RECONCILE_KEY_LIMIT = 500`. Langkah perbaikannya sudah per kunci dan murah; biaya pemindaian ada di deteksi.

Fakta skema yang penting: ledger append-only (trigger plus `REVOKE`), baris saldo adalah kunci per kunci yang diambil poster sebelum menyisipkan movement, `balance_after` menyimpan saldo berjalan pada tiap movement, dan `balances.last_movement_id` / `movement_count` dijaga dalam transaksi yang sama. Indeks `awcms_inventory_movements_item_idx (tenant_id, location_id, item_type, item_ref, created_at DESC, id DESC) INCLUDE (quantity_delta)` ditambahkan agar agregat bisa berupa index-only scan.

## 3. Metode

Harness sekali pakai (skrip shell dan skrip Bun, tidak disimpan di repositori karena menyemai tabel secara langsung sehingga bukan tooling repositori; bagian ini menjelaskannya cukup lengkap untuk dibangun ulang) menyalakan satu container `postgres:18.7` (digest dipin seperti di CI), menerapkan `sql/169` asli (hanya `awcms_tenants`, `awcms_tenant_users`, `awcms_offices` yang di-stub), menyemai N movement untuk satu tenant atas `5 lokasi x K kunci` (sekitar 10 baris per kunci di semua ukuran; setiap movement ketiga adalah `sale`), menyemai tenant kedua dengan N/10 baris untuk membuktikan RLS menahannya, menyuntikkan 3 saldo yang drift agar jalur drift mengembalikan baris, menjalankan `VACUUM (ANALYZE)`, lalu memanggil `reconcileBalances` ASLI tiga kali sebagai `awcms_app` (tabel menampilkan tiga run; yang pertama paling dingin), dan mencetak `EXPLAIN (ANALYZE, BUFFERS)` untuk tiap statement dan tiap alternatif. SQL `findDrift` dan hitung kunci di skrip adalah salinan teks modul. Tiap ukuran adalah satu perintah paling lama sekitar 51 detik; run 1.000.000 baris dihentikan batas lokal 60 detik dan diekstrapolasi, tidak diukur. Penyemaian memakan sebagian besar waktu, sehingga batas itu membatasi fixture, bukan query.

Catatan: satu mesin, pengaturan PostgreSQL bawaan, cache hangat setelah run pertama (EXPLAIN run 500k menunjukkan `read=16670` blok, jadi sebagian dingin), tanpa beban konkuren. Ini adalah bentuk dan orde besaran, bukan angka produksi.

## 4. Hasil

Waktu dinding dalam ms, tiga run berurutan, per tenant, drift = 3 kunci.

| Baris ledger / kunci | Heap fixture | `reconcileBalances`, semua lokasi | Sama, 1 dari 5 lokasi | Alt: saksi balance_after | Alt: hanya 31 hari terakhir (4% baris) |
| -------------------- | -----------: | --------------------------------: | --------------------: | -----------------------: | -------------------------------------: |
| 10.000 / 1.000       |       3,4 MB |                  24,5 / 9,7 / 9,2 |       3,5 / 3,2 / 4,4 |          2,6 / 2,7 / 2,5 |                        1,7 / 1,5 / 2,1 |
| 100.000 / 10.000     |        34 MB |                70,3 / 58,5 / 58,8 |    12,4 / 13,0 / 18,7 |       15,4 / 15,0 / 15,2 |                        4,9 / 4,9 / 4,5 |
| 500.000 / 50.000     |       171 MB |            1041,8 / 823,0 / 801,6 | 139,5 / 130,7 / 129,9 |      64,4 / 98,1 / 103,6 |                     46,7 / 21,1 / 21,8 |
| 1.000.000            |            - |           tidak diukur (lihat §3) |                     - |                        - |                                      - |

Pembacaan: rekonsiliasi penuh tumbuh lebih cepat dari linear (sekitar 0,9 µs per baris ledger di 10k, 0,6 di 100k, 1,6 di 500k) karena di 500k agregat tidak lagi muat di `work_mem` dan tumpah ke disk. Mengekstrapolasi sekitar 1,6-2 µs per baris menghasilkan sekitar 1,6-2 detik di 1 juta dan sekitar 16-20 detik di 10 juta baris ledger untuk satu tenant. `statement_timeout` bawaan 15 detik karenanya tercapai di sekitar 5-9 juta baris ledger dalam satu tenant pada kelas perangkat keras ini; angka sebenarnya bergantung pada `work_mem`, penyimpanan, dan keadaan cache produksi dan harus diukur ulang di sana. Membatasi ke satu lokasi pada fixture ini membagi biaya kira-kira sebanyak jumlah lokasi (5x di sini).

## 5. Rencana eksekusi: ke mana waktu habis

EXPLAIN (ANALYZE, BUFFERS), 500.000 baris / 50.000 kunci, seluruh tenant:

- `findDrift` (639 ms): `Parallel Seq Scan on awcms_inventory_movements` (16.668 blok dibaca), `Sort` yang tumpah ke disk (`external merge`, sekitar 7 MB per worker, temp read/written 2,7 ribu blok), `Partial/Finalize GroupAggregate`, lalu `Hash Full Join` terhadap `Seq Scan` 50.000 baris saldo. TIDAK memakai `awcms_inventory_movements_item_idx`.
- Hitung kunci distinct (160 ms): `Index Only Scan using awcms_inventory_movements_item_idx` dengan `Heap Fetches: 0` (sekitar 18 ribu blok) ditambah index-only scan pada primary key saldo. Ini satu-satunya statement yang memakai indeks covering pada ukuran ini.
- `findDrift` yang sama dibatasi satu lokasi (29 ms): `Index Only Scan` pada `awcms_inventory_movements_item_idx`, `Heap Fetches: 0`, `GroupAggregate` mengikuti urutan indeks, tanpa sort dan tanpa tumpah (5.166 shared hit).
- Pada 10.000 baris kedua statement lingkup penuh adalah `Seq Scan` biasa; pada 100.000 agregat masih seq scan atas seluruh ledger.

Mengapa: agregat mengelompokkan per `(location_id, item_type, item_ref)` untuk seluruh tenant, yang searah urutan indeks, tetapi dengan 50.000 grup planner menaksir hash aggregate melebihi `work_mem` dan memilih seq scan plus sort. Saat lokasi dipaku, urutan indeks menjadi jalur murah. Komentar di `sql/169` bahwa indeks itu "menjaga rekonsiliasi dari membaca heap seluruh ledger" benar untuk kasus berlokasi dan hitung kunci, bukan untuk `findDrift` seluruh tenant pada ukuran yang diukur. Apakah pengaturan planner lain membaliknya tidak diukur (lihat §8); perubahan indeks saja bagaimanapun tidak bisa menghilangkan suku linear, karena setiap baris ledger menyumbang ke suatu jumlah.

RLS hanya menambah filter sekali (`current_setting('app.current_tenant_id')`) di samping predikat `tenant_id` eksplisit. Pada seq scan baris tenant kedua (sekitar 9% tabel) tetap dibaca lalu dibuang (`Rows Removed by Filter`); index-only scan tidak pernah menyentuhnya.

## 6. Opsi

Dasar kebenaran bersama: hari ini `findDrift` membaca `balances` dan `movements` dalam SATU statement, jadi satu snapshot, dan poster meng-commit pembaruan saldo dan movement-nya secara atomik; karena itu tidak ada drift palsu dari posting yang sedang berjalan. Setiap opsi di bawah harus mempertahankan sifat itu atau mengambil kunci baris per kunci seperti `rebuildBalances`.

### (a) Snapshot checkpoint plus delta ledger sejak checkpoint

Simpan, per kunci, `(on_hand, movement_count)` terverifikasi pada sebuah watermark; pemeriksaan berikutnya hanya menjumlah ulang movement setelah watermark: `checkpoint + delta == saldo`. Biaya delta terukur untuk 31 hari terakhir ada di kolom kanan §4: 21,8 ms di 500k dibanding 823 ms, dibatasi jumlah movement sejak checkpoint, bukan umur tenant.

- Jebakan kebenaran: watermark tidak boleh `created_at` atau `occurred_at`. `created_at` bernilai bawaan `now()`, yaitu waktu MULAI transaksi; transaksi yang mulai lebih awal tetapi commit (dan mengunci baris saldo) lebih lambat mendapat `created_at` lebih kecil daripada baris yang sudah di-checkpoint dan akan terlewat, menyembunyikan drift. `occurred_at` adalah waktu bisnis dan bisa dimundurkan. Watermark yang aman bersifat per kunci dan ditetapkan di bawah kunci baris saldo, misalnya `movement_count` baris saldo disalin ke movement (urutan per kunci tanpa celah, karena poster memegang kunci baris), dengan checkpoint `(kunci, last_seq, on_hand)`. Itu kolom baru pada tabel append-only, dengan backfill yang harus melewati trigger imutabilitas sebagai migrasi yang dijalankan owner: wilayah ADR.
- Checkpoint sendiri adalah data turunan. Checkpoint yang salah menyembunyikan drift di bawahnya selamanya, sehingga verifikasi penuh berkala (misalnya mingguan, di luar jam sibuk) tetap diperlukan untuk membuktikan ledger dari nol dan mencetak checkpoint baru; bukti harian lalu hanya berbiaya delta.
- Ledger yang imutabel setelah posting: cocok, karena baris di bawah checkpoint tidak pernah berubah. Purge atau arsip lifecycle atas movement lama (fungsi hitung `data_lifecycle` sudah menyentuh tabel ini) akan mengubah arti "seluruh ledger"; checkpoint membuat purge aman hanya bila checkpoint, bukan baris yang dipurge, menjadi saldo awal penjumlahan. Interaksi ini butuh aturan dari pemilik.
- Biaya: tabel baru ber-RLS FORCE, migrasi, penulis di bawah kunci per kunci, backfill, permukaan audit/idempotency baru. Pembangunan terbesar.

### (b) Cakupan per lokasi atau per item

Terukur: 5x lebih murah untuk satu dari lima lokasi di semua ukuran, dan rencananya berbalik menjadi `GroupAggregate` index-only yang bersih (29 ms di 500k). `findDrift` sudah menerima `locationId`; per item berbentuk sama lewat `item_type`/`item_ref` (indeks mengurutkan keduanya setelah lokasi, jadi hanya-item adalah skip scan, bukan seek, dan perlu diperiksa).

- Trade-off: membatasi biaya per panggilan menurut ukuran irisan, bukan umur tenant; satu lokasi yang besar tetap tumbuh linear. "Buktikan seluruh tenant" menjadi loop panggilan, masing-masing dalam snapshot sendiri, dan itu tidak masalah karena tiap irisan konsisten internal dan saldo bersifat per kunci (tidak ada invarian lintas kunci di `findDrift`).
- Termurah diadopsi: tanpa perubahan skema, dan `rebuildBalances` sudah menerima parameter yang sama. Perlu aturan terdokumentasi apakah panggilan tanpa cakupan masih diizinkan, serta batas atas atau kursor agar pemanggil tidak meminta semua irisan dalam satu permintaan.

### (c) Job terjadwal yang menyimpan hasil

Jalankan pemeriksaan penuh (atau beririsan dan dapat dilanjutkan) sebagai job kelas maintenance dan simpan vonisnya (`checked_at`, kunci yang drift, hitungan); GET mengembalikan hasil tersimpan terbaru.

- Memindahkan biaya dari jalur permintaan dan dari timeout API 15 detik (yang berlaku adalah statement timeout maintenance dan kursor atas irisan). Total pekerjaan tidak berkurang, sehingga tetap tumbuh linear; hanya siapa yang menunggu yang berubah.
- Jawaban tersimpan berarti "per run terakhir", bukan "sekarang". Untuk bukti audit itu dapat diterima bila responsnya menyatakannya; untuk pemeriksaan segar setelah insiden diperlukan pemicu manual.
- Biaya: tabel hasil ber-RLS, entri work-class registry dan jadwal, audit dan idempotency pada pemicu, retensi hasil. Pembangunan menengah; berpadu baik dengan (a) dan (b).

### (d) Perubahan indeks saja

Indeks covering yang ada sudah membuat rencana berlokasi menjadi index-only. Untuk seluruh tenant planner memilih seq scan plus sort yang tumpah; indeks lain tidak bisa memperbaiki pemindaian linear, dan tuas yang tersisa adalah pembentukan query (misalnya memaksa urutan indeks per kunci) atau pengaturan planner/memori, yang efeknya tidak diukur (§8). Harapkan paling banyak faktor konstan (rencana berlokasi sekitar 5x lebih murah per baris daripada rencana penuh di 500k), bukan batas. Tidak direkomendasikan sebagai jawaban tunggal.

### (e) Pemeriksaan saksi dari `balance_after` / `last_movement_id` (ditemukan saat mengukur, tidak ada di issue)

Bandingkan tiap saldo dengan `balance_after` movement yang ditunjuk `last_movement_id`: O(kunci) pada prinsipnya. Terukur sebagaimana ditulis, 15 ms di 100k dan 64-104 ms di 500k, dibanding 823 ms. Ini BELUM O(kunci): di 500k planner memakai `Parallel Seq Scan` ledger untuk join, sehingga query perlu dibentuk ulang (lookup primary key per kunci).

- Ini saksi, bukan bukti: ia memercayai `balance_after`, sehingga baris historis yang rusak atau `last_movement_id` yang salah (misalnya saat urutan `created_at` berbeda dari urutan kunci) tidak terdeteksi, dan ia tidak bisa memeriksa `movement_count` atau kunci yang punya movement tanpa baris saldo tanpa satu lintasan ledger. Ia penyaring cepat yang memicu pemeriksaan penuh, bukan penggantinya.

## 7. Rekomendasi (untuk keputusan pemilik)

1. Kerjakan (b) lebih dulu sebagai batas segera: wajibkan atau jadikan bawaan cakupan lokasi, dengan loop irisan terdokumentasi untuk bukti seluruh tenant. Tanpa perubahan skema, 5x di sini dan lebih besar bila lokasi lebih banyak, dan memulihkan rencana yang index-only dan tanpa tumpah.
2. Tambahkan (c) agar bukti seluruh tenant berjalan di luar jalur permintaan, beririsan dan dapat dilanjutkan, menyimpan vonis. Inilah yang benar-benar menghilangkan latensi yang dirasakan pengguna dan risiko timeout 15 detik pada tenant besar.
3. Anggap (a) sebagai batas biaya yang sebenarnya, tetapi hanya setelah ADR tentang kolom urutan per kunci dan aturan purge lifecycle; jangan mulai sebagai perbaikan cepat, karena watermark yang tampak jelas (`created_at`) salah.
4. Anggap (e) saringan murah opsional setelah dibentuk ulang; hanya jumlah ledger penuh yang disebut bukti.
5. Jangan kirim (d) sendirian.

Keputusan pemilik yang dibutuhkan: (i) apakah panggilan tanpa cakupan tetap diizinkan dan dengan batas berapa; (ii) seberapa basi vonis tersimpan boleh; (iii) apakah ledger imutabel boleh mendapat kolom urutan per kunci dan siapa yang menjalankan backfill; (iv) apa arti purge lifecycle bagi "jumlah seluruh ledger".

## 8. Yang tidak diselesaikan catatan ini

- `work_mem`, penyimpanan, dan beban konkuren produksi. Jalankan ulang skrip di kelas perangkat keras target.
- 1.000.000 baris ke atas: diekstrapolasi, tidak diukur (batas lokal 60 detik menghentikan run). Run di CI server bisa mencakupnya.
- Apakah `SET LOCAL work_mem` atau menghambat seq scan membuat rencana seluruh tenant menjadi index-only dan berapa hematnya; varian run sudah disiapkan tetapi wrapper lokal menolak memulai run lain setelah run 1M melewati batas waktu, jadi dikeluarkan alih-alih dikirim tanpa pengukuran.
- Query saksi yang dibentuk sebagai lookup PK per kunci.
- Baris per kunci jauh lebih besar dari 10 (item panas berumur panjang): biaya per baris ledger, jadi harapkan angka per baris yang sama dengan grup lebih sedikit, yang mungkin membuat hash aggregate muat di `work_mem` dan mengubah rencana. Tidak diukur.
- Kunci periode: skema inventaris tidak punya konsep periode atau tutup buku (diperiksa di `sql/169`), jadi tidak ada interaksi hari ini; bila tutup periode ditambahkan, ia batas checkpoint yang alami untuk (a).

## Changelog

- v1.0.0 (2026-12-16): versi pertama.

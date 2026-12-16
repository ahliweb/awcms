🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](01-prd.md)

<!-- i18n-source-hash: sha256:b3ff3171b8a6bdc8fff7cee68f46724f40c89c907b6626083b7121390a086433 -->

# 01. PRD — billing dan pembayaran, irisan pertama (DOKU lebih dulu)

Langkah alur 2. Konteks keputusan: [ADR-0190](../../adr/0190-subscription-billing-and-payments-are-two-reusable-modules-over-a-provider-neutral-port-with-duitku-and-doku-as-separate-native-adapters.md).
Indeks dan pertanyaan terbuka: [README](README.id.md). **Hanya desain; tidak ada
yang di sini sudah ada sebagai kode.**

## 1. Masalah

Seorang penjual (selalu **tenant**, keputusan pemilik 2) harus bisa menagih
pelanggan dan dibayar di Indonesia lewat hosted checkout, dan harus bisa
mengetahui sesudahnya, tanpa menebak, apa yang sebenarnya terjadi. Keluarga ini
punya **state** langganan (`awcms_tenant_subscriptions`) tetapi tidak punya
catatan uang, invoice, payment attempt, maupun cara mengetahui bahwa suatu
pembayaran nyata.

**Status bukti (alur v2 memintanya).** Tidak ada wawancara, observasi, atau
tiket dukungan yang mendasari PRD ini. Semua di bawah karena itu adalah
**asumsi** yang ditarik dari issue #1857, ADR-0190 dan kebutuhan yang
dinyatakan operator; masing-masing ditandai `A-n` dan harus divalidasi dengan
pengguna representatif di langkah 4 sebelum dinaikkan menjadi kebutuhan. Tidak
ada artefak riset pengguna terpisah di repo ini (celah yang diketahui pada
[`../alur-pengembangan.md`](../alur-pengembangan.md) langkah 2).

## 2. Pengguna dan pekerjaannya

| Pengguna                                 | Pekerjaan                                                                                              | Bukti |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----- |
| **Operator billing** (staf tenant)       | Menentukan apa yang dijual dan berapa harganya, menerbitkan invoice, melihat sudah dibayar atau belum. | A-1   |
| **Peninjau keuangan** (staf tenant)      | Menyelesaikan pembayaran yang tidak cocok (terlambat, ganda, nominal salah) dan rekonsiliasi.          | A-2   |
| **Administrator gateway** (admin tenant) | Menghubungkan akun merchant DOKU milik tenant (sandbox dulu), melihat sehat, merotasi.                 | A-3   |
| **Pembayar** (pelanggan tenant)          | Membuka invoice, membayar dengan metode pilihan di halaman provider, mendapat konfirmasi.              | A-4   |
| **Operator platform**                    | Menjual layanan hosted ke tenant; modul yang sama, penjualnya adalah tenant milik operator.            | A-5   |
| **Auditor**                              | Merekonstruksi siapa mengubah harga, mem-void invoice, menyelesaikan item rekonsiliasi dan mengapa.    | A-2   |

Asumsi yang paling perlu divalidasi: A-1 operator ingin penagihan invoice-first
(bukan checkout-first); A-4 pembayar datang dari tautan e-mail atau pesan tanpa
akun (OQ-P1); A-2 rekonsiliasi adalah pekerjaan meja mingguan, bukan antrean
real-time (menentukan desain daftar dan metrik umur).

## 3. Tujuan

1. **G1.** Tenant dapat menerbitkan invoice dengan nomor beku, baris beku, dan
   snapshot pajak dan harga beku, lalu kemudian melihatnya dibayar, void, atau
   terbuka.
2. **G2.** Pembayar dapat membayar invoice terbuka lewat hosted checkout DOKU
   tanpa AWCMS pernah memegang kredensial kartu atau dompet.
3. **G3.** Kebenaran pembayaran hanya berasal dari notifikasi provider yang
   **terautentikasi** atau **status inquiry**; tidak pernah dari redirect.
4. **G4.** Hal tidak biasa (terlambat, ganda, tidak cocok, unknown) menjadi item
   rekonsiliasi yang eksplisit dan berpemilik, dan tidak pernah memberi hak dua
   kali.
5. **G5.** State layanan hanya naik pada alokasi terkonfirmasi dan turun hanya
   lewat tangga bertanggal yang sudah ada; tidak pernah suspensi destruktif
   otomatis.
6. **G6.** Inti payments dapat dipakai ulang oleh jenis payable berikutnya
   (booking, commerce) tanpa mengimpor billing.

## 4. Non-tujuan (irisan ini)

- Adapter Duitku (terblokir OQ-K1, OQ-K2).
- Refund dan pembayaran manual: **skema ada, OFF** di balik flag kapabilitas per
  akun dan persetujuan (keputusan pemilik 6); tidak ada layar yang diaktifkan.
- Auto-charge berulang, debit tokenised, card-on-file (OQ-D7). Periode langganan
  menghasilkan **invoice** yang dibayar pembayar; tidak ada yang menagih diam-diam.
- Credit note dan usage metering: tabelnya didesain di berkas 03 tetapi
  **irisan implementasi pertama tidak mengaktifkannya**; mereka menyusul irisan DOKU.
- Buku besar umum, bagan akun, ekspor Coretax atau e-Faktur (opsi B yang ditolak
  ADR-0190 dan catatan cakupan).
- Multi-mata-uang di luar kolom currency dan exponent yang eksplisit; v1 adalah IDR.
- Failover lintas provider (dilarang untuk `accepted` dan `unknown`).
- Trafik merchant live apa pun.

## 5. Kebutuhan

Setiap kebutuhan punya ID yang dirujuk tes dan tiket berikutnya. Butir `MUST`
adalah kriteria penerimaan irisan; bagian ADR yang mewajibkannya ada di kolom
terakhir.

| ID    | Kebutuhan                                                                                                                                                                                                | Sumber              |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| FR-01 | Item katalog punya kode, jenis (`one_off`, `recurring`; `metered` dicadangkan) dan status. Harga adalah **versi append-only**; perubahan membuat versi baru. Jendela tidak pernah tumpang tindih.        | ADR b4              |
| FR-02 | Profil penagihan menyimpan nama legal, alamat, dan NPWP pelanggan; NPWP diklasifikasikan sensitif dan dimasking pada setiap pembacaan default.                                                           | ADR b4, b5          |
| FR-03 | Memfinalisasi invoice mengalokasikan nomornya di bawah row lock di balik seam `InvoiceNumberAllocator`, membekukan baris, dan menyimpan id snapshot pajak ditambah salinan nominal.                      | ADR b3, b9          |
| FR-04 | Invoice hanya berpindah `draft -> open -> paid` atau `void`; `paid` diturunkan dari alokasi yang settled, tidak pernah diset handler. Invoice final bersifat immutable.                                  | ADR b4, b7          |
| FR-05 | Membuat payment attempt memerlukan `Idempotency-Key`, invoice terbuka, akun merchant aktif yang kapabilitas hosted-checkout-nya menyala, dan tidak ada attempt belum selesai untuk payable itu.          | ADR b8              |
| FR-06 | Panggilan provider (create hosted checkout) dilakukan dispatcher dari **outbox**, di luar transaksi database.                                                                                            | AGENTS.md, ADR      |
| FR-07 | Pembayar diarahkan ke halaman hosted provider; kembali ke halaman kita memicu **status inquiry**, dan menampilkan `pending` sampai ada fakta terautentikasi.                                             | ADR b6              |
| FR-08 | Penerima webhook memverifikasi signature native provider atas byte mentah, menyelesaikan tenant dan akun dari token path, lalu mengikat merchant, order, nominal, mata uang, lingkungan.                 | ADR b6              |
| FR-09 | Pengiriman ganda menghasilkan tepat satu efek; pengulangan dijawab 2xx.                                                                                                                                  | ADR b6              |
| FR-10 | Pembayaran terlambat (setelah kedaluwarsa, setelah paid, setelah void), pembayaran ganda, nominal tidak cocok, dan event yatim masing-masing membuat item rekonsiliasi dan tidak mengubah state invoice. | ADR b8              |
| FR-11 | Dua pembayaran tidak pernah bisa sama-sama menandai satu invoice paid (pemeriksaan sisa nominal di bawah lock).                                                                                          | ADR b6              |
| FR-12 | Periode langganan membuka invoice; alokasi terkonfirmasi meminta `identity_access` lewat port menaikkan langganan; billing tidak pernah menulis tabel langganan.                                         | keputusan pemilik 2 |
| FR-13 | Pengingat invoice belum dibayar dikirim lewat outbox e-mail yang ada; pengingat tidak pernah mengubah state layanan.                                                                                     | ADR b7              |
| FR-14 | Setiap mutasi uang memerlukan `Idempotency-Key`; setiap aksi berisiko tinggi diaudit dengan redaksi; data sensitif tidak pernah muncul di log atau konteks AI.                                           | AGENTS.md           |
| FR-15 | Kredensial merchant disimpan terenkripsi, dirujuk lewat id, terikat ke tenant, baris dan tujuan, dan hanya di-resolve di dalam panggilan dispatcher atau verifier.                                       | ADR b3              |
| FR-16 | Sandbox dan live adalah akun merchant berbeda dan tidak pernah berbagi token webhook, attempt, atau payable.                                                                                             | issue               |
| FR-17 | Modul **off** secara default (flag), menjawab 404 pada route webhook publik saat off, dan tidak mengubah perilaku tenant yang tidak mengaktifkannya.                                                     | ADR b1              |
| FR-18 | Uang adalah satuan minor integer (`bigint`) dengan currency dan exponent eksplisit; tanpa float; batas provider (IDR tanpa desimal, 12 digit) diperiksa sebelum memanggil.                               | ADR b9              |

## 6. Kriteria penerimaan desain (masukan gerbang 9)

Penerimaan issue: desain yang ditinjau, matriks pemakaian ulang dan kepemilikan
modul, unknown kapabilitas yang eksplisit, keamanan dan privasi dan tes,
kompatibilitas kontrak lintas repo, tanpa duplikasi otorisasi atau state bisnis.
Paket ini menyediakannya sebagai:

| Butir penerimaan                        | Di mana                                                   |
| --------------------------------------- | --------------------------------------------------------- |
| Matriks pemakaian ulang dan kepemilikan | ADR-0190 bagian 3 (tidak disalin; paket ini menunjuknya)  |
| Unknown kapabilitas                     | daftar pertanyaan terbuka di README                       |
| Keamanan                                | berkas 05                                                 |
| Privasi                                 | berkas 06                                                 |
| Tes yang harus merah                    | berkas 05 bagian 4 (daftar mutasi) dan berkas 03 bagian 8 |
| Kompatibilitas lintas repo              | berkas 04 bagian 6 (catatan konsumen)                     |
| Tanpa duplikasi otorisasi/state         | berkas 03 bagian 5 dan 7                                  |

## 7. Batas irisan setelah gerbang 9

Menurut issue dan ADR bagian 11, pekerjaan dipotong hanya setelah gerbang 9
menjadi tiket atomik: skema dan permission per modul; state billing; inti
payments; **adapter DOKU**; adapter Duitku; layar admin dan portal; E2E sandbox;
serah terima deployment. Nomor migrasi ditetapkan orchestrator pada saat itu;
**paket ini tidak mencadangkan satu pun**.

## 8. Ukuran keberhasilan (usulan, belum diukur)

- Nol invoice ditandai paid tanpa fakta terautentikasi (tes mutasi).
- Nol alokasi ganda pada pengiriman konkuren (tes konkurensi).
- Median waktu dari notifikasi terautentikasi sampai invoice `paid` di bawah
  target awal yang ditetapkan pada baseline kapasitas (OQ-P4); **tidak ada angka
  yang ditegaskan di sini**.
- Item rekonsiliasi yang lebih tua dari batas yang ditentukan peninjau keuangan (A-2).

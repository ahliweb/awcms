🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md)

<!-- i18n-source-hash: sha256:b7819b4903a4a89c70c0bb7da408bf5676919f1be18c40b8d3f7a9b2497015e6 -->

# ADR-0201 — Proyek membaca sendiri hukum yang berlaku, dan catatan penggajian disimpan sampai sepuluh tahun setelah hubungan kerja berakhir

- **Status:** Diterima
- **Tanggal:** 2026-12-27
- **Pengambil keputusan:** ahliweb (pemilik), diputuskan 27 Desember 2026 lewat dialog pilihan baku.
- **Mengamandemen:** [ADR-0128](0128-generic-procurement-supplier-receiving-transfer-module-admission.id.md), [ADR-0132](0132-hr-payroll-module-family-admission.id.md), [ADR-0136](0136-configurable-payroll-segregation-of-duties-mode.id.md), [ADR-0138](0138-geolocation-attendance-evidence-verdict-only-off-by-default.id.md), [ADR-0142](0142-subject-data-reaches-a-table-through-its-parent-row.id.md), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md), [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.id.md), [ADR-0158](0158-starsender-adapter-conditions-that-differ-from-adr-0148-operator-attested-device-state-held-lanes-and-an-unapproved-acknowledgement-text.id.md), [ADR-0188](0188-profiles-and-identifiers-no-account-owns-are-anonymised-autonomously-90-days-after-a-soft-delete-by-a-definer-function-floored-in-the-database.id.md), [ADR-0189](0189-leads-past-their-retention-window-are-anonymised-autonomously-by-a-definer-function-floored-in-the-database-and-a-converted-lead-only-loses-its-free-text.id.md), dan [ADR-0197](0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md), masing-masing hanya pada butir di bagian 4.
- **Terkait:** Issue #957 sampai #961, #976, #1142, #1397, #1445, #1447 sampai #1450, #1477, #1635, #1675, #1698, #1857, #2378, dan #2379; [`docs/awcms/legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md) (jawabannya, dengan pasal dan kutipan).

> **Ini pembacaan proyek sendiri atas hukum. Ini bukan nasihat hukum dan bukan
> pendapat advokat.** Belum ada ahli hukum yang meninjaunya.

**Hanya dokumen dan tata kelola.** ADR ini tidak menambah kode, migrasi, rute, atau
check. Yang butuh kode ditandai "diputuskan, belum dibangun" dan bukan pengaman
sebelum dibangun.

## Konteks

Lebih dari dua puluh issue dan dokumen menunggu "penasihat hukum". Tidak ada yang
ditunjuk, jadi penantiannya tidak berujung, dan dokumennya memberi kesan bahwa hukum
mewajibkannya. Pada 27 Desember 2026 teks peraturannya sendiri dibaca. Teks itu
menjawab sebagian besar pertanyaan. Sebagian kecil memberi pilihan kepada pengendali
atau pemilik. Beberapa butir butuh orang: nama, tanda tangan, pendaftaran, fakta.

## Keputusan

### 1. Cara proyek membaca hukum

1. Proyek membaca teks peraturan dan menulis pasal, kutipan pendek, dan jawabannya di
   satu dokumen,
   [`legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md).
   Dokumen lain menautkannya.
2. Kesimpulan yang tidak tertulis di teks ditandai sebagai **inferensi**.
3. Tinjauan ahli hukum bersifat **opsional**. Tidak ada teks yang dibaca
   mewajibkannya untuk DPIA, adendum, runbook kegagalan data, perjanjian pemrosesan,
   pemberitahuan, atau jadwal retensi. Pengendali atau pemilik tetap boleh memintanya.
4. Tidak pernah diklaim: bahwa ahli hukum meninjau sesuatu, bahwa pengendali
   mengadopsi sesuatu, atau bahwa sebuah deployment mematuhi hukum.
5. Pembacaan diulang bila PP 33/2026 berlaku (16 Januari 2027), bila otoritas
   menerbitkan Peraturan Lembaga, bila peraturan pelaksana UU 27/2026 terbit, atau
   bila sebuah sumber diubah.

### 2. Yang diputuskan pemilik

1. **Kode penggajian boleh dimulai.** Issue #957 sampai #961 dapat dibangun dengan
   modul mati dan tanpa data nyata. Sistem harus menolak mengaktifkan penggajian
   sebelum pengendali mengadopsi DPIA **dan** adendumnya. Baris penasihat hukum
   opsional. Ini menggantikan aturan proyek sebelumnya bahwa kode menunggu DPIA yang
   ditandatangani dan tinjauan penasihat hukum.
2. **Catatan penggajian** disimpan sampai 10 tahun setelah akhir tahun buku saat
   hubungan kerja berakhir, lalu dimusnahkan dengan berita acara.
3. **Setiap pilihan lain yang terbuka** memakai opsi yang lebih hati-hati: daftarnya di
   bagian 4 dan di dokumen rujukan, bertanda "diputuskan pemilik".
4. **#2378, diputuskan terpisah** (sekitar 11.20 WIB pada hari yang sama): lead yang akan
   dihapus diketahui **7 hari** sebelumnya, supaya pemberitahuannya bisa dikirim tepat
   waktu. Ini menggantikan 96 jam yang dipilih lebih awal hari itu. Teks lead terkonversi
   tidak masuk pemberitahuan.
5. **Hanya orang:** nama petugas pelindungan data pribadi, setiap tanda tangan, adopsi
   DPIA, pendaftaran, dan fakta sebuah deployment. Tidak ada agent yang mengisinya.

### 3. Masa retensi

Penahanan hukum (legal hold) menghentikan setiap pemusnahan. "TB" adalah tahun buku
perusahaan.

| Data                                                                   | Masa simpan                                                                                              | Dasar                                                      | Keadaan                                                                                       |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Run penggajian, baris, slip gaji, data pajak, komisi yang dibayar      | 10 tahun setelah akhir TB saat hubungan kerja berakhir                                                   | Pemilik; batas minimum KUP 28(11)                          | Diputuskan, belum dibangun (#1447)                                                            |
| Fakta kompensasi dan jumlah yang tersimpan di baris run                | Sama dengan penggajian                                                                                   | Pemilik                                                    | Diputuskan, belum dibangun (#1447)                                                            |
| Baris kehadiran mentah, dipakai untuk gaji atau tidak                  | 10 tahun setelah akhir TB baris itu                                                                      | KUP 28(11); bahwa baris itu dokumen dasar adalah inferensi | Lantai dibangun (#1447); belum ada pemusnahan                                                 |
| Rekening pembayaran setelah dipensiunkan                               | Selama catatan penggajian yang memakai rekening itu; 180 hari untuk yang tidak pernah membayar siapa pun | Pemilik, 31 Desember 2026 (#959)                           | Purge 180 hari sudah dibangun (#959); selebihnya belum (#1447)                                |
| Versi aturan penggajian                                                | Selama run terlama yang memakainya                                                                       | Mengikuti run                                              | Diputuskan, belum dibangun (#958)                                                             |
| Bidang identitas yang dibutuhkan baris gaji                            | Sampai masa gaji berakhir; sisa profil langsung dihapus                                                  | Pemilik; PMK 168/2023 20(1)(c)                             | Diputuskan, belum dibangun (#1447)                                                            |
| Baris audit pembukaan atau ekspor gaji                                 | 5 tahun                                                                                                  | Pemilik                                                    | Diputuskan, belum dibangun (#1447)                                                            |
| Baris audit lain                                                       | 730 hari                                                                                                 | Sudah ada                                                  | Dibangun                                                                                      |
| Verdict lokasi kehadiran                                               | 90 hari (30 sampai 180); dijadikan sandaran seseorang soal upah: ditahan                                 | Sudah ada; pemilik untuk penahanannya                      | Dibangun; penahanannya manual                                                                 |
| Catatan faktur, pembayaran, persediaan, dan pembelian                  | 10 tahun setelah akhir TB                                                                                | KUP 28(11), UU 8/1997 11(1)                                | Lantai dibangun untuk persediaan dan pembelian (#1447); belum ada modul faktur dan pemusnahan |
| Data pelanggan, pesanan, dan pengaduan penyelenggara dagang elektronik | Paling singkat 5 tahun sejak datanya diperoleh                                                           | PP 80/2019 25(1)(b)                                        | Terbuka untuk `booking` (1.095 hari)                                                          |
| Lead, data pengunjung, formulir                                        | Masa pendek yang tidak berubah                                                                           | UU PDP 43(1)(a)                                            | Dibangun                                                                                      |
| Baris tenant sendiri                                                   | 10 tahun setelah akhir TB saat layanan berakhir                                                          | Pemilik                                                    | Akhir layanan dicatat; nama belum diganti (#1698)                                             |
| Arsip pemerintah                                                       | Jadwal retensi arsip (JRA) instansi sendiri                                                              | UU 43/2009 48 dan 51                                       | Butuh instansinya                                                                             |
| Rekam medis elektronik                                                 | 25 tahun setelah kunjungan terakhir                                                                      | Permenkes 24/2022 39(1)                                    | Di luar cakupan file drive                                                                    |
| Catatan gerbang dan insiden                                            | 24 bulan                                                                                                 | ADR-0197                                                   | Berlaku                                                                                       |
| Berkas kegagalan pelindungan data pribadi                              | 5 tahun                                                                                                  | Saran proyek                                               | Berlaku sejak ADR ini                                                                         |
| Cadangan                                                               | 14 hari secara bawaan; penghapusan diputar ulang setelah pemulihan                                       | Pemilik                                                    | Putar ulang belum dibangun (#2404)                                                            |

Sepuluh tahun sejak akhir tahun buku dapat berarti 4.018 hari setelah sebuah baris
ditulis. Batas atas sekarang, 3.650 hari di `hr_workforce`, `inventory`, dan
`procurement`, lebih pendek dari yang diminta hukum.

### 4. Yang berubah di ADR sebelumnya

| ADR  | Perubahan                                                                                                                                                                                                                  |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0128 | Retensi dokumen pembelian punya minimum 10 tahun menurut hukum; diputuskan, belum dibangun                                                                                                                                 |
| 0132 | Kode penggajian tidak lagi menunggu tinjauan penasihat hukum; gerbang go-live dan tanda tangan pengendali tetap                                                                                                            |
| 0136 | Sisi hukum Amandemen A1 terjawab: pemotongan boleh, paling banyak 50 persen dari tiap pembayaran. A1 tetap Usulan sampai pemelihara menerimanya                                                                            |
| 0138 | Lokasi bukan data "spesifik"; dasarnya kepentingan yang sah dengan uji keseimbangan yang dicatat; 90 hari tetap. Permintaan penghapusan yang dikabulkan menghapus putusannya, jadi pengaktifan tidak diblokir lagi (#2402) |
| 0142 | Seseorang boleh menerima data komisinya sendiri; alasan koreksi dibuka setelah diperiksa terhadap data orang lain                                                                                                          |
| 0148 | Perjanjian provider dan teks StarSender butuh pemilik; tinjauan penasihat hukum opsional                                                                                                                                   |
| 0153 | O5 diputuskan: tenant = pengendali; impor menyebut dasarnya, `not_stated` ditolak di sana                                                                                                                                  |
| 0158 | Q4 hanya butuh pemilik; satu baris tentang data pribadi ditambahkan ke teksnya                                                                                                                                             |
| 0188 | Orang yang dapat dihubungi mendapat pemberitahuan sebelum dan sesudah penghapusan; diputuskan, belum dibangun                                                                                                              |
| 0189 | Kewajiban pemberitahuan dikonfirmasi, sebelum dan sesudah; #2378 memakai jendela 7 hari                                                                                                                                    |
| 0197 | Tenggat dan masa menurut hukum bukan lagi "butuh penasihat hukum": jawabannya di dokumen rujukan                                                                                                                           |

## Sumber

Semua dibaca pada 27 Desember 2026. Tautan, keadaan, dan pasalnya ada di
[bagian 2 dokumen rujukan](../awcms/legal-basis-and-retention.id.md#2-sumber).

- **Dari situs resmi:** UU 27/2022, UU 27/2026, UU 28/2026, UU 28/2007 (KUP Pasal 28),
  UU 8/1997, UU 43/2009, UU 18/2003, UU 24/2011, PP 36/2021, PP 35/2021, PP 71/2019,
  PP 80/2019, PP 44/2015, PMK 168/2023, Permenkominfo 5/2020 dan 20/2016,
  Permenkomdigi 5/2025, Permenkes 24/2022, dan Putusan Mahkamah Konstitusi
  151/PUU-XXII/2024.
- **Dari salinan:** PP 33/2026. Pindaian di situs pihak ketiga, tanpa penjelasan,
  berlaku mulai 16 Januari 2027. Salinan resminya tidak ditemukan.
- **Tidak dibaca:** UU ITE, UU 8/1999, UU 17/2023, PP 28/2012, PMK 81/2024,
  PER-11/PJ/2025, Permenkominfo 10/2021, aturan konsultan pajak, dan aturan
  pembayaran Bank Indonesia. Tidak ada klaim tentang semua itu.
- **Pertentangan antaraturan** dan cara membacanya:
  [bagian 3](../awcms/legal-basis-and-retention.id.md#3-pertentangan-antaraturan).

## Konsekuensi

- **Positif:** issue di atas punya jawaban atau orang yang disebut. Penggajian dapat
  dibangun dan diuji dengan data karangan.
- **Negatif:** pembacaannya bisa salah. Pengendali yang memakainya menanggung risiko
  itu, dan setiap dokumen menyebutkannya sekali di dekat bagian atas.
- **Negatif:** setelah pemusnahan, pemberi kerja tidak punya catatan untuk melawan
  tuntutan upah lama, karena UU 27/2026 Pasal 152 tidak memberi batas waktu.
- **Negatif:** gerbang go-live masih meminta tanggal tinjauan penasihat hukum dan belum
  memeriksa adopsi DPIA. Sampai kodenya berubah, gerbang itu lebih ketat pada butir
  pertama dan lebih lemah pada butir kedua daripada keputusan ini.
- **Catatan amandemen (27 Desember 2026, #1449):** dua perbedaan pada butir di atas
  sudah dibangun. Gerbang kini mewajibkan catatan adopsi versi DPIA yang berlaku dan
  memperlakukan tinjauan penasihat hukum sebagai opsional. Butir di atas
  menggambarkan keadaan saat ADR ini ditulis.
- **Rollback:** kembalikan dokumennya. Belum ada data dan kode yang bergantung pada ADR
  ini.

## Alternatif yang ditolak

- **Terus menunggu ahli hukum.** Tidak ada yang ditunjuk, dan tidak ada teks yang dibaca
  memintanya.
- **Menyimpan catatan gaji tanpa tanggal akhir.** Aman terhadap tuntutan yang terlambat,
  tetapi UU PDP Pasal 42 sampai 44 meminta ada akhirnya.
- **Memusnahkan baris gaji 10 tahun setelah tahun bukunya sendiri.** Diizinkan hukum
  pajak, tetapi akan menghapus catatan orang yang masih bekerja di sana.
- **Menghapus baris penasihat hukum dan kunci gerbangnya sekarang.** Itu perubahan kode
  dengan uji, dan tempatnya di pull request sendiri.

## Amandemen 2026-12-27, kedua — pilihan yang dibuat sesudah ADR ini

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27, sekitar 13.30 WIB.
- Pembacaan proyek sendiri atas hukum, bukan nasihat hukum:
  [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.id.md).

- **Amandemen A1 ADR-0136 diterima.** Baris 0136 di bagian 4 dan kata "tetap Usulan" di
  sana menggambarkan waktu sebelum catatan ini.
- **Profil penagihan:** disimpan sampai 5 tahun setelah hubungannya berakhir. Diputuskan,
  belum dibangun.
- **Verdict lokasi kehadiran dan alamat buletin yang tidak dikonfirmasi:** disebut dengan
  masa pastinya hanya di pemberitahuan privasi; tidak ada pemberitahuan yang dikirim.
  Teksnya tidak memberi pengecualian untuk keduanya, jadi risiko itu tetap ada.
  Diputuskan, belum dibangun (#2405).

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](legal-basis-and-retention.md)

<!-- i18n-source-hash: sha256:9eb8642d5ccbce5dc6689e780c3e29c7ca5f7fbb32d921d9e26d0cab14eef95a -->

# Dasar hukum dan retensi: pembacaan proyek atas hukum Indonesia

> **Ini pembacaan proyek sendiri atas hukum. Ini bukan nasihat hukum dan bukan
> pendapat advokat.** Belum ada ahli hukum yang meninjaunya. Berpeganglah pada
> teks peraturannya, bukan pada ringkasan ini. Diputuskan di
> [ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md).

- **Versi:** 1.1 (P14: arti pembatasan, dan sejak kapan pengecualiannya berlaku)
- **Dibaca pada:** 27 Desember 2026, setiap sumber di bawah
- **Untuk siapa:** pemelihara, operator, dan pengendali (tenant) yang memakai template ini

## 1. Cara membaca dokumen ini

Dokumen lain dulu menulis "untuk penasihat hukum". Bila teks peraturan menjawab
pertanyaannya, jawabannya ada di sini dan dokumen lain menautkannya.

| Status                         | Arti                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| **Dijawab**                    | Teks peraturan menjawabnya                                                                       |
| **Diputuskan pemilik**         | Hukum memberi ruang; pemilik memilih pada 27 Desember 2026                                       |
| **Butuh orang**                | Perlu tanda tangan, nama, pendaftaran, atau fakta. Tidak ada pihak lain yang dapat memberikannya |
| **Diputuskan, belum dibangun** | Aturannya sudah tetap, kodenya belum. Ini bukan pengaman sebelum dibangun                        |
| **Inferensi**                  | Kesimpulan yang tidak tertulis di teks. Bisa salah, dan otoritas dapat membacanya secara berbeda |

Kutipan pendek dan berbahasa Indonesia, karena hanya teks Indonesia yang berlaku.
Salah pindai yang jelas dibetulkan; "..." menandai bagian yang dilewati.

## 2. Sumber

Alamat yang diawali `/Download` ada di <https://peraturan.bpk.go.id>, basis data
hukum resmi Badan Pemeriksa Keuangan (BPK).

| Id  | Sumber                                                      | Keadaan pada 27 Desember 2026                                                 | Salinan yang dibaca                                                                                                                                                                                           |
| --- | ----------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | UU 27/2022 Pelindungan Data Pribadi (UU PDP)                | Berlaku; masa penyesuaian Pasal 74 berakhir 17 Oktober 2024                   | [BPK](https://peraturan.bpk.go.id/Download/224884/UU%20Nomor%2027%20Tahun%202022.pdf)                                                                                                                         |
| S2  | PP 33/2026, pelaksanaan UU PDP                              | **Belum berlaku sampai 16 Januari 2027** (Pasal 225)                          | Pindaian di [situs pihak ketiga](https://regulation-db.justisio.com/peraturan-pemerintah/pemerintah-pusat/2026/33/peraturan_pemerintah_no._33_tahun_2026_100926115902.pdf), **bukan resmi**, tanpa penjelasan |
| S3  | Putusan Mahkamah Konstitusi 151/PUU-XXII/2024, 30 Juli 2025 | Berlaku                                                                       | [MK](https://s.mkri.id/public/content/persidangan/putusan/putusan_mkri_12970_1753859809.pdf)                                                                                                                  |
| S4  | UU 27/2026 Pelindungan Ketenagakerjaan                      | Berlaku sejak 28 Oktober 2026; mencabut UU 13/2003                            | [BPK](https://peraturan.bpk.go.id/Download/425330/UU%20Nomor%2027%20Tahun%202026.pdf)                                                                                                                         |
| S5  | PP 36/2021 Pengupahan, diubah PP 51/2023 dan PP 49/2025     | Berlaku sepanjang tidak bertentangan dengan S4 (Pasal 310)                    | [peraturan.go.id](https://peraturan.go.id/files/pp36-2021bt.pdf)                                                                                                                                              |
| S6  | PP 35/2021, perjanjian kerja, waktu kerja, lembur           | Seperti S5                                                                    | `/Download/154582`                                                                                                                                                                                            |
| S7  | UU KUP Pasal 28(11) menurut UU 28/2007                      | Berlaku; perubahan Pasal 28 sesudahnya tidak ditemukan, dan itu bukan bukti   | `/Download/29510`; juga UU 7/2021 dan UU 6/2023                                                                                                                                                               |
| S8  | UU 8/1997 Dokumen Perusahaan                                | Berlaku                                                                       | `/Download/34482`                                                                                                                                                                                             |
| S9  | PMK 168/2023, pemotongan PPh 21                             | Statusnya setelah aturan pajak berikutnya belum dicek di register             | [Kementerian Keuangan](https://jdih.kemenkeu.go.id/api/download/e60a82e0-b218-40f5-9d18-b924aa1e11ce/2023pmkeuangan168.pdf)                                                                                   |
| S10 | UU 24/2011 (BPJS) dan PP 44/2015                            | Perubahan sesudahnya belum dicek penuh                                        | `/Download/28701`, `/Download/28927`                                                                                                                                                                          |
| S11 | PP 71/2019, sistem dan transaksi elektronik                 | Berlaku                                                                       | `/Download/112816`                                                                                                                                                                                            |
| S12 | Permenkominfo 5/2020, PSE lingkup privat                    | Berlaku; perubahannya, 10/2021, tidak dibaca                                  | `/Download/197017`                                                                                                                                                                                            |
| S13 | Permenkominfo 20/2016, data pribadi dalam sistem elektronik | Tercatat berlaku; hanya sepanjang tidak bertentangan dengan UU PDP (Pasal 75) | `/Download/142743`                                                                                                                                                                                            |
| S14 | Permenkomdigi 5/2025, PSE lingkup publik                    | Berlaku sejak 25 Maret 2025                                                   | `/Download/378675`                                                                                                                                                                                            |
| S15 | PP 80/2019, perdagangan melalui sistem elektronik           | Status sesudahnya tidak dicek terpisah                                        | `/Download/117172`                                                                                                                                                                                            |
| S16 | UU 43/2009 Kearsipan                                        | Berlaku; PP 28/2012 tidak dibaca                                              | `/Download/28117`                                                                                                                                                                                             |
| S17 | Permenkes 24/2022 Rekam Medis                               | Berlaku; tidak dibaca penuh                                                   | `/Download/301563`                                                                                                                                                                                            |
| S18 | UU 18/2003 Advokat                                          | Berlaku                                                                       | `/Download/31133`                                                                                                                                                                                             |
| S19 | UU 28/2026 Satu Data Indonesia                              | Berlaku sejak 3 November 2026; hanya dicari isinya, tidak dibaca penuh        | `/Download/427030`                                                                                                                                                                                            |

**PP 33/2026.** Pasal 225: "mulai berlaku setelah 6 (enam) bulan terhitung sejak
tanggal diundangkan"; diundangkan 16 Juli 2026. Salinan resminya tidak ditemukan
di BPK, peraturan.go.id, maupun Sekretariat Negara. Bandingkan setiap kutipan
dengan salinan resmi sebelum kontrak, pemberitahuan, atau dokumen pengadilan
memakainya. Aturannya sudah dipakai di sini sebagai sasaran, karena mengikat tiga
minggu setelah pembacaan ini.

## 3. Pertentangan antaraturan

| Id  | Pertentangan                                                                                                                                           | Cara proyek membacanya (Inferensi)                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | Pemberitahuan kegagalan dalam "3 x 24 (tiga kali dua puluh empat) jam" (UU PDP Pasal 46) atau "14 (empat belas) hari" (Permenkominfo 20/2016 Pasal 28) | 3 x 24 jam. UU PDP Pasal 75 mempertahankan aturan lama hanya "sepanjang tidak bertentangan"                                                                                          |
| C2  | Simpan paling singkat "5 (lima) tahun" (Permenkominfo 20/2016 Pasal 15(3)(b)) atau hapus bila "tidak lagi diperlukan" (UU PDP Pasal 43(1)(a))          | Aturan yang lebih baru dan lebih tinggi menang, jadi masa simpan pendek tetap. Ada risiko kecil selama aturan menteri itu masih tercatat                                             |
| C3  | Selalu persetujuan (PP 71/2019 Pasal 14(3)) atau salah satu dari enam dasar (UU PDP Pasal 20(2))                                                       | UU PDP menang. Penggajian tidak butuh persetujuan                                                                                                                                    |
| C4  | Tuntutan upah "tanpa batas waktu" (UU 27/2026 Pasal 152) atau mengakhiri pemrosesan setelah masa retensi (UU PDP Pasal 42 sampai 44)                   | Tidak ada teks yang menyelesaikannya. UU 8/1997 Pasal 11(5) menjaga nilai bukti dokumen yang mungkin masih dibutuhkan sebuah tuntutan. Pemilik memilih tanggal akhir (bagian 4, P5b) |
| C5  | Penyelenggara privat boleh menyimpan data di luar negeri (PP 71/2019 Pasal 21(1)) atau catatan pajak harus "di Indonesia" (KUP Pasal 28(11))           | Keduanya berlaku. Catatan yang dipakai pajak dan pembukuan harus ada di Indonesia. Tempat yang benar: P5a                                                                            |

## 4. Retensi: alasan di balik masa simpannya

Masa simpannya sendiri ada dalam satu daftar, di
[ADR-0201 bagian 3](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md#3-masa-retensi).
Bagian ini memberi alasannya. Penahanan hukum (legal hold) selalu menghentikan
pemusnahan.

#### P5a. Batas minimum menurut undang-undang untuk catatan gaji, pajak, dan pembukuan

- **Hukum:** KUP Pasal 28(11): catatan dan dokumen dasar, termasuk yang elektronik, "wajib
  disimpan selama 10 (sepuluh) tahun di Indonesia, yaitu di tempat kegiatan atau tempat
  tinggal Wajib Pajak orang pribadi, atau di tempat kedudukan Wajib Pajak badan". UU
  8/1997 Pasal 11(1): "10 (sepuluh) tahun terhitung sejak akhir tahun buku perusahaan yang
  bersangkutan". PMK 168/2023 Pasal 20(1)(c) dan (d): kertas kerja per penerima, disimpan
  menurut aturan yang berlaku.
- **Jawaban:** 10 tahun sejak **akhir tahun buku**, bukan sejak tanggal baris.
  Mencakup run, baris, slip gaji, data pemotongan, dan komisi yang dibayar.
  Fakta kompensasi dan jumlah (jam, hari, lembur) yang tersimpan di baris run
  mengikuti run-nya. Baris kehadiran mentah juga dokumen dasar (Inferensi): **10 tahun
  sejak akhir tahun buku baris itu**, dipakai untuk gaji atau tidak.
- **Tempat:** teksnya menyebut tempat kegiatan atau tempat kedudukan Wajib Pajak, bukan
  hanya negaranya. Bahwa salinan di server hosting di Indonesia, yang dapat dibuka
  perusahaan di tempat kedudukannya, sudah cukup adalah **Inferensi**. Perusahaan
  memeriksanya ke kantor pajaknya.
- **Status:** dijawab.
- **Akibat pada kode:** baris 1 Januari butuh sampai 4.018 hari dengan tahun buku
  kalender. Descriptor keuangan `hr_workforce`, `inventory`, `procurement`, dan `tax`
  membawa lantai itu (#1447).

#### P5b. Berapa lama setelah 10 tahun itu

- **Hukum:** pertentangan C4. UU 8/1997 Pasal 11(5): kewajiban menyimpan "tidak
  menghilangkan fungsi dokumen yang bersangkutan sebagai alat bukti", sesuai kebutuhan
  menurut ketentuan daluwarsa tuntutan atau kepentingan hukum lain. Pasal 19(3)(b):
  pimpinan bertanggung jawab bila dokumen dimusnahkan padahal ia tahu, atau patut
  mengetahui, bahwa dokumen itu masih harus disimpan.
- **Jawaban:** catatan penggajian disimpan sampai **10 tahun setelah akhir tahun buku
  saat hubungan kerja berakhir**, lalu dimusnahkan dengan berita acara.
- **Yang tersisa:** tuntutan upah yang datang lebih lambat tidak lagi menemukan
  catatan. Itu melemahkan pembelaan pemberi kerja, bukan hak pekerja. Tuntutan yang sudah
  diketahui atau diperkirakan membuat catatannya ditahan (legal hold), jadi tidak
  dimusnahkan.
- **Status:** diputuskan pemilik. Belum dibangun (#1447).

#### P5c. Baris kehadiran, dan baris audit

- **Hukum:** UU 8/1997 Pasal 11(3) dan (4): dokumen lain disimpan "berdasarkan nilai
  guna", dalam jadwal yang ditetapkan pimpinan. PP 71/2019 Pasal 22(1): jejak audit
  wajib; tanpa angka masa simpan.
- **Jawaban:** baris kehadiran mengikuti **P5a** (10 tahun sejak akhir tahun buku baris
  itu), bukan masa yang lebih panjang untuk catatan penggajian, karena dapat membuktikan
  lembur. Sesudah itu tuntutan lembur bertumpu pada jumlah di baris run. Baris audit
  umum tetap 730 hari. Baris audit pembukaan (reveal) atau ekspor gaji: 5 tahun.
- **Status:** diputuskan pemilik. Lantai untuk baris kehadiran sudah dibangun (#1447);
  5 tahun untuk baris audit gaji belum.

#### P6. "Selama umur tenant" bukan masa simpan

- **Hukum:** UU PDP Pasal 42(1)(a) mengakhiri pemrosesan pada "masa retensi"; mulai
  16 Januari 2027, PP 33/2026 Pasal 75(1) menghendaki masa itu dalam "dokumen
  kebijakan Masa Retensi".
- **Jawaban:** frasa itu tidak menyebut masa, jadi diganti. Baris gaji pertama baru
  jatuh tempo musnah sekitar sepuluh tahun setelah run pertama, jadi tidak ada teks
  yang mewajibkan rute pemusnahan selesai sebelum run itu. Masa yang ditetapkan dan
  kebijakannya wajib ada.
- **Status:** dijawab. Rute pemusnahan adalah tindak lanjut bertanggal dari #1447.

#### P7a. Baris yang tetap ada setelah permintaan penghapusan

- **Hukum:** UU PDP Pasal 16(2)(g): data dihapus setelah masanya atau atas permintaan,
  "kecuali ditentukan lain oleh peraturan perundang-undangan".
- **Jawaban:** baris yang wajib disimpan menurut hukum tetap ada. Orangnya diberi tahu
  alasannya.
- **Status:** dijawab.

#### P7b. Menganonimkan profil sementara baris itu tetap ada

- **Hukum:** PMK 168/2023 Pasal 20(1)(c): kertas kerja "untuk masing-masing penerima
  penghasilan".
- **Jawaban:** baris gaji yang tidak lagi menunjuk ke seseorang mungkin tidak memenuhi
  kewajiban itu (Inferensi). Jadi bidang identitas yang dibutuhkan hukum (nama, NIK
  atau NPWP, nomor pegawai) disimpan sampai masa gaji berakhir dan hanya dipakai
  untuk pajak, audit, dan tuntutan. Sisa profil langsung dihapus.
- **Status:** diputuskan pemilik. Belum dibangun: kode sekarang menganonimkan seluruh
  profil (#1447).

#### P8. Cadangan

- **Hukum:** tidak ada pasal yang dibaca menyebut cadangan. Mulai 16 Januari 2027,
  PP 33/2026 Pasal 82(4): terhapus berarti data "tidak lagi dapat diakses oleh selain
  Pengendali Data Pribadi".
- **Jawaban:** cadangan terenkripsi kedaluwarsa sendiri. Daftar penghapusan diputar
  ulang setelah setiap pemulihan, dan pemberitahuan kepada orangnya menyebutkan itu.
- **Status:** diputuskan pemilik. Langkah putar ulang belum dibangun (#2404).

#### C2. Batas minimum lima tahun yang lama

- **Hukum:** pertentangan C2.
- **Jawaban:** data lead, data pengunjung, dan masa simpan pendek lain tetap.
- **Status:** diputuskan pemilik. Posisinya ditulis di
  [`privacy-analysis.id.md`](privacy-analysis.id.md).

#### B1. Versi aturan

- **Jawaban:** versi aturan penggajian disimpan selama run terlama yang memakainya,
  karena run tidak dapat dijelaskan tanpanya.
- **Status:** dijawab (mengikuti P5a).

#### OQ-L1. Faktur, pembayaran, dan pesanan

- **Hukum:** P5a. PP 80/2019 Pasal 25(1): data "transaksi keuangan" paling singkat
  "10 (sepuluh) tahun", data lain paling singkat "5 (lima) tahun terhitung sejak data
  dan informasi diperoleh", termasuk pelanggan, pesanan, konfirmasi pembayaran, dan
  pengaduan.
- **Jawaban:** baris keuangan 10 tahun sejak akhir tahun buku. Data pelanggan,
  pesanan, dan pengaduan paling singkat 5 tahun, **dihitung sejak datanya diperoleh**,
  bila deployment itu penyelenggara perdagangan elektronik (PPMSE). **Diputuskan pemilik,
  27 Desember 2026:** profil penagihan (nama, alamat, dan kontak pada faktur) disimpan
  sampai 5 tahun setelah hubungannya berakhir, di setiap deployment. Itu lebih panjang dari
  minimum di atas: pilihan pemilik, bukan hukum. Pesan penyedia yang membuktikan pembayaran dihitung
  sebagai data pembayaran (Inferensi).
- **Status:** dijawab. Bawaan `booking` 1.095 hari di bawah 5 tahun untuk deployment
  seperti itu; hari ini tidak ada pemusnahan yang berjalan di sana.

#### TEN-1. Baris tenant sendiri (`awcms_tenants`)

- **Hukum:** P5a. Nama perusahaan bukan data pribadi; nama usaha perorangan bisa
  (Inferensi).
- **Jawaban:** baris disimpan sampai 10 tahun setelah akhir tahun buku saat layanan
  berakhir. Lalu nama hukum dan nama tenant diganti label netral; id dan kode tetap.
- **Status:** diputuskan pemilik. Akhir layanan dicatat oleh aksi platform yang
  eksplisit ([runbook](tenant-end-of-service-runbook.id.md)); penggantian nama
  belum dibangun (#1698).

#### RET-1. Catatan gerbang, insiden, dan kegagalan pelindungan data

- **Hukum:** tidak ada teks yang dibaca menetapkan masanya. Mulai 16 Januari 2027,
  PP 33/2026 Pasal 116 mewajibkan dokumentasi kegagalan, yang disampaikan kepada
  otoritas (Pasal 116(2)).
- **Jawaban:** 24 bulan untuk catatan gerbang dan insiden; 5 tahun untuk berkas
  kegagalan pelindungan data pribadi (saran proyek, bukan hukum).
- **Status:** dijawab.

## 5. Jawaban per topik

### 5.1 Penilaian dampak, peran, dan petugas

#### G1. Apakah hukum mewajibkan ahli hukum meninjau dokumen ini?

- **Hukum:** UU PDP Pasal 34 menyebut pengendali. UU 18/2003 mengatur pekerjaan
  advokat; pencarian di teksnya tidak menemukan kewajiban pihak lain memakai advokat.
- **Jawaban:** tidak ada teks yang dibaca mewajibkannya untuk DPIA, adendum, runbook,
  perjanjian pemrosesan, pemberitahuan, atau jadwal retensi. Itu aturan proyek ini.
  Sekarang **opsional**; tanda tangan pengendali tetap ada.
- **Status:** dijawab; perubahan aturan proyek diputuskan pemilik.
- **Di gerbang (#1449):** gerbang go-live penggajian tidak meminta tanggal tinjauan;
  tanggal yang diisikan harus nyata dan tidak di masa depan.

#### G2. Siapa membuat DPIA, dan apakah dikirim ke otoritas?

- **Hukum:** UU PDP Pasal 34(1): "Pengendali Data Pribadi wajib melakukan penilaian
  dampak Pelindungan Data Pribadi dalam hal pemrosesan Data Pribadi memiliki
  potensi risiko tinggi". Mulai 16 Januari 2027, PP 33/2026 Pasal 121(4):
  "mendokumentasikan"; Pasal 122(1): pengendali "dapat berkonsultasi kepada Lembaga"
  bila pemrosesannya menimbulkan kerugian materiil atau imateriil pada orangnya, atau
  bila langkah teknis operasional tidak tersedia.
- **Jawaban:** pengendali. Penilaian wajib didokumentasikan; teksnya tidak meminta
  tanda tangan dan tidak meminta pengiriman. Prosesor boleh menyiapkannya, tetapi
  kewajibannya tetap pada pengendali. Proyek ini tetap meminta tanda tangan, sebagai
  bukti pengendali mengadopsinya.
- **Status:** dijawab.

#### G3. Kapan DPIA harus selesai?

- **Hukum:** mulai 16 Januari 2027, PP 33/2026 Pasal 121(1): "dilaksanakan sebelum
  dilakukan pemrosesan Data Pribadi".
- **Jawaban:** sebelum data pribadi diproses. Proyek ini menerapkannya sejak sekarang.
  Menulis skema atau kode yang tidak
  memuat data pribadi bukan pemrosesan (Inferensi dari daftar UU PDP Pasal 16(1)).
- **Status:** dijawab.

#### G4. Bolehkah kode penggajian ditulis sebelum DPIA diadopsi?

- **Jawaban:** boleh, #957 sampai #961 dapat dibangun **dengan modul mati dan tanpa
  data nyata**. Sistem harus menolak mengaktifkan penggajian sebelum pengendali
  mengadopsi DPIA dan adendumnya.
- **Status:** diputuskan pemilik. Penolakan itu sudah ada untuk adendum
  (`payroll-dpia-addendum-gate.ts`); pemeriksaan bahwa DPIA-nya sendiri diadopsi
  sudah diputuskan, belum dibangun.

#### G5. Cukupkah satu DPIA platform ditambah adendum per deployment?

- **Hukum:** mulai 16 Januari 2027, PP 33/2026 Pasal 121(2) menetapkan empat bagian:
  deskripsi dan tujuan, "termasuk kepentingan dari Pengendali Data Pribadi"; "kebutuhan
  dan proporsionalitas"; "risiko terhadap hak Subjek Data Pribadi"; langkah
  pelindungannya. Bentuknya tidak diatur.
- **Jawaban:** cukup, bila keduanya bersama-sama memuat keempat bagian untuk
  pengendali itu **dan pengendali mengadopsi keduanya**. Tautan tanpa adopsi tidak
  menunjukkan pertanggungjawaban (Inferensi).
- **Status:** dijawab.

#### G6. Siapa wajib menunjuk petugas pelindungan data pribadi (PPDP)?

- **Hukum:** UU PDP Pasal 53(1), untuk pengendali **dan** prosesor: (a) pemrosesan
  untuk "kepentingan pelayanan publik"; (b) kegiatan inti dengan pemantauan teratur
  dan sistematis "dengan skala besar"; (c) kegiatan inti berupa pemrosesan skala besar
  atas data spesifik atau data tindak pidana. Mahkamah Konstitusi membaca "dan"
  sebagai "dan/atau" (S3), jadi **satu** syarat cukup. Pasal 53(3): petugas boleh dari
  dalam atau luar.
- **Jawaban:** operator menunjuk satu petugas sekarang. Tiap pengendali menjawab tiga
  pertanyaan ya-atau-tidak di adendumnya. Badan publik yang memberi layanan publik
  wajib punya. "Skala besar" belum didefinisikan.
- **Status:** diputuskan pemilik. **Namanya butuh orang** (G7).

#### P1. Apakah operator pengendali atau prosesor?

- **Hukum:** UU PDP Pasal 1(4): pengendali bertindak "dalam menentukan tujuan dan
  melakukan kendali pemrosesan Data Pribadi"; Pasal 1(5): prosesor bertindak "atas
  nama Pengendali Data Pribadi".
- **Jawaban:** fakta yang menentukan, bukan labelnya. Bawaan untuk data tenant,
  termasuk penggajian: **tenant = pengendali, operator = prosesor** (varian A). Untuk
  akun, log keamanan, dan penagihan platform miliknya sendiri, operator adalah
  pengendali. Satu badan hukum yang menjalankan sistem untuk stafnya sendiri adalah
  pengendali, tanpa prosesor.
- **Status:** dijawab; varian A sebagai bawaan diputuskan pemilik. Varian B hanya bila
  operator menetapkan tujuannya sendiri.

#### P1b. Perjanjian pemrosesan

- **Hukum:** mulai 16 Januari 2027, PP 33/2026 Pasal 14 memuat butir a sampai k, antara
  lain "penyelesaian Sengketa" dan narahubung yang ditunjuk bersama. Sudah berlaku, UU
  PDP Pasal 51(5): prosesor butuh
  "persetujuan tertulis" **sebelum** memakai prosesor lain.
- **Jawaban:** templatnya kini memuat semua butir. "Beri tahu tenant, yang boleh
  keberatan" tidak cukup dan diganti persetujuan tertulis lebih dulu.
- **Status:** dijawab. **Tanda tangannya butuh orang.**

#### P1c. Wajibkah operator memperingatkan instruksi yang melanggar hukum?

- **Jawaban:** kewajiban itu tidak ditemukan. Klausulnya tetap ada di ketentuan sebagai
  janji antara para pihak.
- **Status:** dijawab.

#### R5. Pengendali bersama

- **Hukum:** mulai 16 Januari 2027, PP 33/2026 Pasal 11(2) dan (3): perjanjian yang memuat
  dasar, keterkaitan tujuan, cara pemrosesan, jenis data, pembagian tugas, dan narahubung
  bersama.
- **Jawaban:** wajib untuk varian B. Kewajiban mengumumkan "intisarinya" tidak
  ditemukan; itu berasal dari hukum Eropa.
- **Status:** dijawab.

#### G10. Data mana yang "spesifik"?

- **Hukum:** UU PDP Pasal 4(2): kesehatan, biometrik, genetika, catatan kejahatan, data
  anak, "data keuangan pribadi", dan yang lain menurut peraturan. Penjelasan:
  "termasuk namun tidak terbatas kepada data jumlah simpanan pada bank termasuk
  tabungan, deposito, dan data kartu kredit".
- **Jawaban:** gaji, slip gaji, dan rekening pembayaran dibaca sebagai data keuangan
  pribadi (Inferensi: gaji tidak disebut). Berkas kesehatan dan data anak spesifik
  menurut teksnya sendiri. **Lokasi, NIK, NPWP, dan nomor telepon tidak ada dalam
  daftar**; semuanya tetap ditangani dengan hati-hati.
- **Status:** dijawab.

#### G11. Apakah PP 33/2026 sudah mengikat?

- **Jawaban:** belum, mulai 16 Januari 2027. UU PDP sudah mengikat sekarang, dan
  Pasal 45-nya sudah mewajibkan pemberitahuan penghapusan, tanpa batas waktu.
- **Status:** dijawab.

#### G13. Pendaftaran sebagai penyelenggara sistem elektronik (PSE)

- **Hukum:** PP 71/2019 Pasal 6(1) dan (2): setiap penyelenggara "wajib melakukan
  pendaftaran", "sebelum Sistem Elektronik mulai digunakan oleh Pengguna Sistem
  Elektronik".
- **Jawaban:** operator, dan tiap organisasi yang menjalankan sistem atas namanya
  sendiri, mendaftar sebelum go-live. Ini butir di
  [runbook preflight](production-preflight-runbook.id.md).
- **Status:** **butuh orang** (data badan hukum).

### 5.2 Aturan dan perhitungan penggajian

#### A1. Tanggal mana yang memilih versi aturan?

- **Hukum:** PMK 168/2023 Pasal 19(1)(a): pajak terutang pada "pembayaran atau
  terutangnya penghasilan yang bersangkutan, sesuai dengan peristiwa yang terjadi
  lebih dahulu". Aturan upah mengikuti periode kerja (Inferensi).
- **Jawaban:** dasar **per jenis aturan**: tanggal terutang untuk pajak, periode kerja
  untuk upah dan lembur, bulan iuran untuk BPJS (`selection_basis`).
- **Status:** diputuskan pemilik. Belum dibangun (#958).

#### A2. Aturan yang berakhir tanpa pengganti

- **Jawaban:** versi aturan boleh punya tanggal akhir dan catatan transisi. Celah
  membuat run berhenti, bukan menebak.
- **Status:** diputuskan pemilik. Belum dibangun (#958).

#### A3, A4, dan C1. Koreksi dan aturan yang terlambat

- **Hukum:** UU 8/1997 Pasal 11(1) mempertahankan catatan asli; PP 36/2021 Pasal 54(2):
  upah "harus dibayarkan seluruhnya"; UU 27/2026 Pasal 152.
- **Jawaban:** versi yang sudah terbit tidak pernah disunting. Kesalahan atau aturan
  yang berlaku surut dikoreksi dengan pembalikan dan perhitungan baru. Menerbitkan
  versi bertanggal di dalam periode yang sudah final boleh, tetapi sistem mendaftar
  run yang terdampak dan mencatat keputusan untuk tiap run: dikoreksi, atau tidak
  terdampak.
- **Status:** dijawab. Belum dibangun (#958).

#### A5. Pembulatan

- **Hukum:** PMK 168/2023: penghasilan kena pajak "dibulatkan ke bawah hingga ribuan
  rupiah penuh".
- **Jawaban:** titik pembulatan harus dapat berupa dasar antara, bukan hanya baris atau
  total.
- **Status:** dijawab. Belum dibangun (#958).

#### B2, D1, dan D2. Siapa memeriksa dan menerbitkan aturan

- **Hukum:** PMK 168/2023 Pasal 20(1) meletakkan perhitungan pada "Pemotong Pajak" dan
  tidak menyebut kualifikasi. UU PDP Pasal 51(1): prosesor bekerja "berdasarkan
  perintah Pengendali Data Pribadi".
- **Jawaban:** dua pengguna bernama milik tenant, satu menulis dan satu menerbitkan.
  Kualifikasi tidak disyaratkan. Operator boleh menyiapkan draf, tidak pernah
  menerbitkan. Sitasi sumber cukup; salinannya tidak perlu. Bila orang luar
  mengerjakan pajak dengan bayaran, aturan konsultan pajak (tidak dibaca) mungkin
  berlaku bagi orang itu.
- **Status:** dijawab; "hanya tenant yang menerbitkan" diputuskan pemilik.

#### B4. Slip gaji

- **Hukum:** PP 36/2021 Pasal 53(2): "wajib memberikan bukti pembayaran Upah yang memuat
  rincian Upah yang diterima oleh Pekerja/Buruh pada saat Upah dibayarkan".
- **Jawaban:** slip gaji tersedia **saat upah dibayarkan**, bukan setelah langkah rilis
  belakangan, dengan setiap komponen dan potongan. Menampilkan aturannya opsional.
- **Status:** dijawab. Sudah dibangun (#961), backend saja.

#### C2-slip. Slip gaji yang tidak berubah dan hak perbaikan

- **Hukum:** UU PDP Pasal 30: perbaikannya sendiri harus dilakukan, dan hasilnya
  diberitahukan, dalam 3 x 24 jam. Mulai 16 Januari 2027, PP 33/2026 Pasal 71(4): bila
  data tidak dapat diganti, perbaikan "dapat dilakukan dengan membuat catatan tambahan".
- **Jawaban:** slip gaji tetap. Catatan tambahan itulah perbaikannya dan dilampirkan
  dalam waktu tersebut; run koreksi menyusul.
- **Status:** dijawab. Catatannya sudah dibangun (#961); batas waktunya tidak ditegakkan oleh kode.

#### C3. Menarik kembali kelebihan bayar

- **Hukum:** PP 36/2021 Pasal 63(1)(f) dan (4): "kelebihan pembayaran Upah" boleh
  dipotong "tanpa persetujuan Pekerja/Buruh". Pasal 65: semua potongan Pasal 63
  bersama-sama "paling banyak 50% (lima puluh persen) dari setiap pembayaran Upah".
  Pasal 58(2): sesuai perjanjian kerja, peraturan perusahaan, atau perjanjian kerja
  bersama.
- **Jawaban:** boleh, **dengan batas 50 persen dari tiap pembayaran**; sisanya dibawa ke
  periode berikutnya.
- **Status:** dijawab. Rancangan di ADR-0136 Amandemen A1 tidak punya batas dan
  dikoreksi. Pemilik menerima A1 pada
  27 Desember 2026.

#### C4. Potongan lain dan keterlambatan bayar

- **Hukum:** PP 36/2021 Pasal 63(3): sewa dan utang butuh kesepakatan tertulis. Pasal
  64(1) dan (2): pihak ketiga hanya dengan "surat kuasa", yang dapat dicabut kapan
  saja. Pasal 61(1), keterlambatan, bersifat menambah: (a) hari keempat sampai
  kedelapan, 5 persen per hari; (b) sesudah hari kedelapan, denda (a) **ditambah** 1
  persen per hari, dan bagian ini paling banyak 50 persen dalam satu bulan; (c) sesudah
  sebulan, (a) dan (b) **ditambah** bunga setinggi suku bunga tertinggi bank pemerintah.
  Jadi 50 persen bukan batas atas totalnya. Upahnya sendiri tetap wajib dibayar (Pasal
  61(2)).
- **Jawaban:** tiap jenis potongan membawa dasar hukumnya dan rujukan ke buktinya.
  Perhitungan keterlambatan belum ada di rancangan.
- **Status:** dijawab. Belum dibangun (#957, #960). Bandingkan dengan UU 27/2026
  Pasal 135 sebelum menulis kode.

#### D3 dan D4. Tanggung jawab atas perhitungan yang salah

- **Hukum:** PMK 168/2023 Pasal 20(1)(a), PP 36/2021 Pasal 53, dan UU 24/2011 Pasal 19
  meletakkan perhitungan dan pembayaran pada pemberi kerja.
- **Jawaban:** pemberi kerja, apa pun alatnya. Produk dan ketentuannya menulis:
  "Platform tidak menyertakan tarif apa pun. Pemberi kerja memeriksa dan menerbitkan
  setiap aturan dan tetap bertanggung jawab kepada pegawai, kantor pajak, dan BPJS."
  Ini tidak mengaku menghapus semua tanggung jawab.
- **Status:** dijawab; teksnya diputuskan pemilik. Belum dibangun (#958).

#### P2. Dasar hukum penggajian

- **Hukum:** UU PDP Pasal 20(2)(b) perjanjian dan (c) "pemenuhan kewajiban hukum".
- **Jawaban:** tanpa persetujuan. **Kewajiban hukum** untuk upah, slip gaji, pajak, dan
  BPJS; **perjanjian** untuk rekening pembayaran dan tunjangan.
- **Mulai 16 Januari 2027:** PP 33/2026 Pasal 43(1) mendaftar sembilan hal yang harus
  dimuat perjanjian agar menjadi dasar; tanpa itu dasarnya gugur (Pasal 43(2)).
  Sebagian besar perjanjian kerja yang ada tidak akan memuatnya (Inferensi), jadi
  perlu lampiran.
- **Status:** dijawab.

#### P3. Rekening pembayaran

- **Jawaban:** diperlakukan sebagai data spesifik. Tingkat keamanan mengikuti "sifat dan
  risiko" (UU PDP Pasal 35(b)); teksnya tidak menetapkan standar teknis. Rancangan di
  ADR-0137, yang belum dibangun, ditujukan untuk memenuhi Pasal 35.
- **Status:** dijawab.

#### P11. Pemberitahuan kepada pegawai

- **Hukum:** mulai 16 Januari 2027, PP 33/2026 Pasal 62(1): legalitas, tujuan, jenis dan
  relevansi, masa retensi, rincian yang dikumpulkan, jangka waktu pemrosesan, dan hak.
  Pasal 62(2): untuk **semua** dasar. Pasal 62(4): sebelum pemrosesan.
- **Jawaban:** pemberitahuan khusus wajib, berbahasa Indonesia, selalu mudah dijangkau,
  diberikan sebelum penggajian dimulai. Tanda terima tidak wajib.
- **Status:** dijawab. Teks per pemberi kerja **butuh orang** (#1449).

#### P10. Di mana data penggajian boleh berada

- **Hukum:** pertentangan C5. Untuk badan publik PP 71/2019 Pasal 20(2): penyimpanan
  "di wilayah Indonesia". UU PDP Pasal 56 dan, mulai 16 Januari 2027, PP 33/2026
  Pasal 173(2): persetujuan
  hanya untuk transfer yang "tidak berulang".
- **Jawaban:** penggajian, cadangannya, dan akses dukungan tetap di Indonesia. Pilihan
  lain butuh perjanjian transfer tertulis yang mengikat dan penilaian per negara.
  Badan publik wajib menempatkannya di Indonesia.
- **Status:** diputuskan pemilik. **Lokasi sebenarnya butuh orang.**

### 5.3 Kegagalan pelindungan data pribadi

#### G8 dan P9. Siapa memberi tahu siapa, dan kapan

- **Hukum:** UU PDP Pasal 46(1): pengendali memberi tahu secara tertulis "paling lambat
  3 x 24 (tiga kali dua puluh empat) jam" kepada subjek data dan lembaga. Pasal 46(2):
  data yang terungkap, kapan dan bagaimana, dan upaya penanganannya. Mulai 16 Januari
  2027, PP 33/2026 Pasal 114(2): dihitung sejak diketahui "secara pasti, patut, dan
  wajar"; Pasal 118: prosesor melapor "pada kesempatan pertama".
- **Jawaban:** 72 jam kalender. **Tidak ada ambang risiko di kedua teks, jadi setiap
  kegagalan yang terkonfirmasi wajib diberitahukan**, termasuk hilangnya keutuhan atau
  ketersediaan. Operator memberi tahu tenant seketika, paling lambat 24 jam setelah
  **T0**, indikasi pertama yang kredibel
  ([runbook](payroll-breach-notification-runbook.id.md), bagian 5). Apakah pengetahuan
  operator sudah memulai jam tenant tidak tertulis; bacaan yang hati-hati: ya.
- **Juga:** pemberitahuan kepada masyarakat bila pelayanan publik terganggu atau
  kepentingan masyarakat terdampak serius (PP 33/2026 Pasal 115, mulai 16 Januari 2027).
  Kegagalan sistem serius akibat perbuatan pihak lain dilaporkan "dalam kesempatan
  pertama" kepada penegak hukum dan kementerian (PP 71/2019 Pasal 24(3)).
- **Status:** dijawab.

#### P9b. Pemberitahuan awal dengan tambahan belakangan

- **Jawaban:** hukum tidak mengizinkan dan tidak melarangnya. Pemberitahuan pertama
  dikirim dalam 72 jam, memuat ketiga isi wajib sejauh yang diketahui, ditandai "awal",
  dan dilengkapi kemudian.
- **Status:** diputuskan pemilik.

#### G9. Alamat otoritas

- **Jawaban:** teksnya menyebut "Lembaga" dan tidak memberi alamat untuk masa sebelum
  lembaga itu ada. Keberadaannya belum terkonfirmasi. Operator menanyakannya ke
  kementerian (Komdigi) sebelum go-live dan sekali lagi setelah 16 Januari 2027.
  Pemberitahuan kepada orang yang terdampak tidak menunggu ini.
- **Status:** **butuh orang.**

#### R1. Konsekuensi

- **Hukum:** UU PDP Pasal 35 (keamanan), 36 (kerahasiaan), 39 (akses tidak sah), 57
  (peringatan, penghentian, penghapusan, denda paling tinggi "2 (dua) persen dari
  pendapatan tahunan"), 65 dan 67 (pidana), 70 (korporasi).
- **Status:** dijawab.

#### R2. Regulator sektor dan hukum asing

- **Jawaban:** tidak ditemukan tenggat kegagalan data tersendiri dalam teks pajak,
  ketenagakerjaan, dan BPJS yang dibaca. Apakah pengendali punya regulator sektor atau
  staf di luar negeri adalah fakta.
- **Status:** **butuh orang.**

### 5.4 Hak subjek data

#### P14. Batas waktu

- **Hukum:** empat hak punya batas 3 x 24 jam sejak permintaan, dan itu batas untuk
  **tindakannya**, bukan hanya jawabannya: memperbaiki dan memberitahukan hasilnya (UU PDP
  Pasal 30), memberi akses (Pasal 32), berhenti setelah persetujuan ditarik (Pasal 40),
  menunda atau membatasi (Pasal 41, dengan pengecualian).
- **Menolak membatasi:** hanya boleh untuk tiga pengecualian (UU PDP Pasal 41(2), daftar yang
  sama di PP 33/2026 Pasal 99(2)): ada aturan yang tidak memungkinkannya, membahayakan
  keselamatan pihak lain, atau ada perjanjian tertulis dengan orangnya yang tidak
  memungkinkannya. Mulai 16 Januari 2027 penolakan disertai alasan dan konsekuensinya, dan
  punya 3 x 24 jam sendiri, dihitung sejak permintaannya **diterima dan terverifikasi**
  (Pasal 100).
- **Arti pembatasan:** pembatasan mencakup pemrosesan "baik sebagian maupun seluruhnya" (UU
  PDP Pasal 41(1)), dan pengendali memberi tahu orangnya bahwa itu sudah dilakukan (Pasal
  41(3)). Mulai 16 Januari 2027:
  - seseorang memintanya bila ia mempermasalahkan kebenaran datanya, bila pemrosesannya
    melawan hukum dan ia tidak meminta penghapusan, atau bila ia punya kepentingan hukum
    dalam sebuah tuntutan (PP 33/2026 Pasal 98);
  - pengendali "hanya dapat melakukan penyimpanan" sampai pembatasannya berakhir atau
    diakhiri orangnya (Pasal 101);
  - data yang dibatasi harus teridentifikasi jelas di sistem yang menyimpannya (Pasal
    102(2));
  - orangnya diberi tahu paling lambat 3 x 24 jam setelah pembatasan dilakukan (Pasal
    103(2)).
- **Tidak ada di hukum:** untuk penghapusan, keberatan, dan portabilitas tidak ditemukan
  batas seperti itu dalam teks yang dibaca.
- **Jawaban:** 72 jam kalender untuk bertindak atas keempat hak itu. Proyek memakai batas
  yang sama untuk jawaban atas setiap permintaan lain dan untuk setiap penolakan beserta
  alasannya: **aturan proyek**, bukan hukum.
- **Tidak dijawab teksnya:** apakah purge di akhir masa simpan boleh berjalan selama
  pembatasan berlaku. "Hanya penyimpanan" menentangnya; kewajiban menghapus data
  yang tidak lagi diperlukan (UU PDP Pasal 43(1)(a)) mendukungnya. Pemilik memutuskan pada
  27 Desember 2026 bahwa purge seperti itu berhenti untuk orang yang dibatasi, bertahap
  (#2403). Sudah dibangun untuk putusan lokasi, penghapusan otomatis akun dan profil, serta purge baris Telegram, push, WhatsApp, dan surel (surel dicocokkan lewat alamat saat
  purge berjalan), untuk kunjungan dan komentar lama yang menyebut akun, serta untuk draf
  formulir, undangan yang diterima, dan permintaan pendaftaran yang disetujui milik akun,
  serta undangan yang tidak diterima dan permintaan tanpa akun yang dicocokkan lewat alamat,
  untuk pelanggan buletin, catatan pemberitahuan penghapusan,
  permintaan intake komisi yang sudah selesai, serta prospek dan tugas tindak lanjut yang
  tertaut ke profil, serta catatan permintaan subjek data milik akun. Purge lainnya tidak
  bertanya: barisnya tidak terikat ke orang tanpa aturan identitas baru (ADR-0203 bagian 7
  butir 9), atau merupakan catatan kewenangan dan siapa bertindak, bukan data tentang
  orangnya (hibah akses delegasi, instance dan riwayat workflow, butir 10). Pemilik
  menyatakan keduanya di luar cakupan pada 30 Desember 2026. Legal hold menyimpannya, untuk
  seluruh tabel; tabel tanpa deskriptor lifecycle memerlukan hold seluruh tenant.
- **Status:** dijawab; butir di atas adalah keputusan pemilik. Permintaan bisa dicatat dan
  diputuskan; putusan lokasi, penghapusan otomatis akun dan profil, purge baris Telegram, push, WhatsApp, dan surel, purge kunjungan dan komentar lama yang menyebut akun, serta purge draf formulir, undangan yang diterima, dan permintaan pendaftaran yang disetujui milik akun, serta undangan yang tidak diterima dan permintaan tanpa akun yang dicocokkan lewat alamat, serta purge pelanggan buletin, catatan pemberitahuan penghapusan, permintaan komisi yang sudah selesai, dan prospek serta tugas tindak lanjut yang tertaut ke profil, serta catatan permintaan subjek data, berhenti sendiri. Selain itu semuanya masih harus
  dihentikan manual, dan API menyebutkannya:
  [ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md)
  (diterima, #2403). Penolakan yang sah juga harus menyebut konsekuensinya: tulis di
  alasannya.

#### ADR142-a. Komisi milik sendiri dalam ekspor

- **Hukum:** UU PDP Pasal 7.
- **Jawaban:** orang itu berhak mendapatkannya. Ekspor boleh menunjuk saluran yang benar,
  bila saluran itu memberikan datanya dalam 72 jam (akses, UU PDP Pasal 32).
- **Status:** dijawab.

#### ADR142-b. Alasan sebuah koreksi

- **Jawaban:** itu data tentang orangnya dan termasuk dalam jawaban, setelah diperiksa
  bahwa tidak membuka data orang lain.
- **Status:** dijawab dan dibangun (#2407). Pemegang `hr_workforce.corrections.read`
  dan `hr_workforce.corrections.release` menyatakannya per koreksi lewat API; sebelum itu ekspor menahan alasannya dan
  menghitungnya. Belum ada layar untuk pernyataan itu.

#### P15. Catatan pemrosesan dan pemusnahan

- **Hukum:** UU PDP Pasal 31: "perekaman terhadap seluruh kegiatan pemrosesan Data
  Pribadi". Mulai 16 Januari 2027, PP 33/2026 Pasal 74(2) mendaftar isinya; Pasal 86(2)(f)
  meminta "berita acara" untuk tiap pemusnahan. Untuk dokumen perusahaan, UU 8/1997
  sudah meminta dua hal. Catatan pembukuan Pasal 11(1) dimusnahkan "berdasarkan keputusan
  pimpinan perusahaan" (Pasal 19(1)). Lalu dibuat berita acaranya: tempat dan tanggal,
  pelaksanaannya, tanda tangan dan nama, dengan daftar dokumennya sebagai lampiran
  (Pasal 21).
- **Jawaban:** [templat register](templates/processing-register-template.id.md) memuat
  daftar lengkapnya. Satu berita acara per putaran pemusnahan: jumlah dan aturan yang
  dipakai, tanpa data pribadi. Untuk catatan gaji, pajak, dan pembukuan
  pimpinan memutuskan lebih dulu, jadi pemusnahannya tidak pernah berjalan sendiri;
  seseorang menandatangani berita acaranya, dan daftar terlampir menyebut kelas catatan
  dan masanya (Inferensi).
- **Status:** dijawab. Berita acaranya diputuskan, belum dibangun (#1447).

### 5.5 File drive

#### OQ-3. Arsip pemerintah

- **Hukum:** UU 43/2009 Pasal 48(1): lembaga negara "wajib memiliki JRA" (jadwal
  retensi arsip). Pasal 51(1): pemusnahan hanya bila arsip tidak punya nilai guna dan
  "telah habis retensinya dan berketerangan dimusnahkan berdasarkan JRA". Pasal 86:
  penjara paling lama sepuluh tahun bagi yang sengaja memusnahkan di luar prosedur.
- **Jawaban:** masanya berasal dari JRA instansi, bukan dari angka di produk.
  Pemusnahan otomatis tempat sampah atau versi lama dapat melanggar hukum bila berkas
  itu arsip (Inferensi). Untuk tenant publik pemusnahan itu **mati** sampai kelasnya
  punya kode JRA; pemusnahan butuh penyetuju bernama dan berita acara.
- **Status:** dijawab. **JRA dan penyetujunya butuh instansinya.**

#### OQ-7, OQ-17, OQ-44, dan OQ-45. Pilihan pemilik

- **OQ-7, berbagi antarinstansi:** tidak di irisan pertama.
- **OQ-17, versi:** mengikuti kelas arsipnya; draf kedaluwarsa pada umur yang ditetapkan
  tenant.
- **OQ-44, alasan penahanan hukum:** terlihat oleh pemilik penahanan, arsiparis, dan
  auditor. Orang lain hanya melihat bahwa penahanan ada.
- **OQ-45, sesi validasi:** persetujuan tertulis, tanpa rekaman, catatan tanpa nama,
  catatan mentah dihapus dalam 30 hari setelah laporan.
- **Status:** diputuskan pemilik.

#### OQ-32 sampai OQ-36. Peran, data kesehatan, permintaan, petugas, audit

- **OQ-32:** instansi adalah pengendali, atas dasar UU PDP Pasal 20(2)(e) dan (c). Siapa
  pun yang menjalankan aplikasi untuknya adalah prosesor.
- **OQ-33:** data kesehatan spesifik. Permenkes 24/2022 Pasal 39(1): rekam medis
  elektronik "paling singkat 25 (dua puluh lima) tahun sejak tanggal kunjungan terakhir
  Pasien". File drive **bukan** sistem rekam medis.
- **OQ-34:** instansi menerima permintaan, juga untuk data di dalam dokumen, dan
  melaksanakannya atau menjawabnya dalam 72 jam (P14). Penghapusan mengalah pada JRA dan penahanan.
- **OQ-35:** DPIA wajib, dan petugas wajib bila drive melayani layanan publik.
- **OQ-36:** audit siapa membuka berkas apa memang diwajibkan (PP 71/2019 Pasal 22(1)).
  Staf diberi tahu; audit tidak dipakai untuk penilaian tanpa penilaian dampak baru.
- **Status:** dijawab.

### 5.6 Penagihan dan pembayaran

#### OQ-L2a. Dasar, kuitansi, nomor pajak

- **Hukum:** UU PDP Pasal 20(2)(b) dan (c).
- **Jawaban:** tanpa persetujuan untuk faktur, kuitansi, atau pengingat bayar. Pemasaran
  memakai persetujuan, sebagai aturan proyek sendiri. Nomor pajak hanya diminta bila
  dokumen pajak membutuhkannya.
- **Status:** dijawab.

#### OQ-L2b, OQ-L3, dan BP-1. Fakta tentang penyedia

- Peran dan lokasi penyedia pembayaran, kelas PCI DSS, dan bahwa uang **tidak pernah
  melewati operator**. Menyelenggarakan pembayaran butuh izin (PP 80/2019
  Pasal 60(4)); aturan Bank Indonesia tidak dibaca.
- **Status:** **butuh orang** (pemilik, bersama penyedia).

### 5.7 Lead, formulir, dan penghapusan otomatis

#### CRM-1. Lead yang diimpor

- **Hukum:** UU PDP Pasal 20(1): "wajib memiliki dasar pemrosesan Data Pribadi". Mulai 16
  Januari 2027, PP 33/2026 Pasal 64: data yang tidak diperoleh dari orangnya butuh
  pemberitahuan "paling lambat 30 (tiga puluh) Hari", yaitu hari kerja.
- **Jawaban:** pengimpor menyebut persetujuan (tanggal, sumber, bukti) atau permintaan
  orangnya, per berkas. Berkas tanpa itu ditolak, begitu juga `not_stated`.
  Pemberitahuannya menjadi tugas.
- **Status:** diputuskan pemilik. Belum dibangun (#1675). **Dasar sebuah daftar nyata
  butuh tenantnya.**

#### CRM-3. Pemberitahuan sebelum lead dihapus

- **Hukum:** UU PDP Pasal 45. Mulai 16 Januari 2027, PP 33/2026 Pasal 87(3): "sebelum dan
  setelah"; Pasal 87(5): "paling lambat 3 x 24 (tiga kali dua puluh empat) jam sebelum
  atau setelah dilakukan penghapusan".
- **Artinya:** pemberitahuan **sebelum** dikirim paling lambat 72 jam sebelum penghapusan;
  lebih awal boleh. Pemberitahuan **sesudah** dikirim paling lambat 72 jam setelahnya.
- **Isi minimum** (Pasal 87(2)): (a) Subjek Data Pribadi, (b) informasi penghapusan,
  (c) jenis datanya, (d) alasannya, (e) tanggal efektifnya, (f) informasi kontak
  pengendali.
- **Jawaban:** base menjawab lead mana yang akan dihapus dalam **7 hari** (#2378), dan mana
  yang sudah dihapus: `listErasedLeadIds` untuk lead yang dianonimkan,
  `listIdentityErasedLeadIds` untuk bekas pelanggan yang nama dan titik kontaknya sudah
  dihapus. Modul yang mengirim wajib mengirim **kedua** pemberitahuan. Teks lead yang
  sudah dikonversi tidak masuk pemberitahuan.
- **Yang tersisa:** teks itu dapat memuat data pribadi (Inferensi), jadi melewatkannya
  adalah risiko kecil. Selain itu, bekas pelanggan yang hubungannya dilaporkan aktif, atau
  yang konversinya dibatalkan, di antara penghapusan dan pertanyaan job berikutnya tidak
  lagi disebut, jadi tidak ada yang mengirimi orang itu pemberitahuan sesudah. Cara
  menutupnya belum diputuskan.
- **Status:** diputuskan pemilik. Kedua jawaban sudah dibangun (#2378): sebelum
  penghapusan `sql/1080`, sesudahnya `sql/1081`. Belum ada modul yang mengirim
  pemberitahuannya.

#### CRM-4. Kewajiban yang sama untuk penghapusan otomatis lain

- **Jawaban:** orang yang dapat dihubungi (akun, buletin, HR) mendapat pemberitahuan
  sebelum dan sesudah. Untuk data yang tidak menunjuk siapa pun yang dapat dihubungi,
  pemberitahuan privasi tetap menyebut masa pastinya. Paruh kedua adalah inferensi:
  teksnya tidak memberi pengecualian untuk mereka.
- **Diputuskan pemilik, 27 Desember 2026:** dua penghapusan disebut, masing-masing dengan
  masa pastinya, hanya di pemberitahuan privasi, dan tidak ada pemberitahuan yang dikirim
  untuk keduanya: verdict lokasi kehadiran (bawaan 90 hari, deployment boleh menetapkan 30
  sampai 180) dan alamat buletin yang tidak pernah dikonfirmasi (bawaan 30 hari, 7 sampai
  365). Pemberitahuan menyebut masa yang berlaku. Verdict kedaluwarsa setiap hari, jadi
  karyawan akan terus-menerus mendapat pemberitahuan; alamat yang tidak dikonfirmasi bisa
  milik orang yang tidak pernah memintanya.
- **Risiko yang diketahui:** teksnya tidak memberi pengecualian untuk keduanya.
- **Diputuskan pemilik, 27 Desember 2026, jawaban kedua:** orang yang sama sekali tidak dapat
  dikirimi email dihapus tepat waktu. Semua penghapusan otomatis lain (kiriman formulir,
  komentar, percakapan, undangan, dan sejenisnya) hanya disebut di pemberitahuan privasi.
  Daftarnya ada di
  [`data-lifecycle.id.md`](data-lifecycle.id.md#penghapusan-otomatis-dan-siapa-yang-diberi-tahu).
- **Status:** sudah dibangun: email sebelum dan sesudah, untuk profil tanpa akun (`sql/1190`,
  `sql/1191`) dan untuk akun (`sql/1192`, `sql/1193`), #2405.

#### FORM-1. Formulir kontak tanpa kotak persetujuan

- **Hukum:** mulai 16 Januari 2027, PP 33/2026 Pasal 42(1)(b): permintaan menjadi dasar
  hanya bila kedua pihak "akan mengikatkan diri dalam suatu perjanjian".
- **Jawaban:** pertanyaan pembelian memenuhinya, pertanyaan biasa tidak. Mode `notice`
  meminta situs menyebut dasarnya: permintaan sebelum perjanjian, kepentingan yang sah
  dengan rujukan ke analisisnya, atau tugas publik.
- **Status:** diputuskan pemilik. Belum dibangun (#2379).

#### FORM-2. Teks dan DPIA sebuah situs

- **Status:** **butuh orang**: pengendali tiap situs mengadopsinya (#1477). Ahli hukum
  tidak diwajibkan.

### 5.8 Lokasi kehadiran dan metrik tenaga kerja

#### ADR138. Lokasi

- **Hukum:** UU PDP Pasal 34(2)(d): "evaluasi, penskoran, atau pemantauan yang
  sistematis". Mulai 16 Januari 2027, PP 33/2026 Pasal 53: kepentingan yang sah butuh (a)
  analisis keperluan, tujuan, dan keseimbangan, dan (b) penilaian bahwa pemrosesannya
  "tidak berdampak hukum atau merugikan Subjek Data Pribadi", dengan langkah
  penanggulangan bila ada dampak. Pasal 54: didokumentasikan.
- **Jawaban:** lokasi bukan data spesifik, tetapi DPIA tetap wajib. Dasarnya
  **kepentingan yang sah dengan uji keseimbangan yang dicatat**; menolak tidak
  merugikan. Uji milik tenant mencakup kedua bagian Pasal 53. **Verdict saja tidak pernah
  menolak upah** ([`hr-payroll.id.md`](hr-payroll.id.md) bagian 4.3): orang yang
  memutuskan. 90 hari dibolehkan; verdict yang dijadikan sandaran seseorang dalam
  keputusan upah adalah bukti dan ditahan.
- **Penghapusan atas permintaan:** UU PDP Pasal 43(1)(c): "terdapat permintaan dari
  Subjek Data Pribadi". Kewajiban menyimpan verdict tidak ditemukan, jadi permintaan
  yang dikabulkan menghapusnya seketika, kecuali sedang ditahan (Inferensi). Menyetujui
  permintaannya mengerjakan ini di transaksi yang sama (#2402). Penahanan mencakup
  tabelnya, bukan satu orang.
- **Status:** dijawab; dasarnya diputuskan pemilik. Sudah dibangun.

#### WF-1. Metrik untuk menilai orang

- **Jawaban:** DPIA oleh pemberi kerja wajib (UU PDP Pasal 34(2)(a) dan (d)).
- **Status:** dijawab.

### 5.9 Saluran pesan dan media sosial

Ini kontrak penyedia. Undang-undang tidak menjawabnya.

- **LI-1, kiriman terjadwal di LinkedIn:** seseorang menyetujui tiap kiriman; sistem
  hanya mengirimnya pada waktu yang dipilih. Diputuskan pemilik.
- **LI-2, membagikan template:** tiap deployment mendaftarkan aplikasi LinkedIn-nya
  sendiri; tidak ada yang disertakan; konektor mati secara bawaan. Diputuskan pemilik.
- **LI-3:** data LinkedIn bukan catatan pembukuan, jadi masa pendek di kontraknya dapat
  diikuti (Inferensi).
- **SS-1, teks StarSender:** dua baris ditambahkan: data pribadi yang lewat ke gateway, dan pernyataan
  ada dasar hukum, penerima sudah diberi tahu, dan gateway itu disetujui sebagai prosesor. Sudah dibangun: pemilik menyetujui teks dengan baris-baris itu pada 27 Desember 2026 (#1142,
  ADR-0158).
- **OM-2 dan LI-4:** menerima ketentuan tiap penyedia, jawaban Google tentang pemakaian
  oleh beberapa tenant, dan pengajuan LinkedIn **butuh orang**. Sampai saat itu bacaan
  ketat berlaku: hapus dalam 24 jam, cache paling lama 30 hari, tanpa balasan ulasan
  otomatis.

## 6. Yang butuh orang

| Butir                                                                 | Siapa                                              |
| --------------------------------------------------------------------- | -------------------------------------------------- |
| Mengadopsi DPIA, adendum, dan runbook kegagalan data                  | Wakil tiap pengendali                              |
| Nama dan kontak petugas pelindungan data pribadi                      | Pemilik untuk operator; tiap pengendali            |
| Menandatangani perjanjian pemrosesan; tanggung jawab, sengketa, hukum | Operator dan tenant                                |
| Pendaftaran sebagai penyelenggara sistem elektronik                   | Operator, dan tiap organisasi atas namanya sendiri |
| Saluran pemberitahuan kegagalan data kepada otoritas                  | Operator, sebelum go-live dan setelah 16 Januari   |
| Lokasi hosting, cadangan, dan staf dukungan; jumlah orang             | Operator dan tenant                                |
| Latihan meja dan uji pemulihan                                        | Orang dari operator dan tenant                     |
| Jadwal retensi arsip (JRA) dan penyetuju pemusnahan                   | Instansi                                           |
| Kontrak penyedia: pembayaran, LinkedIn, Google, StarSender            | Pemilik                                            |
| Dasar hukum daftar lead yang nyata; teks tiap situs                   | Tenant                                             |

## 7. Tidak dibaca, dan belum terkonfirmasi

- **Tidak dibaca:** UU ITE, UU 8/1999 (perlindungan konsumen), Permenkominfo 10/2021,
  PER-11/PJ/2025 (tenggat bukti potong), PMK 81/2024, PP 28/2012, aturan konsultan
  pajak, UU 17/2023 (kesehatan), aturan pembayaran Bank Indonesia, aturan sektor, dan
  hukum asing. Tidak ada klaim tentang semua itu.
- **Belum terkonfirmasi:** PP 33/2026 dari situs resmi; apakah otoritasnya sudah ada;
  teks konsolidasi resmi UU KUP; definisi "skala besar"; apakah Permenkominfo 5/2020
  atau PP 80/2019 punya pengganti dari 2026.
- **Dibaca ulang bila:** PP 33/2026 berlaku (16 Januari 2027), otoritas menerbitkan
  Peraturan Lembaga, peraturan pelaksana UU 27/2026 terbit, atau sumber di bagian 2
  diubah.

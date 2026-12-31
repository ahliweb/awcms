🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](dpia-hr-payroll-phase-3.md)

<!-- i18n-source-hash: sha256:566dfc94c3f9b1b9f3b79197c1872abc58ccc09966dca4576c25369e483f040e -->

# DPIA (DRAF) — payroll HR fase 3 (`hr_payroll`)

> **STATUS: DRAF. Dokumen ini menunggu satu hal: pengendali yang membacanya,
> mengadopsinya, dan melengkapi bagian 7.** Dokumen ini disiapkan agent AI
> (keputusan pemilik K13). Kewajibannya tetap pada pengendali dan tidak dapat
> didelegasikan ke agent, jadi dokumen ini belum berlaku sebelum itu. Belum ada
> ahli hukum yang meninjaunya; tinjauan ahli hukum opsional.
>
> **Ini pembacaan proyek atas hukum, bukan nasihat hukum.** Pasal dan kutipannya ada
> di [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md); keputusan
> 27 Desember 2026 ada di
> [ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md).
>
> **Membangun boleh, memproses belum.** Issue #957 sampai #961 dapat dibangun dengan
> modul mati dan tanpa data nyata. Data gaji nyata tidak boleh diproses sebelum
> pengendali mengadopsi DPIA ini dan adendumnya. Issue #976 tetap terbuka sampai saat
> itu.

| Bidang           | Isi                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dokumen          | DPIA tingkat platform, **dokumen A**, atas rancangan fase 3 (Issue #976)                                                                            |
| Versi            | **2.1**, 28 Desember 2026 (2.0 dari 27 Desember 2026, 1.0 adalah draf 22 November 2026). Yang berubah: permintaan pembatasan pemrosesan (2.4, R-16) |
| Metode           | UU PDP Pasal 34; mulai 16 Januari 2027 juga PP 33/2026 Pasal 121. Struktur mengikuti ISO/IEC 29134                                                  |
| Dokumen B        | [Adendum per deployment](dpia-addendum-hr-payroll-template.id.md). Keduanya bersama-sama membentuk penilaian; pengendali mengadopsi **keduanya**    |
| Cakupan          | Kompensasi, rekening pembayaran, slip gaji, data pemotongan dan iuran, jalur baca, retensi                                                          |
| Yang ada di kode | **`hr_payroll` belum punya tabel, route, atau migrasi.** Kontrol ditandai _di kode_ hanya bila sudah ada di `main`                                  |

**Empat bagian yang diminta hukum** (PP 33/2026 Pasal 121(2)). Setiap aturan PP 33/2026
di dokumen ini mengikat mulai 16 Januari 2027; rancangannya sudah mengikutinya.

| Bagian                                                   | Di mana        |
| -------------------------------------------------------- | -------------- |
| (a) Deskripsi, tujuan, dan kepentingan pengendali        | Bagian 1       |
| (b) Kebutuhan dan proporsionalitas                       | Bagian 2       |
| (c) Risiko terhadap hak subjek data                      | Bagian 3       |
| (d) Langkah yang melindungi mereka, dan apa yang tersisa | Bagian 4 dan 5 |

**Aturan baca.** "Di kode" berarti berkas, uji, atau gerbang di repositori ini yang
dapat dijalankan pembaca. "Didesain" dan "diputuskan, belum dibangun" berarti
perlindungannya belum ada.

## 1. Deskripsi pemrosesan

### 1.1 Tujuan, kepentingan, dan dasar hukum

| Butir                  | Pernyataan                                                                                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tujuan                 | Membayar pekerja dengan benar dan tepat waktu; menghitung dan mencatat pajak dan iuran; memberi tiap orang slip gaji; menyimpan catatan yang dapat diperiksa dan dikoreksi |
| Kepentingan pengendali | Memenuhi kewajibannya sebagai pemberi kerja dan wajib pajak, membayar jumlah yang benar, dan membela diri terhadap tuntutan dan pemeriksaan                                |
| Dasar: kewajiban hukum | Upah, slip gaji, pemotongan pajak, iuran BPJS (UU PDP Pasal 20(2)(c))                                                                                                      |
| Dasar: perjanjian      | Rekening pembayaran dan tunjangan yang disepakati (Pasal 20(2)(b)). Mulai 16 Januari 2027 perjanjiannya harus memuat butir PP 33/2026 Pasal 43(1); adendum memeriksanya    |
| Persetujuan            | **Tidak dipakai.** Pegawai tidak bebas menolak, dan hukum tidak membutuhkannya di sini                                                                                     |
| Bukan tujuan           | Penskoran, pemrofilan, pemasaran, pelatihan AI, penjualan atau berbagi dengan pihak ketiga. Tidak ada konteks AI yang menerima data gaji                                   |

### 1.2 Subjek dan kategori data

Subjek: pegawai dan pekerja sebuah tenant (pengguna yang tertaut ke employment,
ADR-0094 keputusan 1). Sumber: staf HR tenant, data fase 1 (`hr_workforce`) dan fase 2
(`hr_commission`). "Spesifik" dijelaskan di 1.3.

| Kategori                           | Contoh                                   | Tempatnya                                                    | Kelas                                                                         |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Rujukan identitas                  | `profile_id` opak                        | `awcms_hr_employments`                                       | Umum. **Tidak ada nama, NIK, NPWP, kontak, atau alamat di tabel HR mana pun** |
| Kepegawaian dan kehadiran          | nomor pegawai, syarat kerja, menit       | tabel `hr_workforce` (di kode)                               | Umum                                                                          |
| Kompensasi                         | dasar upah, jumlah, tanggal berlaku      | `awcms_hr_compensation` (didesain)                           | **Spesifik** (data keuangan pribadi)                                          |
| Rekening pembayaran                | rujukan bank atau dompet                 | `awcms_hr_payout_accounts` (di kode, `sql/1391`)             | **Spesifik**; ciphertext, hash berkunci, dan mask                             |
| Baris run, slip gaji               | penghasilan, potongan, pemotongan, iuran | `awcms_hr_payroll_run_lines`, `awcms_hr_payslips` (didesain) | **Spesifik**                                                                  |
| Pengenal pajak                     | NIK, NPWP                                | hanya `profile_identity`, diambil di server                  | Umum menurut daftar undang-undang; ditangani dengan kehati-hatian yang sama   |
| Akrual komisi                      | jumlah, versi aturan, sumber             | `awcms_hr_commission_accruals` (di kode)                     | **Spesifik**; penanda `payroll-boundary` (`sql/311`)                          |
| Baris audit                        | aktor, permission, id, hitungan          | log audit, `awcms_sensitive_read_windows` (`sql/224`)        | Umum. Hanya id dan hitungan                                                   |
| Kesehatan, biometrik, foto, lokasi | tidak ada                                | tidak di fase 3                                              | Di luar cakupan. Lokasi kehadiran punya DPIA sendiri per tenant (ADR-0138)    |

### 1.3 Data pribadi spesifik

UU PDP Pasal 4(2) mencantumkan "data keuangan pribadi" di antara data spesifik.
Penjelasannya menyebut simpanan bank dan kartu kredit sebagai contoh, bukan sebagai
daftar lengkap. Gaji tidak disebut. Proyek ini membaca gaji, slip gaji, dan rekening
pembayaran sebagai data keuangan pribadi (**inferensi**; bacaan yang hati-hati).
Lokasi, NIK, dan NPWP tidak ada dalam daftar.

### 1.4 Apakah penilaian ini wajib?

| Indikator (UU PDP Pasal 34(2))             | Fase 3            | Catatan                                                            |
| ------------------------------------------ | ----------------- | ------------------------------------------------------------------ |
| (a) Keputusan otomatis dengan akibat berat | Tidak             | Perhitungannya mengikuti aturan tetap dan disetujui seseorang      |
| (b) Data pribadi spesifik                  | **Ya**            | Lihat 1.3                                                          |
| (c) Skala besar                            | Tergantung tenant | Adendum bagian 3; "skala besar" belum didefinisikan                |
| (d) Evaluasi atau pemantauan sistematis    | Sebagian          | Menit kehadiran masuk ke gaji; tanpa skor (`workforce-metrics.md`) |
| (e) Pencocokan atau penggabungan data      | **Ya**            | HR, komisi, dan penggajian terhubung lewat employment              |
| (f) Teknologi baru                         | Tidak             | Komponen standar                                                   |
| (g) Membatasi hak subjek data              | Sebagian          | Penghapusan dibatasi kewajiban simpan (2.4)                        |

**DPIA wajib.** Satu indikator saja sudah cukup.

### 1.5 Peran

Bawaan: **tenant adalah pengendali, operator adalah prosesor** (varian A, diputuskan
27 Desember 2026). Untuk akun, log keamanan, dan penagihan platform miliknya sendiri,
operator adalah pengendali. Varian B, pengendali bersama, hanya berlaku bila operator
menetapkan tujuannya sendiri. Satu badan hukum yang menjalankan sistem untuk stafnya
sendiri adalah pengendali tanpa prosesor. Adendum mencatat hasilnya per deployment
(keputusan pemilik O5, Issue #1449).

| Pertanyaan                          | Varian A                                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------------- |
| Siapa menjawab permintaan seseorang | Tenant, dalam 72 jam (2.4); operator membantu                                                      |
| Siapa memberitahukan kegagalan data | Tenant; operator memberi tahu tenant seketika, paling lambat 24 jam setelah T0 (runbook, bagian 5) |
| Siapa menandatangani                | Keduanya menandatangani ketentuan pemrosesan; tenant menandatangani adendum                        |
| Siapa menyetujui subprosesor        | Tenant, tertulis dan sebelum dipakai (UU PDP Pasal 51(5))                                          |

Pihak lain: penyedia hosting dan cadangan adalah subprosesor (adendum bagian 5 dan 6).
Belum ada dan belum diputuskan penyedia pembayaran, berkas bank, atau pengiriman nomor
rekening ke luar (ADR-0137 bagian 7).

### 1.6 Aliran data (diagram teks)

```
Pegawai / staf HR  --TLS-->  Astro + API (role awcms_app, konteks tenant diset)
                                   |  authorizeInTransaction (RBAC+ABAC default-deny, step-up bila terdaftar)
                                   v
                       PostgreSQL (FORCE RLS per tenant; tabel payroll hanya di-grant ke awcms_app)
                         |            |                     |
                         |            |                     +--> backup (terenkripsi, ADR-0123; kunci rekening di luar DB dan backup)
                         |            +--> audit log: id, hitungan, nama permission (tanpa jumlah)
                         +--> outbox domain-event: id/jenis/hitungan (tanpa jumlah, tanpa nama)
                                   |
                                   +--> NOTIFIKASI slip gaji lewat email/push: tanpa jumlah (hr-payroll.md 11)
Jalur turunan DILARANG: proyeksi reporting, pencarian situs, komentar, edge cache,
ekspor laporan, konteks AI/Hermes, sync ke node offline, role worker (awcms_worker).
```

Nomor rekening hanya didekripsi di memori oleh reveal yang diaudit (ADR-0137
bagian 4); tidak ada berkas bank atau panggilan provider.

## 2. Kebutuhan dan proporsionalitas

### 2.1 Apakah tiap bagian dibutuhkan, dan adakah cara yang lebih ringan?

| Pemrosesan                           | Mengapa dibutuhkan                               | Cara lebih ringan yang dipertimbangkan                                              | Hasil                                                |
| ------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Dasar upah dan jumlah per orang      | Tanpanya upah tidak dapat dihitung               | Hanya total: tidak mungkin, slip gaji harus memuat rincian                          | Dipertahankan, di balik izinnya sendiri              |
| Menit kehadiran dan lembur           | Lembur dan potongan bergantung pada jam          | Upah tetap tanpa jam: mungkin bagi sebagian tenant, lalu menit tidak dibaca         | Dibaca sebagai potret untuk periodenya               |
| NIK dan NPWP                         | Laporan pajak dan BPJS menyebut orangnya         | Salinan di penggajian: ditolak                                                      | Diambil dari profil hanya saat run membutuhkannya    |
| Rekening pembayaran                  | Upah dibayarkan ke sana                          | Tunai atau daftar di luar sistem: tenant boleh memilihnya                           | Terenkripsi; tampil ber-mask; tiap pembukaan diaudit |
| Baris dan slip gaji selama 10 tahun  | Hukum pajak dan perusahaan mewajibkan catatannya | Lebih pendek: tidak boleh. Lebih panjang: diputuskan untuk orang yang masih bekerja | Lihat 2.3                                            |
| Audit pembacaan                      | Menunjukkan siapa yang melihat gaji              | Tanpa audit: ditolak, hukum mewajibkan jejak audit                                  | Hanya id dan hitungan                                |
| Nama, alasan kesehatan, foto, lokasi | Tidak dibutuhkan untuk gaji                      | Tidak diambil                                                                       | **Tidak dikumpulkan**                                |

Akibatnya bagi seseorang kuat, karena gaji menunjukkan keadaan keuangannya. Empat
aturan menjaganya tetap proporsional: hanya data yang dibutuhkan slip gaji atau formulir
pajak, sedikit pembaca, tanpa salinan kedua (laporan, pencarian, ekspor, AI), dan ada
tanggal akhirnya.

### 2.2 Minimisasi dan akurasi

- Tidak ada bidang identitas di tabel HR mana pun (ADR-0132 bagian 2; fase 1 di kode).
- Ketidakhadiran dicatat kasar dan tanpa alasan kesehatan. Tanpa foto, biometrik, atau
  bukti perangkat.
- Event, baris audit, dan pemberitahuan slip gaji membawa id, jenis, dan hitungan, tidak
  pernah jumlah uang.
- Batas penggajian mencegah salinan kedua: tidak ada proyeksi, indeks pencarian,
  komentar, entri cache, atau ekspor tabel penggajian (`payroll-data-boundary.ts`, di
  kode).
- Versi kompensasi bertanggal dan hanya-tambah. Aturan yang terbit dan run yang final
  tidak berubah; kesalahan dikoreksi dengan pembalikan (didesain). Aturan yang salah
  tetap menjadi risiko (R-15).

### 2.3 Retensi

| Catatan                                                             | Masa simpan                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Kompensasi, run, baris, slip gaji, data pajak dan komisi            | **10 tahun setelah akhir tahun buku saat hubungan kerja berakhir**                                |
| Baris kehadiran mentah, dipakai untuk gaji atau tidak               | 10 tahun setelah akhir tahun buku baris itu. Jumlah yang dipakai sebuah run tetap ada di barisnya |
| Rekening pembayaran setelah dipensiunkan                            | Belum diputuskan; pengendali menetapkannya di adendum, bagian 4                                   |
| Bidang identitas yang dibutuhkan baris (nama, NIK atau NPWP, nomor) | Sampai masa gaji berakhir; sisa profil langsung dihapus                                           |
| Versi aturan                                                        | Selama run terlama yang memakainya                                                                |
| Baris audit pembukaan atau ekspor gaji                              | 5 tahun                                                                                           |
| Cadangan                                                            | Kedaluwarsa sendiri; penghapusan diputar ulang setelah pemulihan                                  |

Lalu barisnya dimusnahkan dengan **berita acara**. Penahanan hukum menghentikan
pemusnahan. Alasannya: batas minimum menurut undang-undang adalah 10 tahun sejak akhir
tahun buku (KUP Pasal 28(11), UU 8/1997 Pasal 11(1)). Selebihnya keputusan pemilik, karena
tuntutan upah tidak punya batas waktu (UU 27/2026 Pasal 152) sedangkan data pribadi butuh
akhir. Tuntutan lembur yang lebih tua dari baris kehadirannya bertumpu pada jumlah di
baris run.

**Diputuskan, belum dibangun (#1447).** Descriptor fase 1 membawa lantai
4.018 hari; masa yang dihitung dari akhir hubungan kerja belum dibangun. Baris komisi tidak punya
descriptor. Rute pemusnahan belum ada. Baris gaji pertama baru jatuh tempo sekitar
sepuluh tahun setelah run pertama, jadi rutenya tidak menahan run itu, tetapi kebijakan
tertulisnya menahan (PP 33/2026 Pasal 75).

### 2.4 Hak subjek data

| Hak                     | Cara fase 3 memenuhinya                                                                                                                                                      | Keadaan                                                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Akses dan salinan       | Ekspor `subject-data` per tenant. Akses **diberikan** dalam 72 jam (UU PDP Pasal 32). Tabel penggajian punya gerbang sendiri; laporan tersimpan hanya memuat id              | Kerangka di kode (`tests/subject-export-payroll.test.ts`); descriptor fase 3 didesain                                                                                                |
| Perbaikan               | Versi bertanggal baru atau pembalikan. Slip gaji tetap dan mendapat **catatan tambahan** (PP 33/2026 Pasal 71(4)). Perbaikannya **dilakukan** dalam 72 jam (UU PDP Pasal 30) | Didesain; catatannya diputuskan, belum dibangun (#961)                                                                                                                               |
| Penghapusan             | Ditolak untuk baris yang wajib disimpan, dengan alasannya (UU PDP Pasal 16(2)(g)). Sisa profil dihapus                                                                       | Hari ini **seluruh** profil dianonimkan; mempertahankan bidang yang dibutuhkan belum dibangun                                                                                        |
| Pembatasan              | **Dilakukan** dalam 72 jam (UU PDP Pasal 41), atau ditolak dengan alasannya dalam 72 jam sejak permintaan terverifikasi, hanya untuk pengecualian PP 33/2026 Pasal 99(2)     | Ada di kode per orang: permintaan, keputusan, jam, dan pencabutan (#2403). Komisi bertanya (#2462). **Penggajian (#960) belum bertanya**, jadi dihentikan manual, seperti di adendum |
| Keberatan, portabilitas | Pengendali menjawab dalam 72 jam: aturan proyek, batas seperti itu tidak ditemukan di hukum                                                                                  | Proses manual                                                                                                                                                                        |
| Pemberitahuan           | Sebelum run pertama, berbahasa Indonesia, selalu mudah dijangkau, dengan isi PP 33/2026 Pasal 62(1)                                                                          | Templat di adendum; halamannya belum dibangun (#1449)                                                                                                                                |
| Keputusan oleh manusia  | Seseorang menyetujui tiap run                                                                                                                                                | Didesain (ADR-0136)                                                                                                                                                                  |

## 3. Risiko terhadap subjek data

### 3.1 Skala

Kemungkinan L dan dampak I masing-masing dari 1 (jarang, ringan) sampai 5 (hampir pasti,
kerugian berat: penipuan, diskriminasi, kehilangan nafkah, terbukanya keadaan keuangan).
**Skor = L x I.** 1 sampai 5 rendah, 6 sampai 11 sedang, 12 sampai 19 tinggi, 20 sampai
25 kritis. Skornya **usulan penulis**; pengendali atau petugas pelindungan datanya boleh
mengubah tiap skor. "Inheren" berarti rancangan tanpa kontrol apa pun. "Residual"
berarti kontrol di kode **ditambah** kontrol yang didesain, dibangun seperti tertulis.

### 3.2 Register risiko

| Id   | Risiko bagi orangnya                                                                                        | Inheren    | Residual   | Penanganan dan keadaan nyata pada 28 Desember 2026                                                                                                                                                                             |
| ---- | ----------------------------------------------------------------------------------------------------------- | ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R-01 | Pemegang izin baca yang luas melihat gaji yang tidak ia butuhkan (PS-06, PS-18)                             | 4 x 5 = 20 | 2 x 5 = 10 | Kurangi. Audit baca di kode; pemisahan izin baca (PS-06) belum didesain (#957, #961)                                                                                                                                           |
| R-02 | Tenant lain melihat data gaji                                                                               | 2 x 5 = 10 | 1 x 5 = 5  | Kurangi. RLS di kode untuk fase 1 dan 2; tabel fase 3 harus menyusul                                                                                                                                                           |
| R-03 | Kecurangan: menyetujui gaji sendiri, membayar sendirian, atau menukar rekening (PS-01, PS-02, PS-03, PS-12) | 3 x 5 = 15 | 2 x 5 = 10 | Kurangi. Pemisahan tugas sudah ada di kode untuk versi gaji dan langkah-langkah run (#957, #960); hanya pembalikan yang dihitung, dari baris run yang dibalik. Run yang rekeningnya berubah setelah persetujuan ditolak (#960) |
| R-04 | Jejak audit tidak lengkap, atau gaji dipanen halaman demi halaman                                           | 3 x 4 = 12 | 2 x 4 = 8  | Kurangi. Kerangka di kode; route fase 3 harus memakainya                                                                                                                                                                       |
| R-05 | Job latar menjangkau data gaji                                                                              | 3 x 5 = 15 | 1 x 5 = 5  | Kurangi. Di kode: hanya role request yang boleh diberi hak                                                                                                                                                                     |
| R-06 | Gaji tersalin ke laporan, indeks pencarian, komentar, cache, atau CSV                                       | 3 x 5 = 15 | 2 x 5 = 10 | Kurangi. Di kode, dengan batas di 5.2                                                                                                                                                                                          |
| R-07 | Data gaji disimpan terlalu lama, atau dimusnahkan terlalu cepat                                             | 4 x 3 = 12 | 4 x 3 = 12 | **Terbuka.** Masanya diputuskan; descriptor, pemusnahan, dan berita acara belum dibangun (#1447)                                                                                                                               |
| R-08 | Respons tersimpan di `awcms_idempotency_keys` memuat penghasilan                                            | 3 x 4 = 12 | 3 x 4 = 12 | **Terbuka** untuk penggajian (#1450). Komisi sudah ber-mask di kode (PR #1439, digabung 24 November 2026)                                                                                                                      |
| R-09 | Jumlah uang atau nomor rekening muncul di log, galat, baris audit, atau event                               | 3 x 4 = 12 | 3 x 4 = 12 | **Terbuka** (#1450): uji canary untuk fase 3                                                                                                                                                                                   |
| R-10 | Mutasi mengembalikan penghasilan kepada orang yang hanya butuh tanda terima                                 | 3 x 4 = 12 | 3 x 4 = 12 | **Terbuka** untuk penggajian (#1450). Komisi mengembalikan tanda terima di kode                                                                                                                                                |
| R-11 | Staf operator atau hosting melihat data gaji tanpa ketentuan yang disepakati                                | 3 x 5 = 15 | 3 x 5 = 15 | **Terbuka** per deployment (#1449). Gerbang go-live dan templat ketentuan sudah ada; tanda tangannya belum                                                                                                                     |
| R-12 | Kegagalan data tidak terdeteksi, atau orangnya tidak diberi tahu dalam 72 jam                               | 3 x 5 = 15 | 3 x 5 = 15 | **Terbuka** (#1635). Runbook berupa draf (#1448); belum diadopsi dan belum dilatihkan; saluran ke otoritas belum diketahui                                                                                                     |
| R-13 | Data dikirim ke luar negeri tanpa dasar hukum                                                               | 3 x 4 = 12 | 3 x 4 = 12 | **Terbuka** per deployment (#1449). Aturan: hosting, cadangan, dan dukungan di Indonesia                                                                                                                                       |
| R-14 | Cadangan berisi rekening hilang atau dicuri; kunci hilang; orang yang dihapus muncul lagi setelah pemulihan | 3 x 5 = 15 | 2 x 5 = 10 | Kurangi. Drill generik di kode; bagian penggajian #1633, drill produksi #1635; putar ulang penghapusan belum dibangun                                                                                                          |
| R-15 | Perhitungan salah merugikan seseorang (aturan, pembulatan, mata uang; PS-07 sampai PS-09)                   | 3 x 4 = 12 | 2 x 4 = 8  | Kurangi. Dua orang per aturan, pembalikan, batas 50 persen untuk pemulihan: didesain (#957, #958, #960)                                                                                                                        |
| R-16 | Permintaan dijawab terlambat atau salah (penghapusan lawan retensi, slip gaji tetap)                        | 3 x 3 = 9  | 2 x 3 = 6  | Kurangi. Aturan di 2.4. Permintaan pembatasan punya jam dan riwayat di kode. Komisi bertanya (#2462). Belum dibangun: penggajian yang bertanya (#960), catatan, dan bidang identitas yang disimpan                             |
| R-17 | Perubahan basis data lolos dari batas penggajian                                                            | 2 x 5 = 10 | 2 x 5 = 10 | **Terima dengan tinjauan** (5.2)                                                                                                                                                                                               |

Skor residual yang bertumpu pada kontrol _didesain_ bersifat bersyarat: sampai kontrolnya
dibangun, skor inheren yang berlaku. R-07 sampai R-13 **belum turun sama sekali**.
Pengendali menerima atau menanganinya sebelum go-live.

## 4. Kontrol

### 4.1 Kontrol di kode hari ini (diverifikasi di `main`, 27 Desember 2026; baris permintaan pembatasan pemrosesan ditambahkan 28 Desember 2026 bersama #2403)

| Kontrol                                                                                                                                                                                                                                                                                                                                                                                              | Bukti                                                                                                                                                                                                                                                                                                                         | Risiko                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Permukaan turunan terlarang untuk tabel dan event payroll                                                                                                                                                                                                                                                                                                                                            | `src/modules/_shared/payroll-data-boundary.ts` (satu daftar; ditegakkan registry reporting, site-search, comments, edge-cache dan ekspor laporan); `tests/payroll-data-boundary.test.ts`                                                                                                                                      | R-06, R-01                  |
| Hanya role request yang boleh menyentuh tabel keluarga payroll                                                                                                                                                                                                                                                                                                                                       | `PAYROLL_ALLOWED_GRANTEES = ["awcms_app"]` di `payroll-data-boundary.ts`; dicek `bun run payroll:sql-boundary:check` (migrasi) dan `bun run payroll:catalog-boundary:check` (katalog); penanda batas `sql/311`                                                                                                                | R-05, R-17                  |
| Tabel payroll dipaksa masuk batas menurut nama dan penanda                                                                                                                                                                                                                                                                                                                                           | `scripts/lib/payroll-catalog-boundary.ts`; `tests/payroll-catalog-boundary.test.ts`, `tests/payroll-catalog-boundary-1077.test.ts`, `tests/payroll-name-exceptions-1276.test.ts`                                                                                                                                              | R-17                        |
| Audit baca sensitif, fail-closed, sadar-laju, hanya id dan hitungan                                                                                                                                                                                                                                                                                                                                  | `src/modules/logging/application/sensitive-read-audit.ts`, penghitung jendela `sql/224`, `tests/integration/sensitive-read-audit.integration.test.ts`; fixture route fail-closed `tests/fixtures/sensitive-read-fail-closed.ts` (`expectAuditFailureYieldsNoData`)                                                            | R-01, R-04                  |
| Gerbang bahwa guard pada permission sensitif memanggil audit                                                                                                                                                                                                                                                                                                                                         | `bun run sensitive-reads:check` (`src/modules/_shared/sensitive-reads.ts`, default-deny atas setiap aksi non-tulis modul sensitif, dengan alasan `NOT_SENSITIVE_READS`)                                                                                                                                                       | R-01, R-04                  |
| Ekspor subjek tidak pernah menyimpan penghasilan di cache replay                                                                                                                                                                                                                                                                                                                                     | `tests/subject-export-payroll.test.ts` (Issue #1018)                                                                                                                                                                                                                                                                          | R-08, R-16                  |
| Mutasi komisi mengembalikan tanda terima tanpa penghasilan, dan cache replay menyimpan tanda terima itu                                                                                                                                                                                                                                                                                              | `src/modules/hr-commission/application/hr-commission-accrual-receipt.ts` (PR #1439). **Hanya komisi**                                                                                                                                                                                                                         | R-08, R-10                  |
| Gerbang go-live: penggajian tidak dapat diaktifkan tanpa adendum yang disetujui                                                                                                                                                                                                                                                                                                                      | `src/modules/_shared/payroll-dpia-addendum-gate.ts`, `tests/payroll-dpia-addendum-gate.test.ts`. Gerbang ini juga mewajibkan catatan adopsi versi DPIA ini yang berlaku                                                                                                                                                       | R-11, R-13                  |
| Pemeriksaan harian katalog basis data terhadap batas penggajian                                                                                                                                                                                                                                                                                                                                      | `bun run payroll:catalog-boundary:job` (`sql/420`). Berjalan hanya bila operator mengaktifkan role-nya; bila tidak, ia melaporkan SKIPPED                                                                                                                                                                                     | R-05, R-17                  |
| Idempotency key dipurge terjadwal                                                                                                                                                                                                                                                                                                                                                                    | descriptor `domain_event_runtime.idempotency_keys` di `src/modules/domain-event-runtime/module.ts` (default 30 hari, batas bawah 7, atas 90), grant di `sql/276`                                                                                                                                                              | R-08 (membatasi)            |
| Netralisasi formula CSV untuk setiap penulis CSV                                                                                                                                                                                                                                                                                                                                                     | `src/lib/security/csv-formula.ts`, pemindaian struktural `tests/csv-formula-neutralisation.test.ts`                                                                                                                                                                                                                           | R-06                        |
| Primitif enkripsi field untuk rekening pembayaran                                                                                                                                                                                                                                                                                                                                                    | `src/lib/security/field-encryption.ts` (AES-256-GCM, key ring, AAD berawalan panjang atas purpose, tenant, dan id baris; ring hash berkunci terpisah; catatan implementasi ADR-0137). Dipakai `awcms_hr_payout_accounts`                                                                                                      | R-14 (sebagian)             |
| Rekening: ciphertext, hash berkunci, dan mask, menambah dan menyetujui butuh dua orang, memensiunkan satu; penyetuju mengetik ulang nomornya (dibatasi, diaudit tanpa nomor) dan mengakui rekening yang dimiliki karyawan lain; reveal diaudit dengan step-up dan batas                                                                                                                              | `sql/1391`, `src/modules/hr-payroll/application/hr-payroll-payout-store.ts`, `tests/integration/hr-payroll-foundation-api.integration.test.ts` (#959). **Dimatikan bersama payroll; belum ada run atau slip yang memakai rekening, dan #960 menolak finalize dan pay bila rekening berubah setelah persetujuan (`sql/1470`)** | R-01, R-03, R-14 (sebagian) |
| Isolasi tenant: FORCE RLS, FK komposit, pemisahan role                                                                                                                                                                                                                                                                                                                                               | policy RLS di `sql/` dan `bun run security:readiness` (readiness mem-pin policy dan role menurut ekspresi kanonik); `tests/security-readiness-rls.test.ts`. Berlaku untuk tabel fase 1 dan 2 di kode                                                                                                                          | R-02                        |
| Cakupan subject-data dan lifecycle per tabel, digerbangi                                                                                                                                                                                                                                                                                                                                             | descriptor `subjectData` dan `dataLifecycle` (misalnya `src/modules/hr-commission/module.ts`), gerbang cakupan `bun run data-lifecycle:table-coverage:check` (ADR-0094; PS-17 mewajibkan satu per tabel fase 3 di migrasinya)                                                                                                 | R-16, R-07                  |
| Permintaan membatasi pemrosesan data satu orang: jam 72 jam, riwayat yang tidak bisa dihapus peran aplikasi mana pun, daftar apa yang tidak berhenti sendiri                                                                                                                                                                                                                                         | `sql/1233`, `src/modules/data-lifecycle/application/processing-restriction-service.ts`, `tests/integration/processing-restrictions.integration.test.ts` (#2403). Komisi bertanya (#2462). **Penggajian (#960) belum bertanya**                                                                                                | R-16 (sebagian)             |
| Bukti geolokasi mati default, hanya-verdict, DPIA per tenant sendiri                                                                                                                                                                                                                                                                                                                                 | ADR-0138, `sql/306` (tidak diduplikasi di sini)                                                                                                                                                                                                                                                                               | cakupan                     |
| Step-up bila faktor MFA terdaftar                                                                                                                                                                                                                                                                                                                                                                    | `requireStepUp` (`mfa-session-assurance.ts`), diterapkan pada aksi sensitif oleh ADR-0141 bagian 4. Tidak tanpa syarat: pemegang tanpa faktor terdaftar tidak dihentikan (PS-13)                                                                                                                                              | R-03, R-04                  |
| Langkah-langkah run payroll: hitung, setujui, dan bayar oleh orang berbeda, dapat dikonfigurasi per tenant; penerima gaji tidak mengambil langkah apa pun selain membatalkan run yang bukan pembalikan, dan baik penerima gaji maupun pembayar asli tidak membatalkan pembalikan (PS-01); persetujuan berlaku untuk satu perhitungan (PS-03); run final dan periode terkunci tidak dapat dibuka lagi | `sql/1151`, `sql/1153`, `sql/1154`, `src/modules/hr-payroll/application/hr-payroll-run-lifecycle-store.ts`, `tests/integration/hr-payroll-foundation-api.integration.test.ts` (#957, #960). **Dimatikan bersama payroll; hanya pembalikan yang punya route perhitungan (`sql/1460`)**                                         | R-03, R-15                  |

### 4.2 Kontrol didesain, belum dibangun (belum dihitung sebagai perlindungan)

| Kontrol                                                                                                                                                          | Diputuskan di                                                                                                                              | Dibutuhkan untuk | Risiko           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- | ---------------- |
| Pembalikan run yang sudah dibayar dan pemulihan tanpa pembayaran ganda (PS-02)                                                                                   | ADR-0136 Amandemen A1 (**Diusulkan**; batas 50 persen per pembayaran, L-C3 terjawab)                                                       | #957             | R-03, R-15       |
| Permission baca terpisah: total tanpa baris per pegawai (PS-06). **Baru temuan: 11.1 masih mencantumkan satu `runs.read`; pemisahannya belum ditulis ke desain** | `hr-payroll.md` 17.2 (PS-06)                                                                                                               | #957, #961       | R-01             |
| Versi aturan imutabel, maker/checker, sitasi wajib (PS-07 sampai PS-09)                                                                                          | `hr-payroll.md` 7.3                                                                                                                        | #958             | R-15             |
| Tautan pemilik slip gaji dijaga (self-link ditolak, re-link diaudit; PS-14)                                                                                      | `hr-payroll.md` 7.5, 9                                                                                                                     | #957, #961       | R-01             |
| Batas run besar, paginasi (PS-16)                                                                                                                                | `hr-payroll.md` 14                                                                                                                         | #960             | ketersediaan     |
| Drill cadangan dan pemulihan termasuk pemulihan tanpa key ring                                                                                                   | #1633 (bagian penggajian), #1635 (produksi); ADR-0137 bagian 6; ADR-0123                                                                   | #957, #959       | R-14             |
| Descriptor retensi, pemusnahan setelah masanya, berita acara                                                                                                     | ADR-0201 bagian 3; 2.3                                                                                                                     | #1447            | R-07             |
| Bidang identitas disimpan karena kewajiban simpan, sisanya dihapus                                                                                               | ADR-0201 bagian 3                                                                                                                          | #1447            | R-07, R-16       |
| Putar ulang penghapusan setelah pemulihan                                                                                                                        | ADR-0201 bagian 3                                                                                                                          | #2404            | R-14             |
| Tanda terima ber-mask, cache replay bersih, dan uji canary untuk penggajian                                                                                      | #1450                                                                                                                                      | #957 sampai #961 | R-08, R-09, R-10 |
| Run penggajian menanyakan apakah seseorang dibatasi, dan penyetuju memutuskan per run                                                                            | [ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md) bagian 5 (diterima) | #960             | R-16             |

## 5. Yang tersisa

### 5.1 Penanganan yang terbuka dan siapa yang bertindak

| Risiko                             | Yang belum ada                                                                            | Siapa                   | Issue                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------- | ----------------------- |
| R-07 retensi                       | Descriptor, rute pemusnahan, berita acara, kebijakan tertulis                             | Pengembang; pengendali  | #1447                   |
| R-08, R-09, R-10 kebocoran         | Tanda terima ber-mask, cache replay bersih, uji canary, sebelum route apa pun digabung    | Pengembang              | #1450                   |
| R-11 akses operator, R-13 transfer | Ketentuan yang ditandatangani, adendum yang lengkap, lokasi sebenarnya                    | Pengendali dan operator | #1449, #1635            |
| R-12 kegagalan data                | Adopsi runbook, latihan meja, saluran ke otoritas                                         | Pengendali dan operator | #1635                   |
| R-14 cadangan                      | Drill penggajian, drill produksi, putar ulang penghapusan                                 | Pengembang; operator    | #1633, #1635, baru      |
| R-01, R-03 akses dan kecurangan    | Pemisahan izin baca, pemisahan tugas, penerimaan ADR-0136 A1                              | Pengembang; pemelihara  | #957, #959 s.d. #961    |
| R-15 perhitungan                   | Dasar per jenis aturan, titik pembulatan, daftar run terdampak, dua pengguna milik tenant | Pengembang; pengendali  | #958                    |
| R-16 permintaan                    | Catatan tambahan, penggajian yang menanyakan pembatasan, bidang identitas yang disimpan   | Pengembang              | #961, #960, #1447, baru |
| R-17 batas penggajian              | Tidak ada yang direncanakan; tiap migrasi penggajian ditinjau                             | Pemelihara              | lihat 5.2               |

Pengendali **boleh** berkonsultasi ke otoritas bila pemrosesannya menimbulkan kerugian
materiil atau imateriil pada seseorang, atau bila langkah teknis operasional tidak
tersedia (PP 33/2026 Pasal 122(1)). Ini pilihan, bukan kewajiban.

### 5.2 Batas dari batas penggajian, sebagai risiko privasi

Pemeriksaan batas (teks migrasi dan katalog basis data) menangkap kebocoran yang tidak
disengaja dan yang kasatmata. **Tinjauan tiap perubahan `sql/` yang menyentuh penggajian
adalah kontrol utamanya.** Sejak ADR-0175 pemeriksaannya memakai allow-list dan sidik
jari yang disematkan; Issue #1095 dan #1436 sudah ditutup. Batas berikut tersisa dan
**diterima dengan tinjauan**:

1. Migrasi yang sudah ditinjau masih dapat membangun ulang tabel penggajian dalam bentuk
   yang tidak dimodelkan. Pemeriksaan katalog menemukan sisanya; ia tidak mencegahnya.
2. Fungsi di luar keluarga yang menjalankan teks yang dirakit di tempat lain hanya ditahan
   lewat pemiliknya: ia harus disematkan, atau dimiliki role tanpa hak penggajian.
3. Salinan yang kurang lebih dari dua tipe kolom ledger, atau salinan log transisi yang
   diganti nama tanpa foreign key-nya, hanya ditemukan lewat heuristik.
4. RLS yang dimatikan pada tabel penggajian ditemukan gerbang lain, bukan pemeriksaan ini.
5. Slot replikasi logis dan objek extension tidak dibaca, kecuali fungsi definer.
6. Superuser dan pemilik basis data dipercaya menurut definisi.
7. Panggilan audit baca di cabang yang tidak pernah berjalan tidak dikenali sebagai hilang.

Butir 5 dan 6 tidak dapat ditutup sebuah pemeriksaan. Keduanya termasuk akses operator di
R-11.

## 6. Konsultasi

| Siapa                                   | Tujuan                                                                       | Keadaan                                        |
| --------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------- |
| Petugas pelindungan data, bila ditunjuk | Memastikan skala, skor, dan 1.4. Sarannya wajib dicatat                      | **Belum dimintai pendapat.** Namanya belum ada |
| Pegawai atau wakilnya                   | Bila pengendali menilai perlu                                                | Keputusan pengendali                           |
| Keamanan                                | Pemeriksaan independen register terhadap kode                                | Disarankan sebelum adopsi                      |
| Ahli hukum (opsional)                   | Hanya bila pengendali menghendaki; tidak ada hukum yang dibaca mewajibkannya | Belum dimintai pendapat                        |

## 7. Keputusan dan adopsi (sengaja dikosongkan)

**Belum dilengkapi, belum diadopsi.** Hanya wakil pengendali yang mengisinya. Hukum meminta
penilaian yang didokumentasikan pengendali, bukan tanda tangan; proyek ini memintanya
sebagai bukti adopsi. Salinan yang diadopsi menyebut nama orang, jadi simpan di tempat yang
dipilih pengendali dan catat rujukannya di adendum. Repositori ini publik.

**Sebelum Anda menandatangani.** Ketahui apa yang dicakup tanda tangannya:

- Yang diadopsi adalah sebuah **rancangan**. Belum ada tabel atau route fase 3 yang
  dibangun. Saat sebuah versi dipasang, nilai lagi terhadap versi itu; perubahan risiko
  mewajibkan peninjauan ulang (PP 33/2026 Pasal 121(5)).
- Belum ada ahli hukum yang membaca dokumen ini. PP 33/2026 dibaca dari pindaian tidak
  resmi.
- Masa simpan di 2.3 belum mengikat siapa pun sebelum ada di **kebijakan retensi tertulis
  milik Anda sendiri**.
- Dasar perjanjian untuk rekening pembayaran butuh perjanjian kerja atau lampiran yang
  memuat sembilan butir PP 33/2026 Pasal 43(1), mulai 16 Januari 2027.
- Hari ini penghapusan menganonimkan **seluruh** profil. Itu dapat menghilangkan identitas
  yang masih dibutuhkan catatan pajak Anda (#1447).
- Gerbang go-live memeriksa adendum dan catatan adopsi versi ini. Gerbang tidak dapat
  memeriksa siapa yang menandatangani, atau apakah penilaiannya memadai.
- Skor di bagian 3 adalah **usulan**. Skor R-07 sampai R-13 belum turun: kontrol yang
  akan menurunkannya belum dibangun atau belum ditandatangani.
- Laporan dan pembayaran ke kantor pajak, BPJS, dan bank berada **di luar** DPIA ini. Anda
  menilainya sendiri.

Tinjauan ulang: bila kategori data, prosesor, negara, atau profil aturan berubah, setelah
kegagalan data, saat PP 33/2026 berlaku (16 Januari 2027), dan paling sedikit setahun
sekali.

| Bidang                                                         | Isi |
| -------------------------------------------------------------- | --- |
| Pengendali (organisasi)                                        |     |
| Nama wakilnya                                                  |     |
| Jabatan                                                        |     |
| Versi dokumen ini yang diadopsi                                |     |
| Tanggal                                                        |     |
| Keputusan (diadopsi / diadopsi dengan syarat / tidak diadopsi) |     |
| Syarat atau perubahan yang diminta (masing-masing jadi issue)  |     |
| Risiko residual yang diterima (sebutkan id-nya)                |     |
| Petugas pelindungan data atau narahubung, dan sarannya         |     |
| Tanda tangan                                                   |     |
| Ahli hukum yang meninjau (opsional)                            |     |

**Dijawab pada 27 Desember 2026** (pengendali tetap memeriksa kecocokannya):

- [x] Peran operator: varian A secara bawaan (1.5).
- [x] Dasar hukum per tujuan (1.1); data keuangan adalah data spesifik (1.3).
- [x] Masa retensi per catatan (2.3).
- [x] Penghapusan, cadangan, dan perbaikan (2.3, 2.4).
- [x] Kegagalan data: 72 jam, oleh pengendali (1.5, R-12).
- [x] DPIA platform ditambah adendum cukup bila pengendali mengadopsi keduanya.

**Masih harus dikerjakan pengendali:**

- [ ] Baca bagian 3.2 dan terima atau tangani tiap risiko terbuka di 5.1.
- [ ] Pastikan tujuan di 1.1 memang tujuannya, dan tambahkan kepentingannya sendiri bila berbeda.
- [ ] Lengkapi [adendum](dpia-addendum-hr-payroll-template.id.md): jumlah orang, lokasi, petugas, pemberitahuan.
- [ ] Tanda tangani [ketentuan pemrosesan](payroll-processing-terms-template.id.md) dengan operator.
- [ ] Adopsi [runbook kegagalan data](payroll-breach-notification-runbook.id.md) dan ikut latihannya.
- [ ] Isi tabel di atas.

## 8. Sumber

[`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md) (hukum, pasal, apa yang
tidak dibaca); [`hr-payroll.id.md`](hr-payroll.id.md) (2.3, 7, 10, 11, 13.2, 13.3, 17);
ADR-0094, ADR-0123, ADR-0132, ADR-0136, ADR-0137, ADR-0138, ADR-0141, ADR-0175, ADR-0201;
Issue #976, #1095, #1436, dan #1447 sampai #1450; PR #1439.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](01-prd.md)

<!-- i18n-source-hash: sha256:26d38123bdf0d62e43c330c72b5fdaf41296da2b7598f6ba7c4f1482a36b8422 -->

# 01. PRD — file drive (`file_drive`), irisan pertama

Langkah alur 1-2. Indeks, keputusan pemilik, dan pertanyaan terbuka:
[README](README.id.md). Fondasi: [ADR-0017](../../adr/0017-document-infrastructure-module-admission.id.md)
(Accepted, belum diimplementasikan). **Hanya desain; tidak ada yang di sini
sudah ada sebagai kode.**

## 1. Masalah

Instansi pemerintah bertukar dokumen lewat aplikasi pesan, lampiran e-mail, dan
drive cloud konsumen. Berkas berakhir di luar kendali instansi, tanpa riwayat
versi, tanpa pemilik yang jelas, tanpa jejak audit, dan tanpa cara terkendali
untuk berbagi dengan instansi lain. AWCMS punya `media_library`, tetapi ia
hanya menyimpan gambar konten publik (empat tipe raster, 2 MiB). Ia tidak punya
folder, berbagi, versi, unggah besar atau resumable, maupun pemindaian.

Modul `file_drive` dimaksudkan memberi setiap tenant tempat self-hosted ala
Google Drive untuk menyimpan, menata, memberi versi, dan membagikan berkas,
dengan isolasi tenant, otorisasi, dan audit yang sama seperti bagian AWCMS lain.

**Status bukti (alur v2 memintanya).** Tidak ada wawancara, observasi, atau
tiket dukungan yang mendasari PRD ini. Setiap kebutuhan pengguna di bawah adalah
**asumsi** (`A-n`) yang diambil dari arahan pemilik 2026-12-17 dan riset internal
2026-12-17. Masing-masing harus divalidasi dengan pengguna instansi yang
mewakili pada langkah 4 sebelum dinaikkan menjadi kebutuhan. Tidak ada
wawancara, kutipan, angka, atau nama instansi yang dikarang di sini.

## 2. Pengguna dan tugas

| Pengguna                                       | Tugas                                                                                                                                             | Bukti |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| **Staf instansi (pengunggah)**                 | Menaruh berkas di folder, menemukannya lagi, menggantinya dengan versi baru, memulihkan yang terhapus.                                            | A-1   |
| **Ketua tim (pembagi)**                        | Membagikan folder atau berkas ke rekan atau grup sebagai viewer atau editor, dan menariknya.                                                      | A-2   |
| **Admin instansi**                             | Membuat space, menetapkan anggota, mengatur kuota, melihat pemakaian dan audit instansi.                                                          | A-3   |
| **Petugas arsip**                              | Mengklasifikasikan berkas, menerapkan retensi dan legal hold, menemukan yang wajib disimpan.                                                      | A-4   |
| **Penerima eksternal tautan publik**           | Membuka atau mengunduh satu berkas tanpa akun, sampai tautan kedaluwarsa atau dicabut.                                                            | A-5   |
| **Operator platform**                          | Menjalankan modul, backend storage, dan pemindai; menjaga kapasitas dan cadangan tetap sehat.                                                     | A-6   |
| **Auditor**                                    | Merekonstruksi siapa membuka, membagikan, mengubah, atau menghapus berkas dan mengapa akses diizinkan.                                            | A-7   |
| **Integrated application (machine principal)** | Membuat folder, mengunggah, mengunduh, membaca versi, dan membagikan berkas atas nama akun layanannya sendiri, lewat API yang sama dengan UI web. | A-8   |

Asumsi yang paling perlu divalidasi: A-8 aplikasi lain butuh menyimpan dan membaca berkas lewat API (aplikasi mana yang pertama, dan bertindak atas nama sendiri atau pengguna: OQ-18, OQ-19); A-1 staf mengharapkan pohon folder seperti
drive konsumen dan tidak menerima daftar datar; A-2 berbagi sebagian besar di
dalam satu instansi, kadang lintas instansi (OQ-7); A-4 petugas arsip butuh
klasifikasi dan retensi sejak rilis pertama, bukan nanti (OQ-3); A-5 penerima
eksternal ada dan butuh tautan, bukan akun.

## 3. Tujuan

1. **G1.** Pengguna dapat menata berkas dalam space dan folder, mengunggah
   (termasuk berkas besar, resumable), mengunduh, mengganti nama, memindahkan,
   dan menemukan berkas berdasarkan nama.
2. **G2.** Akses eksplisit dan dapat dicabut: pengguna dan grup sebagai viewer
   atau editor, dan tautan publik dengan kedaluwarsa, kata sandi, dan cabut.
3. **G3.** Tidak ada yang hilang karena kecelakaan: tempat sampah dengan
   pemulihan dan riwayat versi, tidak bergantung pada backend storage.
4. **G4.** Berkas tidak pernah disajikan sebelum diketahui aman: pemindaian
   dengan perilaku fail-closed; berkas kelas data pribadi mendapat perlindungan
   lebih kuat (enkripsi per dokumen, tiket sekali pakai).
5. **G5.** Semua yang penting diaudit dan terisolasi per tenant, memakai
   chokepoint yang sudah ada.
6. **G6.** Modul berjalan di **object storage self-hosted** tanpa bergantung
   pada Cloudflare R2, di balik abstraksi storage-driver.
7. **G7.** Satu permukaan API-first melayani manusia (UI web) dan aplikasi lain (mesin-ke-mesin), dengan otorisasi, audit, dan batas yang sama.

## 4. Non-tujuan (irisan pertama)

- Klien sinkronisasi desktop atau mobile, dan WebDAV.
- Penyuntingan office di peramban (WOPI), komentar, ko-editing real-time.
- Enkripsi end-to-end (dikecualikan oleh keputusan pemilik 4: ia akan merusak
  pemindaian, pratinjau, dan pencarian isi).
- OCR dan pencarian seluruh isi; hanya pencarian nama pada irisan pertama.
- Mode offline, DLP, **layar** retensi dan legal hold (kait data retensi masuk
  cakupan; UI petugas arsip menyusul).
- Menggantikan `media_library` untuk gambar konten publik.
- Berbagi lintas tenant (OQ-7) kecuali pemilik memutuskan lain.
- Memilih backend storage atau mesin antivirus (OQ-5, OQ-6).
- Data instansi nyata dan lalu lintas produksi apa pun.
- Klien native mobile dan desktop (kelak memakai ADR-0171, OAuth dengan PKCE); API tidak boleh menghalanginya.
- Webhook keluar ke aplikasi eksternal (P1, lihat FR-33) dan bertindak atas nama pengguna (OQ-19).

## 5. Kebutuhan

ID dirujuk oleh uji dan tiket berikutnya. Butir `MUST` adalah kriteria
penerimaan irisan. Identifier memakai Inggris AS: id modul `file_drive`,
permission bergaya repo `file_drive.<activity>.<action>` (misalnya
`file_drive.node.read`, `file_drive.node.write`, `file_drive.share.manage`,
`file_drive.node.download`), tabel berawalan `awcms_file_drive_*`. Semuanya
**nama usulan**; langkah 5 dan 6 yang memutuskan.

### 5.1 Space dan pohon folder (P0)

| ID    | Kebutuhan                                                                                                                                                   |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-01 | Tenant punya space (space pribadi per pengguna dan space tim bersama). Space punya pemilik, kuota, dan batas atas kelas data.                               |
| FR-02 | Space berisi pohon folder dan berkas (node). Pindah, ganti nama, dan buat menjaga pohon serta menolak siklus dan nama ganda dalam satu folder.              |
| FR-03 | Daftar isi folder hanya mengembalikan node yang boleh dilihat pemanggil; pemeriksaan lewat `authorizeInTransaction()` dan RLS, tidak pernah hanya di klien. |

### 5.2 Unggah dan unduh (P0)

| ID    | Kebutuhan                                                                                                                                                                                                                                                  |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-04 | Unggah berupa sesi: start, parts (resumable), finish. Kelas non-pribadi mengunggah part langsung ke storage lewat multipart presigned; server memverifikasi ukuran dan SHA-256 saat finish. Ukuran maksimum diatur per tenant (OQ-4).                      |
| FR-05 | Tipe MIME berkas ditentukan oleh content sniffing sisi server, bukan nama atau header dari klien; daftar izin atau tolak per tenant berlaku. Batas empat tipe gambar yang ada tidak berlaku untuk `file_drive`.                                            |
| FR-06 | Unggahan yang selesai berstatus `pending_scan` dan **tidak dapat diunduh** sampai hasil pindai bersih. Kegagalan atau timeout pemindai membuat berkas tetap `pending_scan` (fail-closed) dan memunculkan sinyal operator; tidak ada yang dilepas otomatis. |
| FR-07 | Berkas kelas data pribadi dienkripsi per dokumen dengan data key yang dibungkus, dipindai **sebelum** disajikan, dan diunduh hanya lewat **tiket sekali pakai berumur pendek** yang disajikan aplikasi dari bucket privat dengan kredensial terpisah.      |
| FR-08 | Kelas lain memakai enkripsi sisi storage dan presigned GET berbatas yang diterbitkan hanya setelah `file_drive.node.download` lolos; TTL punya batas atas.                                                                                                 |
| FR-09 | Pembuatan unggah dan unduh dibatasi laju per principal (ADR-0193) dan setiap start unggah membawa `Idempotency-Key` (ADR-0129).                                                                                                                            |
| FR-10 | Unduh dan penerbitan tiket diaudit tanpa menaruh nama berkas, tiket, atau rahasia tautan di log.                                                                                                                                                           |

### 5.3 Berbagi (P0)

| ID    | Kebutuhan                                                                                                                                                                                                                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-11 | Node dapat dibagikan ke pengguna dan grup dalam tenant yang sama sebagai `viewer` atau `editor`; izin diwarisi ke bawah folder dan dapat dipersempit, tidak pernah diperlebar diam-diam.                                                                                                                           |
| FR-12 | Tautan publik punya kedaluwarsa (wajib), kata sandi opsional, batas unduhan, dan aksi cabut. Rahasia tautan disimpan hanya sebagai hash berkunci dan tidak pernah di path URL. **Direvisi langkah 3 (F-2):** pembawa rahasia tautan diputuskan di OQ-23, dan NFR-11 menyatakan apa yang boleh muncul di URL.       |
| FR-13 | Tautan publik tidak dapat membuka node di atas kelas data pribadi, dan tautan ke berkas yang belum `clean` menjawab sama seperti berkas yang tidak ada. **Direvisi langkah 3 (F-4):** batas kelas dan status `clean` diperiksa pada setiap pemakaian tautan, bukan hanya saat dibuat; semantik versi ada di FR-41. |
| FR-14 | Pemberian akses adalah aksi terotorisasi dan diaudit yang tidak dapat melampaui yang dimiliki pemberi; berbagi tidak pernah melewati ABAC.                                                                                                                                                                         |

### 5.4 Versi dan tempat sampah (P0)

| ID    | Kebutuhan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-15 | Mengunggah di atas berkas yang ada, atau menggantinya, membuat **versi baru** (dasar: ADR-0017). Versi adalah baris append-only di PostgreSQL yang menunjuk **object key immutable**, sehingga riwayat jalan di backend apa pun. Paling banyak **10 versi per berkas** disimpan: versi aktif ditambah sembilan versi sebelumnya (keputusan pemilik 2026-12-17).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| FR-16 | Pengguna berizin dapat melihat daftar versi, mengunduh satu versi, dan memulihkan versi lama menjadi versi aktif; pemulihan **membuat versi baru** (head baru), tidak pernah menulis ulang riwayat, dan dihitung terhadap batas 10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| FR-17 | Hapus memindahkan node ke tempat sampah; pulihkan mengembalikannya; purge hanya oleh job terjadwal setelah masa yang ditetapkan tenant, tunduk pada legal hold (ADR-0037). Tidak ada angka ditetapkan di sini.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| FR-26 | Saat versi ke-11 dibuat, versi tertua **dipangkas otomatis**: barisnya diberi tombstone dan byte-nya dimusnahkan oleh job yang mengaudit aksi itu, mengikuti pola reconcile dan purge yang ada (ADR-0037). **Legal hold** (ADR-0037) pada berkas atau foldernya menahan pemangkasan; selama ditahan, jumlah versi boleh melebihi 10 dan versi baru tetap diterima. **Direvisi langkah 3 (F-3):** byte versi yang dipangkas dimusnahkan hanya setelah **jeda yang dapat diatur per tenant** dihitung dari tombstone; selama jeda versi itu masih dapat dipulihkan (FR-16 berlaku), byte-nya masih dihitung ke kuota (FR-19), dan job pemusnahan mengaudit berakhirnya jeda. Nilai jeda, termasuk apakah nol diizinkan, terbuka (OQ-26). Tidak ada angka selain 10 yang ditetapkan di sini. |
| FR-18 | Rekonsiliasi terjadwal membandingkan baris database dengan objek dan melaporkan yatim dan objek hilang; tidak pernah menghapus di luar aturan purge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### 5.5 Kuota, pencarian, pratinjau, audit (P0)

| ID    | Kebutuhan                                                                                                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-19 | Setiap space punya kuota; unggahan yang melampauinya ditolak saat start. Pemakaian menghitung ukuran **setiap versi yang tersimpan** ditambah tempat sampah (sampai di-purge).                    |
| FR-20 | Pencarian berdasarkan nama dalam cakupan yang boleh dilihat pemanggil, memakai PostgreSQL (trigram atau full text). Tanpa pencarian isi pada irisan pertama.                                      |
| FR-21 | Thumbnail dan pratinjau dibuat di sisi server untuk sedikit tipe aman, hanya setelah pindai bersih, dan keduanya dikendalikan aksesnya.                                                           |
| FR-22 | Setiap mutasi menulis audit event lewat `recordAuditEvent` dan memancarkan domain event lewat outbox (ADR-0077); panggilan provider (storage, pemindai) dilakukan job di luar transaksi database. |

### 5.6 Perilaku modul

| ID    | Kebutuhan                                                                                                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-23 | Modul **mati** secara bawaan per tenant; route tautan publik menjawab 404 saat mati; tenant yang tidak mengaktifkannya tidak melihat perubahan perilaku.                      |
| FR-24 | Akses ke storage lewat **port storage-driver**; driver pertama S3-compatible. Tidak ada kode di luar driver yang menyebut vendor, dan `media_library` tidak diubah modul ini. |
| FR-25 | Setiap tabel berskop tenant dengan FORCE RLS (ADR-0003) dan diklasifikasi; metadata yang mengidentifikasi orang diklasifikasi sebagai data pribadi.                           |

### 5.7 Permukaan API-first dan aplikasi terintegrasi (P0 kecuali dinyatakan lain)

Modul punya **satu** permukaan API. UI web memanggil API publik yang sama dengan
aplikasi lain; tidak ada endpoint khusus UI yang melewati otorisasi. Kontraknya
satu fragmen OpenAPI milik modul (ADR-0007, di bawah `openapi/modules/`), dengan
versioning `/api/v1` repo. Akses mesin dibangun di atas ADR-0049 (kredensial
mesin terikat ke akun layanan, baris `awcms_tenant_users`, dan diotorisasi lewat
mesin izin, ABAC, dan log keputusan yang sama) dan ADR-0092 (aksi tulis mesin
adalah irisan daftar aksi global dan daftar milik kredensial). Daftar aksi
`file_drive` yang boleh ditulis mesin **diusulkan di sini, belum diputuskan**
(OQ-22).

| ID    | Kebutuhan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-27 | UI web dan aplikasi lain memakai API publik yang sama; kontraknya satu fragmen OpenAPI milik modul (ADR-0007), dan tidak ada endpoint yang hanya untuk UI atau melewati `authorizeInTransaction()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| FR-28 | **Direvisi langkah 3 (F-1).** Aplikasi terintegrasi, bertindak sebagai akun layanannya sendiri, hanya melakukan apa yang diizinkan batas mesin di ADR-0049 dan ADR-0092 hari ini (kredensial mesin hanya boleh `read`; kredensial tulis hanya `create` dan `update`, tidak pernah aksi berisiko tinggi): membaca metadata space, folder, berkas, dan versi; membuat space atau folder di bawah space yang diizinkan; dan memulai sesi unggah (sesi multipart presigned atau tus yang sama, finalisasi dan pindai seperti pengguna) untuk membuat berkas atau versi baru. **Tidak masuk irisan pertama, dan ditolak bagi principal mesin sampai ADR baru memperluas aksi mesin (OQ-22, bagian 8):** menerbitkan tiket unduh sekali pakai atau unduhan presigned kepada principal mesin, dan berbagi (FR-11, FR-12) oleh mesin. |
| FR-29 | Setiap operasi tulis mewajibkan `Idempotency-Key` (ADR-0129, per aktor menurut ADR-0145), untuk manusia maupun mesin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| FR-30 | Batas laju per principal (ADR-0193), dan setiap aplikasi atau akun layanan punya **kuota sendiri**, terpisah dari pengguna dan aplikasi lain. Angkanya terbuka (OQ-21).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| FR-31 | Setiap aksi mesin diaudit dengan identitas kredensial (akun layanan dan id kredensial), tidak hanya aktor generik.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| FR-32 | Perubahan berkas (dibuat, versi ditambah, dibagikan, disampahkan, dipurge, hasil pindai) dicatat sebagai domain event lewat outbox (ADR-0006, ADR-0077) dan kanalnya didaftarkan di AsyncAPI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| FR-33 | **P1.** Pengiriman ke aplikasi eksternal (webhook keluar) mengikuti ADR-0169: outbox dan pengiriman milik domain, bukan integration hub generik. Apakah masuk irisan pertama masih terbuka (OQ-20).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| FR-34 | Berbagi antarinstansi, bila diputuskan (OQ-7), memakai mekanisme akses terdelegasi ADR-0090 (akses terdelegasi menjadi pengguna tenant sungguhan); PRD ini menautkan dan tidak memutuskannya.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### 5.8 Kontrol yang dikembalikan dari threat model langkah 3 (direvisi langkah 3)

Ditambahkan setelah draf threat model dan DPIA ([05](05-threat-model.id.md)
bagian 6, temuan F-3 sampai F-6). Setiap baris menyebut ancaman yang
dijawabnya. **Usulan**; nilai terbuka (OQ-37) dan tidak ada yang diputuskan di sini.

| ID    | Kebutuhan                                                                                                                                                                                                                                                                                                                                                                                                                                            | Menelusur ke     |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| FR-35 | Sesi unggah berumur terbatas. Saat kedaluwarsa, job membatalkan bagian yang belum lengkap. Jumlah sesi terbuka per principal dibatasi, dan antrean pindai dibatasi. Nilai terbuka (OQ-37, OQ-4, OQ-21).                                                                                                                                                                                                                                              | T-06, T-67 (F-6) |
| FR-36 | Rekonsiliasi (FR-18) juga mencakup turunan (FR-21), mengabaikan objek yang lebih muda dari umur sesi, dan pembacaan integritas berkala membandingkan SHA-256 tersimpan dengan objek. Ia hanya melapor; tidak pernah menghapus di luar aturan purge.                                                                                                                                                                                                  | T-17, T-46 (F-6) |
| FR-37 | Volume unduhan tidak wajar per principal atau aplikasi memunculkan sinyal operator. Ambangnya terbuka (OQ-37); apakah sinyal juga memblokir belum diputuskan.                                                                                                                                                                                                                                                                                        | T-21 (F-6)       |
| FR-38 | Berkas tersimpan dipindai ulang (frekuensi terbuka, OQ-27). Berkas yang ditemukan terinfeksi setelah disajikan atau dibagikan masuk status **karantina**: tidak dapat diunduh, tiket dan tautan yang beredar berhenti berfungsi, dan pemilik serta pemegang berbagi diberi tahu. Penanganan selebihnya adalah OQ-27.                                                                                                                                 | T-49 (F-6)       |
| FR-39 | Penyimpanan idempotensi (FR-09, FR-29) berumur dan berukuran terbatas. Permulaan yang diputar ulang mengembalikan cakupan yang sama dan tidak menerbitkan lebih luas. Kunci yang dipakai ulang dengan badan berbeda ditolak.                                                                                                                                                                                                                         | T-38 (F-6)       |
| FR-40 | Pembuatan versi satu berkas dibatasi lajunya **per berkas**, di samping batas per principal (FR-09, FR-30), supaya banjir versi sampah tidak mendorong keluar versi baik terakhir. Nilainya terbuka (OQ-37).                                                                                                                                                                                                                                         | T-44 (F-3)       |
| FR-41 | **Semantik tautan publik, dua opsi, belum diputuskan (OQ-25).** _Opsi A, sematkan:_ tautan menyajikan satu versi, tetap saat dibuat; versi baru tidak dibuka oleh tautan itu. _Opsi B, ikuti kepala:_ tautan menyajikan kepala saat ini; versi baru atau reklasifikasi disajikan hanya setelah pemilik menyetujui ulang tautan (atau tanpa persetujuan ulang bila pemilik memutuskan begitu). Pada kedua opsi FR-13 diperiksa pada setiap pemakaian. | T-31 (F-4)       |
| FR-42 | Desain menyatakan, per kelas data, apakah byte berkas lewat aplikasi atau browser menjangkau endpoint storage secara langsung. Keterjangkauan langsung butuh jawaban OQ-24 lebih dulu; sebelum itu tidak ada kebutuhan yang mengasumsikan endpoint storage terjangkau dari Internet.                                                                                                                                                                 | T-15, T-59 (F-5) |

## 6. Kebutuhan non-fungsional

| ID     | Kebutuhan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| NFR-01 | **Keamanan.** Enkripsi sisi server per kelas data seperti FR-07 dan FR-08; kunci, rahasia tiket, dan rahasia tautan tidak pernah dilog, tidak pernah masuk konteks AI, tidak pernah di path URL. Rincian untuk threat model langkah 3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| NFR-02 | **Privasi.** Nama dan isi berkas dapat memuat data pribadi; draf DPIA (langkah 3) memutuskan klasifikasi, retensi, dan berbagi lintas instansi. Tidak ada klaim kepatuhan hukum di sini (OQ-2, OQ-3, OQ-7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-03 | **Ketersediaan tanpa R2.** Modul hanya bergantung pada PostgreSQL dan backend S3-compatible self-hosted yang dikonfigurasi; kehilangan pemindai menghentikan penyajian unggahan baru tetapi tidak boleh merusak data. Target ketersediaan ditetapkan setelah pengukuran.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| NFR-04 | **Kapasitas.** Anggaran memori pemindai dan disk object store di **dinkes-prod** belum diketahui (OQ-10); tidak ada ukuran yang diklaim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| NFR-05 | **Performa.** Target (latensi daftar, throughput unggah, waktu pindai) adalah **asumsi yang harus diukur** pada baseline kapasitas; tidak ada yang diklaim di sini.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| NFR-06 | **Aksesibilitas.** UI mengikuti aturan UX admin repo dan standar WCAG 2.2 AA; seret-dan-lepas harus punya padanan yang dapat dioperasikan dengan papan ketik; langkah 4 memvalidasi dengan teknologi bantu.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-07 | **Isolasi.** Kredensial object store dan pemindai terpisah dari layanan lain di host yang sama dan dari rahasia aplikasi lainnya (OQ-11); staging dan produksi tidak pernah berbagi bucket, kredensial, atau data (OQ-13).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| NFR-08 | **Operabilitas.** Cadangan dan restore database dan objek punya operator bernama dan bukti restore sebelum go-live (OQ-14).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-09 | **Internasionalisasi.** String UI lewat katalog i18n repo (sumber Inggris, cermin Indonesia).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| NFR-10 | **Jenis kredensial.** Permukaan API mesin menolak kredensial pengguna, dan permukaan pengguna menolak kredensial mesin, dengan bentuk penolakan yang sama.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| NFR-11 | **Rahasia dalam perjalanan.** _Direvisi langkah 3 (F-2)._ Rahasia berumur panjang dan rahasia pembawa (token akses, kredensial mesin, material kunci, dan rahasia tautan publik atau tiket) tidak pernah muncul di path URL dan tidak pernah dicatat di log; mereka lewat header atau badan permintaan, atau pembawa yang dipilih di OQ-23. URL yang membawa tanda tangan atau rahasia sekali pakai (URL storage presigned, URL tiket sekali pakai) hanya boleh bila **berumur pendek** (batas atas TTL), **berfungsi tunggal** (satu objek, satu metode, sekali pakai bila mekanismenya memungkinkan), **tidak pernah dicatat** oleh aplikasi, reverse proxy, maupun jejak audit, dan disajikan dengan `Referrer-Policy: no-referrer`. URL presigned tidak dapat ditarik sebelum kedaluwarsa (threat model T-20). |
| NFR-12 | **Galat.** Respons galat tidak pernah menggemakan masukan (nama berkas, path, token) ke pemanggil atau log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-13 | **Versioning.** Versioning API mengikuti konvensi repo (`/api/v1`, perubahan diatur kontrak); tidak ada perubahan yang merusak di dalam satu versi.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| NFR-14 | **Pengiriman byte berkas.** _Direvisi langkah 3 (F-5)._ Server menetapkan `Content-Disposition: attachment`, menyajikan tipe konten hanya dari daftar izin hasil sniffing, menetapkan `X-Content-Type-Options: nosniff`, dan menerapkan CSP ketat serta sandbox pada setiap pratinjau inline. Apakah byte disajikan dari **origin terpisah** supaya cookie sesi tidak pernah berlaku adalah OQ-24. (T-15)                                                                                                                                                                                                                                                                                                                                                                                                          |
| NFR-15 | **Pemeriksaan kesiapan.** _Direvisi langkah 3 (F-6)._ Pemeriksaan kesiapan menolak bucket atau kredensial yang sama lintas kelas data dan lingkungan, menolak TTL presigned di atas batas atas, menolak bucket dengan akses anonim atau antarmuka manajemen yang dipublikasikan, dan memperingatkan bila ring kunci tidak ada saat modul aktif atau tanda tangan pemindai basi. Diusulkan dengan gaya ADR-0186. (T-59)                                                                                                                                                                                                                                                                                                                                                                                             |
| NFR-16 | **Log rute pembawa rahasia.** _Direvisi langkah 3 (F-2)._ Reverse proxy dan aplikasi tidak mencatat rute tautan, rute tiket, atau query string presigned. (T-20; threat model bagian 5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## 7. Ukuran keberhasilan (hipotesis, belum diukur)

- Nol unduhan berkas yang belum `clean` (uji mutasi: lewati gerbang pindai dan
  lihat uji gagal).
- Nol akses yang diberikan melampaui milik pemberi (uji mutasi).
- Tidak ada berkas yang memegang lebih dari 10 versi tanpa legal hold; yang tertua dipangkas dengan audit event (uji mutasi: matikan pemangkasan dan lihat uji gagal).
- Berkas terhapus dapat dipulihkan dari tempat sampah dan versi sebelumnya dapat
  dipulihkan, diverifikasi lewat latihan restore di lingkungan staging.
- Tautan berbagi: nol yang diterima setelah kedaluwarsa atau dicabut.
- Ukuran adopsi dan penghematan waktu (berkas per instansi, jumlah berbagi,
  waktu menemukan berkas) adalah **usulan** yang ditetapkan bersama instansi
  pilot (OQ-1); **tidak ada angka yang diklaim di sini**.

## 8. Dependensi

- **Implementasi ADR-0017** (`document_infrastructure`), atau keputusan untuk
  membawa primitif versi dan klasifikasi di dalam `file_drive`; ADR admission
  yang memutuskan.
- **Abstraksi storage-driver** yang mengangkat asumsi `media_library`
  `storage_driver = 'cloudflare_r2'` tanpa merusaknya (ADR tersendiri).
- **Layanan pemindai** (mesin dan anggaran memori: OQ-6, OQ-10) yang hanya
  terjangkau dari job runner.
- **Manajemen kunci** untuk kunci per dokumen yang dibungkus (ADR-0137 sebagai
  preseden).
- **Kredensial mesin** (ADR-0049, ADR-0092) dengan daftar aksi tulis `file_drive` yang diusulkan, dan format penamaan scope untuk mesin (OQ-22).
- **ADR baru yang memperluas aksi mesin** (direvisi langkah 3, F-1; OQ-22): diperlukan sebelum penerbitan tiket unduh dan berbagi oleh mesin (FR-28). Tidak diputuskan di sini; sampai ADR itu ada, aksi tersebut ditolak bagi mesin.
- **Klien native** kelak: ADR-0171 (OAuth PKCE), non-tujuan saat ini.
- **Host dan lingkungan**: dinkes-prod, domain `sskdata.dinkes.top` dan
  `sskdata-staging.dinkes.top`; langkah alur 13 (staging) berlaku.

## 9. Risiko

| ID   | Risiko                                                                                                                      | Arah mitigasi (bukan keputusan)                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| R-1  | Host bersama dengan layanan instansi lain membuat kegagalan atau kompromi di tempat lain menjangkau berkas atau kredensial. | Kredensial dan jaringan terpisah; OQ-11.                                                             |
| R-2  | Disk atau memori host terlalu kecil untuk objek ditambah pemindai; pemindai menghabiskan sumber daya layanan lain.          | Ukur dulu (OQ-10); batasi sumber daya pemindai.                                                      |
| R-3  | Staging dan produksi di satu host mengaburkan pemisahan data.                                                               | Bucket, kredensial, dan database terpisah; tanpa data produksi (OQ-13).                              |
| R-4  | Backend kandidat bersifat single-node, tanpa versioning, atau masih muda; data hilang saat gagal.                           | Versi di PostgreSQL; pilihan backend dan replikasi per OQ-5, OQ-14.                                  |
| R-5  | Lisensi AGPL pada backend kandidat menimbulkan kewajiban untuk modifikasi yang dideploy.                                    | Tinjauan penasihat hukum sebelum memilih.                                                            |
| R-6  | Kegagalan pemindai memblokir pengguna atau, lebih buruk, dilewati.                                                          | Fail-closed, sinyal operator, tanpa pelepasan otomatis.                                              |
| R-7  | Tautan publik membocorkan berkas sensitif.                                                                                  | Batas atas kelas, rahasia hash berkunci, kedaluwarsa wajib, audit.                                   |
| R-8  | Kewajiban retensi pemerintah belum diketahui, sehingga purge bisa menghancurkan rekod yang wajib disimpan.                  | Legal hold dan tanpa bawaan purge sampai OQ-3 dijawab.                                               |
| R-9  | Perluasan lingkup menuju klon Drive penuh sebelum pilot membuktikan kebutuhan.                                              | Hanya irisan pertama; setiap non-tujuan butuh keputusan baru.                                        |
| R-10 | Kebutuhan masih asumsi; pilot mungkin menginginkan perilaku berbeda.                                                        | Validasi di langkah 4 sebelum langkah 5.                                                             |
| R-11 | Kredensial mesin dengan aksi tulis luas dapat menghabiskan kuota atau membocorkan berkas.                                   | Daftar tulis per kredensial, kuota dan batas laju per aplikasi, audit per kredensial (OQ-21, OQ-22). |
| R-12 | Banjir versi mendorong keluar versi baik terakhir dan memusnahkannya dengan cepat (T-44).                                   | Jeda sebelum pemusnahan byte (FR-26, OQ-26) dan batas laju versi per berkas (FR-40).                 |
| R-13 | Endpoint storage terjangkau dari Internet karena browser mengunggah dan mengunduh langsung (T-59).                          | Putuskan per kelas (FR-42, OQ-24); pemeriksaan kesiapan (NFR-15).                                    |

## 10. Usulan irisan pertama

Dipotong hanya setelah gerbang 9, sebagai tiket atomik. Urutan (tiap irisan satu
PR, backend di balik port storage-driver, frontend terhadap mock dari kontrak):

1. **Space dan folder** (FR-01 sampai FR-03, FR-23, FR-25).
2. **Unggah, finalize, dan pindai** (FR-04 sampai FR-06, FR-09, sebagian FR-22).
3. **Tiket unduh** dan jalur kelas data pribadi (FR-07, FR-08, FR-10).
4. **Akses API mesin dan event** (FR-27 sampai FR-32, dengan FR-28 seperti direvisi di langkah 3; FR-33 hanya bila OQ-20 menyatakannya).
5. **Berbagi** (FR-11 sampai FR-14, FR-34 setelah OQ-7).
6. **Versi dan tempat sampah** (FR-15 sampai FR-18, FR-26, FR-40).
7. **Kuota** (FR-19) dan **pencarian nama** (FR-20).
8. **Pratinjau** (FR-21).

Tambahan langkah 3 menempel pada irisan ini: FR-35 dan FR-39 ke irisan 2, FR-37 dan FR-42 beserta NFR-14 sampai NFR-16 ke irisan 3, FR-38 ke irisan 2 dan irisan 3, FR-36 ke irisan 6, FR-41 ke irisan 5.

Nomor migrasi ditetapkan orchestrator saat itu; **paket ini tidak mencadangkan
satu pun**. Paralel dengan artefak langkah 3-8: ADR admission dan ADR
storage-driver harus disusun sebelum gerbang 9.

## 11. Log revisi

| Tanggal    | Revisi                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-12-17 | Direvisi langkah 3: temuan F-1 sampai F-6 pada [threat model](05-threat-model.id.md) bagian 6 dikembalikan ke PRD ini. **Berubah** (ID stabil): FR-12, FR-13, FR-26, FR-28, NFR-11, bagian 8, 9, 10. **Baru**: FR-35 sampai FR-42, NFR-14 sampai NFR-16, R-12, R-13, OQ-37. Tidak ada kebutuhan yang dinomori ulang atau dihapus, dan tidak ada pertanyaan terbuka yang diputuskan. Perlu gerbang 9 lagi (aturan alur: spesifikasi yang direvisi melewati gerbang lagi). |
| 2026-12-17 | Langkah 1-2: draf pertama, lalu versi per berkas (FR-15, FR-16, FR-26) dan permukaan API-first (bagian 5.7), keputusan pemilik 2026-12-17.                                                                                                                                                                                                                                                                                                                               |

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md)

<!-- i18n-source-hash: sha256:87042382ab23bbdafef60e4c17f54dcba0c9a540cfd4759defb6aae8e88c0e74 -->

# ADR-0203 — Pemrosesan data satu orang bisa dibatasi, dan sistem menyebut apa yang tidak berhenti

- **Status:** Diterima (2026-12-30)
- **Tanggal:** 2026-12-27
- **Pengambil keputusan:** pemilik memutuskan tiga hal pada 27 Desember 2026 (bagian 7). Butir lain menyusul pada 30 Desember 2026 (bagian 5a dan 7). Pemilik menerima ADR ini secara keseluruhan pada 30 Desember 2026.
- **Terkait:** Issue #2403, #960, #2404, dan #2437; [ADR-0094](0094-a-data-subject-is-answered-per-tenant.id.md), [ADR-0138](0138-geolocation-attendance-evidence-verdict-only-off-by-default.id.md), [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md); [`legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md) P14.

**Yang sudah dibangun:** tabelnya, langkah-langkahnya, API-nya, putusan lokasi dan
purge-nya (potongan 2 dari #2403), serta penghapusan otomatis akun dan profil (#2463,
langkah 1, `sql/1250`), purge baris Telegram, push, WhatsApp, dan surel (#2463, langkah 2;
`sql/1280`), draf formulir, undangan, dan permintaan pendaftaran
(#2463, langkah 4; `sql/1290` dan `sql/1300`), langganan, catatan pemberitahuan penghapusan,
permintaan komisi, dan prospek (#2463, langkah 5; `sql/1310` dan `sql/1311`), catatan
permintaan subjek data (#2463; `sql/1320`), tiga riwayat yang diarsipkan (#1397, bagian 7 butir 12), komisi (#2462, bagian 5a, `sql/1260`), serta layarnya dengan tanda di daftar
pengguna dan daftar tenaga kerja (potongan 3 dari #2403; pembacaan permintaan dicatat sebagai
pembacaan sensitif). Pengulangan setelah pemulihan ada di
[ADR-0210](0210-a-restore-repeats-opt-outs-and-processing-restrictions.id.md) (#2437).
**Belum dibangun:** penggajian (bagian 5). Purge yang tetap tanpa pertanyaan berada di luar
cakupan (bagian 7 butir 9). Semua itu bukan pengaman sebelum
dibangun.

## Konteks

Seseorang bisa meminta pengendali menunda atau membatasi pemrosesan datanya. Sistem bisa
mengekspor dan menghapus data satu orang, tetapi tidak punya tanda "dibatasi", dan tidak
ada modul yang bisa menanyakannya. DPIA fase 3 mencatat ini sebagai R-16.

Yang diminta hukum, menurut pembacaan proyek sendiri (P14, bukan nasihat hukum):

- Pengendali bertindak dalam 72 jam sejak permintaan, untuk seluruh atau sebagian
  pemrosesan.
- Ia hanya boleh menolak atas tiga dasar, disertai alasan dan konsekuensinya.
- Selama pembatasan berlaku, ia hanya boleh **menyimpan** datanya.
- Data yang dibatasi harus teridentifikasi jelas di dalam sistem.
- Orangnya diberi tahu bahwa pembatasan sudah dilakukan.

Risiko utamanya adalah tanda yang tidak ditanyakan siapa pun: kelihatannya seperti
pelindungan.

## Keputusan

### 1. Tandanya melekat pada orang

Kuncinya profil (`profile_id`) di satu tenant. Setiap hubungan kerja dan setiap akun
memilikinya. Kunci berupa hubungan kerja akan melewatkan pesan dan akun; kunci berupa akun
akan melewatkan karyawan tanpa login.

Tabel baru `awcms_processing_restrictions`, milik `data_lifecycle`, memuat satu baris per
permintaan:

- **Langkah:** `requested`, lalu `applied`, `refused`, atau `closed` (ditarik oleh
  orangnya, atau identitas tidak terverifikasi); `applied`, lalu `lifted`. Setiap langkah
  menyimpan siapa dan kapan. Baris itu juga menyimpan kapan orangnya diberi tahu.
- **Sebagian pemrosesan:** baris itu menyebut pemrosesan yang tetap berjalan, masing-masing
  dengan salah satu dari tiga dasar hukum, atau dengan `not_requested` bila orangnya tidak
  meminta pemrosesan itu dihentikan. Bila tidak menyebut apa pun, semuanya dibatasi. Purge
  menurut umur tidak bisa disebut.
- **Riwayat:** paling banyak satu baris terbuka per orang. Permintaan baru adalah baris
  baru. Role aplikasi tidak bisa menghapus baris, sebuah trigger hanya mengizinkan langkah
  di atas, dan tidak ada purge yang membuang barisnya.
- Profil dengan baris terbuka tidak bisa digabungkan ke profil lain.

### 2. Apa yang bertanya, dan apa yang tidak

| Pemrosesan                                    | Modul                                    | Versi pertama                                       |
| --------------------------------------------- | ---------------------------------------- | --------------------------------------------------- |
| Putusan lokasi saat absen                     | `hr_workforce`                           | **Bertanya**, sebelum posisinya dinilai             |
| Run penggajian                                | `hr_payroll`                             | Kontrak di bagian 5; dibangun bersama #960          |
| Usulan dan persetujuan gaji                   | `hr_payroll`                             | Tidak bertanya                                      |
| Komisi: catat, setujui, cairkan, bayar        | `hr_commission`                          | **Bertanya**, dan langkahnya menunggu (5a)          |
| Absensi, koreksi, shift, hubungan kerja       | `hr_workforce`                           | Tidak bertanya: catatan absensinya disimpan         |
| Angka kerja; staf yang dijadwalkan di booking | `hr_workforce`, `booking`                | Tidak bertanya                                      |
| Pesan email, push, Telegram, dan WhatsApp     | modul pengiriman                         | Tidak bertanya; email keamanan selalu dikirim       |
| Tugas workflow, kunjungan orang yang login    | `workflow`, `visitor_analytics`          | Tidak bertanya                                      |
| Laporan, komentar, media                      | `reporting`, `comments`, `media_library` | Tidak bertanya                                      |
| Purge putusan lokasi                          | `hr_workforce`                           | **Bertanya**: orang yang dibatasi dilewati          |
| Penghapusan otomatis akun dan profil          | `data_lifecycle`                         | **Bertanya**, di basis data (bagian 6)              |
| Purge baris Telegram, push, dan WhatsApp      | modul pengiriman                         | **Bertanya**: orang yang dibatasi dilewati          |
| Purge pesan surel dan percobaan kirimnya      | `email`                                  | **Bertanya**, dicocokkan lewat alamat (bagian 7)    |
| Purge kunjungan dan komentar lama             | `visitor_analytics`, `comments`          | **Bertanya** bila barisnya menyebut akun (bagian 6) |
| Purge draf, undangan, dan pendaftaran         | `form_drafts`, `identity_access`         | **Bertanya**, lewat akun atau alamat (bagian 6, 7)  |
| Purge langganan dan pemberitahuan penghapusan | `newsletter`, `data_lifecycle`           | **Bertanya**, lewat alamat atau akun (bagian 6)     |
| Purge permintaan komisi                       | `hr_commission`                          | **Bertanya**, lewat hubungan kerja (bagian 6)       |
| Purge prospek dan tugas tindak lanjut         | `crm_leads`, `crm_follow_up`             | **Bertanya** bila prospeknya tertaut (bagian 6)     |
| Purge catatan permintaan subjek data          | `data_lifecycle`                         | **Bertanya**, lewat akun (bagian 6)                 |
| Arsip dan purge tiga riwayat                  | `identity_access` dan dua lainnya        | **Bertanya**, lewat setiap akun (bagian 7 butir 12) |
| Purge retensi lainnya                         | setiap modul                             | Tidak bertanya: di luar cakupan (bagian 7 butir 9)  |
| Login, sesi, audit                            | `identity_access`, `logging`             | Tidak pernah bertanya: keamanan                     |

Yang juga tidak tercakup: rekan kerja tetap bisa membuka dan mengekspor datanya; cadangan;
data yang sudah ada di penyedia; WhatsApp ke nomor saja, yang tidak menyebut orang.

Tabel ini menjadi daftar di dalam kode. API mengembalikannya bersama sebuah pembatasan, dan
layarnya menampilkan "Berhenti sendiri" dan "Hentikan ini secara manual". Sebuah uji gagal
bila daftarnya menyebut "bertanya" tetapi modulnya tidak memanggil port.

### 3. Cara sebuah modul bertanya

Port di `_shared/ports` menerima id profil dan jenis pemrosesan, lalu mengembalikan yang
dibatasi. Modul yang menulis memegang kunci bersama atas orang itu sampai transaksinya
selesai, dan penerapan pembatasan mengambil kunci eksklusifnya, jadi pekerjaan yang sedang
berjalan selesai dulu. Bila pertanyaannya gagal, putusan lokasi tidak dibuat, absensinya
tetap tercatat, dan purge tidak menghapus apa pun.

Purge sudah menunggu sejak **permintaannya**, bukan hanya sejak keputusannya: yang terhapus
dalam 72 jam itu tidak bisa dikembalikan. Karena itu mencatat permintaan, seperti menerapkannya,
mengambil kunci retensi tenant: sapuan yang sedang berjalan selesai dulu, dan bila terlalu
lama tidak ada yang berubah dan pemanggilnya mencoba lagi.

### 4. Siapa yang memutuskan, dan jamnya

- Empat izin `data_lifecycle.processing_restriction`: `read`, `create` (mencatat
  permintaan), `approve` (menerapkan, menolak, atau menutup), dan `release` (mencabut).
  Tidak ada maker dan checker: penerapan itu mendesak dan bisa dibatalkan.
- **Permintaan atas diri sendiri:** siapa pun yang memegang izinnya boleh menerapkan
  pembatasan atas dirinya. Menolak, menutup, atau mencabut miliknya sendiri ditolak dengan
  pesan yang jelas, kecuali tidak ada akun aktif lain di tenant itu yang memegang izinnya.
  Baris auditnya menandai keputusan seperti itu.
- Kredensial mesin tidak bisa melakukan satu pun langkah ini. Sesi bantuan boleh mencatat
  permintaan, tetapi tidak bisa memutuskan, mencabut, atau mencatat bahwa orangnya sudah
  diberi tahu.
- Penolakan wajib menyebut alasan dan salah satu dari tiga dasar hukum. Pencabutan menyebut
  apakah orangnya yang mengakhiri atau dasarnya sudah berakhir.
- **Jam:** 72 jam sejak permintaan diterima untuk memutuskan, lalu 72 jam untuk memberi tahu
  orangnya. Hukum membolehkan penolakan dihitung sejak verifikasi; satu jam yang lebih ketat
  lebih sederhana. Bila waktunya lewat, permintaan itu tampil paling atas sebagai terlambat,
  dan tetap bertanda terlambat. Sistem tidak pernah memutuskan sendiri dan tidak pernah
  mengakhiri pembatasan.
- Setiap perubahan memerlukan `Idempotency-Key` dan menulis baris audit tanpa teks bebas.
- Tanda "Pemrosesan dibatasi" juga tampil di halaman karyawan dan halaman pengguna.

### 5. Kontrak untuk penggajian (#960)

1. Hitung, finalisasi, dan bayar masing-masing bertanya lagi.
2. Orang yang penggajiannya dibatasi muncul di run sebagai temuan
   `PROCESSING_RESTRICTED`, tanpa jumlah.
3. Penyetuju memutuskan untuk run itu, dengan alasan dan dasar hukum: sertakan orangnya,
   atau tinggalkan (bagian 7). Ini tidak pernah mencabut pembatasannya.
4. Run dengan temuan yang belum diputuskan tidak bisa difinalisasi. Orang yang ditinggalkan
   tetap tercantum sebagai upah yang belum dibayar. Upah tidak pernah hilang diam-diam.
5. Bila pembatasannya menyebut penggajian sebagai pemrosesan yang tetap berjalan, tidak ada
   temuan.

### 5a. Komisi (#2462)

- Catat (termasuk job intake), setujui, cairkan, dan bayar bertanya di dalam transaksi yang
  menulis. Pembatalan (void) tidak bertanya: ia menarik kembali komisi dan tidak memajukan
  apa pun.
- Langkah untuk orang yang dibatasi menunggu, dan tampil dengan alasan "pemrosesan dibatasi".
  Permintaannya dijawab `409`; permintaan yang antre tetap `pending` dan ditandai menunggu.
- Pemegang `hr_commission.accruals.approve` memutuskan langkah yang menunggu, dengan alasan
  dan salah satu dari tiga dasar hukum: biarkan berjalan, atau tinggalkan sampai
  pembatasannya berakhir. Keputusannya hanya berlaku untuk langkah itu, item itu, di bawah
  pembatasan itu. Ia tidak pernah mencabut pembatasan. Tidak ada yang memutuskan langkah
  komisinya sendiri.
- Setelah pembatasannya berakhir, langkahnya berjalan tanpa intake baru.
- Bila pertanyaannya gagal, langkahnya tidak berjalan (`503`, atau permintaan yang antre
  dilihat lagi).
- Penggajian tidak bisa dinyalakan selama daftar cakupan menyebut komisi tidak bertanya.
- Layar pemberi persetujuan adalah `/admin/hr/commission-holds` (#2494). Ia memakai izin dan
  aturan kantor yang sama dengan kedua rute API, serta memperingatkan permintaan menunggu yang
  tidak lagi dicakup aturan terbit dan antrean masuk yang mendekati batas. Meretire aturan
  menjawab dengan jumlah permintaan seperti itu.
- Diputuskan pemilik (dialog pilihan, 30 Desember 2026):
  - Siapa yang memutuskan tetap seperti di atas: pemegang `hr_commission.accruals.approve`, dan
    hanya orang pemilik komisi itu yang dilarang. Orang yang meminta sebuah langkah boleh
    memutuskannya lalu mengambilnya, termasuk pembayaran.
  - Teks bebas alasannya ditahan dari ekspor subjek. Ekspornya tetap memuat keputusan dan dasar
    hukum, dan menyebut kolom itu sebagai ditahan.

### 6. Di samping mekanisme lain

- **Penghapusan yang diminta orangnya:** tidak dihalangi pembatasan, karena orangnya
  meminta keduanya. Barisnya tetap ada.
- **Penghapusan otomatis (ADR-0184, ADR-0188):** tidak ada yang memintanya, jadi ini
  penghapusan menurut umur dan bagian 7 butir 1 berlaku. Sejak permintaannya sampai ditolak,
  ditutup, atau dicabut (#2463, langkah 1, `sql/1250`):
  - Pemegang akun tidak diberi tahu soal penghapusan, usulan tidak dibuka, dan usulan yang
    sudah menunggu tidak bisa disetujui (`409 SUBJECT_NOT_DUE`). Usulannya tetap menunggu.
    Basis data juga menolak menyelesaikannya.
  - Profil terhapus tanpa akun, beserta pengenalnya, tidak diberitahukan dan tidak ditimpa.
    Dua lantai RESTRICTIVE menahan role yang menghapus pada aturan ini.
  - Orang yang dibatasi tidak mengisi tempat dalam batch, jadi yang lain tetap diproses.
  - Pertanyaannya bagian dari pernyataan yang mendaftar atau menulis. Bila tidak bisa
    dijawab, pernyataannya gagal, tenant itu tidak kehilangan apa pun, dan run melaporkannya.
  - Setiap putaran yang memberi tahu, mengusulkan, atau menghapus mengambil bentuk bersama
    kunci retensi tenant sebelum membaca, jadi pencatatan permintaan (bagian 3) menunggunya.
- **Kunjungan dan komentar (#2463, langkah 3):** sebuah baris terikat ke orang hanya lewat
  akun yang disebutnya. Tidak ada baris yang dicocokkan lewat alamat, cookie, atau hash
  jaringan.
  - `analytics:purge` dan `POST /api/v1/analytics/retention/purge` menahan event kunjungan
    dan sesi milik akun yang dibatasi: tidak ada yang dihapus, dikosongkan, atau
    dianonimkan. Sebuah sesi dan event-nya dihitung bersama, siapa pun di antara keduanya
    yang menyebut akunnya.
  - `comments:retention` menahan isian penulis pada komentar lama milik penulis terdaftar
    yang dibatasi.
  - Pertanyaannya bagian dari tiap pernyataan, sebelum `LIMIT`-nya. Bila tidak bisa dijawab,
    putaran kunjungan tenant itu tidak menghapus atau mengubah apa pun, dan tidak ada
    komentar yang dianonimkan. Lintasan laporan penyalahgunaan pada `comments:retention`
    berjalan lebih dulu, dalam transaksinya sendiri, dan tetap terlaksana.
  - Baris yang sudah ditandai `[erased]` oleh penghapusan yang diminta orangnya tidak
    ditahan: sesi, event, atau komentarnya mengikuti lintasan umur biasa.
  - Tidak ada lantai basis data untuk tabel-tabel ini: syaratnya hanya ada di pernyataan
    job.
  - Tidak dicakup: kunjungan dan komentar anonim, total kunjungan harian, langganan balasan
    (isinya hash berkunci dan alamat terenkripsi), laporan penyalahgunaan, dan telemetri
    penyalahgunaan. Beacon kunjungan publik saat ini tidak mencatat akun, jadi kunjungan
    yang dikumpulkannya tidak terikat ke siapa pun dan dihapus menurut umur.
- **Draf formulir, undangan, dan permintaan pendaftaran (#2463, langkah 4):** sebuah baris
  terikat ke orang lewat akun yang disebutnya: akun yang membuat draf, akun yang menerima
  undangan, akun yang dibuat dari permintaan pendaftaran. Akun yang hanya meninjau atau
  mengirimnya bukan ikatan. Undangan atau permintaan tanpa akun terikat lewat alamatnya
  (bagian 7 butir 7).
  - `form-drafts:purge` menyimpan draf lama milik akun yang dibatasi. Draf itu tetap
    ditandai `expired` bila sudah waktunya, yang tidak menghapus apa pun.
  - `data-lifecycle:archive-purge` menyimpan undangan yang diterima dan permintaan
    pendaftaran yang disetujui milik akun yang dibatasi, serta undangan dan permintaan tanpa
    akun yang cocok alamatnya.
  - Pertanyaannya bagian dari tiap pernyataan, sebelum `LIMIT`. Bila tidak bisa dijawab,
    tidak ada yang dihapus.
  - Undangan atau permintaan milik akun yang penghapusannya sudah selesai tidak ditahan.
    Yang menjawabnya buku catatan permintaan, bukan kolom yang sudah dihapus isinya.
  - Tidak ada lantai basis data untuk tabel-tabel ini: syaratnya hanya ada di pernyataan
    job.
- **Catatan, permintaan komisi, dan prospek (#2463, langkah 5):** tiap penghapusan bertanya
  lewat ikatan yang sudah ada pada barisnya.
  - Pelanggan buletin (belum dikonfirmasi, atau berhenti setahun lalu): lewat alamat, seperti
    bagian 7 butir 6.
  - Catatan pemberitahuan penghapusan: lewat profil atau akun yang disebutnya. Penghapusan
    akun itu yang sudah selesai meloloskan barisnya.
  - Catatan permintaan subjek data (`sql/1320`): lewat akun yang dibicarakannya (bagian 7
    butir 8). Catatan milik akun yang penghapusannya sudah selesai tidak ditahan.
  - Permintaan intake komisi yang sudah selesai: lewat profil pada hubungan kerjanya.
  - Retensi prospek (`sql/1311`: sapuan dan pemberitahuan sebelumnya) dan tugas tindak lanjut
    yang tertutup: lewat profil yang ditautkan ke prospeknya (ADR-0188). Penggabungan
    membiarkan tautan pada prospek tempat ia dibuat, jadi:
    - tugas tindak lanjut ditahan ke dua arah, satu langkah tiap arah;
    - sapuan dan pemberitahuan menahan prospek yang digabungkan ke prospek tertaut, dan
      prospek tujuan bila hanya prospek yang diserap yang tertaut (`sql/1321`, bagian 7
      butir 11).
  - Prospek yang ditahan tidak diberi pemberitahuan. Setelah pembatasannya ditolak, ditutup,
    atau dicabut, prospek yang sudah lewat masa bisa dihapus sapuan berikutnya sebelum ada
    pemberitahuan. Melepas tautan sebuah prospek juga melepas penahanannya.
  - Tiap pertanyaan bagian dari pernyataan yang memilih barisnya, sebelum `LIMIT`-nya. Bila
    tidak bisa dijawab, tidak ada yang dihapus. Tidak ada lantai basis data untuk semua ini.
  - Di luar cakupan: prospek tanpa tautan dan setiap baris lain yang tidak terikat ke orang
    tanpa aturan identitas baru (bagian 7 butir 9), serta catatan kewenangan dan siapa
    bertindak (butir 10; tiga riwayat yang diarsipkan pada butir 12 dikecualikan).
- **Tautan identitas eksternal milik penyedia SSO yang dihapus (#1397, `sql/1620`):**
  dihapus 180 hari setelah penyedianya dihapus. Ini penghapusan menurut umur, jadi bagian 7
  butir 1 berlaku: tautan milik orang yang dibatasi, yang dicari lewat identitas dan
  profilnya, tetap ada, demikian pula penyedianya. Tautan lain tetap dihapus. Tautan yang
  identitasnya tidak ditemukan tetap ada. Syaratnya ada di dalam fungsi purge, sebelum
  `LIMIT`-nya, dan dry run menghitung baris itu sebagai ditahan. Di luar pembatasan, legal
  hold aktif apa pun atas data identitas juga menahan tautan itu (keputusan pemilik
  2 Januari 2027, `sql/1630`).
- **Ekspor:** tetap berjalan, dan memuat pembatasannya beserta alasannya.
- **Penahanan hukum:** menyimpan baris; pembatasan menghentikan pemakaiannya. Keduanya bisa
  berlaku bersamaan.
- **Pemulihan:** pembatasan yang dibuat setelah cadangan akan hilang, dan pemrosesan
  berlanjut diam-diam. Pembatasan harus diulang seperti penghapusan. Daftar ADR-0202 hanya
  menyebut akun dan penghapusan, jadi ini menjadi bagian #2437. Sebelum itu ada, tidak ada
  apa pun di luar basis data yang menyebut pembatasan yang hilang, dan penghapusan menurut
  umur akan mengambil orang itu lagi.

### 7. Diputuskan pemilik

Pemilik memilih tiga jawaban ini pada 27 Desember 2026, sekitar pukul 23.00 WIB, lewat dialog
pilihan. Ketiganya tercatat di #2403.

1. **Penghapusan menurut umur juga berhenti untuk orang yang dibatasi, bertahap.** Putusan
   lokasi lebih dulu, jenis data lainnya di #2463.
   - Alasannya: "hanya menyimpan" mendukungnya, dan seseorang bisa meminta justru karena ia
     memerlukan buktinya. Tanpa ini hanya penahanan hukum yang menyimpan buktinya, dan
     penahanan berlaku untuk seluruh tabel, bukan satu orang.
   - Datanya lalu disimpan lebih lama dari masa simpan normalnya. Kebijakan privasi harus
     menyebutkannya.
   - Setelah pembatasannya berakhir, purge berikutnya membuang yang sudah lewat masanya.
2. **Upah orang yang dibatasi boleh dihitung dengan keputusan tercatat di setiap run**,
   seperti bagian 5, dengan alasan dan dasar hukum. Tanpa ini orangnya menunggu sampai
   pembatasannya berakhir, dan upah bisa terlambat.
3. **Komisi mengikuti aturan yang sama (#2462) sebelum penggajian bisa
   dinyalakan.** Sudah dibangun seperti bagian 5a.

Pemilik juga memilih dua jawaban ini pada 30 Desember 2026, lewat dialog pilihan, untuk layar
potongan 3.

4. **Tanda "Pemrosesan dibatasi" terlihat oleh setiap pembaca daftar** (daftar pengguna dan
   daftar tenaga kerja). Isinya hanya ya atau tidak: catatan dan alasannya tetap di balik izin
   `read` pada bagian 4.
5. **Catatan dan alasan pembatasan tetap ikut ke ekspor subjek** (bagian 6). Ini berbeda dengan
   teks bebas alasan keputusan komisi (bagian 5a), yang ditahan.

Pemilik memilih satu jawaban lagi pada 30 Desember 2026, lewat dialog pilihan, untuk surel
(#2463):

6. **Surel dicocokkan lewat alamat saat purge berjalan.** Baris surel menyebut alamat dan
   tidak menyebut orang. `email:queue:purge` menahan pesan yang sudah selesai, beserta
   percobaan kirimnya, bila `to_address` sama dengan identitas login atau identifier email
   milik orang yang pembatasannya `requested` atau `applied`. Kedua sisi dibandingkan tanpa
   spasi tepi dan dalam huruf kecil. Identifier yang sudah dihapus (soft delete) tetap
   dihitung. Pertanyaannya bagian dari tiap `DELETE`; bila tidak bisa dijawab, putaran tenant
   itu tidak menghapus apa pun.
   - Batas: surel yang dikirim ke alamat yang tidak lagi dimiliki orangnya, misalnya alamat
     login yang sejak itu diganti, tidak ditemukan dan dihapus menurut umur.
   - Batas: surel ke alamat bersama disimpan lebih lama, untuk siapa pun lagi surel itu.
   - Tidak dicakup: event provider dan penerima uji kirim tetap dihapus menurut umur. Yang
     memerlukan bukti itu memasang legal hold.
   - Role worker mendapat empat kolom identifier profil, dan kebijakan RESTRICTIVE hanya
     memperlihatkan baris email kepadanya (`sql/1280`).

Pemilik memilih satu jawaban lagi pada 30 Desember 2026, lewat dialog pilihan, untuk undangan
dan permintaan pendaftaran tanpa akun (#2463):

7. **Keduanya juga dicocokkan lewat alamat.** Undangan yang tidak pernah diterima (menunggu,
   kedaluwarsa, atau dicabut) dan permintaan pendaftaran tanpa akun (menunggu atau ditolak)
   tetap ada bila `login_identifier` sama dengan identitas login atau identifier email milik
   orang yang pembatasannya `requested` atau `applied`. Cara membandingkan, identifier yang
   dihapus lunak, dan `[erased]` sama seperti butir 6. Syaratnya bagian dari `DELETE`,
   sebelum `LIMIT`, dan dari hitungan dry run; bila tidak bisa dijawab, tidak ada yang
   dihapus.
   - Batas: baris untuk alamat yang tidak lagi dimiliki orangnya tidak ditemukan dan dihapus
     menurut umur.
   - Batas: baris untuk alamat bersama disimpan lebih lama, siapa pun lagi pemakainya.
   - Baris milik akun tidak dicocokkan lewat alamat: akun pada baris yang menentukan, dan
     penghapusan yang sudah selesai tetap meloloskannya.
   - Role worker mendapat satu kolom lagi, alamat yang diundang (`sql/1300`).

Pemilik memilih dua jawaban lagi pada 30 Desember 2026, lewat dialog pilihan, untuk
menuntaskan #2463:

8. **Catatan permintaan subjek data juga menunggu.** Tabelnya diarsipkan urut umur, jadi satu
   catatan yang ditahan akan menahan semua catatan yang lebih muda, milik siapa pun. Arsip
   sekarang menandai tiap baris yang sudah ditulisnya (`archived_at`, `sql/1320`), bukan
   mengingat satu titik waktu:
   - lintasan arsip mengambil baris yang boleh dihapus dan belum bertanda, dan purge hanya
     menghapus baris bertanda, jadi baris yang tidak pernah diarsipkan tidak pernah di-purge;
   - catatan yang ditahan, atau yang masih menunggu keputusan, dilewati sendiri dan
     diarsipkan pada run pertama setelah ia boleh dihapus;
   - tanda dipasang menurut primary key dalam transaksi yang mencatat manifest. Kegagalan
     sebelumnya berarti barisnya ditulis ke arsip sekali lagi, bukan hilang;
   - pertanyaannya bagian dari pernyataan yang memilih, menandai, dan menghitung; bila tidak
     bisa dijawab, tidak ada yang diarsipkan atau dihapus;
   - lantai basis data menahan `awcms_worker` menghapus catatan tanpa tanda atau yang masih
     menunggu keputusan. Penjaga usulan retensi sekarang hanya berjalan untuk kolom yang
     dinilainya, jadi penandaan tidak menyentuhnya;
   - akun menahan catatan tentang orang yang dibicarakannya, bukan tentang orang yang meminta
     atau memutuskan. Catatan yang diarsipkan sebelum perubahan ini ditulis sekali lagi.
9. **Baris yang tidak terikat ke orang tanpa aturan identitas baru berada di luar cakupan.**
   Ini mencakup baris yang hanya memuat nomor telepon, atau hash atau salinan terenkripsi
   nomor atau alamat (pesan WhatsApp tanpa profil, jendela layanan, tanda terima webhook,
   permintaan media, langganan balasan, laporan dan telemetri penyalahgunaan, kiriman formulir
   situs), event provider surel dan penerima uji kirim, kunjungan dan komentar anonim beserta
   total kunjungan harian, kontak dan percakapan kanal obrolan tanpa profil, prospek dan tugas
   tanpa tautan, surel dan alamat yang tidak lagi dimiliki orangnya, serta log dan antrean
   teknis. Semuanya tetap dihapus menurut umur. **Jalan keluar:** legal hold menyimpan baris
   seperti itu. Ia berlaku untuk seluruh tabel, bukan satu orang, dan harus dilepas manual.
10. **Hibah akses delegasi, instance workflow, dan riwayatnya berada di luar cakupan karena
    alasan lain.** Barisnya menyebut akun, jadi bisa diikat ke orang, tetapi barisnya catatan
    kewenangan dan catatan siapa bertindak, bukan data tentang orang itu. Semuanya tetap
    dihapus menurut umur. **Jalan keluar:** legal hold pada deskriptor lifecycle tabelnya
    menyimpannya. Tabel tanpa deskriptor lifecycle memerlukan legal hold seluruh tenant.
11. **Prospek tujuan sebuah penggabungan juga menunggu.** Sapuan dan pemberitahuannya membaca
    catatan penggabungan: selama penggabungan belum dibatalkan, orang dibatasi yang tertaut
    pada prospek yang diserap juga menahan prospek tujuannya (`sql/1321`). Penggabungan yang
    dibatalkan tidak menahan apa pun. Dua prospek yang diserap ke satu prospek tujuan tidak
    saling menahan: tautan pada salah satunya menahan prospek itu dan tujuannya, bukan yang
    lain. Keputusan 30 Desember 2026 dicatat di
    [#2463](https://github.com/ahliweb/awcms/issues/2463#issuecomment-8214125660).

Pemilik memilih satu jawaban lagi pada 2 Januari 2027, lewat dialog pilihan, untuk
[#1397](https://github.com/ahliweb/awcms/issues/1397):

12. **Pembatasan juga menahan tiga riwayat yang diarsipkan:** event penugasan business scope,
    transisi status tenant, dan replay event. Setiap akun yang disebut sebuah baris
    menahannya, termasuk yang hanya bertindak. Untuk sekarang berkas arsipnya disimpan tanpa
    batas waktu.

    Dua jawaban pemilik lagi pada 2 Januari 2027, lewat dialog pilihan:
    - **Kolom pelaku ikut menahan** (`actor_tenant_user_id`, `requested_by`), bersama pemegang
      penugasan di balik sebuah event. Ini berbeda dari butir 10, hanya untuk ketiga tabel
      ini. Tanpa itu dua tabelnya, yang tidak menyebut orang lain, tidak akan pernah ditahan.
    - **Diterima:** lewat dry run, admin tenant mungkin dapat mengenali bahwa seorang operator
      platform tertentu punya permintaan pembatasan yang terbuka. Catatan dan alasannya tidak
      ditampilkan.

    Cara butir 12 dibangun:
    - Registry data subjek sudah mengklasifikasikan kolom pelaku sebagai milik orangnya
      (`subject`).
    - Baris yang ditahan tidak disalin ke arsip dan tidak dihapus, dan dry run menghitungnya
      sebagai ditahan. Syaratnya bagian dari setiap pernyataan, sebelum `LIMIT`-nya. Bila tidak
      dapat dijawab, tidak ada baris tabel itu yang diarsipkan atau dihapus. Tidak ada lantai
      database untuk syarat ini.
    - Permintaan yang dicatat saat sebuah pass arsip sedang berjalan masih mungkin mendapati
      barisnya sudah disalin ke arsip. Barisnya tidak dihapus.
    - Operator yang mengubah status tenant adalah akun tenant platform, dan pembatasannya
      dicatat di sana. Job membacanya dengan konteks dan kunci retensi tenant itu, hanya untuk
      akun yang disebut barisnya.
    - Akun yang tidak ditemukan mempertahankan barisnya. Akun yang penghapusannya sudah selesai
      tidak.

## Konsekuensi

- **Positif:** sebuah permintaan bisa dijawab tepat waktu dan jawabannya bisa dibuktikan.
  Setiap celah disebut di tempat keputusan diambil.
- **Negatif:** di versi pertama sebagian besar pemrosesan masih harus dihentikan manual.
- **Negatif:** data orang yang dibatasi disimpan lebih lama dari masa simpan normalnya.
- **Negatif:** orang yang sudah diberi tahu soal penghapusan lalu meminta pembatasan tidak
  diberi tahu lagi. Profil dihapus pada run pertama setelah pembatasannya berakhir, lebih
  lambat dari tanggal di emailnya; akun masih menunggu persetujuan.
- **Negatif:** pembatasan tidak punya tanggal akhir dan bisa terlupakan. Layarnya
  menampilkan umurnya.
- **Negatif:** satu kueri tambahan saat absen, hanya di tempat bukti lokasi menyala.
- **Negatif (komisi):** permintaan antre yang menunggu berbulan-bulan dinilai dengan aturan
  yang berlaku saat ia dicatat. Aturan yang di-retire tanpa pengganti, atau hubungan kerja yang
  dihapus, selama pembatasan membuatnya berakhir `refused`. Ia masuk daftar pengecualian dan
  dihapus beserta jumlah dasarnya setelah masa simpan normal baris yang ditolak (bawaan 90
  hari).
- **Negatif (komisi):** permintaan yang menunggu ikut dihitung dalam batas 10.000 baris hidup
  per tenant. Pembatasan atas orang bervolume besar bisa membuat intake seluruh tenant menjawab
  `full`; alarm umur antrean tidak menghitung baris yang menunggu, dan jumlah yang menunggu
  hanya tampil lewat API.
- **Rollback:** kembalikan perubahannya. Tabelnya tetap sebagai catatan.

## Alternatif yang ditolak

- **Jenis permintaan tambahan di `awcms_subject_requests`:** tabel itu menyebut akun, jadi
  karyawan tanpa login tidak bisa punya permintaan, dan tidak ada langkah pencabutan.
- **Kolom ya atau tidak di profil:** tanpa riwayat, alasan, atau jam.
- **Menerapkan otomatis setelah 72 jam:** pengendali harus menimbang permintaannya, dan
  pembatasan bisa menghentikan upah.
- **Membangun semua modul yang harus bertanya sekaligus:** pemakaian pertamanya jadi jauh
  lebih lama. Daftarnya membuat selisihnya tetap terlihat.

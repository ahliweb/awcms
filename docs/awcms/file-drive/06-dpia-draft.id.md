🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](06-dpia-draft.md)

<!-- i18n-source-hash: sha256:b2d0e587dd765452794cd54ce22e15430d03f1810d7a24fe256152dec5549e58 -->

# 06. Draf DPIA — file drive (`file_drive`), irisan pertama

> **Status: DRAF, belum ditandatangani.** Mengikuti
> [`../templates/privacy-analysis-template.id.md`](../templates/privacy-analysis-template.id.md)
> dan [`../privacy-analysis.id.md`](../privacy-analysis.id.md) tingkat repo. Ia
> menjawab apa yang akan dipegang oleh **desain** dan di mana repo menegakkan
> batas. Ia **tidak** menjawab pertanyaan hukum yang hanya dapat dijawab instansi,
> operator, dan penasihat hukum (bagian 7), dan bukan nasihat hukum. **Tidak ada
> undang-undang, pasal, regulator, masa retensi, atau bentuk pemberitahuan yang
> dikutip di sini**: tidak ada yang diverifikasi ke sumber primer resmi, sehingga
> masing-masing adalah pertanyaan terbuka untuk tinjauan hukum (OQ-3, OQ-32
> sampai OQ-35). Tidak ada yang di sini disetujui pengendali, DPO, atau penasihat
> hukum. Hari ini tidak ada kode atau data `file_drive`; setiap pernyataan
> menggambarkan niat desain.

- **Issue:** belum ada (PR #2179 membawa langkah 1 dan 2) · **Tanggal:**
  2026-12-17 · **Penulis:** agent rekayasa
- **Kelas perubahan:** modul baru (alur penuh 1 sampai 12, keputusan pemilik 1
  sampai 7 tanggal 2026-12-17).
- Indeks: [README](README.id.md). Kebutuhan: [01-prd.md](01-prd.id.md). Kontrol
  teknis: [berkas 05](05-threat-model.id.md). Berkas 02 sampai 04 paket ini datang
  pada langkah alur 4 sampai 8.
- **Status bukti.** Tidak ada instansi yang diwawancarai dan tidak ada inventaris
  berkas. Setiap pernyataan tentang apa yang disimpan instansi adalah **asumsi**
  (`A-n`, dinomori lanjutan dari A-1 sampai A-8 di PRD) yang harus divalidasi
  dengan tiap instansi (OQ-2). Tidak ada statistik, nama instansi, wawancara, atau
  kutipan yang dikarang di sini.

Instans DPIA suatu deployment tertentu (instansi bernama, host-nya, dan
kepemilikan datanya yang konkret) disimpan di dokumentasi privat organisasi yang
men-deploy. Berkas ini adalah draf generik untuk modul.

## 1. Data pribadi apa yang akan ada di sistem?

Modul menyimpan **berkas instansi**, yang maknanya tidak dapat diperiksa modul.
Apakah sebuah berkas memuat data pribadi adalah fakta tentang dokumen instansi
(OQ-2), bukan tentang kode.

| Asumsi | Pernyataan yang harus divalidasi                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A-9    | Dokumen instansi dapat menyebut atau menggambarkan orang: staf, warga, pasien, pemohon (nama, alamat, nomor identitas, kontak, foto, tanda tangan).                                              |
| A-10   | Sebagian dokumen dapat memuat **data kesehatan** (pengguna pertama dapat berupa kantor pemerintah bidang kesehatan), kategori khusus yang butuh kelas dan penanganan paling ketat (OQ-2, OQ-33). |
| A-11   | Dokumen administrasi kepegawaian dapat disimpan, sehingga staf juga adalah subjek data.                                                                                                          |
| A-12   | Sebagian dokumen dapat menyangkut anak di bawah umur.                                                                                                                                            |
| A-13   | Nama berkas dan folder sering memuat nama orang (praktik umum, tidak diukur).                                                                                                                    |
| A-14   | Penerima tautan publik anonim; sistem hanya mengetahui alamat dan id tautan.                                                                                                                     |
| A-15   | Instansi menerima bahwa akses staf ke berkas diaudit (pertanyaan privasi staf, OQ-36).                                                                                                           |
| A-16   | Tidak ada fitur AI yang menyentuh berkas pada irisan ini; data pribadi tidak pernah masuk konteks AI.                                                                                            |

| Data                                                                        | Di mana (diusulkan)                             | Dari siapa                           | Dilihat siapa                                                                        |
| --------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------ |
| **Isi berkas** (kelas apa pun, mungkin data kategori khusus)                | object storage (kelas data pribadi terenkripsi) | pengunggah (staf instansi, aplikasi) | yang diberi akses; **bukan** administrator secara bawaan (diusulkan, OQ-29)          |
| Nama berkas dan folder, pohon, tipe, ukuran, hash, stempel waktu            | tabel `awcms_file_drive_*` (nama diusulkan)     | pengunggah                           | yang boleh melihat node; nama diklasifikasi data pribadi bila mengidentifikasi orang |
| Siapa memiliki, membagikan, membuka, mengubah, menghapus sebuah node        | tabel berbagi dan audit, `recordAuditEvent`     | turunan                              | auditor dan administrator instansi, dengan aturan akses yang ditetapkan di langkah 6 |
| Identitas user tenant (nama, alamat login) sebagai pemilik atau aktor       | baris `identity_access` yang sudah ada, dirujuk | sudah ada di basis                   | sudah diatur `../privacy-analysis.id.md` bagian 2.1                                  |
| Identitas service account dan kredensial untuk aplikasi terintegrasi        | baris kredensial mesin yang sudah ada, dirujuk  | administrator instansi               | administrator; hanya hash rahasia kredensial                                         |
| Catatan tautan publik (hash rahasia, kedaluwarsa, hash kata sandi opsional) | tabel tautan (diusulkan)                        | pembagi                              | sistem; pembagi melihat tautan, tidak pernah lagi melihat rahasianya                 |
| Alamat jaringan pemanggil atau pengunjung tautan                            | state pembatas laju dan log saja                | jaringan                             | pembatas laju dan operator; **tidak disimpan di baris bisnis** (diusulkan)           |
| Vonis pemindai                                                              | baris versi berkas                              | pemindai                             | sistem dan administrator                                                             |
| Thumbnail dan pratinjau turunan                                             | object storage                                  | diturunkan dari isi                  | audiens yang sama dengan node sumber                                                 |
| Domain event dan baris outbox (pengenal dan state minimum)                  | outbox                                          | turunan                              | konsumen terdaftar di AsyncAPI; tanpa nama (berkas 05, T-41)                         |

**Tidak dikumpulkan, menurut desain:** tidak ada yang diekstrak, diindeks, atau
dianalisis dari isi pada irisan pertama (hanya pencarian nama, FR-20; tanpa OCR,
tanpa pencarian isi). Tidak ada enkripsi ujung ke ujung, sehingga aplikasi
operator dapat membaca isi (keputusan pemilik 4); lihat berkas 05, T-50 dan T-64.

## 2. Subjek data, tujuan, dan keperluan

**Subjek data (diasumsikan):** staf instansi yang mengunggah dan berbagi; orang
yang disebut dalam dokumen (warga, pasien, pemohon, staf, anak di bawah umur);
penerima eksternal tautan publik; staf aplikasi terintegrasi yang bertindak lewat
service account. Orang yang disebut dalam dokumen tidak akan tahu sistem ini ada,
itulah sebabnya pengendali (instansi) memikul pemberitahuan dan penanganan hak
(bagian 6).

| Tujuan                                                                            | Data yang dibutuhkan             | Bukan tujuan                                      |
| --------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------- |
| Menyimpan, menata, dan menemukan berkas instansi di bawah kendalinya              | isi, nama, pohon                 | analitik atas staf atau orang yang ada di dokumen |
| Berbagi berkas di dalam instansi dan, bila diizinkan, dengan instansi lain (OQ-7) | catatan berbagi, identitas       | berbagi di luar jalur yang diputuskan             |
| Pulih dari kesalahan (sampah, 10 versi)                                           | versi, tombstone                 | pengarsipan tanpa batas atas setiap draf          |
| Melindungi dari bahaya (pindai malware, audit, pembatas laju)                     | vonis, audit, alamat jaringan    | memprofil pengguna; memantau staf melebihi audit  |
| Membiarkan aplikasi lain menyimpan dan membaca berkas lewat satu API              | identitas service account, audit | mengumpulkan data tentang pengguna aplikasi itu   |

Catatan proporsionalitas:

- Modul perlu menyimpan isi untuk bekerja; ia **tidak** perlu membacanya, dan
  desain menghindari membacanya (tanpa indeks isi, tanpa pratinjau tipe tidak
  aman, administrator tanpa baca implisit, diusulkan di OQ-29).
- Storage self-hosted di host milik instansi sendiri, tanpa storage pihak ketiga,
  adalah pilihan privasi utama yang sudah diambil pemilik (keputusan 3): ia
  menghilangkan satu penerima (penyedia cloud) dan satu transfer. Ia tidak
  menghilangkan operator.
- **Tautan publik** adalah kelas penerima terluas. Ia dibatasi kedaluwarsa, kata
  sandi opsional, batas unduh, plafon kelas, dan pencabutan (FR-12, FR-13), dan
  tidak pernah ditawarkan untuk kelas data pribadi.
- Apakah instansi sebaiknya menyimpan berkas itu sama sekali, dan di kelas mana,
  adalah keputusan instansi (OQ-2).

## 3. Berapa lama disimpan, dan apa yang menghapusnya?

Setiap tabel baru butuh deskriptor `dataLifecycle` pada migrasi yang sama, dijaga
`data-lifecycle:table-coverage:check` (ADR-0037, `../data-lifecycle.id.md`). Draf
ini **tidak menyalin angka retensi**; PRD pun tidak menetapkannya. Aturan retensi
arsip pemerintah adalah pertanyaan hukum terbuka (OQ-3).

| Data                                | Yang dikatakan desain                                                                                                                                                                                                                                                   | Kebutuhan    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Berkas hidup dan versi aktifnya     | Disimpan selama node ada dan ruang aktif.                                                                                                                                                                                                                               | FR-15        |
| Versi lebih awal                    | Paling banyak 10 per berkas (yang aktif ditambah sembilan); versi ke-11 memangkas yang tertua lewat tombstone, audit, dan job penghancuran byte; legal hold memblokir prune. Apakah 10 cocok untuk semua kelas dan apakah batas umur diperlukan terbuka (OQ-15, OQ-17). | FR-15, FR-26 |
| Sampah                              | Hapus memindahkan ke sampah; purge hanya oleh job terjadwal setelah periode yang ditetapkan tenant, tunduk pada legal hold. Dihitung ke kuota sampai di-purge.                                                                                                          | FR-17, FR-19 |
| Jeda sebelum byte dihancurkan       | Tidak ditetapkan. Jeda melindungi dari kesalahan dan pembanjiran versi dan bertentangan dengan permintaan seseorang untuk menghapus; pemilik memutuskan (OQ-26).                                                                                                        | FR-26        |
| Turunan (pratinjau, thumbnail)      | Mengikuti node sumber dan dihapus bersamanya.                                                                                                                                                                                                                           | FR-21        |
| Catatan tautan publik               | Kedaluwarsa wajib; catatan yang kedaluwarsa dan dicabut mengikuti deskriptor siklus hidup (nilai terbuka).                                                                                                                                                              | FR-12        |
| Event audit dan baris outbox        | Retensi menurut siklus hidup yang sudah ada untuk tabel itu dan aturan audit; audit akses staf sendiri adalah data pribadi (OQ-36).                                                                                                                                     | FR-22, FR-31 |
| Catatan idempotensi                 | Pendek, terbatas, per aktor (berkas 05, T-38).                                                                                                                                                                                                                          | FR-29        |
| **Cadangan** (basis data dan objek) | **Menyimpan data yang dihapus sampai kedaluwarsa.** Siapa yang mengoperasikan, berapa lama disimpan, dan apakah ada yang meninggalkan host terbuka (OQ-14, OQ-31). Cadangan kelas data pribadi tetap ciphertext dan cincin kunci di-escrow terpisah (berkas 05, T-51).  | NFR-08       |
| Legal hold                          | Mengalahkan retensi dan memblokir prune dan purge; pelepasan butuh orang kedua (ADR-0037).                                                                                                                                                                              | FR-17, FR-26 |

- "Selamanya" bukan kelas retensi di sini; tabel tanpa kelas yang diputuskan
  memblokir migrasinya lewat gerbang.
- Purge yang menghancurkan byte tidak dapat dibalik pada backend tanpa versioning
  objek; pemulihan lalu bergantung pada cadangan (berkas 05, T-45).

## 4. Siapa yang dapat melihatnya, dan ke mana ia pergi?

- **Di dalam tenant:** RLS `FORCE`, ABAC default-deny, pemeriksaan tingkat objek
  pada setiap rute (berkas 05, T-23). Aturan izin dan keterlihatan adalah matriks
  langkah 6; belum ada. Apakah administrator boleh membaca isi terbuka (OQ-29).
- **Antar instansi:** tidak diizinkan kecuali pemilik memutuskan (OQ-7). Bila
  diizinkan, mekanismenya ADR-0090 (user tenant nyata dengan masa berlaku di
  tenant tujuan), yang menjadikan instansi penerima pengendali atas salinan
  aksesnya sendiri, dan siapa pengendali berkas yang dibagikan adalah pertanyaan
  hukum (OQ-32).
- **Aplikasi terintegrasi:** hanya bertindak sebagai service account-nya sendiri
  (OQ-19); berkas dan metadatanya sampai ke sistem milik aplikasi itu, tempat
  kendali instansi berakhir. Instansi memutuskan aplikasi mana yang diaktifkan
  (OQ-18).
- **Tautan publik:** penerima anonim menerima satu berkas `clean` di bawah plafon
  kelas sampai tautan kedaluwarsa atau dicabut; tidak ada yang mencegah orang itu
  menyalinnya.
- **Operator dan host:** siapa pun yang memegang root di host deployment dan cincin
  kunci dapat membaca isi; desain tidak menyembunyikan isi dari operator (berkas
  05, T-50, T-64). Siapa orang-orang itu belum diketahui (OQ-11).
- **Backend storage dan pemindai:** keduanya berjalan di host instansi dan
  menerima byte berkas; tidak ada yang merupakan organisasi terpisah dalam desain.
  Penyedia perangkat lunak backend tidak menerima apa pun kecuali telemetri atau
  pembaruan diaktifkan; ini tidak diverifikasi untuk kandidat mana pun (OQ-5).
- **Event dan webhook:** domain event membawa pengenal, bukan nama; webhook keluar
  adalah P1 dan belum diputuskan (OQ-20). Tujuan webhook adalah penerima.
- **Fitur AI:** tidak ada. Isi, nama, dan metadata berkas tidak pernah masuk
  konteks AI (A-16).

## 5. Transfer

Menurut desain, modul tidak mengirim apa pun ke pihak ketiga: storage self-hosted
di host instansi, tanpa Cloudflare R2 dan tanpa object store pihak ketiga
(keputusan pemilik 3). Itu **pernyataan desain, bukan fakta terukur**: lokasi
fisik host deployment, penempatan lingkungan staging (OQ-13), dan setiap cadangan
atau replika luar-host (OQ-14, OQ-31) adalah fakta penerapan yang hanya dapat
dinyatakan operator host. Replika luar-host, cadangan cloud, webhook keluar, atau
storage milik aplikasi terintegrasi masing-masing akan menjadi transfer yang tidak
dibersihkan oleh draf ini.

## 6. Redaksi, log, dan hak subjek data

**Redaksi.** Nama kunci baru harus tercakup daftar redaksi repo
(`src/modules/_shared/redaction.ts`); nama yang tidak cocok pola apa pun tidak
diredaksi. Irisan implementasi harus menambah paling sedikit nama berkas dan
folder, path, tiket, rahasia tautan, URL presigned, kunci terbungkus, detail
pemindai, dan target berbagi. Baris audit membawa pengenal dan nilai tersamar;
alasan audit dicatat, bukan isinya. Reverse proxy tidak boleh mencatat query
string tautan, tiket, atau presigned (berkas 05, T-71).

**Hak subjek data.** Repo menjawab subjek data **per tenant**, dan subjeknya
adalah user tenant (ADR-0094); penghapusan menganonimkan secara bawaan, dan
`retain_under_obligation` ada untuk baris yang tidak boleh hilang (ADR-0094,
ADR-0108). Untuk modul ini tersisa empat celah jujur, tidak ada yang diselesaikan
di sini:

1. **Orang yang disebut di dalam dokumen bukan user tenant.** Registri data subjek
   (`subject-data:registry:check`) mencakup data user tenant. Warga atau pasien
   yang disebut di isi sebuah berkas tidak dapat ditemukan lewat registri itu;
   menemukannya berarti mencari berkas milik instansi sendiri menurut nama dalam
   batas yang boleh dilihat peran pemohon, dan itu proses yang harus ditetapkan
   pengendali (OQ-32, OQ-34).
2. **Menghapus isi berkas bukan anonimisasi kolom.** Penghancuran byte berjalan
   lewat job prune dan purge, dengan pemeriksaan hold-nya, dan tidak dapat
   menjangkau versi lain, turunan, dan cadangan tanpa kebijakan yang dinyatakan
   (OQ-34).
3. **Penghapusan bertentangan dengan retensi arsip dan legal hold.** Produk harus
   menyatakan bahwa berkas yang di-hold atau wajib disimpan menurut hukum tidak
   dihapus atas permintaan, alih-alih berpura-pura sebaliknya (OQ-3).
4. **Nama berkas dapat berupa data pribadi** di basis data dan cadangannya, di
   luar enkripsi isi (OQ-30).

Setiap tabel baru juga butuh entri di registri dan gerbang cakupan data subjek
pada irisan implementasi, menjawab kedua pertanyaan ADR-0108 (boleh diserahkan ke
subjek; harus dihancurkan oleh penghapusan).

## 7. Yang hanya dapat dijawab instansi, operator, dan penasihat hukum

Didaftar supaya tidak ada yang mengira templat sudah menjawabnya (OQ-32 sampai
OQ-35):

- **dasar hukum** untuk tiap tujuan dan aturan mana yang berlaku untuk arsip
  pemerintah dan data kesehatan (OQ-32, OQ-33). Tidak ada regulasi yang dikutip
  sampai penasihat hukum memverifikasinya di sumber resmi;
- **peran**: instansi sebagai pengendali berkasnya, operator sebagai prosesor atau
  pengendali platform, pemilik host, dan vendor backend storage mana pun, beserta
  perjanjian pemrosesan yang mengikutinya (OQ-32);
- **kewajiban retensi dan arsip** dan siapa yang boleh menghapus (OQ-3);
- **permintaan penghapusan dan akses**: siapa menerimanya, bagaimana orang yang
  disebut dalam dokumen ditemukan, dan bagaimana penghapusan bertemu retensi,
  sampah, versi, dan cadangan (OQ-34);
- **DPO** atau pejabat penanggung jawab, apakah DPIA formal diperlukan untuk
  penerapan ini, siapa yang menandatangani, serta jalur **pemberitahuan
  kebocoran** dan tenggatnya (OQ-35);
- **privasi staf**: apakah mencatat siapa membuka berkas mana dapat diterima bagi
  staf dan di bawah aturan apa (OQ-36);
- **transfer**: di mana cadangan dan replika disimpan (OQ-14, OQ-31).

## 8. Langkah pengamanan

Kontrol teknis ada di [berkas 05](05-threat-model.id.md); tabel ini menunjuk ke
sana dan tidak mengulanginya.

| Langkah (niat desain)                                                | Di mana                                        |
| -------------------------------------------------------------------- | ---------------------------------------------- |
| Isolasi tenant, otorisasi default-deny, pemeriksaan tingkat objek    | FR-03, FR-25; berkas 05 T-23                   |
| Pindai malware sebelum disajikan, fail-closed                        | FR-06; berkas 05 T-01, T-02                    |
| Enkripsi per dokumen dan tiket sekali pakai untuk kelas data pribadi | FR-07; berkas 05 T-14, T-50 sampai T-55        |
| Batas tautan publik dan plafon kelas                                 | FR-12, FR-13; berkas 05 T-27 sampai T-31       |
| Akses mesin dibatasi service account, CIDR, dan plafon               | FR-27 sampai FR-31; berkas 05 T-35 sampai T-40 |
| Audit tanpa rahasia atau nama; redaksi                               | FR-10, NFR-12; berkas 05 T-71, T-72            |
| Pemisahan storage dan staging; bukti cadangan dan restore            | NFR-07, NFR-08; berkas 05 T-58 sampai T-63     |

## 9. Daftar risiko

Kemungkinan adalah penilaian draf tanpa bukti, untuk ditinjau ulang pada lintasan
kedua langkah 3 di gerbang 9.

| Risiko                                                                                        | Kemungkinan (draf)   | Dampak | Mitigasi                                                                                                             | Risiko sisa            |
| --------------------------------------------------------------------------------------------- | -------------------- | ------ | -------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Data kategori khusus (kesehatan) tersimpan di ruang kelas lebih rendah atau karena kekeliruan | sedang               | tinggi | kelas dari plafon ruang, pemetaan kelas per instansi, pelatihan; tidak dapat dideteksi otomatis                      | tinggi (OQ-2, OQ-33)   |
| Pengungkapan lewat kompromi host yang memegang cincin kunci, atau oleh operatornya            | rendah sampai sedang | tinggi | kustodi cincin, isolasi, tanpa baca implisit administrator, audit; enkripsi sisi server tidak dapat menghilangkannya | tinggi (OQ-11, OQ-28)  |
| Paparan lintas instansi atau lintas tenant lewat cacat berbagi atau otorisasi                 | rendah               | tinggi | RLS FORCE, chokepoint, uji mutasi dan terikat peran                                                                  | rendah                 |
| Tautan publik diteruskan atau bocor                                                           | sedang               | sedang | kedaluwarsa, kata sandi opsional, plafon kelas, batas, pencabutan, tidak pernah untuk kelas data pribadi             | sedang (OQ-25)         |
| Retensi berlebih (versi, sampah, cadangan menyimpan lebih dari yang diperlukan)               | sedang               | sedang | deskriptor per tabel; batas 10 versi; job purge; kebijakan cadangan                                                  | terbuka (OQ-3, OQ-14)  |
| Retensi kurang: memangkas atau purge arsip yang diwajibkan hukum                              | rendah sampai sedang | tinggi | legal hold, tanpa bawaan purge sampai OQ-3, batas khusus kelas bila perlu                                            | terbuka (OQ-3, OQ-15)  |
| Permintaan penghapusan tidak dapat dipenuhi untuk versi, turunan, atau cadangan               | sedang               | sedang | kebijakan yang dinyatakan, jalur purge, kedaluwarsa cadangan                                                         | terbuka (OQ-34)        |
| Nama berkas memaparkan data pribadi di daftar, log, event, atau cadangan                      | sedang               | sedang | nama di luar log dan event, klasifikasi data pribadi, nama terenkripsi bila diputuskan                               | terbuka (OQ-30)        |
| Catatan akses staf dipakai untuk pemantauan melebihi tujuan audit                             | rendah               | sedang | akses audit dibatasi, tujuan dinyatakan, kebijakan instansi                                                          | terbuka (OQ-36)        |
| Data hilang tanpa pemulihan (kegagalan backend, cincin kunci hilang, bug purge)               | rendah sampai sedang | tinggi | versi dan hash di PostgreSQL, cincin di-escrow, operator cadangan, bukti restore                                     | tinggi (OQ-14)         |
| Aplikasi terintegrasi mengumpulkan berlebihan atau membocorkan berkas yang dapat dibacanya    | sedang               | tinggi | cakupan dan plafon per kredensial, kuota sendiri, audit per kredensial, instansi memilih aplikasinya                 | terbuka (OQ-19, OQ-22) |

## 10. Konsultasi yang diperlukan

Belum dilakukan; draf menyebut siapa yang harus ditanya. DPO atau pejabat
penanggung jawab instansi dan petugas arsip (retensi, data kesehatan, peran);
penasihat hukum (dasar hukum, transfer, penghapusan, jalur kebocoran); operator
host (isolasi, kapasitas, cadangan, siapa memegang root); pemeriksa keamanan
(kustodi kunci, pemindai); pengguna instansi yang mewakili pada langkah 4 (kelas,
kebiasaan berbagi). Subjek data yang disebut di dalam dokumen tidak dapat
dikonsultasi satu per satu; instansi berbicara untuk mereka.

## 11. Pengesahan

Bagian ini tetap kosong sampai manusia mengisinya: nama pengendali atau DPO,
tanggal tinjauan penasihat hukum, keputusan (disetujui, disetujui dengan syarat,
ditolak), syarat. **Pengesahan kosong adalah keadaan yang benar untuk draf ini.**
Adendum per penerapan untuk instansi bergaya gerbang payroll
(`../dpia-addenda/`) adalah keputusan pemilik terpisah dan tidak diambil di sini.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](02-ux-flows.md)

<!-- i18n-source-hash: sha256:81a1d6ed1aa4fde1aaaf5b2fc608bc16a9e526fb47d0ada9dc65c4e039a0ec92 -->

# 02. Alur UX — File drive (`file_drive`), irisan pertama

Langkah alur 4 (UX sebelum model data, ADR-0156). Aturan dan token:
[`../14_ui_ux_design_system.md`](../14_ui_ux_design_system.md) (enam templat
halaman, empat belas aturan layar, pola state wajib, WCAG 2.2 AA). Contoh kerja
dengan format yang sama: [`../billing-payments/02-ux-flows.md`](../billing-payments/02-ux-flows.md).
Kebutuhan: [01-prd.md](01-prd.id.md). Ancaman: [05-threat-model.md](05-threat-model.id.md).
Indeks: [README](README.id.md).

> **Status validasi: BELUM DIVALIDASI. Belum ada sesi yang berlangsung.** Ini
> adalah **sketsa tertulis** (fidelitas terendah). Tidak ada prototipe yang bisa
> diklik, tidak ada uji kegunaan yang dijalankan, tidak ada partisipan yang
> direkrut, dan **tidak ada temuan `UXT-*`** (repo belum punya templat atau skema
> ID untuk itu, lihat `alur-pengembangan.md` langkah 4). Setiap kebutuhan
> pengguna di balik alur ini adalah asumsi (`A-n`, lihat PRD dan draf DPIA). Pada
> alur v2 langkah 4 yang belum tervalidasi adalah penghalang gerbang 9; berkas ini
> menyatakannya supaya tidak ada yang membacanya sebagai "UX tervalidasi". Bagian
> 10 adalah **rencana**, bukan hasil: tidak memuat hasil, kutipan, atau angka dari
> sesi mana pun. Yang harus dilakukan manusia: memilih instansi pilot dan
> partisipan (OQ-1), menjalankan putaran, mencatat temuan menurut ID dan tingkat
> keparahan, lalu merevisi berkas ini sebelum berkas 03 dibekukan.

Nama produk yang tampil di UI dan di judul dokumen dipilih per deployment
(keputusan pemilik 8, 2026-12-17); berkas ini memakai placeholder
`<nama aplikasi>` (contoh judul "<nama aplikasi> — manajemen berkas").
Identifier kode tetap `file_drive`. Lingkungan dan domain bersifat spesifik
deployment dan disimpan di dokumentasi privat organisasi yang men-deploy (PRD
bagian 5.9), sehingga keterjangkauan layar tidak diklaim di sini.

Semua identifier (ID layar, nama permission, rute) bersifat **usulan** dan
berbahasa Inggris AS; langkah 5, 6, dan 8 yang memutuskannya. Teks UI menghadap
pengguna dan berbahasa Indonesia lebih dulu dengan cermin Inggris lewat katalog
i18n (NFR-09); contoh teks di bagian 8 adalah panduan, bukan teks final.

## 1. Permukaan dan lokasinya

| Permukaan                       | Repo                                                                               | Teknologi                    | Autentikasi                                 |
| ------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------- |
| Layar drive (pengguna instansi) | `awcms`, di `/admin/file-drive/*` (rute usulan)                                    | Astro SSR, `loadAdminScreen` | Sesi + permission + ABAC                    |
| Manajemen kredensial mesin      | `awcms`, `/admin/machine-credentials` yang sudah ada, plus satu tampilan baca-saja | Astro SSR                    | Sesi + permission (step-up untuk perubahan) |
| Halaman penerima tautan publik  | `awcms` (halaman minimal; rute dan pembawa rahasia diputuskan OQ-23)               | Astro SSR                    | Rahasia tautan, kata sandi opsional         |

Pengguna instansi adalah profil **Admin operasional** pada cangkang admin
bersama (design system, _Two role profiles in one shell_): entri Drive berada di
menu domain, tidak pernah di menu System, dan hanya muncul untuk principal yang
memegang permission `file_drive.*` serta selama modul aktif untuk tenant
(FR-23). Entri navigasi ditambahkan **dalam perubahan yang sama dengan
halamannya**, tidak pernah sebelumnya (AGENTS.md). Menyembunyikan entri hanya
presentasi; otorisasi ditegakkan server (FR-03, FR-27).

```mermaid
flowchart TD
    Home[FD-01 Beranda drive] --> Browser[FD-02 Penjelajah folder]
    Browser --> Upload[FD-03 Panel unggah]
    Browser --> Detail[FD-04 Detail berkas]
    Browser --> Share[FD-05 Dialog berbagi]
    Browser --> Trash[FD-06 Tempat sampah]
    Home --> Search[FD-07 Pencarian]
    Home --> Settings[FD-08 Pengaturan ruang]
    Settings --> Apps[FD-09 Aplikasi]
    Detail --> Versions[Tab Versi]
    Share --> Links[Tab Tautan publik]
    Links -.-> Recipient[FP-01 Halaman tautan]
```

Diagram menunjukkan bagaimana layar saling terhubung; garis putus-putus adalah
permukaan lain yang dipakai orang di luar instansi.

## 2. Inventaris layar

Templat adalah T1 sampai T6 design system. Komponen (`C-xx`) muncul di beberapa
layar.

| ID    | Layar                                    | Templat         | Tugas utama                                                                                                                  | Permission (usulan)                                           |
| ----- | ---------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| FD-01 | Beranda drive dan daftar ruang           | T1              | Melihat ruang tempat saya menjadi anggota, pemakaian, dan hal yang butuh perhatian (pemindaian gagal, karantina).            | `file_drive.space.read`                                       |
| FD-02 | Penjelajah folder                        | T1              | Breadcrumb, daftar folder dan berkas, buat, ganti nama, pindah, buka, pilih.                                                 | `file_drive.node.read`, `.write`                              |
| FD-03 | Panel dan dialog unggah                  | T4 (bertahap)   | Memilih berkas, melihat kelas dan konflik, mengirim secara dapat dilanjutkan, melihat `pending_scan`, coba lagi atau batal.  | `file_drive.node.write`                                       |
| FD-04 | Panel detail berkas                      | T3              | Metadata, kelas data, status, tab: Detail, Versi (dengan pemulihan), Berbagi, Aktivitas.                                     | `file_drive.node.read`, `file_drive.version.read`, `.restore` |
| FD-05 | Dialog berbagi                           | T5              | Menambah pengguna dan grup sebagai penonton atau penyunting, mengubah atau menghapus; tab tautan publik: buat, salin, cabut. | `file_drive.share.manage`, `file_drive.link.manage`           |
| FD-06 | Tempat sampah                            | T1              | Melihat item yang dihapus, tanggal penghapusan permanen tiap item, memulihkan.                                               | `file_drive.trash.read`, `file_drive.trash.restore`           |
| FD-07 | Hasil pencarian (menurut nama)           | T1              | Menemukan berkas atau folder menurut nama di dalam yang boleh saya lihat.                                                    | `file_drive.node.read`                                        |
| FD-08 | Pengaturan ruang                         | T2 + T5         | Anggota, kuota, batas kelas data, tampilan baca-saja retensi dan penahanan hukum, pemakaian.                                 | `file_drive.space.manage`, `file_drive.retention.read`        |
| FD-09 | Aplikasi (tampilan mesin)                | T1              | Melihat aplikasi terintegrasi mana yang boleh menyentuh berkas, apa yang boleh dilakukan, kuotanya, pemakaian terakhir.      | `file_drive.application.read`                                 |
| FD-10 | Tampilan aktivitas (per node atau ruang) | T1              | Merekonstruksi siapa yang membuka, membagikan, mengubah, atau menghapus, dan mengapa akses diizinkan.                        | `file_drive.audit.read`                                       |
| FP-01 | Halaman tautan publik (penerima)         | tanpa (halaman) | Memasukkan kata sandi bila diminta, mengunduh satu berkas, atau melihat "tidak tersedia" yang netral.                        | tanpa (rahasia tautan)                                        |

| ID   | Komponen               | Dipakai di                 | Catatan                                                                                                                                      |
| ---- | ---------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| C-01 | Indikator kuota        | FD-01, FD-02, FD-03, FD-08 | Teks "terpakai dari kuota" plus bilah dengan padanan teks; menghitung setiap versi dan tempat sampah (FR-19).                                |
| C-02 | Chip status            | FD-02, FD-04, FD-06        | Ikon plus teks, tidak pernah hanya warna: Siap, Menunggu pemindaian, Pemindaian gagal, Dikarantina, Ditahan.                                 |
| C-03 | Dialog konfirmasi      | semua aksi destruktif      | `ConfirmDialog` (ADR-0125); menyebut nama item dan konsekuensinya; untuk alasan lihat OQ-47.                                                 |
| C-04 | Banner pemberitahuan   | semua                      | Banner untuk offline, kuota, batas versi, penahanan hukum; `role="status"` atau `role="alert"`.                                              |
| C-05 | Pemilih orang dan grup | FD-05, FD-08               | Cari menurut nama; dibatasi pada yang boleh dilihat pemanggil (T-32); menampilkan nama lengkap agar tidak tertukar dengan nama mirip (T-34). |
| C-06 | Penanda lingkungan     | semua (header cangkang)    | Hanya di staging: label "STAGING" permanen berupa teks di header setiap layar, tidak bisa ditutup (NFR-22). Produksi tidak menampilkannya.   |

Ditunda dan **tidak** dibangun di irisan pertama: layar **pengelolaan** retensi dan
penahanan hukum (tampilan di FD-08 hanya baca; PRD bagian 4), pencarian isi,
penyuntingan WOPI, sinkronisasi desktop dan mobile, WebDAV, berbagi
antarinstansi (OQ-7), pengelolaan webhook keluar (OQ-20), serta tiket unduh atau
berbagi oleh mesin (FR-28). Masing-masing tetap tidak ada, bukan
dinonaktifkan-tetapi-terlihat, sampai flag dan persetujuannya ada.

## 3. State yang harus didesain di setiap layar

Empat state design system (memuat sebagai skeleton, kosong, tanpa hasil, galat
dengan coba lagi dan correlation id) berlaku untuk setiap daftar. Drive menambah
state di bawah. Masing-masing punya ID agar alur dapat merujuknya.

| ID   | State                                | Yang dilihat pengguna                                                                                                                                                | Aturan                                                                                                                      |
| ---- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| S-01 | Ruang atau folder kosong             | Penjelasan dan satu aksi ("Unggah berkas", "Folder baru") bila pengguna boleh menulis; jika tidak hanya penjelasan.                                                  | Tidak pernah area abu-abu kosong.                                                                                           |
| S-02 | Tanpa hasil                          | Kueri disebut; "Hapus pencarian"; berbeda dari S-01.                                                                                                                 | Pencarian tidak pernah memberi petunjuk tentang node yang tidak boleh dilihat pengguna (T-32).                              |
| S-03 | Ditolak                              | Satu kalimat yang menyebut permission yang kurang atau "Anda tidak punya akses"; tanpa nama node, pemilik, atau ukuran yang ditolak.                                 | Jawaban sama untuk tidak ada dan terlarang bila nama akan bocor (T-23). Server tetap menolak.                               |
| S-04 | Offline                              | Banner; unggahan dijeda dan dilanjutkan sendiri saat koneksi kembali; aksi lain tidak tersedia, tidak diantrikan.                                                    | Mode offline adalah non-tujuan; banner tidak boleh menjanjikan antrean.                                                     |
| S-05 | Menunggu pemindaian                  | Chip "Menunggu pemindaian"; buka dan unduh dinonaktifkan beserta alasannya; tanpa pratinjau.                                                                         | Fail-closed (FR-06); tidak pernah ditawarkan sebagai dapat diunduh.                                                         |
| S-06 | Pemindaian gagal atau tertunda       | Chip "Pemindaian gagal" atau "Pemindaian tertunda"; berkas tetap tidak tersedia; teks menyebut operator sudah diberi tahu; hanya "Coba lagi nanti", tanpa penimpaan. | Pengguna tidak dapat melepas berkas (FR-06, T-02); sinyal operator bukan layar di sini.                                     |
| S-07 | Dikarantina                          | Chip "Dikarantina" dan pemberitahuan: berkas tidak dapat dibuka, tautan dan tiket berhenti; pemilik dan pemegang berbagi diberi tahu.                                | FR-38, T-49. Penanganan lebih lanjut adalah OQ-27.                                                                          |
| S-08 | Kuota terlampaui                     | Banner di FD-02 dan FD-03 yang menyebut ruangnya, apa yang dihitung (versi dan tempat sampah), dan yang bisa dilakukan: kosongkan ruang, minta pemilik ruang.        | Unggahan ditolak saat mulai (FR-19); tidak ada berkas terkirim setengah.                                                    |
| S-09 | Batas versi tercapai                 | Pemberitahuan sebelum versi ke-11 dibuat: "berkas ini punya 10 versi; yang tertua, v1, akan dihapus setelah masa tenggang".                                          | FR-15, FR-26; menampilkan masa tenggang yang diatur tenant (OQ-26); dengan penahanan hukum pemberitahuannya berubah (S-11). |
| S-10 | Versi terpangkas dalam masa tenggang | Baris versi tampil sebagai "Dihapus pada <tanggal>, dapat dipulihkan sampai <tanggal>"; pemulihan bekerja sampai masa tenggang berakhir.                             | FR-26 direvisi: dapat dipulihkan dan tetap dihitung di kuota selama jeda.                                                   |
| S-11 | Penahanan hukum                      | Chip "Ditahan" dengan keterangan siapa yang boleh membaca alasannya (OQ-44); pemberitahuan bahwa versi tidak dihapus dan jumlahnya bisa lebih dari 10.               | ADR-0037; hanya tampilan, tanpa pengelolaan penahanan di irisan pertama.                                                    |
| S-12 | Tautan tidak tersedia                | Penerima melihat satu pesan netral; sama untuk tidak dikenal, kedaluwarsa, dicabut, di tempat sampah, belum bersih, di atas batas kelas.                             | FR-13, T-27, T-48; tanpa enumerasi.                                                                                         |
| S-13 | Dibatasi laju atau sibuk             | "Terlalu banyak permintaan, coba lagi sebentar lagi" dengan aksi coba lagi; tanpa detail teknis.                                                                     | FR-09, FR-30, FR-40; batas versi per berkas memakai pesan yang sama dengan berkas disebut.                                  |

## 4. Alur pengguna (staf instansi)

Setiap alur mencantumkan: **titik masuk**, **langkah**, **state** (dari bagian 3
ditambah yang khas alur), **memenuhi** (FR, NFR, dan ancaman yang tidak boleh
diperburuk), **permission** (usulan), dan **aksesibilitas**. Keyboard, fokus, dan
label yang berlaku di mana-mana ada di bagian 9; di bawah hanya catatan khas
alur.

### F-U1. Membuka drive dan menemukan tempat saya (FD-01, FD-02)

- **Titik masuk:** entri Drive di menu domain.
- **Langkah:** 1. FD-01 mendaftar ruang tempat pengguna menjadi anggota (ruang
  pribadi dan ruang tim) dengan indikator kuota (C-01) dan daftar singkat "perlu
  perhatian" (berkas milik pengguna dengan pemindaian gagal atau karantina). 2.
  Pilih ruang untuk membuka FD-02. 3. Breadcrumb menampilkan jalur; setiap segmen
  adalah tautan.
- **State:** S-01 (tanpa ruang: "Anda belum menjadi anggota ruang mana pun.
  Hubungi admin instansi Anda."), skeleton memuat, galat dengan coba lagi, S-03.
- **Memenuhi:** FR-01, FR-03, FR-23; NFR-06; T-23, T-32.
- **Permission:** `file_drive.space.read`, `file_drive.node.read`.
- **Aksesibilitas:** daftar ruang berupa tabel dengan caption; breadcrumb adalah
  `nav` dengan `aria-label` dan `aria-current="page"` pada segmen terakhir.
- **Memvalidasi:** A-1.

### F-U2. Menjelajah, membuat, mengganti nama, memindah (FD-02)

- **Titik masuk:** FD-02.
- **Langkah:** 1. Folder lebih dulu, lalu berkas; urut menurut nama, diubah,
  ukuran dengan `SortableHeader`; paging keyset 10/25/50 (ADR-0149). 2. "Folder
  baru" membuka formulir kecil; nama yang bentrok di folder ini ditolak dengan
  nama yang bentrok disebut (FR-02). 3. Ganti nama di tempat atau dari menu
  baris. 4. "Pindahkan ke..." membuka pemilih folder (ini juga alternatif
  satu-penunjuk untuk seret dan lepas, WCAG 2.5.7); pemindahan yang akan
  memperluas siapa yang dapat melihat node menampilkan perubahannya sebelum
  dikonfirmasi (T-25). 5. Memindah ke dirinya sendiri atau turunannya ditolak
  dengan kalimat yang jelas (FR-02).
- **State:** S-01, S-02, S-03, S-04, S-13; nama ditolak (karakter tidak aman,
  terlalu panjang): galat bidang menyebut aturannya, bukan masukan mentah (NFR-12,
  T-07).
- **Memenuhi:** FR-02, FR-03, FR-11 (pratinjau pewarisan); NFR-12, NFR-06; T-07,
  T-25, T-69.
- **Permission:** `file_drive.node.read`, `file_drive.node.write`.
- **Aksesibilitas:** aksi baris mengikuti aturan 8 (satu kata kerja sekunder, sisanya
  di "Lainnya"); pemilihan dengan kotak centang dan jumlah terpilih yang terlihat
  diumumkan secara polite.
- **Memvalidasi:** A-1 (pohon folder), A-13 (nama memuat nama orang).

### F-U3. Unggah, dapat dilanjutkan (FD-03)

- **Titik masuk:** "Unggah" di FD-02, lepas ke daftar (opsional), atau "Unggah
  versi baru" di FD-04.
- **Langkah:** 1. Pilih berkas dengan tombol (dapat dioperasikan keyboard) atau
  lepaskan. 2. Panel mendaftar tiap berkas dengan ukuran, kelas data yang akan
  berlaku (batas ruang dan siapa yang memilih: OQ-40), dan konflik: nama yang
  sudah ada menawarkan "Tambahkan sebagai versi baru" atau "Simpan keduanya dengan
  nama baru" atau "Batal" (OQ-39; tidak ada yang diganti diam-diam). 3. Unggahan
  dimulai; tiap baris menampilkan bilah kemajuan dengan persentase teks, jeda, dan
  batal. 4. Setelah selesai baris menampilkan **Menunggu pemindaian** (S-05) lalu
  **Siap**, **Pemindaian gagal** (S-06), atau **Dikarantina** (S-07). 5. Bila
  koneksi putus, baris menyebut "Dijeda, akan dilanjutkan saat Anda kembali
  online" (S-04) dan dilanjutkan; menutup halaman mempertahankan sesi sampai
  kedaluwarsa (FR-35), setelah itu baris menyebut unggahan kedaluwarsa dan harus
  dimulai lagi.
- **State:** S-04, S-05, S-06, S-07, S-08 (ditolak saat mulai, tidak ada yang
  terkirim), S-09 (versi baru pada berkas yang sudah 10), S-13; berkas terlalu
  besar (maksimum ditampilkan, nilai dari OQ-4); tipe tidak diizinkan (daftar yang
  diizinkan ditampilkan); ukuran atau checksum tidak cocok saat selesai: "Berkas
  tidak dapat diverifikasi, coba lagi", tanpa detail teknis.
- **Memenuhi:** FR-04, FR-05, FR-06, FR-09, FR-19, FR-35, FR-39; NFR-06, NFR-12;
  T-01, T-02, T-04, T-06, T-09, T-11, T-68.
- **Permission:** `file_drive.node.write`.
- **Aksesibilitas:** setiap bilah kemajuan punya nama aksesibel dengan nama berkas
  dan nilai; selesai dan gagal diumumkan sekali lewat region polite (tidak untuk
  setiap persen); zona lepas tidak pernah satu-satunya cara (WCAG 2.5.7).
- **Memvalidasi:** A-1; juga apakah staf memahami penantian pemindaian (VT-02).

### F-U4. Mengganti berkas dan melihat versi (FD-04, tab Versi)

- **Titik masuk:** tab Versi FD-04, atau pilihan konflik di F-U3.
- **Langkah:** 1. Tab mendaftar versi terbaru lebih dulu: nomor, siapa, kapan,
  ukuran, status, dengan yang aktif ditandai. 2. Saat daftar berisi 10, sebuah
  pemberitahuan (S-09) menjelaskan aturannya sebelum pengguna menambah lagi: yang
  tertua dihapus setelah masa tenggang, tanggal pastinya ditampilkan, dan berkas
  dengan penahanan hukum menyebut tidak ada yang dihapus (S-11). 3. Versi yang
  dihapus tetap terdaftar sebagai S-10 sampai masa tenggang berakhir, dengan aksi
  pulihkan, lalu hilang dari daftar.
- **State:** S-03, S-09, S-10, S-11, S-13 (batas versi per berkas tercapai:
  "terlalu banyak versi ditambahkan dalam waktu singkat, coba lagi nanti").
- **Memenuhi:** FR-15, FR-26, FR-40; T-43, T-44, T-47.
- **Permission:** `file_drive.version.read`.
- **Aksesibilitas:** tabel punya caption; tanggal penghapusan berupa teks, bukan
  ikon; "Aktif" adalah kata, bukan hanya warna lencana.
- **Memvalidasi:** A-1, dan pertanyaan kebijakan OQ-15, OQ-16, OQ-17, OQ-26.

### F-U5. Memulihkan versi lama (FD-04, tab Versi)

- **Titik masuk:** "Pulihkan versi ini" di baris versi (termasuk baris S-10).
- **Langkah:** 1. Dialog konfirmasi (C-03) menyebut berkas dan versinya
  ("Pulihkan versi 4 dari `<nama berkas>`?") dan menjelaskan yang terjadi: **versi
  baru** dibuat darinya, riwayat tidak ditulis ulang, jumlah naik dan versi
  tertua bisa dijadwalkan dihapus (S-09). 2. Setelah konfirmasi versi aktif
  berubah dan daftar disegarkan dengan pengumuman polite. 3. Versi yang
  `Menunggu pemindaian` atau `Dikarantina` tidak dapat dipulihkan dan menyebut
  alasannya.
- **State:** S-03, S-05, S-07, S-09, S-13, pemulihan ditolak karena folder induk
  dihapus atau tidak lagi diizinkan (T-47): dialog menjelaskan dan menawarkan
  "Pilih folder lain" hanya bila pengguna boleh menulis di sana.
- **Memenuhi:** FR-16, FR-26; T-47, T-48.
- **Permission:** `file_drive.version.restore`.
- **Aksesibilitas:** fokus kembali ke aksi baris setelah dialog tertutup.
- **Memvalidasi:** A-1.

### F-U6. Berbagi dengan pengguna dan grup (FD-05)

- **Titik masuk:** "Bagikan" di FD-02 atau FD-04.
- **Langkah:** 1. Dialog mendaftar siapa yang sudah punya akses dan dari mana
  (langsung, atau diwarisi dari folder, dengan tautan ke folder itu). 2. Tambah
  orang atau grup lewat pemilih (C-05); peran bawaan adalah **Penonton**; tidak ada
  grup atau "semua orang" yang dipilih sebelumnya. 3. Pilihan peran adalah
  Penonton dan Penyunting dengan satu kalimat masing-masing; peran di atas milik
  pemberi tidak ditawarkan (FR-14). 4. Mengubah atau menghapus berbagi meminta
  konfirmasi yang menyebut orang atau grup dan itemnya. 5. Perubahan yang
  mencakup seluruh pohon folder menyebut berapa item tercakup bila jumlahnya
  tepat dan murah.
- **State:** S-03, S-13, berbagi ke grup beranggota banyak (jumlah anggota
  ditampilkan sebelum menambah, T-34), berbagi ditolak karena melebihi hak pemberi
  (kalimat jelas, tanpa detail).
- **Memenuhi:** FR-11, FR-14; T-23, T-25, T-26, T-32, T-34, T-72.
- **Permission:** `file_drive.share.manage` (plus memegang minimal peran yang
  diberikan).
- **Aksesibilitas:** pemilih adalah combobox aksesibel; setiap hasil dibaca "nama
  lengkap, grup atau orang"; daftar berbagi adalah tabel dengan aksi baris
  menurut aturan 8.
- **Memvalidasi:** A-2 (di dalam satu instansi, kadang lintas: OQ-7).

### F-U7. Membuat dan mencabut tautan publik (FD-05, tab Tautan publik)

- **Titik masuk:** tab "Tautan publik" pada dialog berbagi; tab tidak ada untuk
  berkas di atas batas kelas dan menyebut alasannya dalam satu kalimat (FR-13).
- **Langkah:** 1. Formulir "Buat tautan": **kedaluwarsa wajib** dan tanpa nilai
  yang dipilih sebelumnya (pengguna memilih tanggal; rentang yang diizinkan dari
  tenant, nilainya terbuka seperti OQ-4); kata sandi opsional (baris centang, mati,
  menyebut konsekuensinya); batas unduhan opsional. 2. Tautan ditampilkan **sekali**
  dengan aksi salin dan kalimat "Siapa pun yang memegang tautan ini dapat mengunduh
  berkas ini sampai <tanggal>." Rahasia tidak ditampilkan lagi; tautan yang hilang
  dicabut dan dibuat ulang. 3. Tab mendaftar tautan aktif: dibuat oleh,
  kedaluwarsa, pemakaian, status; mencabut meminta konfirmasi yang menyebut berkas
  dan tautannya. 4. **Semantik tautan belum diputuskan (OQ-25).** Opsi A (pin):
  layar menyebut "Tautan ini memberikan versi `<n>`. Versi baru tidak dibagikan
  olehnya." Opsi B (ikuti head): layar menyebut "Tautan ini memberikan versi
  terbaru. Saat versi baru atau klasifikasi baru muncul, tautan berhenti sampai
  Anda menyetujuinya lagi." Prototipe menampilkan keduanya, dan putaran validasi
  menanyakan mana yang diharapkan orang (VT-05).
- **State:** S-03, S-05 (tautan pada berkas yang belum bersih tidak dibuat), S-07
  (tautan yang ada berhenti; tab menyebut bahwa dan mengapa berhenti), S-13; tautan
  kedaluwarsa atau dicabut: baris menampilkan statusnya sebagai teks.
- **Memenuhi:** FR-12, FR-13, FR-41; NFR-11, NFR-16; T-27, T-28, T-29, T-30, T-31,
  T-34.
- **Permission:** `file_drive.link.manage`.
- **Aksesibilitas:** aksi salin mengumumkan "Tautan disalin" lewat region polite;
  bidang kata sandi mempertahankan tempel dan tombol tampil/sembunyi (WCAG 3.3.8);
  kedaluwarsa memakai bidang tanggal berlabel, bukan placeholder.
- **Memvalidasi:** A-5; A-14 (penerima anonim).

### F-U8. Menghapus, menemukan di tempat sampah, memulihkan (FD-02, FD-06)

- **Titik masuk:** "Pindahkan ke tempat sampah" di menu baris atau bilah
  pilihan; entri Tempat sampah di FD-01 atau FD-02.
- **Langkah:** 1. Konfirmasi menyebut item ("Pindahkan `<nama berkas>` ke tempat
  sampah?") dan menyatakan dapat dipulihkan serta bahwa tautan dan berbagi
  berhenti selama di tempat sampah (T-48). 2. FD-06 mendaftar item dengan siapa
  yang menghapus, kapan, dan **tanggal tiap item dihapus permanen** menurut
  periode tenant (FR-17; nilai hanya ditampilkan bila tenant sudah
  menetapkannya, jika tidak teksnya "belum ada tanggal"). Item dengan penahanan
  hukum menampilkan S-11 dan tanpa tanggal. 3. "Pulihkan" mengembalikan item ke
  tempatnya; bila foldernya sudah tidak ada, pengguna memilih folder lain atau
  memulihkan ke akar ruang (T-47). 4. **Tidak ada "kosongkan tempat sampah" atau
  "hapus selamanya" di irisan pertama**: purge hanya menurut kebijakan (FR-17);
  apakah pengguna boleh purge lebih awal adalah OQ-38.
- **State:** S-01 ("Tempat sampah kosong"), S-02, S-03, S-13, pemulihan ke nama
  yang bentrok (dialog menawarkan nama baru, tanpa penimpaan diam-diam).
- **Memenuhi:** FR-17, FR-18; T-47, T-48, T-17.
- **Permission:** `file_drive.node.delete`, `file_drive.trash.read`,
  `file_drive.trash.restore`.
- **Aksesibilitas:** tanggal penghapusan berupa teks dengan `<time>` yang dapat
  dibaca mesin.
- **Memvalidasi:** A-1.

### F-U9. Mengunduh atau membuka berkas (FD-02, FD-04)

- **Titik masuk:** "Unduh" di baris atau detail.
- **Langkah:** 1. Berkas yang tidak `clean` tidak menawarkan unduhan (S-05 sampai
  S-07). 2. Untuk kelas data pribadi aplikasi menerbitkan tiket sekali pakai
  berumur pendek saat klik; pengguna melihat "Menyiapkan unduhan Anda" lalu
  unduhan browser dimulai; pemakaian kedua tiket yang sama gagal dengan "Tautan
  unduhan ini sudah dipakai, mulai lagi" (FR-07, T-14). 3. Bila kelas data pribadi
  memerlukan autentikasi ulang sebelum unduh, dialog step-up muncul (OQ-29). 4.
  Kelas lain memakai permintaan presigned pendek yang diterbitkan setelah
  permission lolos (FR-08). 5. Pratinjau hanya muncul untuk tipe aman setelah
  pemindaian bersih, dalam frame ber-sandbox; bila tidak ada pratinjau panel
  menyebutnya (FR-21, NFR-14).
- **State:** S-03, S-04, S-05, S-06, S-07, S-13.
- **Memenuhi:** FR-07, FR-08, FR-10, FR-21; NFR-11, NFR-14; T-13, T-14, T-15, T-21.
- **Permission:** `file_drive.node.download`.
- **Aksesibilitas:** "Menyiapkan" diumumkan; aksi unduh tidak pernah membuka
  jendela baru tanpa menyebutnya.
- **Memvalidasi:** A-9, A-10 (dokumen sensitif diperkirakan ada).

### F-U10. Mencari menurut nama (FD-07)

- **Titik masuk:** kolom pencarian di FD-01 dan FD-02 (formulir GET
  `role="search"`).
- **Langkah:** 1. Ketik nama; hasil mendaftar nama berkas, jalur foldernya (hanya
  segmen yang boleh dilihat pengguna) dan statusnya. 2. Filter: ruang, tipe,
  diubah. 3. State kosong dan tanpa hasil berbeda (S-01, S-02).
- **State:** S-02, S-03, S-13; hasil sangat banyak memakai paging keyset; tanpa
  jumlah total kecuali tepat dan murah.
- **Memenuhi:** FR-20; T-32, T-69.
- **Permission:** `file_drive.node.read`.
- **Aksesibilitas:** ringkasan hasil adalah region polite; fokus tetap di kolom
  setelah pencarian.
- **Memvalidasi:** A-1 (VT-01).

### F-U11. Melihat aktivitas pada berkas (FD-10, tab Aktivitas FD-04)

- **Titik masuk:** tab Aktivitas FD-04, atau FD-10 untuk satu ruang (auditor).
- **Langkah:** 1. Daftar peristiwa: dibuka, diunduh, dibagikan, versi ditambah,
  dipulihkan, ke tempat sampah, hasil pemindaian, dengan pelaku dan waktu. 2. Tiap
  baris menyebut apakah akses datang dari berbagi langsung, grup, tautan, atau
  aplikasi, sehingga pembaca melihat mengapa akses diizinkan (A-7). 3. Peristiwa
  mesin menampilkan nama aplikasi dan id kredensial, tidak pernah "sistem".
- **State:** S-01, S-02, S-03, S-13.
- **Memenuhi:** FR-10, FR-22, FR-31; NFR-12; T-71, T-72.
- **Permission:** `file_drive.audit.read`; aturan privasi staf (OQ-36) menentukan
  siapa yang boleh membaca catatan ini.
- **Aksesibilitas:** tabel dibaca dalam urutan logis dengan caption.
- **Memvalidasi:** A-7, A-15.

## 5. Alur admin dan aplikasi

### F-A1. Membuat ruang, mengatur anggota dan kuota (FD-08)

- **Titik masuk:** FD-01 "Ruang baru" (admin instansi) atau FD-08 untuk ruang yang
  ada.
- **Langkah:** 1. Kartu formulir: nama, batas kelas data (daftar pilihan, tidak
  pernah `select multiple`), kuota. Nilai kuota dari instansi (OQ-9); formulir
  menampilkan satuan dan pemakaian saat ini ketika mengedit. 2. Anggota: tambah
  orang dan grup dengan peran lewat pemilih (C-05). 3. Menurunkan kuota di bawah
  pemakaian ditolak dengan angkanya ditampilkan; menaikkan batas kelas data adalah
  aksi zona berisiko dengan step-up (aturan 9). 4. Retensi dan penahanan hukum
  tampil sebagai baris **baca-saja**: "Periode retensi: <nilai atau belum diatur>",
  "Item ditahan: <jumlah>", dengan kalimat "Retensi dan penahanan dikelola petugas
  arsip di tempat lain" hanya bila itu benar saat rilis; jika tidak "belum
  dikelola di versi ini".
- **State:** S-03 (fieldset baca-saja dengan permission yang kurang disebut, aturan
  10), S-08 tampilan pemakaian, S-13, galat dengan correlation id; bilah simpan
  menurut ADR-0125.
- **Memenuhi:** FR-01, FR-19, FR-25; T-23, T-26, T-65.
- **Permission:** `file_drive.space.manage`, `file_drive.retention.read`.
- **Aksesibilitas:** satu kartu formulir, petunjuk terikat ke bidang,
  `SettingsSaveBar`.
- **Memvalidasi:** A-3, A-4 (VT-08).

### F-A2. Membaca status retensi dan penahanan hukum (FD-08, FD-04)

- **Titik masuk:** blok retensi FD-08; chip "Ditahan" di FD-02 dan FD-04.
- **Langkah:** 1. Tabel yang ditahan di ruang ini (nama, sejak, siapa yang boleh
  membaca alasannya: OQ-44). 2. Tidak ada aksi untuk menempatkan atau mencabut
  penahanan di irisan ini (non-tujuan). 3. Berkas yang ditahan menampilkan S-11 di
  tab Versi.
- **State:** S-01 ("Tidak ada yang ditahan"), S-03.
- **Memenuhi:** FR-17, FR-26 (penahanan memblokir pemangkasan); T-43.
- **Permission:** `file_drive.retention.read`.
- **Aksesibilitas:** chip membawa teks, tidak hanya warna.
- **Memvalidasi:** A-4, A-10.

### F-A3. Melihat aplikasi mana yang memakai drive (FD-09)

- **Titik masuk:** tautan "Aplikasi" di FD-08, atau entri menu di samping
  kredensial mesin.
- **Langkah:** 1. Tabel mendaftar tiap aplikasi terintegrasi (nama akun layanan),
  id kredensial (hanya karakter terakhir), aksi `file_drive` yang dipegang,
  kuota dan batas lajunya sendiri, pemakaian terakhir dan status. 2. Satu baris
  tetap menyatakan apa yang dapat dilakukan aplikasi di versi ini: membaca
  metadata, membuat ruang atau folder di tempat yang diizinkan, memulai unggahan;
  dan apa yang **tidak** dapat dilakukan: menerima tiket unduh, berbagi (FR-28). 3. Membuat, merotasi, atau mencabut kredensial **tidak** dilakukan di sini;
  tautannya menuju layar `/admin/machine-credentials` yang sudah ada, yang sudah
  memakai aturan ADR-0049 (rahasia hanya-tulis, ditampilkan sekali, step-up).
- **State:** S-01 ("Belum ada aplikasi yang terhubung"), S-03, S-13.
- **Memenuhi:** FR-27 sampai FR-31; NFR-10; T-35, T-36, T-39, T-40.
- **Permission:** `file_drive.application.read`.
- **Aksesibilitas:** daftar "tidak dapat" berupa teks biasa, tidak hanya ikon.
- **Memvalidasi:** A-8 (VT-11). Apakah layar yang ada dapat menampung daftar aksi
  adalah pertanyaan langkah 8 dan tidak diasumsikan.

## 6. Alur penerima (tautan publik, FP-01)

| Langkah | State                  | Yang dilihat penerima                                                                                               | Aturan                                                                             |
| ------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| P1      | Tautan dibuka, valid   | Judul halaman, nama instansi hanya bila OQ-46 mengizinkan, nama dan ukuran berkas hanya setelah langkah kata sandi. | Tanpa metadata lain; tanpa data pribadi di URL atau judul.                         |
| P2      | Kata sandi diperlukan  | Bidang kata sandi berlabel, tombol tampil/sembunyi, kirim; kata sandi salah menampilkan satu pesan netral.          | Tempel diizinkan; percobaan dibatasi (T-28); tanpa petunjuk tentang berkas.        |
| P3      | Unduh                  | Satu aksi "Unduh"; catatan singkat "Tautan ini berlaku sampai <tanggal>".                                           | Tanpa permintaan akun, tanpa skrip pelacak, tanpa konten pihak ketiga.             |
| P4      | Batas unduhan tercapai | Pesan netral "tidak tersedia" (S-12).                                                                               | Sama dengan tidak dikenal, mencegah enumerasi (T-27).                              |
| P5      | Tidak tersedia         | "Tautan ini tidak tersedia." Satu kalimat, tanpa alasan.                                                            | Identik untuk tidak dikenal, kedaluwarsa, dicabut, di sampah, belum bersih, kelas. |
| P6      | Dibatasi laju          | "Terlalu banyak percobaan, coba lagi nanti."                                                                        | Dijawab sebelum pekerjaan basis data apa pun (NT-05).                              |

Halaman dapat dipakai hanya dengan keyboard dan pembaca layar, punya atribut
bahasa, dan judul serta pesan galatnya diumumkan; perilakunya `no-referrer` dan
`no-store` (NFR-11, NFR-14, NFR-16). Halaman minimal: tanpa cangkang admin dan
tanpa sidebar. **Memenuhi:** FR-12, FR-13, FR-41, NFR-11, NFR-16; T-13, T-27, T-28,
T-29, T-30. **Permission:** tanpa (rahasia tautan). **Memvalidasi:** A-5, A-14.

## 7. Inventaris data per layar

Repo belum punya templat untuk ini (celah yang diketahui, langkah 4). Tabel ini
adalah masukan langsung ke berkas 03 dan 04: apa yang ditampilkan (D), dimasukkan
(I), difilter (F), atau diurutkan (S). Kolom yang tidak ada di sini perlu alasan
sebelum muncul di layar (juga perlu klasifikasi di berkas 03).

| Layar | Data                                                                                                                                                                                                           |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FD-01 | D nama ruang, peran, pemakaian dan kuota, jumlah perhatian; F tanpa; S nama.                                                                                                                                   |
| FD-02 | D nama node, jenis, tipe, ukuran, diubah, diubah oleh, status, chip kelas; I nama folder, nama baru, tujuan pindah; F tipe, status; S nama, diubah, ukuran.                                                    |
| FD-03 | D nama berkas, ukuran, kelas, kemajuan, status, pilihan konflik; I berkas, pilihan konflik.                                                                                                                    |
| FD-04 | D nama, tipe, ukuran, kelas, status, pemilik, dibuat, diubah; versi (nomor, pelaku, waktu, ukuran, status); berbagi; aktivitas; I ganti nama.                                                                  |
| FD-05 | D penerima (orang atau grup, peran, diwarisi atau langsung, folder sumber), tautan (dibuat oleh, kedaluwarsa, pemakaian, status); I penerima, peran, kedaluwarsa, kata sandi opsional, batas unduhan opsional. |
| FD-06 | D nama, tempat asal, dihapus oleh, dihapus pada, tanggal penghapusan, penahanan; F siapa yang menghapus, periode; S dihapus pada.                                                                              |
| FD-07 | D nama, jalur folder (segmen yang terlihat), status, diubah; I kueri; F ruang, tipe, diubah; S relevansi, nama.                                                                                                |
| FD-08 | D anggota, peran, kuota, pemakaian, batas kelas, tampilan retensi, jumlah penahanan; I nama, batas kelas, kuota, anggota.                                                                                      |
| FD-09 | D nama aplikasi, id kredensial (karakter terakhir), aksi yang dipegang, kuota, batas laju, pemakaian terakhir, status.                                                                                         |
| FD-10 | D peristiwa, pelaku, waktu, dasar akses, nama node; F jenis peristiwa, pelaku, tanggal; S waktu.                                                                                                               |
| FP-01 | D nama instansi (OQ-46), nama dan ukuran berkas (setelah langkah kata sandi), kedaluwarsa; I kata sandi.                                                                                                       |

## 8. Panduan teks (Indonesia, menghadap pengguna)

Aturan untuk setiap string; redaksi divalidasi di sesi (VT-01 sampai VT-12).

- **Kata sederhana, tugas lebih dulu.** Sebutkan apa yang terjadi dan apa yang
  dapat dilakukan pengguna berikutnya. Satu gagasan per kalimat. Hindari istilah
  sistem ("tombstone", "presigned", "fail-closed").
- **Tanpa dark pattern.** Tidak ada yang dipilih sebelumnya yang memperluas akses
  (tanpa tautan publik, tanpa grup, tanpa peran Penyunting). Tanpa tekanan hitung
  mundur, tanpa teks yang membuat bersalah saat penolakan, tanpa biaya tersembunyi
  dari sebuah pilihan. Pilihan yang lebih aman tidak pernah dibuat tampak lebih
  lemah.
- **Aksi destruktif dikonfirmasi dengan nama item** dan menyebut konsekuensi serta
  apakah dapat dibatalkan. Tombol utama mengulang kata kerjanya ("Pindahkan ke
  tempat sampah"), bukan "OK".
- **Galat menyebut yang harus dilakukan**, tidak pernah menggemakan nama berkas,
  jalur, atau token selain nama yang sedang dikerjakan pengguna (NFR-12);
  correlation id ditampilkan untuk dukungan.
- **Status adalah kata.** "Menunggu pemindaian", "Pemindaian gagal", "Dikarantina",
  "Ditahan" adalah katanya; warna dan ikon hanya mendukung.
- **Istilah yang diverifikasi dengan pengguna** (usulan, dapat berubah): _ruang_
  (space), _versi_, _tempat sampah_ (trash), _tautan publik_, _karantina_,
  _penahanan hukum_ (legal hold; petugas arsip mengonfirmasi istilah kerjanya).

| Situasi                          | Contoh teks Indonesia (panduan, bukan final)                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Folder kosong                    | "Folder ini masih kosong. Unggah berkas atau buat folder baru."                                                                              |
| Menunggu pemindaian              | "Berkas sedang diperiksa keamanannya. Anda bisa mengunduhnya setelah pemeriksaan selesai."                                                   |
| Pemindaian gagal                 | "Pemeriksaan belum berhasil. Berkas belum bisa dibuka. Operator sudah diberi tahu; coba lagi nanti."                                         |
| Dikarantina                      | "Berkas ini dikarantina karena terdeteksi berbahaya. Berkas dan tautannya tidak dapat dibuka."                                               |
| Kuota terlampaui                 | "Ruang \"<nama ruang>\" penuh. Hapus berkas atau minta pemilik ruang menambah kuota. Versi lama dan tempat sampah ikut dihitung."            |
| Batas versi (sebelum unggah)     | "Berkas ini sudah punya 10 versi. Jika Anda mengunggah versi baru, versi tertua (v<n>) akan dihapus setelah masa tenggang sampai <tanggal>." |
| Versi terpangkas dalam tenggang  | "Versi <n> dihapus pada <tanggal>. Masih dapat dipulihkan sampai <tanggal>."                                                                 |
| Penahanan hukum                  | "Berkas ini sedang ditahan. Versi lama tidak dihapus dan jumlah versi bisa lebih dari 10."                                                   |
| Ke tempat sampah (konfirmasi)    | "Pindahkan \"<nama berkas>\" ke tempat sampah? Berkas bisa dipulihkan. Selama di sana, tautan dan akses berbagi berhenti."                   |
| Pulihkan versi (konfirmasi)      | "Pulihkan versi <n> dari \"<nama berkas>\"? Versi baru akan dibuat dari versi ini. Riwayat tidak diubah."                                    |
| Tautan publik dibuat             | "Siapa pun yang memegang tautan ini dapat mengunduh berkas ini sampai <tanggal>. Tautan hanya ditampilkan sekali."                           |
| Cabut tautan (konfirmasi)        | "Cabut tautan untuk \"<nama berkas>\"? Orang yang memegang tautan tidak bisa mengunduh lagi."                                                |
| Tautan tidak tersedia (penerima) | "Tautan ini tidak tersedia."                                                                                                                 |
| Penanda staging (C-06)           | "STAGING — lingkungan uji. Jangan unggah data sungguhan."                                                                                    |
| Offline                          | "Koneksi terputus. Unggahan dijeda dan dilanjutkan otomatis saat koneksi kembali."                                                           |
| Ditolak                          | "Anda tidak memiliki izin untuk melakukan ini."                                                                                              |
| Tiket unduhan terpakai           | "Tautan unduhan ini sudah dipakai. Mulai unduhan lagi."                                                                                      |

## 9. Aksesibilitas dan privasi dalam desain

- **WCAG 2.2 AA** sejak awal (target desain, bukan klaim kesesuaian): setiap status
  punya teks selain warna; chip punya nama aksesibel; target minimal 24 kali 24 px
  CSS (kontrol admin 38 px); fokus terlihat dan tidak pernah tertutup bilah simpan
  atau topbar yang menempel (2.4.11); kontras memakai token dan
  `bun run design:token-contrast:check`; E2E axe di
  `tests/e2e/a11y-axe.e2e.ts` berlaku setelah layar dibangun.
- **Seret dan lepas selalu punya padanan** (2.5.7): tombol Unggah dan dialog
  "Pindahkan ke..."; pengurutan ulang bukan fitur.
- **Peta keyboard.** Tab mencapai toolbar, lalu daftar; Spasi mengalihkan pilihan;
  Enter membuka item; menu baris dibuka dengan Enter dan ditutup dengan Escape
  yang mengembalikan fokus ke pemicunya; dialog memakai `<dialog>` bawaan dengan
  perangkap dan pengembalian fokus. Peta tombol pastinya divalidasi di VT-13.
- **Pembaca layar.** Daftar adalah tabel sungguhan dengan caption dan header
  kolom; kemajuan dan hasil diumumkan lewat region polite pada titik bermakna
  (mulai, jeda, selesai, gagal), bukan setiap persen; kata status ada di nama
  aksesibel baris.
- **Mobile.** 360 px tanpa gulir horizontal: tabel menumpuk dengan `data-label`,
  aksi akhir alur ada di bilah bawah (aturan 12); unggah di ponsel memakai pemilih
  berkas sistem.
- **Penyamaran dan label.** Nama berkas dan folder dapat memuat data pribadi
  (A-13); kelas data ditampilkan sebagai label pada node, dan dialog berbagi serta
  halaman penerima tidak mengulang nama lebih dari yang dibutuhkan pengguna. Nama
  tidak pernah ditaruh di judul halaman penerima atau di analitik.
- **Tanpa skrip, font, atau pelacak pihak ketiga** di layar drive mana pun atau di
  FP-01 (CSP `default-src 'self'`, NFR-16).
- **Penanda lingkungan.** Label staging (C-06) berupa teks di header dan di judul
  halaman ("STAGING"), sehingga orang yang berpindah antar lingkungan tidak
  keliru dan pembaca layar mengumumkannya lebih dulu. Prototipe menampilkan kedua
  lingkungan agar partisipan tidak bingung (VT-01).
- **Persetujuan dan tujuan.** Halaman penerima dan pemberitahuan yang keluar dari
  sistem (pemberitahuan karantina) menyebut tujuannya; pemasaran bukan tujuan
  modul ini (berkas 06).

## 10. Rencana validasi prototipe (langkah 4, dengan pengguna instansi nyata)

**Status: tidak ada yang di bawah ini yang sudah terjadi.** Belum ada partisipan
yang direkrut, belum ada sesi yang dijadwalkan, dan belum ada prototipe. Bagian
ini menyebut apa yang akan diuji agar putaran dapat disiapkan tanpa menebak; tidak
mencatat hasil, kutipan, atau angka.

### 10.1 Prototipe dan fixture

- **Fidelitas:** prototipe yang dapat diklik untuk FD-01 sampai FD-10 dan FP-01
  mengikuti design system, dengan state berskrip untuk bagian 3. Cara membangunnya
  (alat desain atau halaman mock terhadap mock kontrak) masih terbuka dan dipilih
  saat OQ-1 dijawab; rencana ini tidak bergantung pada alatnya.
- **Hanya data sintetis.** Semua berkas, nama folder, orang, grup, instansi, dan
  angka di prototipe adalah fixture rekaan (nama yang jelas palsu dan alamat
  `example.test`). Tidak ada dokumen nyata, nama nyata, atau data instansi nyata
  yang ditampilkan, diunggah, atau diketik partisipan, dan tidak ada berkas yang
  meninggalkan mesin sesi. Partisipan diminta tidak membawa atau mengetik data
  nyata; bila terjadi, fasilitator menghentikan bagian itu dan bahannya dibuang.
- **Bukan uji kontrol keamanan.** Pemindaian, tiket, dan enkripsi tidak diuji;
  prototipe hanya menskrip hasil yang terlihat.

### 10.2 Partisipan (peran, bukan nama)

| Kode peran | Profil                                                                                          | Mengapa        |
| ---------- | ----------------------------------------------------------------------------------------------- | -------------- |
| R-STAFF    | Staf instansi yang saat ini bertukar dokumen (pengunggah dan pengunduh)                         | A-1, A-13      |
| R-LEAD     | Ketua tim yang memutuskan siapa melihat sebuah folder                                           | A-2, A-5       |
| R-ADMIN    | Admin instansi atau operator sistem instansi                                                    | A-3, A-8       |
| R-RECORDS  | Petugas arsip                                                                                   | A-4, A-9, A-10 |
| R-AUDIT    | Orang yang merekonstruksi siapa melakukan apa terhadap dokumen (peran auditor atau inspektur)   | A-7, A-15      |
| R-EXT      | Orang di luar instansi yang menerima dokumen lewat tautan                                       | A-5, A-14      |
| R-INT      | Pengembang atau integrator aplikasi yang menyimpan berkas                                       | A-8            |
| R-AT       | Minimal satu orang yang memakai pembaca layar atau hanya keyboard, dalam peran mana pun di atas | NFR-06         |

Jumlah partisipan per peran dan instansi pilot ditetapkan bersama pemilik
(OQ-1); tidak ada angka yang ditegaskan di sini. Partisipan diidentifikasi dengan
kode peran dan urutan (misalnya `R-STAFF-1`), tidak pernah dengan nama.

### 10.3 Tugas, asumsi, dan kriteria keberhasilan

Setiap tugas ditulis sebagai tujuan, bukan langkah, dan fasilitator tidak
membantu kecuali partisipan buntu. **Kriteria keberhasilan** adalah hasil yang
teramati; ambang apa pun (misalnya berapa partisipan yang harus berhasil)
ditetapkan bersama pemilik sebelum putaran dan dicatat di temuan, bukan di sini.

| Tugas | Tujuan yang diberikan kepada partisipan                                                                                                                 | Peran              | Asumsi         | Berhasil bila teramati                                                                                                                                       |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| VT-01 | Menemukan dokumen bernama tertentu di himpunan folder bertingkat, pertama dengan menjelajah, lalu dengan mencari.                                       | R-STAFF, R-AT      | A-1, A-13      | Partisipan mencapai berkas; menyebut apakah pohon folder sesuai cara berpikirnya; tidak meminta daftar datar tanpa diminta.                                  |
| VT-02 | Mengunggah berkas besar; koneksi putus di tengah; melanjutkan; lalu menyebut apakah berkas dapat dibuka sekarang.                                       | R-STAFF, R-AT      | A-1            | Partisipan melanjutkan tanpa mulai ulang; menyebut dengan benar bahwa berkas belum dapat dibuka sampai pemindaian selesai dan memahami alasannya.            |
| VT-03 | Mengganti berkas dengan versi yang dikoreksi, lalu mengembalikan yang sebelumnya; menjelaskan yang terjadi saat berkas punya 10 versi.                  | R-STAFF, R-RECORDS | A-1, A-4       | Partisipan memulihkan versi yang benar; memparafrasekan aturan 10 versi dan masa tenggang dengan benar (S-09, S-10).                                         |
| VT-04 | Membagikan folder ke satu rekan sebagai penonton dan ke satu grup sebagai penyunting; kemudian mencabut satu; menyebut siapa yang dapat melihat folder. | R-LEAD, R-AT       | A-2            | Partisipan menyelesaikan keduanya dan membaca daftar akses dengan benar, termasuk akses terwarisi; tidak memilih peran lebih luas dari maksudnya.            |
| VT-05 | Membuat tautan untuk orang luar yang berhenti berlaku minggu depan dan butuh kata sandi; lalu mencabutnya; menyebut yang dilakukan versi baru.          | R-LEAD, R-EXT      | A-5, A-14      | Partisipan mengatur kedaluwarsa dan kata sandi, memahami tautan ditampilkan sekali, mencabutnya; harapan yang disebutnya soal opsi A atau B (OQ-25) dicatat. |
| VT-06 | Menghapus berkas karena salah, mengembalikannya, dan menyebut kapan berkas terhapus selamanya.                                                          | R-STAFF            | A-1            | Partisipan memulihkannya; membaca tanggal penghapusan dengan benar; menyebut apakah ia mengharapkan aksi "kosongkan tempat sampah" (OQ-38).                  |
| VT-07 | Mengunggah saat ruang penuh; mengosongkan ruang atau memutuskan siapa yang ditanya.                                                                     | R-STAFF, R-ADMIN   | A-3            | Partisipan memahami bahwa versi dan tempat sampah dihitung dan mengambil langkah berikutnya yang masuk akal (S-08).                                          |
| VT-08 | Membuat ruang tim, menambah anggota, mengatur kuota, dan menyebut apakah ada berkas yang ditahan.                                                       | R-ADMIN, R-RECORDS | A-3, A-4       | Partisipan menyelesaikan penyiapan; menemukan tampilan retensi dan penahanan; menyebut apakah baca-saja cukup untuk rilis pertama.                           |
| VT-09 | Dari satu ruang, menyebut berkas dengan kelas paling ketat atau yang ditahan, dan apa artinya bagi berbagi.                                             | R-RECORDS          | A-4, A-9, A-10 | Partisipan membaca label kelas dan penahanan dengan benar dan menyebut apa yang diharapkan dapat dilakukannya berikutnya.                                    |
| VT-10 | Membuka tautan yang diterima dari instansi; memasukkan kata sandi; mengunduh; lalu membuka tautan kedaluwarsa dan menyebut yang terjadi.                | R-EXT, R-AT        | A-5, A-14      | Partisipan mengunduh tanpa bantuan; membaca pesan netral tautan tidak tersedia tanpa menyimpulkan bahwa instansi memblokirnya.                               |
| VT-11 | Menemukan aplikasi mana yang dapat memakai drive dan menyebut apakah salah satunya dapat membagikan berkas atau memberi unduhan.                        | R-ADMIN, R-INT     | A-8            | Partisipan membaca daftar "dapat dan tidak dapat" dengan benar; menyebut apa lagi yang dibutuhkannya (OQ-18, OQ-19, OQ-22).                                  |
| VT-12 | Mencari tahu siapa yang membuka dan mengubah berkas bulan lalu dan mengapa satu orang bisa melihatnya.                                                  | R-AUDIT            | A-7, A-15      | Partisipan mencapai jawabannya; menyebut apakah dasar akses dapat dipahami; menyampaikan perasaannya soal akses staf yang dicatat (OQ-36).                   |
| VT-13 | Mengulang VT-02 dan VT-04 hanya dengan keyboard atau pembaca layar.                                                                                     | R-AT               | tanpa (NFR-06) | Partisipan menyelesaikan tugas tanpa mouse; setiap state di bagian 3 diumumkan; fokus tidak pernah hilang setelah dialog.                                    |

### 10.4 Persetujuan dan penanganan data untuk sesi

- **Persetujuan tertulis yang diinformasikan** sebelum sesi apa pun: tujuan, apa
  yang diamati, bahwa yang diuji adalah desain bukan orangnya, bahwa partisipasi
  sukarela dan dapat dihentikan kapan saja tanpa konsekuensi, dan siapa yang akan
  membaca catatan. Teks persetujuan dan persetujuannya masih terbuka (OQ-45);
  tidak ada instruksi instansi atau hukum yang dikutip di sini sampai diverifikasi
  ke sumber resmi.
- **Data minimal.** Catatan memakai kode peran dan urutan saja; tanpa nama, tanpa
  jabatan yang mengidentifikasi orang, tanpa nama instansi di temuan yang keluar
  dari instansi pilot. **Rekaman layar atau suara hanya dengan persetujuan
  terpisah dan eksplisit**; jika tidak, hanya catatan.
- **Tempat data.** Catatan mentah dan rekaman apa pun tetap di luar repositori ini
  dan di luar konteks AI mana pun; repositori hanya menerima temuan anonim dan
  teragregasi (`UXT-*`, bila skema ID sudah ada). Retensi dan penghapusan bahan
  mentah adalah keputusan pemilik dan instansi (OQ-45).
- **Tanpa tekanan.** Partisipan boleh menolak tugas, melewati pertanyaan, atau
  pergi; tidak ada yang dilaporkan ke atasan; fasilitator tidak mengungkap siapa
  yang ikut.
- **Aksesibilitas sesi itu sendiri.** Ruang, alat, dan bahan dapat dipakai dengan
  teknologi bantu, dan sesi dijadwalkan agar partisipan R-AT tidak diburu waktu.

### 10.5 Yang harus dihasilkan putaran

1. Daftar temuan dengan ID (`UXT-*`, skema akan dibuat), tingkat keparahan,
   tugas, layar, dan asumsi yang didukung atau dibantahnya. Butir keparahan tinggi
   ditutup atau diterima orang bernama sebelum gerbang 9.
2. Untuk setiap asumsi A-1 sampai A-5, A-7 sampai A-10, dan A-13 sampai A-15 yang
   disentuh tugas: **didukung, dibantah, atau belum jelas**, beserta alasannya.
   Asumsi yang dibantah kembali ke PRD (langkah 2) dan kebutuhan yang bergantung
   padanya direvisi sebelum berkas 03 dibekukan.
3. Jawaban yang dibutuhkan untuk OQ-15 sampai OQ-17 (batas versi), OQ-25 (semantik
   tautan), OQ-26 (masa tenggang), OQ-38 sampai OQ-44 dan OQ-46, sebagai masukan
   pengguna untuk keputusan pemilik, bukan keputusannya.
4. Versi revisi berkas ini (alur, teks, state) dan catatan layar mana yang
   berubah.

Tidak ada hasil rencana ini yang boleh ditulis ke berkas ini sebelum sesi
berlangsung dan temuannya ada.

## 11. Pertanyaan terbuka baru dari langkah 4

Ini melanjutkan daftar di [README](README.id.md) setelah OQ-37. Tidak ada yang
diasumsikan atau diputuskan di sini. OQ-48 sampai OQ-55 berasal dari keputusan
pemilik 8 dan 9 serta instruksi domain (storage dan domain), dicatat di README,
dan tidak diulang di sini.

| ID    | Pertanyaan                                                                                                                                                                                                             | Perlu                              |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| OQ-38 | Bolehkah pengguna mengosongkan tempat sampah atau purge satu item lebih awal? FR-17 hanya mengizinkan purge oleh job terjadwal, sehingga UI irisan pertama tidak punya aksi itu.                                       | Pemilik, petugas arsip             |
| OQ-39 | Bila nama yang diunggah sudah ada di folder, apa bawaannya: tambah sebagai versi baru, simpan keduanya, atau tanya setiap kali? FR-02 menolak nama ganda dan FR-15 menjadikan unggah ulang sebuah versi.               | Pemilik, validasi langkah 4        |
| OQ-40 | Siapa yang memilih kelas data berkas unggahan: diwarisi dari batas ruang atau folder, dipilih pengunggah, atau keduanya dengan yang lebih ketat menang? (T-11)                                                         | Pemilik, tinjauan privasi          |
| OQ-41 | Lewat kanal apa dan kepada siapa pemberitahuan pemindaian gagal, karantina, kuota, dan pemangkasan dikirim (hanya dalam aplikasi, atau e-mail lewat outbox)? FR-38 menyebut pemilik dan pemegang berbagi.              | Pemilik                            |
| OQ-42 | Bolehkah penonton melihat siapa lagi yang punya akses, dan seberapa jauh pemilih orang dan grup boleh mencari (seluruh tenant atau hanya ruang)? (T-32, T-34)                                                          | Pemilik, tinjauan privasi          |
| OQ-43 | Apakah aksi multi-pilih (pindah, hapus, bagikan) dan unduh folder sebagai arsip masuk irisan pertama? PRD tidak mewajibkannya.                                                                                         | Pemilik, validasi langkah 4        |
| OQ-44 | Siapa yang boleh membaca alasan penahanan hukum, dan apakah pengguna biasa hanya melihat "ditahan"?                                                                                                                    | Petugas arsip, penasihat hukum     |
| OQ-45 | Siapa yang menyetujui teks persetujuan untuk sesi validasi, dan berapa lama catatan mentah atau rekaman boleh disimpan?                                                                                                | Pemilik, instansi, penasihat hukum |
| OQ-46 | Apa yang dilihat penerima tautan sebelum langkah kata sandi (nama instansi, nama berkas, ukuran), mengingat nama dapat berupa data pribadi (A-13)?                                                                     | Pemilik, tinjauan privasi          |
| OQ-47 | Apakah aturan 8 dan 9 design system berlaku apa adanya untuk aksi berkas: alasan wajib pada "pindahkan ke tempat sampah" yang dapat dibalik dan pada pencabutan tautan, serta step-up untuk berbagi dan tautan publik? | Pemilik, tinjauan keamanan         |

## 12. Yang tidak dilakukan berkas ini

- Tidak memvalidasi apa pun; rencana di bagian 10 belum dijalankan.
- Tidak memilih pemindai, semantik tautan (OQ-25), masa tenggang (OQ-26), ukuran
  potongan unggahan (NFR-25 membatasinya di balik proksi), kuota, atau angka
  apa pun. Backend storage dipilih per deployment (keputusan 9 README) dan bukan
  urusan UX.
- Tidak mendefinisikan model data, permission, API, atau event; nama usulan
  adalah masukan untuk berkas 03, 04, dan matriks akses.
- Tidak menambah entri navigasi, rute, layar, string, atau uji ke kode.

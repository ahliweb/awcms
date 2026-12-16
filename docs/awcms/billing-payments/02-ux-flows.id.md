🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](02-ux-flows.md)

<!-- i18n-source-hash: sha256:f8eafa21161c29e5822edcabffc239d7b4dc9b60531f12e1aebcc7e6f1dad3ee -->

# 02. Alur UX — admin dan pembayar (irisan pertama)

Langkah alur 4 (UX sebelum model data, ADR-0156). Aturan dan token:
[`../14_ui_ux_design_system.md`](../14_ui_ux_design_system.md). Contoh kerja dengan
format yang sama: [`../omnichannel-ui-ux-screen-contracts.md`](../omnichannel-ui-ux-screen-contracts.md).
Indeks: [README](README.id.md).

> **Status validasi: BELUM DIVALIDASI.** Ini adalah **sketsa tertulis**
> (fidelitas terendah). Tidak ada prototipe yang bisa diklik, tidak ada uji
> usabilitas yang dijalankan dan **tidak ada temuan `UXT-*`** (repo belum punya
> templat atau skema ID untuknya, lihat `alur-pengembangan.md` langkah 4). Di
> bawah alur v2 itu adalah penghalang gerbang 9; hal ini dinyatakan agar tak
> seorang pun membaca berkas ini sebagai "UX tervalidasi". Yang harus dilakukan
> manusia: menjalankan satu putaran dengan sedikitnya operator billing, peninjau
> keuangan dan pembayar, mencatat temuan dengan ID dan tingkat keparahan, dan
> merevisi berkas ini sebelum berkas 03 dibekukan.

## 1. Permukaan dan tempatnya

| Permukaan                        | Repo                                                            | Teknologi                    | Autentikasi                             |
| -------------------------------- | --------------------------------------------------------------- | ---------------------------- | --------------------------------------- |
| Layar admin (SISTEM)             | `awcms`, di `/admin/billing/*` dan `/admin/payments/*`          | Astro SSR, `loadAdminScreen` | Sesi + permission + ABAC                |
| Halaman pembayar (pay link)      | `awcms` (minimal) dan opsional `awcms-astro` lewat BFF terbatas | Astro SSR                    | Token tautan tak tertebak (OQ-P1)       |
| Portal pembayar (terautentikasi) | hanya `awcms-astro`, bila situs menyatakannya (ADR-0070)        | Astro                        | Sesi pelanggan (di luar irisan pertama) |

Layar admin ada di repo ini (ADR-0051); setiap kapabilitas yang dijangkau
pembayar juga harus bisa dikelola dari `/admin/*` (ADR-0070). Entri navigasi
ditambahkan **dalam perubahan yang sama dengan halamannya**, tidak pernah
sebelumnya (AGENTS.md).

## 2. Inventaris layar admin

| ID    | Layar                   | Pekerjaan utama                                                                    | Permission (usulan, berkas 03 b7)             |
| ----- | ----------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| BA-01 | Katalog dan versi harga | Membuat item; menambah versi harga; melihat riwayat; memensiunkan item.            | `billing.catalog.read`, `.manage`             |
| BA-02 | Profil penagihan        | Membuat atau mengubah profil pelanggan; mengungkap NPWP (diaudit).                 | `billing.profiles.read`, `.manage`, `.reveal` |
| BA-03 | Daftar invoice          | Memfilter menurut state, pelanggan, jatuh tempo; melihat status bayar sekilas.     | `billing.invoices.read`                       |
| BA-04 | Detail invoice          | Baris, snapshot pajak, nomor, attempt, alokasi, riwayat; aksi.                     | `billing.invoices.read`                       |
| BA-05 | Editor draf invoice     | Menambah baris dari katalog, memilih profil, pratinjau pajak, finalisasi.          | `billing.invoices.manage`                     |
| BA-06 | Langganan               | Melihat langganan dan periode; membuka invoice periode berikutnya.                 | `billing.subscriptions.read`, `.manage`       |
| BA-07 | Payment attempt         | Mendaftar attempt per payable; melihat referensi provider, state, kedaluwarsa.     | `payments.attempts.read`                      |
| BA-08 | Antrean rekonsiliasi    | Triase item terlambat, ganda, tidak cocok, yatim; menyelesaikan dengan alasan.     | `payments.reconciliation.read`, `.resolve`    |
| BA-09 | Akun gateway            | Menghubungkan akun DOKU (sandbox/live), melihat kapabilitas dan kesehatan, rotasi. | `payments.accounts.read`, `.manage`           |
| BA-10 | Aturan pengingat        | Membaca jadwal pengingat invoice belum dibayar (penyuntingan ditunda).             | `billing.reminders.read`                      |

Ditunda dan **tidak** dibangun pada irisan pertama: layar refund, entri
pembayaran manual, credit note, usage metering, tipe akun Duitku. Masing-masing
tetap tidak ada (bukan disabled-tapi-terlihat) sampai flag kapabilitas dan
persetujuannya ada.

## 3. Alur admin

### F-A1. Menghubungkan akun gateway (BA-09)

1. Admin gateway membuka Akun gateway, memilih provider `DOKU` dan lingkungan
   **Sandbox**. Live baru bisa dipilih setelah akun sandbox ada dan flag
   persetujuan pemilik untuk live tercatat (tindakan pemilik, bukan layar).
2. Memasukkan Client ID dan Secret Key pada formulir dengan field
   `autocomplete=off`, tidak pernah ditampilkan balik. Layar setelah menyimpan
   menampilkan: provider, lingkungan, **4 karakter terakhir Client ID saja**,
   flag kapabilitas, **URL webhook per akun untuk ditempel di DOKU Back Office**
   (atau URL akun tunggal bila OQ-D5 terjawab begitu), dan pemeriksaan kesehatan terakhir.
3. Aksi **uji** melakukan status inquiry terhadap referensi order sintetis untuk
   membuktikan kredensial dan signature; hasilnya outcome terklasifikasi, bukan
   teks galat mentah provider.
4. Kapabilitas default mati; hosted checkout dinyalakan eksplisit setelah uji
   lulus. Merotasi secret memerlukan konfirmasi kedua dan diaudit.
5. State gagal: kredensial salah (`confirmed_failed`, cakupan provider), provider
   tak terjangkau (`not_sent` atau `unknown`), akun ganda untuk provider dan
   lingkungan yang sama (diblokir).

### F-A2. Menerbitkan invoice (BA-03 sampai BA-05)

1. Operator membuat draf: memilih profil penagihan, menambah baris dari katalog
   (versi harga di-resolve pada tanggal terbit), tanggal jatuh tempo opsional.
2. Layar menampilkan **pratinjau pajak** dari quote `tax`; berlabel pratinjau
   sampai difinalisasi.
3. **Finalisasi** (dialog konfirmasi yang menyatakan baris dan nomor membeku):
   mengalokasikan nomor, menyimpan snapshot, state menjadi `open`.
4. Operator menyalin **pay link** atau memicu e-mail lewat outbox e-mail yang
   ada. Pengiriman adalah job outbox; layar menampilkan `queued/sent/failed`,
   tidak pernah "delivered" kecuali modul e-mail yang menyatakannya.
5. Mem-void invoice terbuka memerlukan alasan dan diblokir selama ada attempt
   `pending` atau `unknown` kecuali provider melaporkan kedaluwarsa atau
   pembatalan secara otoritatif, atau resolusi yang disetujui menutupnya.

### F-A3. Mengerjakan antrean rekonsiliasi (BA-08)

1. Daftar diurutkan menurut umur dengan chip tipe: pembayaran terlambat, ganda,
   nominal tidak cocok, event yatim, attempt belum selesai.
2. Detail menampilkan kedua sisi berdampingan: yang kita catat (attempt, invoice,
   nominal) dan yang dikatakan provider (referensi, nominal, status, waktu),
   hanya dengan identifier termasking.
3. Resolusi yang diizinkan didaftar menurut tipe; masing-masing butuh alasan.
   **Refund dan write-off tidak ada** selama flag kapabilitasnya mati. "Terapkan
   ke invoice lain" dan "tandai diketahui" tersedia untuk peran yang diizinkan.
4. Resolusi adalah riwayat append-only; tidak bisa disunting, hanya diikuti entri
   lain.

## 4. Alur pembayar (pay link)

Teks halaman dalam bahasa Indonesia dan Inggris lewat katalog i18n; string tidak
ditetapkan di sini.

| Langkah | State                           | Yang dilihat pembayar                                                                      | Aturan                                                                     |
| ------- | ------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| P1      | Tautan dibuka, invoice open     | Nama penjual, nomor invoice, baris, total, jatuh tempo, **Bayar sekarang**.                | Tanpa data pelanggan lain; hanya nama profil termasking.                   |
| P2      | Bayar sekarang                  | Redirect ke halaman hosted provider (attempt baru atau yang masih hidup).                  | Idempoten: klik dua kali memakai ulang attempt yang sama.                  |
| P3      | Kembali ke halaman kita         | "Kami sedang mengonfirmasi pembayaran Anda" dengan spinner dan aksi manual "Periksa lagi". | Kembali **tidak pernah** menampilkan sukses; ia memicu status inquiry.     |
| P4a     | Terkonfirmasi (terautentikasi)  | Lunas, referensi tanda terima, tanggal.                                                    | Ditampilkan hanya setelah fakta terautentikasi.                            |
| P4b     | Masih pending setelah jendela   | "Pembayaran masih diproses. Anda tidak perlu membayar lagi. Kami akan mengirim e-mail."    | Mencegah pembayaran ganda; attempt belum selesai memblokir yang baru.      |
| P4c     | Kedaluwarsa / dibatalkan        | "Tautan pembayaran ini kedaluwarsa." dengan **Coba lagi** (membuat attempt baru).          | Hanya bila kedaluwarsa atau pembatalan otoritatif.                         |
| P4d     | Gagal (terkonfirmasi)           | "Pembayaran tidak berhasil." dengan **Coba lagi**.                                         | Teks provider tidak ditampilkan; kode dipetakan ke pesan kita.             |
| P5      | Invoice sudah lunas / void      | Pemberitahuan lunas atau void, tanpa tombol bayar.                                         | Pembayaran kedua setelah ini masuk rekonsiliasi, bukan pemberian hak baru. |
| P6      | Tautan tidak valid atau dicabut | "Tautan tidak valid" netral, respons sama untuk token tak dikenal dan kedaluwarsa.         | Tanpa enumerasi (berkas 05).                                               |

## 5. State layar yang harus didesain setiap layar

Untuk setiap BA-xx dan langkah P: **kosong**, **memuat**, **galat** (dengan kode
yang bisa dikutip operator), **parsial** (sebagian baris gagal dimuat),
**tanpa izin** (penolakan polos, bukan layar tersembunyi), **lambat atau
offline**, dan **konfirmasi destruktif** (finalisasi, void, rotasi secret,
resolusi). Halaman pembayar menambah **tautan kedaluwarsa**, **provider
bermasalah**, dan **sudah lunas**.

## 6. Inventaris data per layar

Repo tidak punya templat untuk ini (celah yang diketahui, langkah 4). Tabel ini
adalah masukan langsung untuk berkas 03 dan 04: apa yang ditampilkan (D),
dimasukkan (I), difilter (F) atau diurutkan (S).

| Layar    | Data                                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| BA-01    | D/I kode item, nama, jenis, status; D/I nominal harga, mata uang, interval, berlaku dari/sampai, kategori pajak; F status; S kode.           |
| BA-02    | D/I nama legal, alamat, e-mail dan telepon kontak; D NPWP termasking, I NPWP (hanya tulis), ungkap sesuai permintaan; F nama.                |
| BA-03    | D nomor, pelanggan, total, state, status bayar, jatuh tempo, dibuat; F state, pelanggan, rentang jatuh tempo; S jatuh tempo, dibuat.         |
| BA-04    | D baris, subtotal, baris pajak, total, id snapshot, attempt (referensi, state, kedaluwarsa), alokasi, riwayat; I alasan void.                |
| BA-05    | I profil, baris (item, kuantitas), jatuh tempo, catatan; D pratinjau pajak, total.                                                           |
| BA-06    | D state langganan, periode berjalan, tanggal periode berikutnya, invoice terakhir; I buka-periode-berikutnya.                                |
| BA-07    | D id attempt, payable, akun, referensi order provider, state, nominal, kedaluwarsa; F state, akun, tanggal; S dibuat.                        |
| BA-08    | D tipe, umur, pemilik, kedua sisi (termasking), riwayat; I resolusi, alasan; F tipe, pemilik, umur; S umur.                                  |
| BA-09    | D provider, lingkungan, 4 digit akhir client id, kapabilitas, kesehatan, URL webhook; I client id, secret (hanya tulis), saklar kapabilitas. |
| BA-10    | D offset dan kanal pengingat (hanya baca).                                                                                                   |
| Pembayar | D nama penjual, nomor invoice, baris, total, jatuh tempo, status; I tidak ada selain klik.                                                   |

Kolom yang tidak ada di tabel ini perlu alasan sebelum muncul di layar (dan
perlu klasifikasi di berkas 03).

## 7. Aksesibilitas dan privasi dalam desain

- **WCAG 2.2 AA** sejak awal: setiap status punya teks di samping warna; chip
  punya nama yang dapat diakses; halaman pembayar bekerja hanya dengan keyboard
  dan pembaca layar (ukuran target, urutan fokus, identifikasi galat, tanpa
  entri ulang). E2E axe di `tests/e2e/a11y-axe.e2e.ts` berlaku saat layar dibangun.
- Data terklasifikasi **dimasking secara default**; ungkap NPWP adalah aksi
  terpisah dengan alasan dan baris audit; secret hanya-tulis.
- Tanpa data pribadi pembayar di URL, judul, atau analitik; token pay link adalah
  satu-satunya identifier dan tidak dilog.
- Persetujuan: e-mail pembayar untuk tanda terima dan pengingat memerlukan
  pernyataan tujuan yang terlihat (berkas 06); pemakaian pemasaran **bukan**
  tujuan modul ini.

## 8. Yang harus dijawab putaran validasi

1. Apakah operator ingin invoice-first atau checkout-first? (A-1)
2. Apakah pembayar yang datang dari tautan tanpa akun memahami "kami sedang
   mengonfirmasi pembayaran Anda" dan tidak membayar dua kali? (A-4, P3 dan P4b)
3. Apakah antrean rekonsiliasi pekerjaan meja atau antrean langsung? (A-2)
4. Dapatkah admin gateway menghubungkan akun sandbox hanya dari instruksi di
   layar? (F-A1)
5. Manakah dari OQ-P1 (pay link versus portal) yang cocok dengan pelanggan nyata?

Temuan menjadi entri `UXT-*`; butir keparahan tinggi harus ditutup atau diterima
oleh orang bernama sebelum gerbang 9.

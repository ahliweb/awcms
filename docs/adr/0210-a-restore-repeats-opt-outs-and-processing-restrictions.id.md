🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0210-a-restore-repeats-opt-outs-and-processing-restrictions.md)

<!-- i18n-source-hash: sha256:f7519172d9b6f97bd69448d3e58acab0c802631e2d872ea6b6adc59df60c4ad6 -->

# ADR-0210 — Pemulihan mengulang opt-out dan pembatasan pemrosesan

- **Status:** Diterima
- **Tanggal:** 2027-01-02
- **Pengambil keputusan:** pemilik repositori, 2027-01-02, lewat dialog pilihan di sesi orkestrator: replay tetap hanya ke arah yang lebih ketat (pencabutan tidak diulang), dan ADR ini diterima, termasuk bahwa pembatasan yang diulang mencakup semua pemrosesan. Pilihannya mengikuti rencana di issue #2437 dan [ADR-0203](0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md) bagian 6 (pembatasan harus diulang seperti penghapusan).
- **Terkait:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md), [ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan lupa siapa yang meminta berhenti setelah cadangan
dibuat. Surel dan pesan terkirim lagi, dan pemrosesan yang dibatasi berjalan
lagi.

## Keputusan

1. Enam jenis penghentian dicatat di `awcms_executed_erasures` (`sql/1580`, yang sedang
   berlaku diisi ulang oleh `sql/1581`), oleh basis data, dalam transaksi yang
   menghentikan: pelanggan newsletter berhenti,
   disupresi, atau disingkirkan (dihapus barisnya, atau dikosongkan bila
   disupresi), persetujuan pemasaran WhatsApp ditarik, dan
   pembatasan pemrosesan diminta atau diterapkan. Satu entri menyebut baris, atau
   profil untuk pembatasan. Tidak memuat alamat, nomor, catatan, atau alasan.
   Penghentian bisa dicabut lalu dibuat lagi, jadi waktunya bagian dari entri.
   Pengisian ulang membaca pelanggan yang sudah dihapus dari log audit dan tidak
   mendaftar apa pun yang lebih tua daripada 400 hari yang disimpan buku
   catatan.
2. `erasures:replay` mengulangnya dengan `--actor`, dry run, dan `--apply` yang
   sama. Ia hanya menghentikan: berlangganan lagi, persetujuan baru, dan
   pembatasan yang dicabut, ditolak, atau ditutup tidak didaftar. Penghentian
   yang dicabut sebelum daftar ditulis tetap diulang, lalu orang mencabutnya
   lagi.
3. Pembatasan yang diulang melewati langkah yang sama seperti pertama kali dan
   mencakup semua pemrosesan: daftar tidak membawa apa yang diizinkan orangnya
   untuk berlanjut. Bila basis data hasil pemulihan memuat pembatasan lebih lama
   yang mengizinkan sesuatu berlanjut, atau profilnya sudah digabung, replay
   tidak mengubah apa pun dan menghitungnya `manual`.
4. Pelanggan yang disingkirkan adalah penghapusan, jadi replay menyingkirkannya
   lagi lewat langkah yang sama seperti pertama kali. Penahanan hukum di basis
   data hasil pemulihan menang (`held`, dibiarkan terbuka); baris `pending` atau
   `active` tetap dihentikan langganannya (`held_withdrawn`), karena penahanan
   melarang penghapusan, bukan penghentian surel. Alamat yang disupresi
   memerlukan `EMAIL_RECIPIENT_HASH_KEYS`, tanpa itu entrinya dihitung `manual`.
   Purge menurut umur juga menghapus baris dan dicatat dengan cara yang sama:
   replay menyingkirkan lagi baris seperti itu, juga
   bila salinan hasil pemulihannya belum cukup tua untuk di-purge.
5. Berhenti berlangganan atau supresi yang diulang memakai waktu yang pertama,
   jadi retensi barisnya tidak mulai dari awal.
6. Baris atau profil yang tidak ada di basis data hasil pemulihan dihitung
   `missing`: ia ditambahkan setelah cadangan, jadi tidak ada yang bisa dikirimi
   atau diproses di sana.
7. Daftar supresi (bagian kedua #2437; diterima pemilik repositori pada
   2027-01-02, lewat dialog pilihan di sesi orkestrator, dengan hash surel
   berkunci saja). Alamat atau nomor yang dimasukkan ke daftar supresi surel atau
   WhatsApp dicatat oleh `sql/1700` (yang terdaftar sekarang, oleh `sql/1701`)
   dan dipasang lagi oleh replay. Barisnya hilang setelah pemulihan, jadi ini
   pengecualian terhadap bagian 1: entri membawa id baris, waktunya, dan hash
   berkunci penerima, seperti ADR-0202 untuk nomor WhatsApp yang dihapus. Baris
   surel dari sebelum Issue #1663 memakai SHA-256 tanpa kunci, yang bisa ditebak
   dari daftar alamat: ia tidak dicatat, dan ditinjau dengan tangan (gladi
   pemulihan, bagian 5, langkah 8). Tetap tidak ada alamat, nomor, bentuk
   tersamar, atau alasan. Jenis entri menyebut seberapa jauh supresi berlaku
   (semua pesan, atau semua kecuali pesan keamanan), sehingga replay tidak
   memblokir "lupa kata sandi" pada bagian 5 gladi pemulihan bila entrinya tidak.
   Baris yang dipasang lagi menampilkan bentuk tersamar
   `repeated after a restore` dan alasan menurut kekuatannya, bukan yang asli.
   Replay menambah atau memperluas baris dan tidak menghapus apa pun. Tanpa kunci
   hash itu di ring, entrinya dihitung `manual`.
8. Penghentian Telegram (bagian ketiga #2437; diterima pemilik repositori pada
   2027-01-02, lewat dialog pilihan di sesi orkestrator). Tujuan yang ditarik oleh kontak
   pelanggan, dan tautan chat staf yang diakhiri, dicatat oleh `sql/1900` (yang
   terhenti sekarang, oleh `sql/1901`). Ini tetap di dalam bagian 1: entri
   menyebut kontak atau tautannya, dan itu saja yang dibutuhkan replay, tanpa id
   chat, id pengguna, atau hash. Kontak atau tautan yang tidak ada di basis data
   hasil pemulihan tidak punya tujuan kiriman (bagian 6). Tujuan menjadi bagian
   jenis entri, jadi replay tidak menghentikan lebih dari yang dihentikan. Replay
   menambahkan `opt_out` ke buku persetujuan dan membatalkan pesan yang menunggu
   untuk tujuan itu, atau mengakhiri tautan lewat satu-satunya jalur pencabutan.
   Tautan yang diakhiri replay menampilkan sebab `admin`, bukan yang asli. Bukti
   persetujuan yang ditambahkannya mencatat metode `operator_withdrawal` dan
   operator yang menjalankan replay, bukan cara orangnya berhenti. Penarikan
   `support` yang diulang juga membuat kontak `started` menjadi `stopped`; selain
   itu kontak mempertahankan keadaan hasil pemulihannya, dan setiap pengiriman
   membaca buku persetujuan. Tautan atau opt-in baru tidak pernah didaftar.
9. Penghentian pengiriman (bagian keempat #2437; untuk diterima pemilik
   repositori bersama perubahan yang menambahkannya). Langganan push yang berakhir,
   penghentian tindak lanjut CRM, dan endpoint bot Telegram yang dicabut dicatat
   oleh `sql/2200` (yang terhenti sekarang, oleh `sql/2201`). Ini tetap di dalam
   bagian 1: entri menyebut langganan, prospek, atau endpoint, tanpa alamat,
   token, kunci, atau hash.
   - Langganan berakhir saat dinonaktifkan, siapa pun pelakunya, atau pindah ke
     pengguna lain. Replay menonaktifkannya, memusnahkan alamat atau token yang
     tersimpan, dan membatalkan yang menunggu untuknya. Peramban yang masih
     diinginkan mendaftar lagi.
   - Penghentian tindak lanjut didaftar menurut jangkauannya: balasan menghentikan
     tugas dari aturan, penghentian lain semua tugas. Replay mencatatnya atas nama
     operator, dengan jenis `reply_received` atau `manual`, dan bersifat
     permanen. Balasan yang terbaca dari event sebelum prospek punya tugas dari
     aturan tidak menghentikan apa pun dan tidak didaftar. Penarikan persetujuan
     atau blokir yang menghentikan tindak lanjut dengan sendirinya juga tidak
     didaftar: ia hanya berlaku selama opt-out berlaku, dan bagian 8 mengulang
     opt-out Telegram, yang event-nya menghentikan tindak lanjut lagi.
   - Replay mencabut endpoint, menghapus rahasianya, dan membatalkan pesan bot
     yang menunggu. Ia tidak meminta apa pun ke Telegram, karena webhook di sana
     mungkin sudah milik endpoint yang tidak ada di basis data hasil pemulihan.
     Operator mendaftarkan bot itu lagi.

## Alternatif

- Tahan semua pemasaran dan semua pemrosesan sampai ditinjau: tidak butuh daftar,
  tetapi peninjau tidak punya pegangan, karena basis data hasil pemulihan tidak
  tahu siapa yang berhenti.
- Bawa pemrosesan yang berlanjut, dan ulang juga pencabutan pembatasan: lebih
  dekat ke keadaan terakhir, tetapi replay jadi bisa melonggarkan pembatasan, dan
  format daftar berubah.

## Konsekuensi

- Bila entri tidak bisa ditulis, penghentiannya gagal, seperti penghapusan.
- Daftar memuat penghentian sampai ekspor terakhirnya (tiap jam sebagaimana
  dikirim).
- Pembatasan yang diulang bisa lebih luas daripada yang hilang. Bila yang
  diinginkan lebih sempit, orang mencabutnya lalu mencatat yang baru. Catatan
  permintaan, alasan, serta waktu terimanya bukan yang asli. Tenggat 72 jam
  permintaan yang diulang dihitung sejak entri dicatat.
- Rilis lama menolak seluruh daftar yang memuat jenis baru, jadi jalankan replay
  dengan rilis yang berjalan setelah pemulihan, pada basis data yang sudah
  dimigrasi.
- Hash berkunci penerima yang disupresi tinggal di buku catatan juga setelah
  entrinya dikeluarkan dari daftar supresi: 400 hari bawaan, sampai 1095 bila
  tenant mengatur retensi `data_lifecycle.executed_erasures` demikian, dan lebih
  lama di bawah penahanan hukum. Daftar yang diekspor dipangkas bersama cadangan,
  paling lambat setelah 400 hari; salinan di luar situs harus dikedaluwarsakan di
  sana.
- Supresi surel tanpa kunci yang ditambahkan setelah cadangan tidak diulang.
- Langganan push yang sudah dihapus purge sebelum `sql/2201` berjalan, dan yang
  pindah tanpa event auditnya, tidak diisi balik.
- Buku persetujuan yang ditambahkan modul turunan tidak tercakup: opt-out-nya
  harus dicatat oleh perubahan modul itu sendiri.
- Langganan balasan komentar belum punya aksi berhenti berlangganan, jadi tidak
  ada yang perlu diulang. Perubahan yang menambahkannya harus mencatatnya di buku
  catatan.

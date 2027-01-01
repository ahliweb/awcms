🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0210-a-restore-repeats-opt-outs-and-processing-restrictions.md)

<!-- i18n-source-hash: sha256:872b314d273333f7fb2b7d1ce3dffc4caf2e217fe3f357f90ede9856b9795861 -->

# ADR-0210 — Pemulihan mengulang opt-out dan pembatasan pemrosesan

- **Status:** Usulan
- **Tanggal:** 2027-01-02
- **Pengambil keputusan:** belum diterima. Pilihannya mengikuti rencana di issue #2437 (hanya arah yang lebih ketat yang diulang) dan [ADR-0203](0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md) bagian 6 (pembatasan harus diulang seperti penghapusan).
- **Terkait:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md), [ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan lupa siapa yang meminta berhenti setelah cadangan
dibuat. Surel dan pesan terkirim lagi, dan pemrosesan yang dibatasi berjalan
lagi.

## Keputusan

1. Lima penghentian dicatat di `awcms_executed_erasures` (`sql/1580`, yang sedang
   berlaku diisi ulang oleh `sql/1581`), oleh basis data, dalam transaksi yang
   menghentikan: pelanggan newsletter berhenti (juga pelanggan aktif yang
   dihapus) atau disupresi, persetujuan pemasaran WhatsApp ditarik, dan
   pembatasan pemrosesan diminta atau diterapkan. Satu entri menyebut baris, atau
   profil untuk pembatasan. Tidak memuat alamat, nomor, catatan, atau alasan.
   Penghentian bisa dicabut lalu dibuat lagi, jadi waktunya bagian dari entri.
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
4. Baris atau profil yang tidak ada di basis data hasil pemulihan dihitung
   `missing`: ia ditambahkan setelah cadangan, jadi tidak ada yang bisa dikirimi
   atau diproses di sana.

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
- Pembatasan yang diulang bisa lebih luas daripada yang hilang, dan catatan
  permintaan, alasan, serta waktu terimanya bukan yang asli. Tenggat 72 jam
  permintaan yang diulang dihitung sejak entri dicatat.
- Rilis lama menolak seluruh daftar yang memuat jenis baru, jadi jalankan replay
  dengan rilis yang berjalan setelah pemulihan, pada basis data yang sudah
  dimigrasi.
- Belum diulang, masih ditinjau manual (#2437): daftar supresi surel dan
  WhatsApp, opt-out dan binding Telegram, berhenti berlangganan balasan komentar,
  langganan push yang dihapus, dan penghentian tindak lanjut CRM. Baris
  newsletter yang dihapus saat tidak aktif juga tidak diulang.

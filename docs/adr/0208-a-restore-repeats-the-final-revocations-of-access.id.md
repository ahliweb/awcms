🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0208-a-restore-repeats-the-final-revocations-of-access.md)

<!-- i18n-source-hash: sha256:61e370d52026f439d4506fc5ad5ea2416c2e84c747ff022a9077cb4824ac7b43 -->

# ADR-0208 — Pemulihan mengulang pencabutan akses yang bersifat final

- **Status:** Usulan
- **Tanggal:** 2026-12-30
- **Pengambil keputusan:** belum diterima. Pilihannya mengikuti rencana di issue #2437 (akses yang dicabut masuk ke buku catatan ADR-0202 sebagai jenis baru).
- **Terkait:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md), [ADR-0207](0207-a-restore-ends-sessions-links-and-short-lived-codes.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan memberikan kembali akses yang dicabut setelah
cadangan dibuat, dan tidak ada apa pun di dalamnya yang mengatakan akses itu
sudah dicabut.

## Keputusan

1. Empat pencabutan yang final (tidak ada baris yang kembali dari dicabut ke
   berlaku; pemberian baru adalah baris baru) dicatat di
   `awcms_executed_erasures` (`sql/1330`, diisi ulang oleh `sql/1331`), oleh
   fungsi trigger yang dipakai penghapusan, di dalam transaksi pencabutan: hibah
   peran kepada orang atau grup, penugasan cakupan bisnis, kredensial mesin, dan
   hak akses titipan. Kedaluwarsa tidak dicatat: tanggal akhirnya ada di baris
   yang dipulihkan. Itu termasuk hak akses titipan yang diakhiri sapuan
   kedaluwarsa (alasan `expired`, tanpa pelaku).
2. Semuanya ikut dalam daftar yang sama di samping cadangan, dan
   `erasures:replay` mengulangnya dengan `--actor`, dry run, dan `--apply` yang
   sama. Ia hanya mengambil akses. Baris yang tidak ada di cadangan dihitung
   `missing`.
3. Penugasan cakupan bisnis yang merupakan batas cakupan terakhir seseorang di
   basis data hasil pemulihan **tidak** dicabut, siapa pun pelakunya.
   Mengakhirinya akan memperluas jangkauan orang itu, dan batas yang ditambahkan
   setelah cadangan tidak ada di sana. Ia dihitung `would_widen`, tetap terbuka,
   dan diperiksa secara manual.

## Alternatif

- Mencabut semua kredensial dan hibah setelah pemulihan: tidak perlu daftar,
  tetapi memutus setiap integrasi, dan peran harus diberikan lagi secara manual.
- Buku catatan dan daftar kedua: ekspor, jadwal, dan verifikasi kedua untuk
  kebutuhan yang sama.

## Konsekuensi

- Bila entri buku catatan tidak bisa ditulis, pencabutan gagal, sama seperti
  penghapusan (ADR-0202).
- Nama `erasures:replay`, `export-erasures.sh`, `awcms_executed_erasures`, dan
  format daftar tetap. Rilis lama menolak seluruh daftar yang memuat jenis baru,
  jadi ulangi dengan rilis yang berjalan sesudah pemulihan.
- Basis data hasil pemulihan harus dimigrasikan sebelum replay (langkah 4
  runbook).
- Daftar memuat pencabutan sampai ekspor terakhirnya (per jam menurut bawaan).
- Pencabutan yang diulang bisa mengambil satu-satunya peran owner sebuah tenant,
  bila penggantinya diberi peran sesudah cadangan. Apply menyatakannya, dan
  runbook menjelaskan cara memberikannya lagi.
- Daftar yang ditulis sebelum `sql/1330` tidak memuat pencabutan. Replay memberi
  peringatan, dan runbook tetap memuat kueri untuk meninjaunya secara manual.
- Pencabutan yang akan memperluas akses menahan pelepasan pesan keluar sampai
  `--accept-open` diberikan.
- Tidak diulang, masih ditinjau manual: penonaktifan (bisa dibalik), keanggotaan
  grup dan permission peran (baris yang dihapus), rahasia klien BFF, token sumber
  engagement, koneksi channel, kata sandi dan faktor kedua yang diganti, serta
  permintaan berhenti.

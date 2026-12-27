🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md)

<!-- i18n-source-hash: sha256:dcb43ada479e1669e92fadfed3613e3380519d3040f7989e89276618827ae44f -->

# ADR-0202 — Penghapusan yang sudah dijalankan dicatat di buku catatan dan didaftar di samping cadangan

- **Status:** Usulan
- **Tanggal:** 2026-12-27
- **Pemutus:** belum diterima; pilihan di bawah mengikuti rencana pada issue #2404.
- **Terkait:** Issue #2404; [ADR-0094](0094-subject-data-rights-and-per-module-personal-data-registry.id.md), [ADR-0123](0123-backup-encryption-manifest-authentication.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Cadangan masih memuat data yang dihapus sesudah cadangan itu dibuat. Pemulihan
menghidupkannya lagi, dan basis data hasil pemulihan tidak lagi mencatat bahwa
data itu pernah dihapus.

## Keputusan

1. `awcms_executed_erasures` (`sql/1180`) memuat satu baris per penghapusan:
   tenant, jenis, id data, cakupan, dan waktu. Tanpa nama, kontak, alasan, atau
   pelaku.
2. Trigger pada tabel status yang menulisnya: penghapusan data subjek yang
   disetujui, lead yang dianonimkan, kiriman formulir yang ditarik, dan kontak
   Telegram yang diakhiri. Penerima WhatsApp yang dihapus lewat nomor tidak
   punya baris data: modul menulis HMAC berkunci milik modul atas nomor itu
   (keputusan pemilik 27 Desember 2026, issue #2404). Penghapusan sebelum
   `sql/1180` tidak punya hash dan dihitung sebagai "diulang manual".
3. Entri ditulis dalam transaksi penghapusan. Bila tidak bisa ditulis,
   penghapusannya gagal.
4. `deploy/backup/export-erasures.sh` menulis seluruh buku catatan tiap jam di
   samping cadangan, terenkripsi dan terautentikasi seperti dump, lalu
   menyalinnya ke host lain.
5. `restore-postgres.sh --target` mengekspor daftar basis data tujuan sebelum
   menimpanya.
6. Entri disimpan 400 hari.
7. Selama perintah putar ulang belum ada, operator menghapus lagi data di daftar
   secara manual sebelum basis data hasil pemulihan melayani siapa pun.

## Kunci hash penerima yang dirotasi

Entri memuat hash nomor di bawah **setiap** kunci yang ada di
`WHATSAPP_RECIPIENT_HASH_KEYS` saat penghapusan, masing-masing dengan id
kuncinya. Baris hasil pemulihan membawa hash yang dipakai saat ditulis, jadi ia
ditemukan lewat kesamaan, tanpa kunci dan tanpa nomor, bila kunci itu ada di
ring saat penghapusan. Ini mencakup rotasi antara cadangan dan penghapusan,
serta antara penghapusan dan pemulihan, termasuk bila kunci lama dibuang
sesudahnya.

Tidak tercakup: baris yang ditulis dengan kunci yang sudah keluar dari ring
sebelum penghapusan (penghapusan itu sendiri tidak mencocokkannya), dan baris
pesan yang menyimpan nomor tetapi tanpa hash. Putar ulang harus menghitung hash
nomor baris itu dengan ring, dan ring saat itu harus masih memegang kunci yang
tercantum di entri. Mengganti rahasia pada id kunci yang sama memutus
kecocokan.

## Konsekuensi

- Bencana menghilangkan penghapusan sejak daftar terakhir yang sampai ke host
  lain: kira-kira satu jam dengan jadwal bawaan.
- Opt-out dan pencabutan akses juga dihidupkan lagi oleh pemulihan. Keduanya
  tidak ada di daftar; satu issue lanjutan mencakup keduanya.
- Jenis penghapusan baru memerlukan trigger sendiri.

## Alternatif yang dipertimbangkan

- **Membaca tiap sumber saat ekspor:** tanpa migrasi, tetapi sumber baru mudah
  terlupa dan penghapusan lewat nomor tidak terlihat.
- **Mengirim tiap penghapusan saat terjadi:** tanpa celah, tetapi aplikasi web
  harus memegang kredensial tujuan cadangan.

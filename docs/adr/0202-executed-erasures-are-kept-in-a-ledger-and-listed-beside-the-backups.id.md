🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md)

<!-- i18n-source-hash: sha256:c71cf9b2b7e1f92bea4c8dc81d44ecd98ce3b2f57ff0fad8481c9e3e0b712ccd -->

# ADR-0202 — Penghapusan yang sudah dijalankan dicatat di buku catatan dan didaftar di samping cadangan

- **Status:** Usulan
- **Tanggal:** 2026-12-27
- **Pemutus:** belum diterima; pilihan di bawah mengikuti rencana pada issue #2404.
- **Terkait:** Issue #2404; [ADR-0094](0094-a-data-subject-is-answered-per-tenant.id.md), [ADR-0123](0123-backup-encryption-manifest-authentication.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Cadangan masih memuat data yang dihapus sesudah cadangan itu dibuat. Pemulihan
menghidupkannya lagi, dan basis data hasil pemulihan tidak lagi mencatat bahwa
data itu pernah dihapus.

## Keputusan

1. `awcms_executed_erasures` (`sql/1180`, diisi awal oleh `sql/1181`) memuat
   satu baris per penghapusan: tenant, jenis, id data, cakupan, waktu, dan untuk
   permintaan subjek data, pengguna tenant yang dimaksud. Permintaan yang dibuat
   sesudah cadangan tidak ada di basis data hasil pemulihan, sehingga idnya saja
   tidak menunjuk siapa pun. Tanpa nama, kontak, alasan, atau pemutus.
2. Trigger pada tabel status yang menulisnya: penghapusan data subjek yang
   disetujui, lead yang dianonimkan, kiriman formulir yang ditarik, kontak
   Telegram yang diakhiri, dan catatan lead yang dihapus staf secara manual. Penerima WhatsApp yang dihapus lewat nomor tidak
   punya baris data: modul menulis HMAC berkunci milik modul atas nomor itu
   (keputusan pemilik 27 Desember 2026, issue #2404). Penghapusan sebelum
   `sql/1180` tidak punya hash dan dihitung sebagai "diulang manual".
3. Entri ditulis dalam transaksi penghapusan. Bila tidak bisa ditulis,
   penghapusannya gagal (usulan ADR ini).
4. `deploy/backup/export-erasures.sh` menulis seluruh buku catatan di samping
   cadangan, terenkripsi dan terautentikasi seperti dump, lalu menyalinnya ke
   host lain. Jadwal bawaannya tiap jam (usulan ADR ini). `restore-drill.sh`
   gagal bila daftar terbaru tidak ada, usang, atau tidak lolos verifikasi.
5. `restore-postgres.sh --target` mengekspor daftar basis data tujuan sebelum
   menimpanya.
6. Entri disimpan 400 hari (keputusan pemilik, seperti hash berkunci pada butir
   2). Ini hanya berlaku selama **tidak ada cadangan yang disimpan lebih lama
   daripada buku catatan**: cadangan yang lebih tua bisa memuat penghapusan yang
   tidak lagi disebut daftar mana pun. Daftar lokal dipangkas setelah 400 hari
   walaupun cadangan tidak pernah dipangkas; tujuan di host lain harus
   mengedaluwarsakan daftar setelah 400 hari sendiri.
7. Tidak ada perintah yang memutar ulang daftar. Operator menghapus lagi data di
   daftar secara manual sebelum basis data hasil pemulihan melayani siapa pun,
   dan menghentikan ekspor terjadwal sampai itu selesai, karena buku catatan
   hasil pemulihan hanya memuat isi cadangan.

## Kunci hash penerima yang dirotasi

Nomor telepon cukup pendek untuk ditemukan lagi dari hash-nya oleh siapa pun
yang memegang kuncinya. Entri membawa hash di bawah setiap kunci di ring, jadi
daftar melindungi sebuah nomor hanya sebaik kunci terlemah di ring.

Entri memuat hash nomor di bawah **setiap** kunci yang ada di
`WHATSAPP_RECIPIENT_HASH_KEYS` saat penghapusan, masing-masing dengan id
kuncinya. Baris hasil pemulihan membawa hash yang dipakai saat ditulis, jadi ia
dapat dicocokkan lewat kesamaan, tanpa kunci dan tanpa nomor, bila kunci itu ada di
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
- Tidak tercantum: bukti lokasi yang dihapus operator lewat
  `awcms_hr_erase_location_evidence` (`sql/306`). Hasil cek lokasi yang dihapus
  lewat permintaan yang disetujui tercakup oleh entri permintaan itu (#2402).

## Alternatif yang dipertimbangkan

- **Membaca tiap sumber saat ekspor:** tanpa migrasi, tetapi sumber baru mudah
  terlupa dan penghapusan lewat nomor tidak terlihat.
- **Mengirim tiap penghapusan saat terjadi:** tanpa celah, tetapi aplikasi web
  harus memegang kredensial tujuan cadangan.

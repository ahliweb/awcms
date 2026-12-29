🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md)

<!-- i18n-source-hash: sha256:1838eec7b95f2762e8d67f2d4047a0ee9371c241acfbea411bd001b0a87529ec -->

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
7. `bun run erasures:replay` mengulang daftar itu pada basis data hasil
   pemulihan sebelum melayani siapa pun. Tanpa `--apply` hanya uji coba (dry
   run), mencetak jumlah dan nomor baris daftar saja, dan tidak membaca apa pun
   dari daftar yang checksum, manifest, atau baris penutupnya tidak cocok, yang
   lebih tua daripada cadangannya, atau yang dibaca dari basis data lain
   daripada cadangannya. Setiap entri melewati penghapus yang sama seperti
   pertama kali, satu transaksi masing-masing, sehingga penahanan hukum di basis
   data hasil pemulihan tetap menang dan dilaporkan sebagai `held`. Permintaan
   yang dibuat sesudah cadangan dijalankan menurut subjeknya, dengan entri
   auditnya sendiri; permintaan di basis data hasil pemulihan yang tidak cocok
   dengan entrinya dianggap gagal. Entri WhatsApp diulang hanya bila waktunya
   sesudah cadangan, menurut hash berkuncinya dan nomor pada pesan yang cocok;
   yang lebih awal dianggap selesai bila buku catatan hasil pemulihan memuatnya,
   dan tetap terbuka bila tidak. Entri tenant yang tidak dikenal tetap terbuka.
   Perintah berakhir dengan kode gagal selama masih ada yang terbuka. Ekspor
   terjadwal tetap dihentikan sampai perintah berakhir tanpa kegagalan, atau
   dengan entri terbuka yang daftar dan dump-nya sudah disalin ke luar retensi.
8. Operator menyebut satu pelaku per tenant (`--actor`), yang harus pengguna
   aktif tenant itu; tenant tanpa pelaku tetap terbuka. Ditolak: satu pelaku
   untuk semua tenant (orang satu tenant akan bertindak di tenant lain); pemutus
   asli (tidak ada di daftar, dan bisa tidak ada lagi sesudah pemulihan).
9. Penghapus berjalan sebagai `awcms_app`. Hanya entri buku besar, dengan id dan
   `executed_at` miliknya, yang ditulis lewat koneksi pemilik basis data,
   sesudah penghapusan ter-commit, dengan `ON CONFLICT DO NOTHING`; bila gagal,
   perintah menyebut jumlahnya dan berakhir dengan kode gagal. Entri yang
   ditulis trigger saat pengulangan memakai waktu pengulangan. Lewat koneksi itu
   perintah juga menulis hasilnya pada penahanan pesan keluar sebuah pemulihan
   ([ADR-0204](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.id.md)).
   Ditolak: seluruh
   pengulangan sebagai pemilik (row-level security tidak lagi membatasinya);
   hak baru agar aplikasi menulis buku besar (aplikasi jadi bisa memalsukan
   entri).
10. Penarikan formulir yang diulang dicatat dengan alasan `controller_decision`,
    dan entri auditnya menyebut bahwa itu pengulangan. Ditolak: nilai alasan baru
    (migrasi dan perubahan kontrak untuk fakta yang sama); alasan pertama (tidak
    ada di daftar).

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
  tidak ada di daftar; langkah 8 runbook pemulihan meninjaunya manual (#2437).
- Jenis penghapusan baru memerlukan trigger sendiri.
- Baris yang hanya ditemukan lewat hash-nya (persetujuan, supresi, jendela
  balasan) kini dihapus oleh pengulangan; nomor tidak diperlukan.
- Penghapusan WhatsApp sebelum `sql/1180` yang tanpa hash tetap diulang manual.
- Penahanan hukum menghentikan penghapusan kontak Telegram, bukan penarikan
  persetujuannya: replay menyimpan penarikan setiap tujuan dan pesan yang
  dibatalkan, lalu menghitung entri itu sebagai `held_withdrawn`, yang tetap
  terbuka.
- Tidak tercantum: bukti lokasi yang dihapus operator lewat
  `awcms_hr_erase_location_evidence` (`sql/306`). Hasil cek lokasi yang dihapus
  lewat permintaan yang disetujui tercakup oleh entri permintaan itu (#2402).

## Alternatif yang dipertimbangkan

- **Membaca tiap sumber saat ekspor:** tanpa migrasi, tetapi sumber baru mudah
  terlupa dan penghapusan lewat nomor tidak terlihat.
- **Mengirim tiap penghapusan saat terjadi:** tanpa celah, tetapi aplikasi web
  harus memegang kredensial tujuan cadangan.

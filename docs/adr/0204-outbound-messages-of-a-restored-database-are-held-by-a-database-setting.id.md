🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.md)

<!-- i18n-source-hash: sha256:daed585f0ad063a79d9c95ff319caf2d9bda6efd0939cba394608b8d747d4cea -->

# ADR-0204 — Pesan keluar dari basis data hasil pemulihan ditahan oleh setelan basis data

- **Status:** Usulan
- **Tanggal:** 2026-12-28
- **Pengambil keputusan:** belum diterima. Pemilik menjawab pada 28 Desember 2026 bahwa pesan yang masih antre di backup dibatalkan; mekanismenya mengikuti rencana di issue #2437.
- **Terkait:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan masih menyimpan pesan yang antre saat backup dibuat,
serta akun dan persetujuan seperti saat itu. Job pengirim yang berjalan atasnya
akan mengirimkannya sebelum penghapusan diulang.

## Fakta yang diukur

Pada PostgreSQL 18.7 dan 17.12 (container sekali pakai, 28 Desember 2026):

1. Setelan basis data bertahan sesudah `pg_restore --clean --if-exists` ke basis
   data yang sama, ikut saat basis data diganti nama, dan dump yang dibuat saat
   ditahan tidak membawanya ke basis data lain (restore tanpa `--create`).
2. Sesi yang dibuka sebelum setelan dipasang, jadi juga koneksi server pada
   pooler, tidak melihatnya lewat `current_setting`, dan sesi bisa menimpanya di
   sana. `pg_db_role_setting` langsung menampilkan nilai baru dan tidak bisa
   ditimpa.
3. Pemilik basis data yang bukan superuser tidak boleh memasangnya ("permission
   denied to set parameter") sampai superuser menjalankan
   `GRANT SET ON PARAMETER awcms.outbound_hold TO <owner>`. Peran yang bukan
   pemilik basis data tidak boleh sama sekali.

## Keputusan

1. Saklarnya setelan basis data `awcms.outbound_hold`, berisi waktu UTC mulainya
   pemulihan. Tanpa tabel dan tanpa migrasi: tabel akan ditimpa oleh pemulihan
   yang harus dijaganya.
2. `restore-postgres.sh --target` memasangnya sebelum `pg_restore`. Bila perannya
   tidak boleh, ia menolak sebelum mengubah apa pun dan mencetak GRANT-nya.
   `--without-outbound-hold` memulihkan tanpa saklar dan menyatakannya; tidak
   pernah menjadi bawaan. `security:readiness` memperingatkan lebih dulu.
3. Semua yang mengirim membacanya dari katalog di dalam transaksi klaimnya:
   email, push, WhatsApp, Telegram (dua modul), social publishing, dan kedua
   dispatcher domain event. Selama ditahan, **semua** consumer domain event
   berhenti, bukan hanya yang mengirim. Penerbitan terjadwal tidak membuat job
   sosial untuk artikel yang jatuh tempo sebelum waktu mulai, pengingat booking
   dicatat tetapi tidak diantrekan, dan poll worker OMES menjawab `idle`.
   Penghapusan profil otomatis dan job pemberitahuannya (Issue #2405) tidak
   memberi tahu dan tidak menghapus siapa pun, karena 72 jam sebuah
   pemberitahuan dimulai saat ia diantrekan. Karena alasan yang sama job
   pemberitahuan akun tidak memberi tahu siapa pun, dan usulan retensi sebuah
   akun tidak dapat disetujui (`409 OUTBOUND_HOLD_ACTIVE`): pemberitahuan yang
   terbaca "queued" di backup bisa jadi tidak pernah terkirim.
   Pembacaan yang gagal adalah galat (`outbound.hold.read_failed`) dan, seperti
   nilai yang bukan waktu, menahan semuanya. Setiap job terjadwal didaftarkan
   sebagai ditahan atau tidak beserta alasannya, atau sebuah uji gagal.
4. Satu-satunya pesan yang keluar saat ditahan adalah email reset kata sandi yang
   diantrekan sesudah penahanan dimulai, dan hanya setelah replay menulis
   tandanya. Email pendaftaran mandiri diantrekan pada kategori yang sama, jadi
   ikut lewat. Pengecualian itu terbuka begitu tandanya ada, juga bila replay
   menyisakan entri terbuka.
5. `erasures:replay --apply` yang selesai menulis hasilnya pada penahanan, lewat
   koneksi pemiliknya, sebagai `<waktu mulai>;open=<entri yang tersisa terbuka>`.
   Run yang gagal mencabut tanda sebelumnya. Waktu mulai yang tidak terbaca, atau
   peran pemilik yang tidak boleh menulis penahanan, ditolak sebelum ada yang
   dihapus.
6. `bun run outbound:release` (pemilik basis data) menolak sampai tanda itu ada,
   dan selama tanda itu menyebut entri terbuka kecuali `--accept-open` diberikan. `--without-replay --reason=<teks>` melepas
   bila replay tidak bisa dijalankan, dengan peringatan bahwa orang yang sudah
   dihapus bisa kembali. Waktu mulai yang tidak terbaca dan peran yang tidak boleh
   menghapus setelan ditolak sebelum mengubah apa pun. Ia membatalkan antrean yang
   dibuat sebelum penahanan dan pengingat booking yang sudah jatuh tempo,
   melewati delivery tertunda milik consumer verdict OMES (worker eksternal akan
   mengerjakannya; setiap consumer diklasifikasi atau sebuah uji gagal),
   mencatat audit per tenant, dengan pelaku bila `--actor` diberikan, dan
   menghapus setelan paling akhir. Catatan pemberitahuan sebelum penghapusan
   otomatis yang emailnya dibatalkan ikut dihapus, sehingga orangnya diberi tahu
   lagi dan penghapusan menunggu 72 jam lagi. Pemberitahuan sesudah yang masih
   antre di backup dibatalkan dan tidak diulang.

## Alternatif

- `COMMENT ON DATABASE`: tanpa GRANT, tetapi menaruh kendali pada teks bebas yang
  bisa ditimpa operator.
- Tabel di skema yang dikecualikan dari dump: butuh migrasi, dan belum ada di
  basis data kosong sebelum pemulihan.

## Konsekuensi

- Instalasi tanpa superuser perlu GRANT sekali, atau memulihkan tanpa saklar dan
  menghentikan job pengirim dengan tangan. Tanpa penahanan, pelepasan tidak
  melakukan apa pun, jadi antrean dari backup dikirim saat job dijalankan.
- Pemulihan fisik (snapshot, PITR) atau `pg_restore` manual tidak memasang
  saklar; runbook memasangnya dengan tangan.
- Ini pengaman operasi, bukan batas keamanan: pemilik basis data bisa
  menghapusnya.
- Catatan pemberitahuan sebelum penghapusan berarti sudah diberi tahu, jadi
  mempertahankannya membuat penghapusan tetap berjalan bagi orang yang emailnya
  dibatalkan. Email yang dibatalkan masih menyimpan alamatnya sampai purge antrean
  email menghapusnya (`email.messages`, bawaan 90 hari).
- Setelah pemulihan urutannya replay, lalu pelepasan, lalu persetujuan usulan
  retensi akun (Issue #2405; runbook uji pemulihan).
- Tidak terjangkau: `crm-follow-up:dispatch`, `omnichannel-inbox:sla`, dan
  `channel-accounts:authorization-notice` (pemberitahuan staf yang diantrekan
  selama penahanan dikirim sesudahnya),
  antrean OMES itu sendiri,
  perubahan webhook Telegram yang tertunda, dan job yang menulis ke layanan luar
  tanpa mengirim pesan (record DNS, penyimpanan). Runbook gladi pemulihan bagian
  8 menyebut apa yang diperiksa.
- Pelepasan mempertahankan delivery tertunda milik consumer lain. Koreksi
  kehadiran yang sudah disetujui diterapkan karena memengaruhi gaji, dan
  pemohonnya bisa menerima email hasilnya dua kali.
- Satu pembacaan katalog kecil per klaim.

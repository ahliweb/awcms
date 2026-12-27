🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.md)

<!-- i18n-source-hash: sha256:6ca58d0c0093ec0587a49da1f6c5df4f40757621027b1032f3a65df437c1d544 -->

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
3. Setiap job yang mengirim membacanya dari katalog di dalam transaksi klaimnya:
   email, push, WhatsApp, Telegram (dua modul), social publishing, dan kedua
   dispatcher domain event. Pembacaan yang gagal, atau nilai yang bukan waktu,
   menahan semuanya. Job pengirim baru menggagalkan uji sampai didaftarkan.
4. Satu-satunya pesan yang keluar saat ditahan adalah reset kata sandi yang
   diantrekan sesudah penahanan dimulai.
5. `bun run outbound:release` (pemilik basis data) menolak sampai
   `erasures:replay --apply` selesai, dan selama replay menyisakan entri terbuka
   kecuali `--accept-open` diberikan. Ia membatalkan antrean yang dibuat sebelum
   penahanan, melewati delivery tertunda milik consumer yang akan mengirim lagi
   (surat, dan verdict OMES yang lalu dikerjakan worker eksternal; setiap
   consumer diklasifikasi atau sebuah uji gagal), mencatat audit per tenant, dan
   menghapus setelan paling akhir.

## Alternatif

- `COMMENT ON DATABASE`: tanpa GRANT, tetapi menaruh kendali pada teks bebas yang
  bisa ditimpa operator.
- Tabel di skema yang dikecualikan dari dump: butuh migrasi, dan belum ada di
  basis data kosong sebelum pemulihan.

## Konsekuensi

- Instalasi tanpa superuser perlu GRANT sekali, atau memulihkan tanpa saklar dan
  menghentikan job pengirim dengan tangan.
- Pemulihan fisik (snapshot, PITR) atau `pg_restore` manual tidak memasang
  saklar; runbook memasangnya dengan tangan.
- Ini pengaman operasi, bukan batas keamanan: pemilik basis data bisa
  menghapusnya.
- Tidak terjangkau: job yang mengantrekan pesan baru dari keadaan yang
  dipulihkan (`booking:reminders:dispatch`, `crm-follow-up:dispatch`) dan poll
  worker OMES. Runbook menghentikannya sampai dilepas.
- Satu pembacaan katalog kecil per klaim.

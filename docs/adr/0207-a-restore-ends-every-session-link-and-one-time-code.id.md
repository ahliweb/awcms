🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0207-a-restore-ends-every-session-link-and-one-time-code.md)

<!-- i18n-source-hash: sha256:74d402e8d8624b09a68ebbf3e26916272816d22ad32b882ac1b18b4aeb15bb30 -->

# ADR-0207 — Pemulihan mengakhiri setiap sesi, tautan, dan kode sekali pakai

- **Status:** Usulan
- **Tanggal:** 2026-12-30
- **Pengambil keputusan:** belum diterima. Pilihan ini mengikuti rencana di issue #2437 (baris berumur pendek tidak memerlukan daftar).
- **Terkait:** Issue #2437; [ADR-0204](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan memuat sesi, tautan reset, undangan, dan kode sekali
pakai sebagaimana keadaannya saat cadangan dibuat. Yang sudah diakhiri atau
dipakai sejak itu bisa dipakai lagi, dan tidak ada apa pun di basis data hasil
pemulihan yang menyebut yang mana.

## Keputusan

1. Semuanya diakhiri, di setiap tenant: sesi, token reset kata sandi, undangan
   yang masih menunggu, kode serah terima sesi, tantangan MFA, dan kode tautan
   Telegram. Hanya baris yang masih bisa dipakai yang diubah, sehingga run kedua
   tidak mengubah apa pun.
2. `deploy/backup/end-restored-access.sql` mengerjakannya, dan
   `restore-postgres.sh --target` menjalankannya sesudah `pg_restore`. Tidak ada
   opsi untuk melewatinya. Ia tidak memerlukan runtime aplikasi, sehingga juga
   berlaku untuk pemulihan fisik atau `pg_restore` manual, dijalankan sendiri.
3. Ia berjalan sebagai pemilik basis data, satu tenant sekali, karena tabelnya
   berada di bawah row-level security `FORCE`. Setiap tenant yang ada sesuatu
   diakhiri mendapat satu peristiwa audit `restore.access_ended` berisi hitungan
   tanpa pelaku.

## Alternatif

- Daftar di samping cadangan, diputar ulang seperti penghapusan: orang tetap
  masuk, tetapi perlu jenis buku catatan dan trigger baru, dan kehilangan yang
  berubah sesudah daftar terakhir. Masuk lagi lebih murah daripada itu.
- Satu langkah dari `erasures:replay`: tidak berjalan bila replay tidak bisa
  dijalankan.
- Epoch sesi baru yang dibaca setiap permintaan: perlu migrasi, dan angkanya ikut
  diputar mundur oleh pemulihan itu sendiri.

## Konsekuensi

- Sesudah pemulihan semua orang masuk lagi, undangan yang masih terbuka harus
  diterbitkan lagi, dan reset kata sandi harus diminta lagi.
- Kata sandi, faktor MFA, atau passkey yang diganti sesudah cadangan masih yang
  lama (pemilik memutuskan akun seperti itu mengaturnya lagi; belum dibangun).
- Tidak diakhiri: kredensial mesin, rahasia klien BFF, token sumber engagement,
  hak akses titipan, peran, cakupan, penonaktifan, koneksi channel, dan tautan
  pratinjau tema. Permintaan berhenti juga tidak diulang. Runbook restore drill
  meninjaunya secara manual.
- Token pemilihan tenant berumur paling lama 120 detik dan tantangan passkey
  paling lama 15 menit; keduanya tidak diubah.

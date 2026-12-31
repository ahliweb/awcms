🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0207-a-restore-ends-sessions-links-and-short-lived-codes.md)

<!-- i18n-source-hash: sha256:9d306e44fba7a63dae226de0051ab9832bfd041de7d9e55d69c77166af45d8eb -->

# ADR-0207 — Pemulihan mengakhiri sesi, tautan, dan kode berumur pendek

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

1. Yang berikut diakhiri, di setiap tenant, bila masih bisa dipakai (umurnya
   adalah nilai bawaan), sehingga run kedua tidak mengubah apa pun:

   - sesi (120 menit, paling lama 7 hari);
   - token reset kata sandi (30 menit);
   - undangan yang masih menunggu (168 jam);
   - kode serah terima sesi (60 detik);
   - tantangan MFA (300 detik);
   - kode tautan Telegram (10 menit);
   - tantangan enrollment OMES yang masih menunggu (15 menit), ditandai
     `expired`.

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
  lama sesudah
  langkah ini. Replay mengambil kata sandi atau faktor MFA yang berubah
  ([ADR-0209](0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.id.md)).
- Tidak diakhiri, walaupun berumur pendek (pemulihan dalam umurnya membuatnya
  bisa dipakai lagi): token pemilihan tenant (120 detik), tantangan passkey
  (paling lama 15 menit), permintaan single sign-on (10 menit), state OAuth
  channel (10 menit), konfirmasi tautan Telegram yang menunggu (10 menit),
  tantangan formulir publik yang sudah dipecahkan (15 menit), tautan pratinjau
  tema (30 menit, paling lama 120), dan kode akses titipan yang belum dipakai
  (24 jam).
- Tidak diakhiri, tanpa kedaluwarsa: kode pemulihan MFA. Kode yang dipakai
  sesudah cadangan berlaku lagi. Runbook restore drill meninjau yang sudah
  dipakai dan mereset MFA akun itu.
- Tidak diulang oleh langkah ini: perubahan pada rahasia klien BFF, token sumber
  engagement, penonaktifan, dan koneksi channel, serta permintaan berhenti.
  Kredensial mesin, hak akses titipan, hibah peran, dan cakupan bisnis yang
  dicabut diulang oleh replay
  ([ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.id.md)). Runbook restore drill meninjaunya secara
  manual. Baris yang dihapus, misalnya keanggotaan grup, hanya tampak di
  peristiwa audit.

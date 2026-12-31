🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.md)

<!-- i18n-source-hash: sha256:331a2f36cc801d9a1212420f9e2c2c20674b7798079bed074c97999613a1bfb7 -->

# ADR-0209 — Pemulihan membuat kata sandi atau faktor kedua yang berubah diatur ulang

- **Status:** Usulan
- **Tanggal:** 2026-12-31
- **Pengambil keputusan:** perilakunya diputuskan pemilik repositori di issue #2437 (27 dan 28 Desember 2026). Cara membangunnya, di bawah, belum diterima.
- **Terkait:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md), [ADR-0207](0207-a-restore-ends-sessions-links-and-short-lived-codes.id.md), [ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan memuat kata sandi dan faktor kedua pada saat cadangan
dibuat. Bila seseorang menggantinya karena diketahui orang lain, orang lain itu bisa
masuk lagi. Pemilik memutuskan:

- akun yang kata sandi, MFA, atau passkey-nya berubah sesudah cadangan mengaturnya
  lagi sebelum bisa masuk; ini tidak diserahkan ke tinjauan manual;
- bila hanya MFA atau passkey yang berubah, kata sandinya juga diatur ulang;
- akun tanpa kotak surat yang berfungsi mendapat tautan sekali pakai yang dicetak
  operator di server, dan log audit mencatatnya.

## Keputusan

1. Trigger mencatat setiap perubahan di `awcms_executed_erasures` (`sql/1370`), di
   dalam transaksi yang melakukannya: `password_changed` (penggantian atau reset,
   bukan masuk pertama yang menyalin hash yang tidak berubah) dan `mfa_changed`
   (faktor diaktifkan atau dimatikan, atau kode pemulihan diterbitkan). Entrinya
   memuat principal, waktu, dan tenant tempat perubahan dibuat. Tidak ada rahasia di
   dalamnya.
2. Perubahan ini terjadi lebih dari sekali, jadi waktunya menjadi bagian dari kunci
   unik dan dari pembandingan saat replay.
3. `erasures:replay` mengganti kata sandi dengan yang tidak diketahui siapa pun, yang
   juga mengakhiri sesi, dan setelah perubahan MFA menghapus faktor dan kode
   pemulihannya. Orangnya memakai "lupa kata sandi", lalu mendaftarkan MFA lagi. Run
   kedua tidak menyentuh kata sandi yang sudah dipasang di antaranya, kecuali bila
   masih ada entri orang itu yang terbuka: saat diterapkan, kata sandi barunya ikut
   diambil.
4. `bun run identity:reset-link` mencetak tautan reset untuk satu akun, bagi operator
   yang punya akses ke server. Penolakannya mengikuti rute publik, dan ia menulis
   peristiwa audit `critical` tanpa tautannya.

## Alternatif

- Mewajibkan semua orang memasang kata sandi baru setelah pemulihan: tidak perlu buku
  catatan, tetapi mengunci semua akun, juga yang tanpa kotak surat.
- Tanda "wajib ganti kata sandi" yang diperiksa saat masuk: kata sandi lama masih
  diterima sebagai bukti, padahal itu yang harus dicegah.
- Menyimpan hash kata sandi baru di daftar: tidak perlu reset, tetapi kredensial akan
  berada di samping cadangan.

## Konsekuensi

- Kata sandi atau faktor kedua hanya bisa diubah di dalam transaksi yang menetapkan
  tenant. Tanpa itu, atau bila entrinya tidak bisa ditulis, perubahannya gagal.
- Seseorang punya satu kata sandi untuk semua tenant, jadi entri dari satu tenant
  mengambilnya di semua tenant.
- Daftar memuat perubahan sampai ekspor terakhirnya (per jam menurut bawaan).
  Perubahan sesudahnya hilang bersama basis datanya, dan kata sandi lama berlaku lagi.
- Perubahan yang tercatat di tenant yang tidak ada di cadangan tetap terbuka sebagai
  `unknown_tenant`. Orang yang sama bisa ada di tenant lain dengan kata sandi lama,
  jadi runbook memeriksanya.
- `sql/1372` menautkan setiap akun yang belum punya principal, karena perubahan kata
  sandinya tidak akan tercatat. Entri yang orangnya tidak ada di basis data hasil
  pemulihan dihitung `manual`, dan runbook menjelaskan cara memeriksanya.
- Tidak ada pengisian ulang: waktu perubahan terdahulu tidak disimpan. Daftar yang
  ditulis sebelum `sql/1370` tidak memuatnya. Bila cadangannya lebih tua daripada
  `sql/1370`, replay memperingatkan dan menghitung satu entri terbuka pada setiap
  run, dan runbook tetap memuat cara manual.
- Replay menghapus faktor kedua, tetapi tidak ada yang memaksa memasang yang baru.
  Tenant yang tidak mewajibkan MFA menerima orangnya dengan kata sandi baru saja, dan
  masuk lewat single sign-on hanya meminta faktor bila ada. **Terbuka untuk
  pemilik:** menerima ini, atau mewajibkan pendaftaran sebelum masuk berikutnya.
- Kode pemulihan MFA yang sudah dipakai tidak dicatat dan berlaku lagi. Runbook
  meninjaunya.
- Tidak ada kode di repositori ini yang menyimpan passkey hari ini. Perubahan yang
  menambahkannya harus menambah trigger-nya sendiri.

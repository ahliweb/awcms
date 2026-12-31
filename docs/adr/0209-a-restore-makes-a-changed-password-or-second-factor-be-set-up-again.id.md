🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.md)

<!-- i18n-source-hash: sha256:eaca33c928ad2b8ce1b5024ad5054190ca54c3ded5938dd518488ad50116c05c -->

# ADR-0209 — Pemulihan membuat kata sandi atau faktor kedua yang berubah diatur ulang

- **Status:** Usulan
- **Tanggal:** 2026-12-31
- **Pengambil keputusan:** perilakunya diputuskan pemilik repositori di issue #2437 (27, 28, dan 31 Desember 2026). Cara membangunnya, di bawah, belum diterima.
- **Terkait:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md), [ADR-0207](0207-a-restore-ends-sessions-links-and-short-lived-codes.id.md), [ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.id.md), [`restore-drill.id.md`](../awcms/restore-drill.id.md).

## Konteks

Basis data hasil pemulihan memuat kata sandi dan faktor kedua pada saat cadangan
dibuat. Bila seseorang menggantinya karena diketahui orang lain, orang lain itu bisa
masuk lagi. Pemilik memutuskan:

- akun yang kata sandi, MFA, atau passkey-nya berubah sesudah cadangan mengaturnya
  lagi sebelum bisa masuk; ini tidak diserahkan ke tinjauan manual;
- bila hanya MFA atau passkey yang berubah, kata sandinya juga diatur ulang;
- akun tanpa kotak surat yang berfungsi mendapat tautan sekali pakai yang dicetak
  operator di server, dan log audit mencatatnya;
- akun yang faktor MFA atau passkey-nya berubah sesudah cadangan mendaftarkan faktor
  baru sebelum masuk berikutnya, juga akun single sign-on (31 Desember 2026).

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
   pemulihannya. Orangnya memakai "lupa kata sandi". Run
   kedua tidak menyentuh kata sandi yang sudah dipasang di antaranya, kecuali bila
   masih ada entri orang itu yang terbuka: saat diterapkan, kata sandi barunya ikut
   diambil.
4. `bun run identity:reset-link` mencetak tautan reset untuk satu akun, bagi operator
   yang punya akses ke server. Penolakannya mengikuti rute publik, dan ia menulis
   peristiwa audit `critical` tanpa tautannya.
5. Setelah perubahan MFA, replay juga menandai orangnya
   (`awcms_principals.mfa_reenrollment_required_at`, `sql/1420`). Selama tanda itu
   terpasang, login kata sandi, pemilihan tenant, pindah tenant, dan callback single
   sign-on tidak menerbitkan sesi dan tidak pula tantangan MFA: jawabannya
   `MFA_ENROLLMENT_REQUIRED` dengan grant pendaftaran, apa pun kebijakan MFA
   tenantnya. Hanya aktivasi faktor baru yang menghapus tandanya. Bila pendaftaran
   dimatikan (`AUTH_MFA_ENABLED`), login ditolak dengan `MFA_DISABLED`. Grant dari
   callback berasal `sso`, dan sesi sesudah pendaftaran adalah sesi `sso`, sehingga
   tidak bisa pindah tenant.
6. Faktor dan tanda itu milik orangnya di semua tenant, jadi penyedia identitas satu
   tenant tidak menjamin tenant lain (ADR-0088). Grant `sso` tidak memerlukan kata
   sandi hanya bila orangnya tidak punya identitas di tenant lain. Selain itu
   `enroll/start` meminta kata sandi saat ini, yang sudah dibatalkan replay: orang itu
   mengatur ulang kata sandinya lebih dulu. Bila tenant ini mematikan login kata
   sandi, ia masuk dengan kata sandi di tenant lain dan mendaftar di sana, atau
   administrator memasukkan identitasnya ke daftar break-glass.
7. Yang diterbitkan sebelum replay tidak berlaku sesudahnya. Replay membuang
   pemilihan tenant yang tertunda; grant pendaftaran yang terbit sebelum tanda
   ditolak; tidak ada tantangan MFA yang diterima selama tanda terpasang; dan callback
   membaca tanda itu lagi, di bawah kunci baris orangnya, di tempat sesinya ditulis.

## Alternatif

- Mewajibkan semua orang memasang kata sandi baru setelah pemulihan: tidak perlu buku
  catatan, tetapi mengunci semua akun, juga yang tanpa kotak surat.
- Tanda "wajib ganti kata sandi" yang diperiksa saat masuk: kata sandi lama masih
  diterima sebagai bukti, padahal itu yang harus dicegah. Tanda pada keputusan 5
  lain: faktor hasil pemulihan dihapus dulu, dan tanda itu hanya meminta yang baru.
- Menyalakan kebijakan wajib MFA pada tenant setelah pemulihan: semua akun ikut
  diminta, padahal seseorang punya satu faktor untuk semua tenant.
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
- Deployment yang mematikan MFA menahan akun bertanda di luar sampai
  `AUTH_MFA_ENABLED=true` dan kunci MFA dipasang.
- Belum ada halaman browser untuk pendaftaran atau tantangan pada login single
  sign-on: callback menjawab dengan JSON. Sampai halaman itu ada, orang yang hanya
  punya single sign-on menyelesaikannya dengan klien API, atau administrator
  mengizinkan identitasnya masuk dengan kata sandi untuk langkah itu (runbook,
  langkah 7).
- Grant pendaftaran dari login kata sandi atau callback sekuat login itu sendiri:
  siapa pun yang lebih dulu memegang kredensialnya memasang faktor baru. Kata
  sandinya saat itu sudah baru; akun single sign-on satu tenant bersandar pada
  penyedia identitas tenant itu.
- Orang di beberapa tenant yang hanya punya single sign-on tidak bisa mendaftar tanpa
  kata sandi, dan itu memerlukan satu langkah administrator.
- Dengan cadangan atau daftar dari sebelum `sql/1370`, tidak ada yang ditandai.
  Runbook memberi pernyataan untuk memasang tandanya secara manual.
- Kode pemulihan MFA yang sudah dipakai tidak dicatat dan berlaku lagi. Runbook
  meninjaunya.
- Tidak ada kode di repositori ini yang menyimpan passkey hari ini. Perubahan yang
  menambahkannya harus menambah trigger-nya sendiri, dan memutuskan bahwa mendaftarkan
  passkey baru menghapus tandanya.

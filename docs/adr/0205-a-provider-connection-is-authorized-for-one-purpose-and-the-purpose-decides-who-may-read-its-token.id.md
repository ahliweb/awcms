🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0205-a-provider-connection-is-authorized-for-one-purpose-and-the-purpose-decides-who-may-read-its-token.md)

<!-- i18n-source-hash: sha256:d7f94d16975eec4a1c75139278c9503c45bca8decec3c38858fa56cb99ef5359 -->

# ADR-0205 — Koneksi penyedia diotorisasi untuk satu tujuan, dan tujuan itu menentukan siapa yang boleh membaca tokennya

- **Status:** Usulan
- **Tanggal:** 2026-12-28
- **Pemutus:** pemilik untuk empat keputusan yang ditandai di bawah (27 Desember 2026, issue #2358); sisanya belum diterima.
- **Terkait:** Issue #2358; [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) (bagian 2, 3, dan 5), [ADR-0174](0174-social-token-ingress-runs-as-its-own-database-role-derives-one-least-privilege-token-per-page-and-discards-the-user-token.id.md) (job token).

## Konteks

Tenant ingin menjawab pesan dan komentar di akun sosialnya. Koneksi yang ada
sekarang dibuat untuk menerbitkan. Koneksi itu tidak mencatat apa yang diizinkan
orangnya, sehingga:

- penerbit bisa membaca token sosial mana pun yang akunnya memiliki grant
  `publish`, dan grant itu hanya baris yang diketik seseorang;
- scope yang diberikan orang disimpan tetapi tidak pernah dibaca lagi;
- akun Instagram atau Page tidak pernah menjadi `connected`, dan akun yang
  otorisasinya berakhir tidak bisa mendapat yang baru.

## Keputusan

1. **Satu koneksi, satu tujuan** (`sql/1110`): `publishing` atau `conversation`.
   Dipilih saat `oauth/start` (bawaan `publishing`), disalin ke koneksi, dan tidak
   pernah berubah; trigger menjaganya untuk setiap role database. Semua koneksi
   yang sudah ada adalah koneksi penerbitan.
2. **Tujuan menentukan job mana yang membaca token.** Penerbit
   (`awcms_social_dispatch`) hanya melihat koneksi penerbitan, role balasan
   (`awcms_channel_reply`) hanya koneksi percakapan.
3. **Satu akun boleh memiliki dua koneksi, satu per tujuan** (pemilik). Koneksi
   kedua datang di slice berikutnya. Sampai itu ada, akun tetap pada
   tujuan saat didaftarkan, dan koneksi bertujuan lain ditolak.
4. **App penyedia milik tenant** untuk Instagram, Facebook, dan TikTok, dan milik
   deployment untuk YouTube (pemilik). Ini menggantikan ADR-0174 Q4 untuk koneksi
   percakapan. Kodenya datang di slice berikutnya.
5. **Kapabilitas membutuhkan scope yang diberikan orangnya.** Pada koneksi
   percakapan, `reply`, `dm`, `comments`, dan `inbound` ditolak dengan
   `SCOPE_NOT_GRANTED` bila scope-nya tidak ada, saat dicatat dan sekali lagi pada
   setiap pemakaian. Koneksi penerbitan tidak pernah membawa keempatnya, untuk
   keenam penyedia sosial; koneksi percakapan tidak pernah membawa `publish`. Sidik scope sebagai bukti ditulis server, bukan orangnya. TikTok,
   Threads, dan LinkedIn belum punya daftar scope, jadi tidak ada yang diberikan
   untuk mereka pada koneksi percakapan.
6. **Jawaban yang lebih luas daripada permintaan** diperlakukan menurut tujuan.
   Untuk `conversation`, setiap scope tambahan mengakhiri grant. Untuk
   `publishing`, scope tambahan yang membaca pesan atau komentar mengakhirinya;
   scope tambahan lain tidak dicatat, seperti sebelumnya. Lihat "Mengapa jawaban
   yang lebih luas dibedakan".
7. **Callback milik sesi yang memulainya.** State menyimpan id sesi. Pada sesi
   lain, juga sesi lain milik orang yang sama, dan untuk state tanpa sesi,
   jawabannya `STATE_INVALID` biasa dan orangnya memulai lagi.
8. **Akun menjadi `connected` bila penyedia menyebutnya.** Saat seseorang
   mendaftarkan akun, atau mengarahkannya ke sebuah koneksi, dan subjek grant yang
   aktif persis akun itu, akun tersambung (`SUBJECT_VERIFIED`). Koneksi percakapan
   tanpa subjek tidak mengikat apa pun. Tidak ada migrasi atau job yang
   menyambungkan akun.
9. **Akun dapat diarahkan ke koneksi baru** lewat
   `PUT /accounts/{id}/connection`: penyedia, tujuan, dan subjek yang sama. Koneksi
   lama diakhiri, kecuali akun hidup lain memakainya. Akun yang pernah dicabut
   kembali tanpa kapabilitasnya. Bila akun eksternalnya dipegang tenant lain, atau
   koneksinya berubah selama panggilan, tidak ada yang berubah. Menyebut koneksi
   yang sekarang sekali lagi tidak memulihkan akun yang terdegradasi.
10. **Setiap penyedia diterima lewat pull request sendiri** (pemilik), dan setiap
    konektor tetap mati sampai saat itu. YouTube diizinkan walaupun satu-satunya
    izin untuk menjawab juga membolehkan mengunggah dan menghapus video (pemilik);
    layar penyambungan harus mengatakannya. Otorisasi yang dicabut ditampilkan di
    layar dan dikirim satu kali lewat email (pilihan proyek). TikTok menunggu
    sampai seseorang membaca halaman resminya.

## Mengapa jawaban yang lebih luas dibedakan

Rencananya adalah mengakhiri setiap grant yang jawabannya memuat scope yang tidak
diminta. Untuk koneksi penerbitan, itu mengakhiri grant yang berfungsi hari ini:
penyedia bisa melaporkan scope yang dulu diberikan orang yang sama ke app yang
sama, dan Meta menambahkan `public_profile` sendiri. Tidak mencatat scope seperti
itu memang menyembunyikan sesuatu, karena tokennya tetap membawanya. Tetapi
penerbit tidak bisa memakainya untuk membaca pesan, kecuali itu scope pesan atau
komentar, dan justru scope itu yang mengakhiri grant. Koneksi percakapan masih
baru, jadi tidak ada yang rusak karena bersikap ketat, dan tokennyalah yang
membaca pesan pribadi.

Mengakhiri grant di sini tidak mencabutnya di penyedia. Orangnya menghapus app itu
di sana.

## Yang belum dijanjikan pemisahan ini

"Penerbit tidak pernah memegang token yang membaca pesan" diperiksa pada satu
saat: penukaran kode, terhadap scope yang dilaporkan penyedia waktu itu. Tiga celah
tersisa.

- **Token penerbitan yang tersimpan bisa meluas kemudian.** Di Meta, izin
  kemungkinan milik orang dan app, bukan milik satu token. Bila app yang sama
  kemudian diotorisasi untuk percakapan, token penerbitan yang tersimpan
  sebelumnya bisa mendapat hak membaca pesan, dan tidak ada yang mengetahuinya di
  sini. **Syarat untuk menerima konektor percakapan Meta:** konektor itu memakai
  app penyedia yang berbeda dari app penerbitan, kecuali uji dengan akun nyata
  menunjukkan bahwa token penerbitan yang tersimpan tidak meluas. Konektor Google
  tidak memakai otorisasi inkremental (`include_granted_scopes`).
- **Koneksi dari sebelum `sql/1110` menjadi koneksi penerbitan tanpa
  pemeriksaan.** Scope tokennya tidak diverifikasi. Konektor di repositori ini
  tidak pernah meminta scope pesan atau komentar, tetapi tidak ada yang menanyakan
  kepada penyedia apa yang dibawa token itu.
- **TikTok, Threads, dan LinkedIn belum punya daftar scope pesan dan komentar,**
  jadi jawaban yang lebih luas pada otorisasi penerbitan mereka tidak dikenali.
  Pull request yang menerima konektor penerbitannya menambahkan daftar itu lebih
  dulu.

## Konsekuensi

- Migrasi dijalankan sebelum kode baru berjalan. Kode baru membaca kolom baru dan
  gagal tanpanya (SQLSTATE 42703); rilis sebelumnya bekerja pada database yang
  sudah dimigrasi.

- Mencatat `reply`, `dm`, `comments`, atau `inbound` pada koneksi penerbitan
  penyedia sosial sekarang ditolak, dan grant semacam itu yang
  sudah ada tidak berlaku lagi. Hanya role balasan yang akan memakainya, dan tidak
  ada yang memakai role itu.
- Orang yang masuk lagi, berpindah tenant, atau memperbarui sesi di antara start
  dan callback harus memulai lagi.
- Selama rollout, rilis sebelumnya tetap menulis koneksi penerbitan. State
  terbukanya tidak punya sesi, jadi rilis baru menolaknya.
- Tujuan mengikat kedua job yang MEMAKAI token. Aplikasi web, job token, dan
  rotasi kunci tetap membaca token untuk kedua tujuan, seperti sebelumnya.
- Job yang dibobol dan memegang role-nya sendiri beserta key ring tetap bisa
  membaca token untuk tujuannya di semua tenant (ADR-0148, bagian 5). Tujuan
  memisahkan kedua job, bukan tenant.

## Alternatif

- **Satu koneksi dengan semua izin.** Lebih sedikit yang dibangun, tetapi penerbit
  lalu memegang token yang membaca pesan.
- **Tabel kedua untuk token percakapan.** Pemisahannya sama, tetapi setiap penjaga
  pada tabel koneksi harus ada dua kali.
- **Mengikat callback hanya pada orangnya,** seperti sebelumnya. Sesi lain milik
  orang yang sama, misalnya sesi curian, lalu bisa menyelesaikan alurnya.

## Masih terbuka

- Apakah satu app Meta boleh memegang kedua tujuan; sampai uji nyata menjawabnya,
  tidak boleh (lihat di atas). App itu juga bisa melaporkan izin yang diberikan
  untuk tujuan lain, lalu grant percakapan berakhir.
- Konektor percakapan Facebook harus menyebut `public_profile` di daftar scope-nya
  sendiri, karena Meta menambahkannya.
- Tidak ada penyedia yang dihubungi. Fakta penyedia di issue #2358 dibaca pada
  27 Desember 2026; seseorang membaca ulang halamannya sebelum ADR ini diterima.

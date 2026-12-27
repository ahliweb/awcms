🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:43f7b49c782b782c46c2250f92b01af323037fa5d19d2eaff9c3ed5b52aee879 -->

# `website_engagement`

**Penangkapan lead dan kontak situs web** per tenant serta event interaksi situs web masuk (Issue #1153, [ADR-0155](../../../docs/adr/0155-website-engagement-is-an-intake-only-system-module-with-token-and-origin-provenance.id.md); desain dan catatan keamanan di [`docs/awcms/website-engagement.id.md`](../../../docs/awcms/website-engagement.id.md)).

Situs web milik tenant mengirim permintaan kontak, lead, atau interaksi ke SATU endpoint publik yang sengaja tanpa autentikasi, `POST /api/v1/website-engagement/submissions`. Permintaan diterima hanya dengan token buram per-**source** (disimpan hanya sebagai hash berkunci, ditampilkan sekali) **dan** host `Origin` yang terdaftar untuk source itu, dalam rate limit per alamat dan per source, di balik tantangan Turnstile opsional (diverifikasi lewat seam tantangan pra-sesi platform, `enforcePublicFormCaptcha`, Issue #1477: token sekali pakai, tenggat, satu penyedia, penolakan seragam; source tetap memutuskan `turnstile` atau `none` dan hostname yang diharapkan adalah host Origin terverifikasi dari permintaan), terhadap himpunan field **tertutup dan berversi**. Data disimpan dengan **provenance persetujuan eksplisit** dan atribusi sumber, detail kontaknya terenkripsi saat disimpan, dan diumumkan oleh event outbox yang dikonsumsi adapter CRM.

**Hanya intake.** Bukan CRM, bukan pipeline lead, bukan mesin formulir, bukan widget obrolan; ia tidak membuat, mencocokkan, atau menggabungkan orang, tidak menyimpulkan identitas pengunjung (tidak ada sidik jari, cookie, IP, atau user agent yang disimpan), tidak menerima HTML atau unggahan, dan tidak membuat permintaan keluar saat menerima data. Widget tertanam telah dinilai dan **tidak dibangun** (lihat dokumen desain).

- **Tabel** (`sql/325`): `awcms_engagement_sources`, `awcms_engagement_source_domains`, `awcms_engagement_submissions`; RLS `FORCE`, `WITH CHECK`; penjaga integritas di `sql/327` (penjaga bukti dibuat ulang di `sql/1025`); izin di `sql/326`.
- **Event**: `awcms.website_engagement.submission.received` dan `...submission.withdrawn` (AsyncAPI), membawa referensi buram, tidak pernah detail pengunjung.
- **API admin**: source (buat, ubah, rotasi, cabut, hapus), pembacaan kiriman tersamar, **reveal** teraudit, dan **penarikan** oleh pengendali, yang dihentikan oleh legal hold (`409 LEGAL_HOLD_ACTIVE`, Issue #2355); setiap rute default-deny.
- **Untuk modul lain** (Issue #2340): port `website_submission` (`_shared/ports/website-submission-port.ts`). `withdrawBySystem` menarik satu kiriman tanpa orang; `findIdsByContact` menjawab id yang memuat salah satu nilai kontak. Pemanggil menyatakan kapabilitas itu di `capabilities.consumes`, dan rute atau skrip job-nya mendapat port itu dari `src/lib/retention/website-submission-withdrawal.ts` (yang memasang penjaga legal hold yang asli) dan `src/lib/retention/website-submission-lookup.ts`. Belum ada yang memanggilnya di repo ini.
- **Layar admin** (Issue #1153, `active`): `/admin/website-engagement` (daftar kiriman: halaman keyset, filter sumber, jenis, dan status, hanya kontak tersamar), `/admin/website-engagement/{id}` (catatan persetujuan, atribusi, asal-usul, dan **penarikan** yang dikonfirmasi dan idempoten) dan `/admin/website-engagement/sources` (situs web terdaftar, host yang diterima, tantangan efektif, hanya **awalan** token, **pencabutan** yang dikonfirmasi). Layar membaca lewat fungsi direktori API sendiri (`application/screen-loaders.ts`), tidak pernah mendekripsi dan tidak pernah memilih token atau hash-nya. **Manajemen sumber** (Issue #1477) ada di layar yang sama di balik `sources.manage`: daftarkan situs web, ubah (nama, versi teks persetujuan, tantangan, jenis yang diterima, host), jeda/lanjutkan, dan **putar** token. Token ditampilkan **sekali** di panel yang diisi klien dari respons buat/putar (server tidak pernah merendernya; respons dan halaman `no-store`; tidak ada penyimpanan, URL, log, atribut, atau baris audit yang memegangnya) dan dihapus saat panel ditutup, `pagehide`, dan pemulihan bfcache. **Reveal** yang diaudit adalah tombol eksplisit di layar detail (Issue #1477): hanya tampil bagi pemegang `submissions.reveal` untuk kontak atau lead berstatus `received`, dikonfirmasi, lalu satu `POST .../reveal` (diaudit pada tingkat warning dengan id kiriman dan tidak pernah nilainya); nilai masuk ke halaman sebagai teks dalam satu panel yang dikosongkan saat Sembunyikan, setelah semenit, dan saat `pagehide`, dan penolakan karena tidak berizin maupun karena kiriman tidak ada terbaca sebagai satu kalimat. Sengaja tanpa `Idempotency-Key`: satu-satunya tulisannya adalah baris audit yang harus ditambah tiap reveal, dan jawaban yang diputar ulang akan melewatkan baris itu atau menyimpan data pribadi di tabel idempotensi.
- **Persetujuan atau pemberitahuan** (Issue #2379, `sql/1050`, `sql/1052`): source dengan `consentMode: notice` milik situs web yang menampilkan pemberitahuan dan tidak meminta persetujuan. Contact dan lead-nya butuh versi pemberitahuan tanpa tujuan apa pun, `respond_to_inquiry` tidak pernah disimpan untuknya, dan `marketing_follow_up` tetap butuh kotaknya sendiri. Setiap kiriman menyimpan salinan modenya (`consent.mode` di API dan event). Bawaannya `consent`. Source `notice` wajib menyatakan `noticeLawfulBasis` (dengan rujukan untuk kepentingan sah), dan setiap kiriman menyimpannya juga. Perubahan mode atau dasar hukum butuh versi teks baru. Perbarui dulu setiap konsumen event-nya: `purposes` bisa kosong.
- **Retensi**: dideklarasikan di `module.ts` lewat `data_lifecycle` (bawaan 180 hari).
- **Konfigurasi**: DUA cincin kunci, `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS` (detail kontak) dan `WEBSITE_ENGAGEMENT_HASH_KEYS` (hash token source dan identifier), keduanya wajib untuk menyimpan apa pun (gagal tertutup) dan tidak berbagi kunci (ADR-0137 bagian 3, Issue #1262): satu sama lain, ditegakkan saat runtime dan oleh `config:validate`; dengan cincin modul lain atau secret kunci-tunggal, ditegakkan oleh `config:validate`; `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS` yang opsional dan sementara; serta variabel rate limit di `.env.example`.

Tata letak: `domain/` (murni: token, validator, kebijakan origin, event, pesan, cincin kunci), `application/` (direktori source dan kiriman, intake, handler publik, hitungan transisi kunci), `module.ts`. Rute berada di `src/pages/api/v1/website-engagement/`.

## Cincin kunci dan transisi dari cincin tunggal (Issue #1262)

Sampai Issue #1262 satu cincin, `WEBSITE_ENGAGEMENT_KEYS`, sekaligus mengenkripsi detail kontak dan menjadi kunci setiap hash, yang dilarang ADR-0137 bagian 3: kunci yang bocor membuka ciphertext dan oracle hash sekaligus. Variabel itu kini **dipensiunkan**: bila masih diisi, setiap rute yang meng-hash atau mendekripsi (intake publik, buat dan rotasi source, serta reveal) menjawab 503 (`KEY_RING_UNAVAILABLE` dengan pesan generik "konfigurasi kunci ditolak", atau penolakan publik generik) dan mencatat kode penyebab tetap di log (`retired_variable`, `missing_or_invalid`, atau `conflicting_keys`, tidak pernah sebuah nilai); `config:validate` gagal dengan menyebut namanya. Ia tidak pernah diam-diam dipakai untuk salah satu peran. Rute yang tidak menyentuh materi kunci (daftar, pembacaan tersamar, ubah, cabut, hapus, penarikan) tetap berjalan.

| Variabel                              | Peran                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS`  | Kunci pertama mengenkripsi detail kontak baru; semua kunci mendekripsi.                                           |
| `WEBSITE_ENGAGEMENT_HASH_KEYS`        | Kunci pertama menulis setiap hash token dan identifier baru; semua kunci memverifikasi.                           |
| `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS` | Sementara, hanya verifikasi: diterima saat token source (atau hash identifier lama) dicari; tidak pernah menulis. |

Aturan yang diperiksa oleh predikat yang sama saat runtime **dan** di `config:validate`:

- cincin enkripsi dan hash tidak berbagi kunci;
- kunci lama bukan kunci hash aktif (menurut materi) maupun id kunci hash aktif;
- kunci lama tidak pernah menjadi kunci enkripsi **pertama** (penulis);
- kunci lama dan kunci enkripsi sepadan persis: id yang sama berarti materi yang sama, dan materi yang sama tetap ber-id sama;
- kunci pertama (penulis) kedua cincin tidak memakai id kunci lama.

Hanya diperiksa oleh `config:validate`: tidak ada cincin atau kunci lama yang berbagi materi dengan cincin modul lain atau secret kunci-tunggal deployment (runtime tidak membaca variabel modul lain).

**Jangan pernah memakai ulang id kunci untuk materi baru.** Id kunci menamai materi yang menulis sebuah baris. Menulis kunci BARU sebagai `k1` sementara baris lama menyebut `k1` membuat setiap baris lama tampak terkini padahal tidak lagi terbuka. Beri setiap kunci baru id baru; aturan di atas menolak kasus yang terlihat dari konfigurasi, dan `security:readiness` menangkap sisanya dengan mendekripsi satu sampel ciphertext per id kunci enkripsi dan menghitung ulang satu sampel hash identifier per id kunci hash (yang dilaporkan hanya id kunci, tidak pernah nilai).

**Runbook untuk deployment yang sudah berjalan** dengan cincin lama `k1:<OLD>`:

1. Buat dua kunci baru (`openssl rand -base64 32` dua kali).
2. Isi `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS=e2:<NEW_E>,k1:<OLD>` (kunci lama terakhir: hanya mendekripsi kiriman lama), `WEBSITE_ENGAGEMENT_HASH_KEYS=h1:<NEW_H>`, dan `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS=k1:<OLD>`; kosongkan `WEBSITE_ENGAGEMENT_KEYS`.
3. Jalankan `bun run config:validate`, lalu deploy. Setiap token source yang ada tetap berfungsi: ia terverifikasi lewat kunci lama dan, pada kiriman pertamanya yang diterima, hash tersimpannya ditulis ulang di bawah `h1` (compare-and-swap, sehingga rotasi yang terjadi bersamaan tidak pernah dibatalkan). Kiriman baru dienkripsi dengan `e2` dan di-hash dengan `h1`.
4. Pantau `bun run security:readiness`: "Website engagement source tokens are under the active hash key" menampilkan source hidup per id kunci dan gagal bila sebuah sampel tidak terverifikasi dengan materi yang dikonfigurasi. Setiap token yang cocok di bawah kunci selain kunci hash aktif di-hash ulang pada kiriman berikutnya yang diterima (kunci lama transisi, dan juga kunci lama setelah rotasi cincin hash biasa). Rotasi source yang tidak pernah mengirim (`POST /api/v1/website-engagement/sources/{id}/rotate`). Bila tidak ada source hidup tersisa pada `k1`, kosongkan `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS`, kecuali ada modul yang mencari menurut kontak: untuk itu lihat "Kapan kunci hash lama boleh pergi" di bawah.
5. "Website engagement contact ciphertexts are under the active key" menampilkan ciphertext kontak tersimpan per id kunci dan gagal bila sampel per id kunci tidak dapat didekripsi. Hapus `k1` dari cincin enkripsi hanya bila angkanya nol di sana **dan** di setiap backup yang mungkin dipulihkan (ADR-0137 bagian 2).

**Kapan kunci hash lama boleh pergi.** Hash identifier (`email_hash`, `phone_hash`) tetap di bawah kunci yang menulisnya dan hanya bisa dibandingkan selama kunci itu dikonfigurasi. Pencarian menurut kontak (Issue #2340) menjawab `found_incomplete` selama ada baris di bawah kunci yang sudah tidak ada. Karena itu deployment yang memakai pencarian mempertahankan setiap kunci hash lama, di `WEBSITE_ENGAGEMENT_HASH_KEYS` atau `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS`, sampai tidak ada kiriman tersisa di bawah id-nya. Langkah 5 tidak menunjukkan itu: langkah itu menghitung kunci enkripsi, sedangkan kunci hash bisa dirotasi tanpanya. Hitung hash-nya, sebagai role yang melihat semua tenant:

```sql
SELECT split_part(hash, ':', 1) AS key_id, count(*)
FROM awcms_engagement_submissions
CROSS JOIN LATERAL (VALUES (email_hash), (phone_hash)) AS hashes (hash)
WHERE hash IS NOT NULL
GROUP BY 1;
```

Jangan pernah memberi kunci hash baru sebuah id lama. Pencarian mengenali kunci yang hilang dari id-nya, jadi dengan id yang dipakai ulang ia akan menjawab bahwa tidak ada apa-apa, tanpa peringatan.

**Keputusan terbuka (gagal tertutup).** Sengaja **tidak ada job enkripsi ulang atau hash ulang** untuk kiriman: kiriman adalah bukti append-only dan penjaga `sql/327` menolak penulisan ulang ciphertext atau hash-nya di luar penarikan. Baris lama karena itu keluar lewat purge retensi (bawaan 180 hari) atau penarikan, dan kunci lama tetap menjadi kunci khusus dekripsi sampai saat itu. Melonggarkan penjaga bukti untuk mengizinkan re-key di tempat adalah keputusan terpisah (itu membiarkan aplikasi menulis ulang bukti tersimpan) dan tidak diambil di sini.

## Keputusan terbuka (pemilik)

- **Masa tenggang rotasi token source (Issue #1477): diputuskan pemilik pada 2026-12-01: tanpa masa tenggang.** Saat ini rotasi menghentikan token lama **seketika** (gagal tertutup; dikunci oleh kasus "rotated-away token" di `tests/integration/website-engagement-database.integration.test.ts`). Pemilik memilih **tidak ada** dibanding **N menit**: tumpang tindih membiarkan rahasia pembawa yang sudah digantikan tetap sah dan memperlebar jendela token bocor dapat dipakai, itulah sebabnya **N menit** ditolak. Tidak ada masa tenggang yang diimplementasikan.
- **Persetujuan DPIA dan teks persetujuan** adalah keputusan manusia dan tidak diambil di sini.

## Risiko sisa

- Profil offline/LAN tanpa Turnstile: token bocor ditambah Origin palsu non-browser hanya dibatasi oleh batas per alamat (berkunci IPv6 /64), jatah per source, dan retensi.
- Limiter berjalan di dalam proses kecuali Redis dikonfigurasi.
- Preflight menampakkan apakah sebuah hostname adalah domain tenant aktif pada deployment (seperti `newsletter`).
- Field atribusi memakai set karakter tertutup tetapi tidak dapat membuktikan sebuah nilai bukan data pribadi.
- Klik ganda pada formulir bertantangan dapat gagal di tantangan kedua (sekali pakai).
- Temuan audit L3, L5, dan informasional diterima sebagaimana tercatat di laporan audit dan tidak ditangani pada irisan ini.
- Tidak ada kanal penarikan publik, mode server-ke-server, atau masa tenggang rotasi (keputusan pemilik, 2026-12-01); tidak ada batas laju khusus reveal (sesi operator yang dicuri dapat membaca kiriman satu per satu, setiap bacaan diaudit); tidak ada filter rentang tanggal (API daftar tidak punya; layar memfilter menurut sumber, jenis, dan status). Daftar sumber adalah daftar API yang dibatasi 200.

## Keputusan: masa tenggang rotasi (Issue #1477)

Pemilik memutuskan pada 2026-12-01: **tanpa masa tenggang**. Memutar token menghentikan token lama **saat rotasi di-commit** (fail closed), dan konfirmasi di layar menyatakannya. Situs web yang belum diberi token baru menolak setiap kiriman sampai diberi. Pemilik memilih ini dibanding tumpang-tindih singkat **N menit** (dua token sah untuk waktu terbatas), karena tumpang-tindih membiarkan rahasia pembawa yang sudah digantikan tetap sah dan memperlebar jendela token bocor dapat dipakai; tumpang-tindih juga butuh kolom hash kedua beserta kedaluwarsanya sendiri. Tidak ada masa tenggang yang diimplementasikan. Pemilih host hanya menawarkan domain aktif tenant ini dan hanya kepada pemegang `sources.manage`; ia mencantumkan nama host dan tidak pernah token verifikasi.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](input-validation-and-sanitization.md)

<!-- i18n-source-hash: sha256:3832a36b704540434dc7fd01b012bfaee9870e47d699a14f59800712b8a3110d -->

# Standar Validasi dan Sanitasi Masukan

- Versi: 1.0.0
- Tanggal: 2026-12-16
- Status: salinan lokal terapan dari standar lintas-portofolio internal (DL-190); hanya dokumentasi, tanpa perubahan kode atau gerbang

> Source: internal cross-portfolio standard, DL-190 and DL-191, version 1.2.0 (2026-12-16)

Salinan netral untuk repo ini. Rujukan ke standar lintas-portofolio internal lain ditulis dengan nomor DL; bila repo ini punya konvensi dokumen sendiri (metadata, changelog), ikuti konvensi itu saat menyimpan berkas.

Standar ini mengatur **bagaimana aplikasi memperlakukan masukan yang tidak tepercaya**: kolom formulir, badan JSON, parameter kueri, header, nama berkas, dan berkas unggahan. Ia memisahkan empat pekerjaan yang sering dicampur: **validasi** (apakah masukan sesuai harapan fungsional), **normalisasi** (satu bentuk kanonis sebelum divalidasi), **penyandian keluaran** (aman di konteks tujuan), dan **sanitasi** konten kaya yang sengaja diizinkan. Kata kunci normatif: WAJIB dan HARUS (kewajiban), TIDAK BOLEH (larangan), SEBAIKNYA (anjuran, hanya dengan kriteria pengecualian bila diperiksa gerbang), BOLEH (pilihan); hanya yang berhuruf kapital bersifat normatif. Standar ini tidak menambah gerbang baru; ia melengkapi standar lintas-portofolio internal tentang perlindungan endpoint publik (DL-141), privasi data pribadi aplikasi (DL-140), impor data (DL-142), leg keamanan CI (DL-098, DL-122), dan bahasa kode (DL-165).

Setiap aturan di bawah ditandai sumbernya; aturan tanpa sumber eksternal ditandai **aturan portofolio** dan SEBAIKNYA-nya selalu disertai kriteria pengecualian.

## 1. Prinsip

1. **Validasi di batas kepercayaan, di sisi server.** Validasi di peramban atau aplikasi seluler hanya kenyamanan pengguna. Lapisan layanan tepercaya WAJIB menegakkan setiap aturan (ASVS 5.0 V2.2.2, level 1). Atribut `required`, `pattern`, `maxlength`, dan `type` pada elemen `input` TIDAK BOLEH dianggap kontrol keamanan; MDN menyatakan validasi klien terlalu mudah dilewati.
2. **Daftar putih, bukan daftar hitam.** Aturan didefinisikan sebagai apa yang diterima (nilai, pola, rentang, atau struktur dan batas logis), dan sisanya ditolak (ASVS V2.2.1, level 1; OWASP Input Validation). Untuk teks bebas, daftar putih BOLEH luas (Unicode umum) asal panjangnya dibatasi; memblokir apostrof menolak nama sah tanpa membuat kueri aman.
3. **Validasi sintaks dan semantik.** Tipe dan format diperiksa bersama konsistensi antar-field (tanggal akhir setelah tanggal awal) dan aturan bisnis (ASVS V2.2.3, V2.1.2). Kepemilikan dan hak akses diperiksa terpisah oleh otorisasi: pengenal yang valid tidak berarti pemanggil berhak atasnya (OWASP Input Validation).
4. **Tolak, jangan "perbaiki".** Masukan tidak valid ditolak dengan galat yang jelas dan pemrosesan tidak dilanjutkan dengan data yang setengah tervalidasi. Pembuangan karakter diam-diam (strip) TIDAK BOLEH menjadi satu-satunya pertahanan; pengecualiannya hanya sanitasi konten kaya (§7), pemotongan panjang teks bebas yang aturannya tertulis, dan pembuangan karakter tak terlihat pada paste di depan mata penulis dengan pemberitahuan yang terlihat (§7.8, DL-191).
5. **Simpan nilai aslinya; sandikan saat keluar.** Data disimpan dalam bentuk aslinya, tidak dalam bentuk HTML-encoded atau SQL-escaped; penyandian dilakukan sedekat mungkin dengan konteks tujuan, sebagai langkah terakhir sebelum interpreter (ASVS V1.1.2, level 2; V1.2 pembukanya). Validasi dan penyandian adalah dua kontrol berbeda; salah satunya tidak menggantikan yang lain.
6. **Pakai API aman lebih dulu.** Kueri berparameter, templat dengan auto-escape, dan API proses tanpa shell lebih utama daripada penyandian manual (ASVS V1 Control Objective; OWASP SQL Injection Prevention: escape manual "strongly discouraged").
7. **Otorisasi tetap di backend dan basis data** (aturan kerja repo dan alur pengembangan): validasi masukan tidak mengganti RBAC, ABAC, atau RLS, dan RLS tetap otoritatif atas isolasi data.
8. **Batas sumber daya sebelum parsing.** Ukuran badan, kedalaman bersarang, dan jumlah elemen dibatasi sebelum badan di-buffer dan diurai (OWASP Input Validation, "Parse Safely, Then Validate"; ASVS V5.2.1 untuk berkas).

## 2. Alur permintaan

```mermaid
flowchart TD
    REQ[Permintaan masuk] --> LIM[Batas ukuran dan kedalaman\nsebelum buffer dan parse]
    LIM --> DEC[Dekode sekali ke bentuk kanonis\nlalu normalisasi Unicode]
    DEC --> VAL{Validasi skema server:\ntipe, panjang, rentang,\nformat, kunci tak dikenal}
    VAL -->|Gagal| REJ[Tolak: galat generik,\ntanpa gema masukan mentah]
    VAL -->|Lolos| AUTHZ{Otorisasi:\nhak atas objek dan operasi}
    AUTHZ -->|Tidak berhak| DENY[Tolak]
    AUTHZ -->|Berhak| PROC[Proses bisnis:\nkueri berparameter, API tanpa shell]
    PROC --> STORE[(Simpan nilai asli)]
    STORE --> OUT[Sandikan per konteks tujuan\natau sanitasi HTML terizin]
    OUT --> RES[Respons]
```

Diagram menunjukkan urutan wajib: batas sumber daya, dekode dan normalisasi sekali, validasi skema, otorisasi, proses berparameter, lalu penyandian pada keluaran.

## 3. Normalisasi dan Unicode

1. **Dekode sekali, sebelum validasi.** Masukan didekode ke bentuk kanonis hanya sekali, hanya bila data berkode memang diharapkan, dan sebelum validasi atau sanitasi, bukan sesudahnya (ASVS V1.1.1, level 2; OWASP Input Validation, CWE-20 tentang dekode tidak konsisten). Dekode ulang di hilir TIDAK BOLEH dilakukan.
2. **Satu kebijakan encoding.** Seluruh komponen memakai UTF-8; urutan byte yang malformed ditolak (OWASP Input Validation, "Validating Free-form Unicode Text"). Parser berbeda untuk tipe data yang sama WAJIB berperilaku konsisten (ASVS V1.5.3).
3. **NFC untuk teks bebas dan nilai tampilan** (aturan portofolio). NFC menyatukan bentuk terkomposisi dan terurai tanpa menghapus perbedaan yang bermakna. UAX #15 memperingatkan bahwa normalisasi kompatibilitas (NFKC, NFKD) dapat menghapus perbedaan yang bermakna; karena itu NFKC TIDAK BOLEH dipakai pada teks yang disimpan atau ditampilkan.
4. **NFKC hanya untuk kunci pembanding pengenal** (aturan portofolio): nama pengguna, slug, dan alamat surel pada unggahan unik dibandingkan lewat kunci hasil NFKC dan huruf kecil, supaya varian lebar penuh atau ligatur tidak menghasilkan duplikat yang tampak sama. Nilai yang ditampilkan tetap bentuk NFC aslinya. Kebijakan yang sama WAJIB dipakai sebelum validasi, penyimpanan, dan perbandingan (OWASP Input Validation).
5. **Pengenal yang dilihat manusia** (nama pengguna, slug, nama toko) SEBAIKNYA diperiksa dengan deteksi kebingungan karakter dan campuran skrip dari UTS #39 (bagian 4 Confusable Detection dan 5.1 Mixed-Script). Pengecualian: kolom tanpa fungsi identitas atau otoritas, seperti judul dan deskripsi. UTR #36 sudah stabil dan tidak dipelihara sejak 2014; rujukan terkini adalah UTS #39.
6. **Karakter kontrol dan pemformat tak terlihat** ditolak di **semua** bidang teks, termasuk teks bebas, bukan hanya pengenal, nama berkas, dan kolom satu baris (aturan portofolio; mengamandemen rumusan versi 1.0.0 yang menyerahkan teks bebas ke aturan per kolom, DL-191). Himpunannya:
   - kontrol C0 dan C1, kecuali tab dan baris baru pada bidang multibaris;
   - penanda arah dua arah `U+202A` sampai `U+202E` dan `U+2066` sampai `U+2069`;
   - lebar nol `U+200B`, `U+200C`, dan `U+FEFF`;
   - `U+200D` di luar rangkaian emoji ZWJ yang sah.

   Penolakan WAJIB mengembalikan kode galat stabil, nama field, dan posisi (indeks titik kode) tanpa memuat nilainya (§4.7). Pembuangan diam-diam TIDAK BOLEH; satu-satunya pengecualian adalah paste pada §7.8. Pustaka penegaknya dipilih per repo.

7. **Normalisasi bukan sanitasi.** Normalisasi TIDAK BOLEH dianggap pengganti validasi atau penyandian keluaran (OWASP Input Validation).

## 4. Validasi

1. **Skema deklaratif per titik masuk.** Setiap endpoint, aksi formulir, dan pesan antrean WAJIB punya skema yang mendefinisikan tipe, ada tidaknya, panjang, rentang, format, dan daftar putih nilai; skema yang sama menjadi sumber kontrak OpenAPI atau AsyncAPI bila tersedia. Dokumentasi aturan validasi per tipe data adalah syarat ASVS V2.1.1 (level 1).
2. **Objek ketat.** Kunci yang tidak dikenal ditolak, bukan diabaikan diam-diam; kunci wajib dinyatakan wajib. Di JSON Schema, daftar properti saja tidak mewajibkan maupun menolak kunci tambahan, jadi `required` dan `additionalProperties` dikonfigurasi eksplisit (OWASP Input Validation).
3. **Larik dan sarang.** Jumlah minimum dan maksimum elemen, kedalaman maksimum, dan validasi setiap elemen, termasuk objek bersarang (OWASP Input Validation).
4. **Tipe benar, bukan hanya cocok.** Pembandingan memakai kesetaraan ketat dan tipe dipastikan eksplisit, untuk mencegah type confusion (ASVS V15.3.5, level 2). Mengubah teks menjadi bilangan hanya menetapkan tipe, bukan jumlah yang dapat diterima (OWASP Input Validation).
5. **Ekspresi reguler** dipakai untuk field terstruktur sederhana, mencocokkan seluruh nilai (bukan sebagian), dengan panjang dibatasi sebelum pencocokan, tanpa pola yang menyebabkan backtracking berlebihan, dan batas waktu yang dianggap gagal validasi bila terlampaui (OWASP Input Validation; ASVS V1.3.12, level 3). Metakarakter ekspresi reguler pada masukan yang disisipkan ke pola WAJIB di-escape (ASVS V1.2.9, level 2).
6. **Kombinasi dan urutan bisnis.** Hubungan antar-field dan langkah alur divalidasi di server (ASVS V2.2.3, V2.3.1).
7. **Galat validasi** menyebut field dan aturan yang gagal (untuk karakter tak terlihat, juga kode galat stabil dan posisinya, §3.6) tanpa menggemakan nilai mentah, tanpa jejak tumpukan, dan tanpa detail internal (ASVS V16.5.1, level 2). Kegagalan validasi menutup alur, bukan melanjutkannya (ASVS V16.5.3).
8. **Sinyal penyalahgunaan.** Batas ukuran dan batas laju mengikuti standar lintas-portofolio internal tentang perlindungan endpoint publik (DL-141) dan kontrol anti-otomasi ASVS V2.4.1 (level 2).
9. **Satu validator per jenis field** (aturan portofolio, DL-191). Repo produk WAJIB menaruh validator setiap jenis field katalog §5 di satu pustaka bersama, dan jalur formulir serta jalur API JSON atas field yang sama WAJIB memanggil validator yang sama. Rute TIDAK BOLEH menyalin aturan validasi secara lokal; selisih aturan antara dua jalur untuk field yang sama adalah cacat. Buktinya: pencarian kode atas salinan lokal dan uji yang menjalankan kedua jalur (§11.9).

## 5. Katalog tipe field

Tabel merangkum aturan minimum. Detail dan pengecualian ada pada daftar di bawahnya. Batas panjang konkret ditetapkan per kontrak dan tidak diketik di sini sebagai angka baku.

| Tipe field                 | Aturan validasi (server)                                                                                                   | Catatan keluaran                                                                                                                                                      |
| :------------------------- | :------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nama dan teks satu baris   | NFC, panjang dibatasi, tanpa kontrol, baris baru, dan karakter tak terlihat (§3.6); Unicode umum diterima                  | Auto-escape templat; jangan HTML-encode saat simpan                                                                                                                   |
| Teks panjang polos         | NFC, panjang dibatasi, baris baru boleh, tanpa kontrol lain dan tanpa karakter tak terlihat (§3.6)                         | Sandikan HTML; di log, hilangkan CR dan LF                                                                                                                            |
| Surel                      | Pustaka tervalidasi, panjang dibatasi, kunci pembanding huruf kecil                                                        | Format valid bukan bukti kepemilikan; verifikasi tautan                                                                                                               |
| Telepon                    | Terima input longgar, simpan E.164 (`+62...`), tolak selain angka dan pemisah                                              | Tampilkan tersamar bila pribadi                                                                                                                                       |
| NIK dan pengenal pribadi   | Format tetap dan panjang tepat; aturan S3 mengikuti standar privasi                                                        | Tidak pernah masuk log, URL, atau pesan galat                                                                                                                         |
| Bilangan bulat dan desimal | Tipe, rentang min dan maks, tanpa notasi ilmiah tak diharapkan                                                             | Format sesuai locale hanya di lapisan tampilan                                                                                                                        |
| Uang                       | Desimal tepat atau bilangan bulat satuan terkecil, bukan float; mata uang dari daftar putih                                | Pembulatan didefinisikan di domain                                                                                                                                    |
| Tanggal dan waktu          | Format ISO 8601, zona waktu eksplisit, rentang, urutan antar-field                                                         | Simpan UTC; tampilkan menurut zona pengguna                                                                                                                           |
| URL dan tujuan alihan      | Urai dengan parser; skema dan host dari daftar putih; tolak userinfo                                                       | Sandikan URL per konteks; `javascript:` dan `data:` ditolak                                                                                                           |
| Slug dan kunci URL         | Pola daftar putih (huruf kecil, angka, tanda hubung), panjang dibatasi                                                     | Aman di path; tetap perlu sandi atribut                                                                                                                               |
| Nama berkas dan path       | Nama dibuat aplikasi; nama klien hanya metadata; tolak `..`, pemisah path, titik dua, NUL                                  | `Content-Disposition` sesuai RFC 6266                                                                                                                                 |
| Berkas unggahan            | Ekstensi daftar putih, byte pertama dan isi cocok, ukuran, kuota                                                           | Layani dari domain atau ember terpisah dengan tipe aman                                                                                                               |
| Teks kaya dan Markdown     | Skema panjang; kosakata tertutup yang ditolak di luar daftar, atau HTML disanitasi daftar putih di server (dua pola, §7.7) | Pola tertutup: bangun elemen dari teks ter-escape dan periksa `href` saat tulis dan saat render; pola HTML: sanitasi tepat sebelum render; CSP sebagai lapis tambahan |
| Kueri pencarian            | Panjang dibatasi, karakter kontrol ditolak, parameter terikat                                                              | Sandikan saat disalin ke HTML; jangan dimasukkan ke SQL mentah                                                                                                        |
| Badan JSON                 | Skema ketat, batas ukuran dan kedalaman, kunci tak dikenal ditolak                                                         | Respons hanya field yang dibutuhkan                                                                                                                                   |
| Header dan kueri           | Parameter ganda ditangani eksplisit; header proksi hanya dari proksi tepercaya                                             | Tolak CR, LF, dan NUL pada nilai yang disalin ke header                                                                                                               |
| Pengenal (UUID, ULID)      | Cocokkan pola kanonis penuh sebelum menyentuh basis data                                                                   | Pesan galat tidak memuat nilai                                                                                                                                        |
| Enum                       | Keanggotaan persis pada himpunan yang diizinkan, termasuk nilai dari dropdown                                              | Tampilkan label dari katalog, bukan nilai mentah                                                                                                                      |
| Sort dan nama kolom        | Peta dari pilihan pengguna ke nilai tetap milik aplikasi                                                                   | Tidak pernah disisipkan dari masukan                                                                                                                                  |

Rincian per tipe:

1. **Surel.** Pustaka tervalidasi yang cocok dengan alamat yang didukung sistem surel Anda; validasi format tidak membuktikan kepemilikan kotak surel (OWASP Input Validation). Alur verifikasi kepemilikan dan perubahan surel mengikuti pedoman OWASP Email Validation and Verification, yang tidak dibaca ulang dalam revisi ini.
2. **Telepon.** E.164 adalah bentuk simpan yang dianjurkan (aturan portofolio; spesifikasi ITU-T E.164 belum diverifikasi ke sumber primer dan tidak dikutip sebagai norma). Nomor Indonesia diterima dalam bentuk `08...`, `62...`, atau `+62...` lalu dinormalisasi ke `+62...`; keberadaan nomor tidak dibuktikan oleh format.
3. **Pengenal pribadi (NIK dan sejenis).** Klasifikasi, penyegelan, tampilan tersamar, dan larangan masuk log mengikuti standar lintas-portofolio internal tentang privasi data pribadi aplikasi (DL-140); standar ini hanya menambahkan bahwa format diperiksa di server dan nilai mentah tidak muncul di galat validasi.
4. **Uang dan bilangan.** Float biner TIDAK BOLEH menyimpan nilai uang (aturan portofolio, alasan: kesalahan representasi). Pengecualian: tidak ada untuk penyimpanan; perhitungan perkiraan non-akuntansi (statistik) boleh memakai float bila kontrak menyatakannya.
5. **Tanggal dan zona waktu.** Simpan titik waktu dalam UTC atau dengan offset eksplisit; tanggal kalender tanpa jam (tanggal lahir) disimpan sebagai tanggal, bukan titik waktu. ASVS V16.2.2 menganjurkan UTC atau offset eksplisit pada log.
6. **URL dan alihan.** Alihan dari masukan pengguna dihindari; bila perlu, pengguna mengirim kunci pendek yang dipetakan di server ke tujuan, atau tujuan lokal diperiksa dengan pembantu kerangka kerja yang menolak tujuan non-lokal. Tujuan eksternal dibandingkan dengan daftar putih pada komponen URL yang sudah diurai (skema, host kanonis, port), tanpa userinfo, dan alihan memakai URL yang sudah divalidasi, bukan hasil transformasinya (OWASP Unvalidated Redirects and Forwards; ASVS V1.2.2 melarang `javascript:` dan `data:`).
7. **Nama berkas dan path.** Jalur berkas dibangun dari data yang dibuat aplikasi, bukan nama kiriman pengguna; bila nama kiriman harus dipakai, validasi ketat diterapkan (ASVS V5.3.2, level 1). Ekstraksi arsip mengabaikan informasi path dari pengguna (zip slip, V5.3.3). Nama berkas pada unduhan divalidasi atau diabaikan dan disandikan sesuai RFC 6266 (V5.4.1, V5.4.2). Double extension, NUL, dan titik dua (Windows ADS) ditolak (OWASP File Upload).
8. **Berkas unggahan.** Ukuran dibatasi (V5.2.1), ekstensi cocok dengan isi lewat byte pertama atau pustaka isi (V5.2.2), arsip diperiksa ukuran dan jumlah berkas terurai sebelum dibuka (V5.2.3), kuota per pengguna (V5.2.4, level 3), dan berkas yang disimpan di folder publik tidak dieksekusi sebagai kode (V5.3.1). `Content-Type` kiriman klien tidak dipercaya (OWASP File Upload). Penyimpanan privat, pemindaian malware, dan tiket unduh mengikuti standar lintas-portofolio internal tentang privasi data pribadi aplikasi (DL-140) §6 dan verifikasi byte pertama di standar lintas-portofolio internal tentang laporan masalah dan usulan fitur (DL-139) §5.
9. **Pengenal.** Pola kanonis penuh (UUID/ULID) divalidasi sebelum masuk kueri, dan nilai yang salah TIDAK BOLEH masuk pesan galat atau log (aturan portofolio).
10. **Enum.** Nilai dari dropdown, kotak centang, dan tombol radio tetap divalidasi; elemen UI tidak membatasi klien yang memalsukan permintaan (OWASP Input Validation, "Fixed choices").
11. **Pencarian.** Kueri pencarian terikat sebagai parameter. Pada pencarian teks penuh dan `LIKE`, karakter khusus pola (`%`, `_`, `\`) di-escape sesuai dialek, bukan dicoret dari masukan.

## 6. Penyandian keluaran per konteks

Penyandian mengikuti **konteks tempat nilai ditulis**, bukan jenis field. Satu nilai yang sama dapat tampil di beberapa konteks dan disandikan terpisah di setiap tempat (ASVS V1.2.1 sampai V1.2.3, level 1).

| Konteks keluaran      | Pertahanan                                                                | Hindari                                                                |
| :-------------------- | :------------------------------------------------------------------------ | :--------------------------------------------------------------------- |
| Badan HTML            | Auto-escape templat atau entity encoding                                  | Menggabung string HTML manual                                          |
| Atribut HTML          | Atribut dikutip, penyandi atribut; nama atribut tetap                     | Nilai tanpa kutip; nilai dari pengguna sebagai nama atribut            |
| Nilai JavaScript      | Data sebagai JSON terpisah atau penyandi JS; untuk blok skrip, escape `<` | Menyisipkan string ke kode skrip sebaris                               |
| URL (path dan kueri)  | Penyandian URL per komponen; skema aman dari daftar putih                 | Menyisipkan URL utuh dari pengguna ke `href` atau `src` tanpa validasi |
| CSS                   | Nilai dari daftar putih struktural; hex encoding                          | Nilai bebas di `style`                                                 |
| JSON pada respons API | Serialisasi oleh pustaka; `Content-Type` dan charset benar                | Menyusun JSON dengan penggabungan string                               |
| SQL                   | Kueri berparameter; identifier dari peta tetap                            | Penggabungan string atau escape manual                                 |
| Perintah OS           | API proses dengan argumen terpisah, tanpa shell                           | `system` atau `exec` dengan string gabungan                            |
| CSV dan spreadsheet   | Escape sel berawalan `=`, `+`, `-`, `@`, tab, NUL; aturan RFC 4180        | Mengekspor nilai pengguna mentah                                       |
| Log                   | Format terstruktur (JSON); batasi panjang; hilangkan CR dan LF            | Log teks bebas yang menggabungkan masukan                              |
| XML (RSS, peta situs) | Escape teks XML; parser XML tanpa entitas eksternal                       | Parser dengan DTD dan entitas aktif                                    |
| Header HTTP           | Set lewat API header kerangka kerja; tolak CR, LF, NUL                    | Menyalin masukan ke header mentah                                      |

Aturan:

1. Penyandian dilakukan sebagai langkah terakhir sebelum interpreter atau oleh interpreter itu sendiri (ASVS V1.1.2).
2. Teks ditampilkan lewat API yang memperlakukan nilai sebagai teks (`textContent`, auto-escape templat), bukan `innerHTML` (OWASP XSS Prevention, "Safe Sinks"). Pelepasan dari auto-escape (`dangerouslySetInnerHTML`, `set:html`, `bypassSecurityTrust*`, `unsafeHTML`) WAJIB hanya untuk konten yang dihasilkan aplikasi atau yang lewat sanitizer (§7), dan WAJIB disebut di badan PR.
3. Nilai di dalam blok `<script>` (mis. JSON-LD atau data awal) WAJIB diserialisasi dengan escape `<` supaya `</script>` tidak dapat menutup blok; `JSON.stringify` polos tidak cukup bila datanya dapat memuat teks pengguna.
4. Tujuan `href` dan `src` dari masukan: skema `http` dan `https` saja (daftar putih), meski kerangka kerja tertentu memblokir `javascript:`; React 19 memblokirnya tetapi itu tidak menggantikan validasi URL aplikasi (OWASP XSS Prevention).
5. Ekspor CSV dan spreadsheet WAJIB menetralkan sel berawalan karakter formula (ASVS V1.2.10, level 3).
6. CSP dan Trusted Types adalah lapis tambahan, bukan pertahanan utama (OWASP XSS Prevention); CSP mengikuti standar lintas-portofolio internal tentang perlindungan endpoint publik (DL-141) §5.
7. Template tidak dibangun dari masukan tidak tepercaya (ASVS V1.3.7); `eval` dan sejenisnya dihindari (ASVS V1.3.2, level 1).

## 7. Sanitasi konten kaya

Butir 1 sampai 6 berlaku untuk produk yang menyimpan HTML; produk dengan kosakata tertutup mengikuti §7.7. Kedua pola sah, dan pemilihan serta syaratnya ada di §7.7.

1. HTML dari editor WYSIWYG atau sumber serupa WAJIB disanitasi dengan pustaka sanitasi HTML yang dikenal baik atau fitur kerangka kerja yang setara (ASVS V1.3.1, level 1). Validasi dan ekspresi reguler tidak menggantikannya (OWASP Input Validation).
2. Konten Markdown, BBCode, CSS, atau XSL yang dapat berskrip ikut disanitasi atau dimatikan (ASVS V1.3.5); SVG buatan pengguna hanya dengan tag dan atribut aman, tanpa skrip dan `foreignObject` (V1.3.4).
3. Pustaka rujukan OWASP untuk sanitasi HTML adalah **DOMPurify** (OWASP XSS Prevention). Pemakaian dasar: `DOMPurify.sanitize(dirty)`; profil terbatas lewat `{ USE_PROFILES: { html: true } }`. Rilis terbaru yang dibaca 2026-12-16: 3.5.1 (2026-12-02). Pustaka sanitasi WAJIB ditambal rutin karena peramban berubah dan bypass ditemukan terus-menerus.
4. **Di server**, DOMPurify membutuhkan DOM; README-nya menyarankan jsdom versi terbaru karena versi lama jsdom diketahui menyebabkan XSS walau DOMPurify benar, dan tidak merekomendasikan happy-dom. Runtime tanpa jsdom (Workers, edge) memerlukan solusi yang diuji tersendiri; pilihan pustaka server dan konfigurasi daftar putih tag dan atribut ditetapkan per repo lewat ADR dan tidak ditetapkan di standar ini.
5. Sanitasi dilakukan **sesudah terakhir kali konten diubah** dan sedekat mungkin dengan render; menyimpan hasil sanitasi dan merendernya lagi tanpa sanitasi ulang TIDAK BOLEH dilakukan bila daftar putih dapat berubah. SEBAIKNYA simpan sumber asli dan sanitasi saat render. Pengecualian: kinerja terbukti terukur, dengan versi aturan sanitasi disimpan bersama hasil.
6. Tautan di konten kaya: skema daftar putih, `rel` aman untuk tautan eksternal; gambar dan iframe hanya dari asal yang diizinkan.
7. **Dua pola konten kaya yang sah** (aturan portofolio, DL-191). Repo produk WAJIB menyatakan di catatan keputusannya pola mana yang dipakai per jenis konten:
   - **Pola sanitasi HTML** (butir 1 sampai 5): konten disimpan atau diterima sebagai HTML, dan sanitizer berdaftar putih di server menjadi pertahanannya. Berlaku bila produk memang menyimpan HTML dari editor atau sumber luar.
   - **Pola kosakata tertutup**: konten disimpan sebagai struktur dengan kosakata blok, tanda, dan anotasi yang tetap (mis. Portable Text), bukan HTML mentah. Di pola ini yang berlaku adalah **penolakan, bukan sanitasi**: bagian di luar kosakata ditolak dan TIDAK BOLEH dibersihkan diam-diam; renderer membangun elemen dari teks ter-escape dan tag tetap, dan jalur `innerHTML`, `set:html`, atau setara hanya menerima keluaran renderer itu; `href` dan atribut tautan sejenis diperiksa saat tulis **dan** saat render dengan daftar putih skema, karena data lama atau jalur tulis lain dapat melewati filter tulis. Berlaku bila produk sudah atau akan memakai kosakata tertutup.
   - Dua pola itu TIDAK BOLEH dicampur pada jenis konten yang sama; konten HTML mentah TIDAK BOLEH masuk ke pola tertutup.
8. **Paste dari editor atau dokumen lain** (DL-191). Konten tempelan WAJIB dikonversi oleh parser inert (tanpa mengeksekusi skrip, tanpa memuat sumber daya, tanpa menyisipkan DOM mentah) ke kosakata tertutup butir 7; penyisipan HTML tempelan langsung ke dokumen TIDAK BOLEH dilakukan. Elemen dan gaya di luar kosakata dibuang pada konversi sebagai kenyamanan, dan server tetap memvalidasi hasil akhirnya menurut butir 7. Karakter tak terlihat §3.6 pada teks tempelan WAJIB dibuang dengan pemberitahuan terlihat yang menyebut jumlahnya; pembuangan tanpa pemberitahuan TIDAK BOLEH. Ini **pengecualian sempit bernama** dari prinsip 1.4 karena terjadi di depan mata penulis sebelum disimpan; server tetap menolak karakter itu pada setiap jalur lain.

## 8. Parameterisasi, perintah, dan permintaan keluar

1. **SQL.** Semua nilai data diikat sebagai parameter (ASVS V1.2.4, level 1). Nama tabel, nama kolom, dan arah urut TIDAK BOLEH diparameterkan dan TIDAK BOLEH berasal dari masukan; pilihan pengguna dipetakan ke himpunan tetap milik aplikasi (OWASP SQL Injection Prevention; catatan V1.2). Validasi melengkapi, tidak menggantikan, pengikatan parameter. Prosedur tersimpan yang membangun SQL dinamis dikaji dan diparameterkan juga.
2. **Perintah OS.** Hindari memanggil perintah OS; pakai pustaka. Bila tak terhindarkan, pakai API proses dengan perintah dan argumen terpisah, perintah dari daftar putih, argumen divalidasi daftar putih, `--` untuk mengakhiri opsi bila didukung, dan proses berhak minimum (OWASP OS Command Injection Defense; ASVS V1.2.5). Setiap injeksi perintah juga injeksi argumen; escape shell saja tidak cukup.
3. **Permintaan keluar (SSRF).** URL, host, atau path dari masukan yang dipakai memanggil layanan lain divalidasi terhadap daftar putih protokol, domain, path, dan port (ASVS V1.3.6, level 2). Klien HTTP tidak mengikuti alihan kecuali dimaksudkan (ASVS V15.3.2); alamat IP hasil resolusi diperiksa terhadap jaringan yang diizinkan dan klien terhubung hanya ke alamat tervalidasi, karena daftar putih domain saja tidak mencegah DNS rebinding (OWASP SSRF Prevention). Perlindungan lapisan jaringan (egress) melengkapi lapisan aplikasi.
4. **Deserialisasi dan XML.** Parser XML dikonfigurasi tanpa entitas eksternal (ASVS V1.5.1); deserialisasi data tidak tepercaya memakai daftar putih tipe (V1.5.2).
5. **Surel.** Masukan ke sistem surel disanitasi terhadap injeksi SMTP dan IMAP (ASVS V1.3.11); header surel tidak disusun dari masukan mentah.
6. **Prototype pollution.** Kode JavaScript menghindari polusi prototipe, mis. memakai `Map` atau `Set` untuk kunci dinamis (ASVS V15.3.6). Pengurai JSON untuk objek bersarang menolak atau membuang kunci `__proto__` dan sejenisnya sesuai pustaka yang dipilih.

## 9. Mass assignment, galat, log, dan batas

1. **Mass assignment.** Pengikatan masukan ke objek hanya untuk field yang diizinkan per aksi: gunakan objek masukan terpisah (DTO) atau daftar putih eksplisit; daftar hitam tidak cukup (ASVS V15.3.3, level 2; OWASP Mass Assignment). DTO membatasi field yang dapat ditulis tetapi tidak menggantikan otorisasi atas objek dan operasinya. Respons hanya memuat himpunan field yang dibutuhkan (V15.3.1, level 1).
2. **Parameter ganda dan polusi.** Kerangka kerja yang tidak membedakan sumber parameter (kueri, badan, kuki, header) WAJIB punya pertahanan atas parameter ganda (ASVS V15.3.7).
3. **Pesan galat.** Pesan generik kepada pemanggil bila galat tak terduga atau sensitif; tanpa jejak tumpukan, kueri, kunci, atau token (ASVS V16.5.1). Rincian lengkap hanya di log internal. Nilai masukan mentah TIDAK BOLEH digemakan di galat.
4. **Log.** Data masukan masuk log lewat format terstruktur (JSON), panjangnya dibatasi, dan CR dan LF dinetralkan; semua komponen log menyandikan data untuk mencegah log injection (ASVS V16.4.1, level 2; OWASP Logging). Data sensitif (kata sandi, token, sesi, pengenal pribadi, string koneksi, kunci) TIDAK BOLEH dicatat langsung dan disamarkan, di-hash, atau dihapus (OWASP Logging "Data to exclude"; ASVS V16.2.5). Klasifikasi pribadi mengikuti standar lintas-portofolio internal tentang privasi data pribadi aplikasi (DL-140).
5. **Header.** Nilai yang disalin ke header respons (mis. `Location`) menolak CR, LF, dan NUL, dan nilai didekode sekali sebelum validasi (OWASP Input Validation, "CRLF in Response Header Values"; ASVS V4.2.4). URL absolut pada surel (reset kata sandi) dibangun dari konfigurasi, bukan dari header `Host` atau `X-Forwarded-*` (OWASP Input Validation, "Host and Forwarded Headers").
6. **Ukuran dan laju.** Ukuran badan dan kedalaman parser dibatasi sebelum parsing; batas laju dan kuota mengikuti standar lintas-portofolio internal tentang perlindungan endpoint publik (DL-141) dan ASVS V2.4.1. Pengecualian ukuran dinyatakan di kontrak per endpoint (mis. unggahan lebih besar), bukan global.

## 10. Panduan per stack

Bagian ini adalah arah umum. Pemilihan pustaka skema, sanitasi, dan normalisasi per repo tetap keputusan repo itu lewat ADR atau catatan keputusan setempat; standar ini tidak menunjuk satu pustaka.

### 10.1 TypeScript dan runtime JavaScript

1. Setiap titik masuk (rute API, aksi formulir, pesan antrean) memakai skema deklaratif atau fungsi validasi terpusat; sumber skema yang sama SEBAIKNYA menjadi sumber kontrak API (§4.1). Pengecualian: modul kecil tanpa kontrak publik.
2. Pembacaan badan membatasi ukuran dan kedalaman sebelum mengurai JSON (§1.8, §9.6), dan endpoint JSON WAJIB menolak `Content-Type` yang salah. Pustaka validasi tipis pada kerangka kerja HTTP sering hanya mengurai badan bila `Content-Type` cocok dan memberi objek kosong bila tidak; objek kosong itu TIDAK BOLEH diterima sebagai masukan sah.
3. Pengenal (UUID, ULID) divalidasi dengan pola kanonis penuh sebelum menyentuh basis data, dan nilai yang salah tidak masuk pesan galat.
4. Tujuan alihan lokal diperiksa dengan fungsi yang membatasi panjang dan menolak `//host` dan `/\host`.
5. Pemakaian API tanpa auto-escape (`innerHTML`, `dangerouslySetInnerHTML`, `set:html`, `bypassSecurityTrust*`) dan pintu keluar SQL tak terparameter (mis. `.unsafe(`) WAJIB disertai alasan tertulis di kode mengapa argumennya bukan masukan pengguna, dan disebut di badan PR.

### 10.2 Astro dan kerangka kerja berbasis templat

1. Ekspresi `{nilai}` pada templat Astro di-escape otomatis; `set:html` menulis HTML mentah (dokumentasi Astro, dibaca 2026-12-16). `set:html` TIDAK BOLEH dipakai dengan konten tak tepercaya tanpa sanitizer (§6.2, §7).
2. Data terstruktur yang disisipkan ke blok `<script>` (mis. JSON-LD) WAJIB diserialisasi dengan escape `<` (§6.3); `JSON.stringify` polos tidak cukup bila datanya dapat memuat teks pengguna.

### 10.3 PostgreSQL dan basis data lain

1. Nilai data diikat sebagai parameter lewat kueri berparameter atau templat bertag yang mengikat nilai; penggabungan string TIDAK BOLEH dipakai untuk nilai data (§8.1).
2. Fragmen SQL yang dibuat aplikasi (identifier, arah urut) berasal dari peta tetap, bukan dari masukan.
3. Row-level security dan kontrol akses basis data tetap otoritatif atas isolasi data; validasi aplikasi tidak menggantikannya.

### 10.4 PHP dan Laravel

1. Di PHP tanpa kerangka kerja berlaku aturan yang sama: daftar putih, tolak kunci tak dikenal, PDO atau query builder dengan parameter terikat, keluaran ter-escape (`htmlspecialchars` dengan flag dan encoding eksplisit pada konteks HTML), dan URL tujuan diurai dengan parser lalu diperiksa daftar putih skema dan host.
2. Untuk aplikasi Laravel, praktik yang umum dipakai adalah Form Request untuk validasi, `{{ }}` untuk keluaran ter-escape (hindari `{!! !!}` untuk data pengguna), dan `$fillable` untuk mass assignment. Dokumentasi Laravel tidak dapat diambil saat standar ini ditulis (HTTP 403), jadi rincian kerangka kerjanya **belum terverifikasi** dan tidak dikutip sebagai norma; OWASP Mass Assignment memuat bagian khusus Laravel dan Eloquent.

### 10.5 Python, Java, dan Dart atau Flutter

1. Aturan inti sama: validasi skema di server, kueri berparameter (DB-API atau `PreparedStatement`), API proses tanpa shell (`subprocess` dengan daftar argumen, `ProcessBuilder`), parser XML tanpa entitas eksternal, dan tanpa deserialisasi data tak tepercaya (`pickle`, `ObjectInputStream`) kecuali dengan daftar putih tipe (§8.4).
2. Pemilihan pustaka validasi per bahasa ditetapkan per repo.

### 10.6 Aplikasi seluler dan klien tipis

1. Klien seluler hanya memvalidasi untuk pengalaman pengguna; **server tetap otoritatif** untuk setiap aturan (ASVS V2.2.2). Skema atau kontrak dari server boleh dipakai klien untuk validasi awal.
2. Tautan dalam (deep link): skema, host, dan path divalidasi dan alihannya didaftarputihkan; parameter dari tautan dalam diperlakukan seperti masukan tidak tepercaya.
3. Hasil render konten server di WebView mengikuti §6 dan §7; JavaScript bridge tidak menerima data tak tepercaya tanpa validasi.

## 11. Pengujian

1. **Uji negatif per tipe field.** Setiap field di kontrak punya uji nilai kosong, terlalu panjang, tipe salah, kunci tak dikenal, karakter kontrol, dan nilai batas (tepat di batas dan satu di luar). Uji disusun dari katalog §5.
2. **Uji keluaran per konteks.** Uji bahwa string uji berisi karakter khusus (`<`, `"`, `'`, `&`, `</script>`, `javascript:`, `=cmd`, CR LF) tampil sebagai teks di tiap konteks keluaran yang dipakai.
3. **Regresi untuk setiap temuan.** Setiap injeksi atau bypass yang diperbaiki WAJIB mendapat uji regresi dengan masukan yang menyebabkannya.
4. **Uji sifat dan fuzz** SEBAIKNYA dipakai pada parser dan normalizer buatan sendiri (mis. idempotensi normalisasi, tidak ada karakter kontrol lolos). Pengecualian: modul kecil yang hanya membungkus pustaka tervalidasi tanpa logika sendiri.
5. **Uji ekspresi reguler** dengan nilai sah, tidak sah, dan hampir cocok untuk mendeteksi backtracking berlebihan (OWASP Input Validation).
6. **Hubungan dengan SAST.** Pemindai statis (OpenGrep dengan aturan terpin, gitleaks, dan pemeriksa L1 per ekosistem) mengikuti standar lintas-portofolio internal tentang leg keamanan CI (DL-098, DL-122). Pemindai membantu mendeteksi pola berisiko (mis. penggabungan string ke SQL, `innerHTML`), tetapi **tidak membuktikan** keamanan; lolos pemindai bukan bukti bahwa semua masukan tervalidasi, dan aturan lokal baru untuk pola portofolio (mis. SQL mentah tak terparameter, `set:html`) ditambah lewat prosedur standar itu.
7. **Cakupan.** Daftar field dan hasil uji dilaporkan di PR; hasil "tidak dijalankan" dinyatakan apa adanya.
8. **Korpus musuh bersama** (DL-191). Repo yang menerapkan standar ini WAJIB punya satu fixture korpus bersama berisi nilai sintetis: karakter tak terlihat §3.6, string markup dan skrip, URL berskema berbahaya atau berkredensial, IDN campuran skrip, urutan `</script>`, injeksi CRLF, XML tidak sah, JSON bersarang dalam, dan nilai tepat di batas panjang. Korpus WAJIB dijalankan terhadap setiap validator jenis field dan setiap konteks keluaran §6, dengan hasil yang diharapkan (tolak atau sandikan) tertulis per entri. Korpus TIDAK BOLEH memuat data pribadi nyata atau salinan data produksi.
9. **Bukti gagal-sebelum-perbaikan dan dua jalur** (DL-191). Setiap filter baru WAJIB disertai bukti bahwa ujinya gagal terhadap kode lama (hasil merah dilampirkan di PR) lalu lulus sesudahnya. Uji WAJIB mencakup jalur formulir dan jalur API JSON atas field yang sama (§4.9).

## 12. Checklist

### 12.1 Review PR yang menambah atau mengubah masukan

- [ ] Setiap field baru ada di kontrak dengan tipe, panjang atau rentang, format, dan daftar putih (bila enum).
- [ ] Validasi berjalan di server dan menolak kunci tak dikenal; aturan klien hanya kenyamanan.
- [ ] Batas ukuran dan kedalaman diterapkan sebelum parsing; `Content-Type` diperiksa.
- [ ] Dekode dan normalisasi sekali, sebelum validasi; kebijakan NFC atau NFKC tertulis bila relevan.
- [ ] Nilai disimpan dalam bentuk asli; penyandian per konteks pada keluaran.
- [ ] Tidak ada `set:html`, `innerHTML`, `dangerouslySetInnerHTML`, SQL mentah tak terparameter (mis. `.unsafe(`), `exec`, atau `eval` baru tanpa pembenaran tertulis di PR.
- [ ] Kueri berparameter; identifier dan arah urut dari peta tetap.
- [ ] Alihan dan URL keluar divalidasi daftar putih; klien HTTP tidak mengikuti alihan tanpa alasan.
- [ ] Mass assignment dibatasi daftar putih; respons hanya field yang dibutuhkan.
- [ ] Galat generik, tanpa gema masukan; log terstruktur, CR dan LF dinetralkan, tanpa rahasia atau data pribadi.
- [ ] Uji negatif dan uji keluaran per konteks ditambahkan; temuan lama punya regresi.
- [ ] Karakter tak terlihat §3.6 ditolak di semua bidang teks dengan kode galat, nama field, dan posisi tanpa nilai; field baru ada di matriks field (§13.6).
- [ ] Jalur formulir dan jalur API memakai validator bersama yang sama (§4.9); korpus musuh dan bukti gagal-sebelum-perbaikan ada di PR (§11.8, §11.9).
- [ ] Aturan yang dapat menolak data produksi yang ada lewat mode laporan dan pengukuran hitungan saja lebih dulu (§13.5).
- [ ] Kata kunci normatif, bahasa kode (Inggris AS), dan pemeriksa dokumen repo bersih bila dokumen ikut berubah.

### 12.2 Gerbang spesifikasi (Cross-Spec Review, Definition of Ready)

Dalam pemeriksaan kontrak API dan spesifikasi domain sebelum implementasi, yang berikut ini ditambahkan sebagai butir bukti (bukan gerbang baru; berita acara tetap memakai templat gerbang):

- [ ] Setiap field di kontrak API (OpenAPI atau AsyncAPI) punya tipe, panjang atau rentang, format, dan daftar putih nilai (V2.1.1).
- [ ] Setiap objek masukan menyatakan perlakuan kunci tak dikenal dan kunci wajib.
- [ ] Aturan konsistensi antar-field dan batas bisnis didokumentasikan (V2.1.2, V2.1.3).
- [ ] Setiap upload feature mendokumentasikan tipe berkas, ekstensi, ukuran maksimum termasuk ukuran terurai (V5.1.1).
- [ ] Setiap field teks yang dirender sebagai HTML menyebut jalur render: auto-escape atau sanitizer terizin.
- [ ] Setiap tujuan alihan dan URL keluar menyebut daftar putihnya.
- [ ] Tidak ada endpoint tanpa permission atau kolom PII tanpa kebijakan retensi (cacat blocking gerbang spesifikasi yang sudah berlaku).

## 13. Adopsi

1. **Kode baru** WAJIB mengikuti standar ini sejak tanggal repo mengadopsinya. **Kode lama** bermigrasi saat disentuh untuk alasan lain; tidak ada sapuan massal tanpa keputusan pemilik repo, dan PR dengan tujuan lain tidak mengganti nama identifier lama.
2. **Bukan gerbang otomatis.** Standar ini tidak menambah check wajib; penegakan lewat checklist review (§12), uji (§11), dan pemindai yang sudah ada. Aturan SAST baru untuk pola yang disebut di standar ini diusulkan lewat prosedur standar lintas-portofolio internal tentang leg keamanan CI (DL-098, DL-122), bukan di sini.
3. **Pemilihan pustaka** (skema, sanitasi HTML, normalisasi, validasi surel dan telepon) per repo lewat ADR atau catatan keputusan setempat dengan penilaian trade-off; pustaka baru melewati tinjauan lisensi, versi, dan umur rilis.
4. **Penambalan.** Pustaka sanitasi dan pemvalidasi diperlakukan sebagai dependensi keamanan: dipantau dan dinaikkan mengikuti audit kerentanan yang berlaku.
5. **Aturan yang dapat menolak data produksi yang ada** (DL-191). Sebelum ditegakkan pada field yang sudah berisi data, aturan baru WAJIB dikirim lebih dulu dalam **mode laporan**: permintaan diterima dan pelanggaran dicatat sebagai log terstruktur berisi kode galat, nama field, dan posisi tanpa nilai. Dampak pada data tersimpan diukur dengan kueri hitung baca-saja (hanya jumlah baris per field dan per aturan; nilai atau baris TIDAK BOLEH keluar ke log, issue, atau laporan). Hasilnya WAJIB dilaporkan ke pemilik repo sebelum penegakan; penegakan atas data yang ada menunggu keputusannya. Filter TIDAK BOLEH mengubah massal data lama; pembersihannya pekerjaan terpisah lewat impor atau migrasi yang disetujui.
6. **Matriks field sebagai bukti kepatuhan** (DL-191). Repo produk WAJIB memelihara satu dokumen matriks field dengan kolom: field, titik masuk, validator, panjang dan charset, aturan URL, konteks render, encoding, dan celah. Dokumen itu diperbarui di PR yang menambah atau mengubah field, dan menyatakan status per kelompok (belum, sedang, selesai); field yang belum selesai TIDAK BOLEH dinyatakan terlindungi.
7. **Status penerapan jujur** (DL-191). Repo TIDAK BOLEH menyatakan standar ini terimplementasi sebelum ada bukti merge dan uji tiap tahap; penerapan bertahap (fondasi dulu, lalu satu PR per kelompok menu) dicatat di matriks field.

## Sumber

Semua sumber diakses 2026-12-16 lewat `curl` (HTTP 200) dan dibaca; kutipan ID persyaratan ASVS dibaca dari berkas sumber, bukan diingat.

| Sumber                                                                                                           | Versi atau tanggal                                                 | URL                                                                                                    |
| :--------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| OWASP ASVS 5.0.0: V1 Encoding and Sanitization, V2 Validation and Business Logic, V4, V5 File Handling, V15, V16 | Rilis 5.0.0, 2025-05-30 (tag `v5.0.0_release`)                     | https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en                                               |
| OWASP Input Validation Cheat Sheet                                                                               | Seri cheat sheet, halaman terkini 2026-12-16                       | https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html                       |
| OWASP Cross Site Scripting Prevention Cheat Sheet                                                                | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html        |
| OWASP SQL Injection Prevention Cheat Sheet                                                                       | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html               |
| OWASP Query Parameterization Cheat Sheet                                                                         | idem (dimuat; isinya hanya dipakai lewat SQL Injection Prevention) | https://cheatsheetseries.owasp.org/cheatsheets/Query_Parameterization_Cheat_Sheet.html                 |
| OWASP OS Command Injection Defense Cheat Sheet                                                                   | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/OS_Command_Injection_Defense_Cheat_Sheet.html           |
| OWASP File Upload Cheat Sheet                                                                                    | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html                            |
| OWASP Mass Assignment Cheat Sheet                                                                                | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/Mass_Assignment_Cheat_Sheet.html                        |
| OWASP Unvalidated Redirects and Forwards Cheat Sheet                                                             | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html     |
| OWASP Logging Cheat Sheet                                                                                        | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html                                |
| OWASP Server-Side Request Forgery Prevention Cheat Sheet                                                         | idem                                                               | https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html |
| DOMPurify (README)                                                                                               | Rilis terbaru 3.5.1, 2026-12-02                                    | https://github.com/cure53/DOMPurify                                                                    |
| MITRE 2025 CWE Top 25 Most Dangerous Software Weaknesses                                                         | Terbitan 2025, halaman bertanggal 15 Desember 2025                 | https://cwe.mitre.org/top25/archive/2025/2025_cwe_top25.html                                           |
| Unicode UAX #15 Unicode Normalization Forms                                                                      | Unicode 18.0.0, revisi 58, 2026-08-12                              | https://www.unicode.org/reports/tr15/                                                                  |
| Unicode UTS #39 Unicode Security Mechanisms                                                                      | Versi 18.0.0, 2026-08-27                                           | https://www.unicode.org/reports/tr39/                                                                  |
| Unicode UTR #36 Unicode Security Considerations                                                                  | Stabil, tidak dipelihara sejak 2014; materi digantikan UTS #39     | https://www.unicode.org/reports/tr36/                                                                  |
| MDN: Client-side form validation                                                                                 | Halaman terkini 2026-12-16                                         | https://developer.mozilla.org/en-US/docs/Learn_web_development/Extensions/Forms/Form_validation        |
| MDN: atribut `pattern`                                                                                           | idem                                                               | https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/pattern                         |
| Hono: Validation                                                                                                 | Dokumentasi terkini 2026-12-16                                     | https://hono.dev/docs/guides/validation                                                                |
| Astro: Template directives reference                                                                             | Dokumentasi terkini 2026-12-16                                     | https://docs.astro.build/en/reference/directives-reference/                                            |

Daftar CWE dari Top 25 tahun 2025 yang relevan dengan masukan (nomor dibaca dari halaman, urutan peringkat sesuai daftar): CWE-79 (peringkat 1), CWE-89 (2), CWE-22 (6), CWE-78 (9), CWE-94 (10), CWE-434 (12), CWE-502 (15), CWE-20 (18), CWE-918 (22), dan CWE-77 (23). CWE-1336 tidak ada di daftar yang dibaca dan tidak dikutip. CWE-915 (mass assignment) dikutip hanya sebagaimana disebut OWASP Mass Assignment, bukan dari daftar Top 25. CWE-93 dan CWE-113 disebut hanya lewat cheat sheet OWASP.

## Belum terverifikasi

1. **ITU-T E.164** (format nomor telepon): tidak diambil dari sumber primer; E.164 disebut hanya sebagai praktik penyimpanan portofolio.
2. **Dokumentasi Laravel** (Blade, Form Request, mass assignment): halaman laravel.com mengembalikan HTTP 403; tidak dikutip sebagai norma.
3. **OWASP Email Validation and Verification, Path Traversal Prevention, Deserialization, DOM-based XSS Prevention Cheat Sheet:** hanya dirujuk lewat tautan dari cheat sheet lain; isinya tidak dibaca penuh dalam revisi ini.
4. **RFC 4180, RFC 6266, RFC 9110:** dikutip sebagaimana disebut ASVS dan OWASP, bukan dibaca dari RFC.
5. **Aturan portofolio tanpa sumber eksternal:** kebijakan NFC dan NFKC (§3.3 dan §3.4), E.164, penyimpanan uang, penyimpanan sumber asli dibanding hasil sanitasi (§7.5), dan kebijakan SQL mentah tak terparameter (§8.1). Ini aturan portofolio yang berlaku lewat DL-190.
6. **Angka baku batas panjang dan ukuran** sengaja tidak ditetapkan; ditetapkan per kontrak oleh repo produk.

- Aturan portofolio tanpa sumber eksternal yang berlaku lewat DL-190, bukan kutipan standar: UTF-8 sebagai satu-satunya encoding (§3), NFC untuk teks tersimpan dan NFKC hanya untuk kunci pembanding pengenal, E.164 sebagai bentuk simpan telepon, uang bukan float, simpan nilai asli lalu sandikan saat keluar, serta aturan pemakaian SQL mentah tak terparameter dan `set:html`.

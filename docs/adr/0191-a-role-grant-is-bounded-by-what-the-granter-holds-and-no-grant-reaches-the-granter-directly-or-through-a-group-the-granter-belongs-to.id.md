🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0191-a-role-grant-is-bounded-by-what-the-granter-holds-and-no-grant-reaches-the-granter-directly-or-through-a-group-the-granter-belongs-to.md)

<!-- i18n-source-hash: sha256:2a43933cd8a0d3fa8d53811a5401b77f25e871a0af32fcd2d43545578916fddc -->

# ADR-0191 — Pemberian peran dibatasi oleh apa yang dipegang pemberinya, dan tidak ada pemberian yang sampai ke pemberinya sendiri, langsung maupun lewat grup yang ia ikuti

- **Status:** Diterima (keenam langkah selesai: #2024, #2163, #2166, #2170, #2172, #2174, #2177, dan #2178 (event audit pemberian ke diri sendiri); tindak lanjut masih terbuka)
- **Tinjauan:** pemilik memilih kelima jawaban yang direkomendasikan pada 2026-12-11 (dicatat di PR #2042) dan menerima ADR ini pada 2026-12-17 lewat dialog pilihan baku (dicatat di Issue #2162). Keenam langkah bagian 5 sudah diimplementasikan: langkah 1 PR #2024, langkah 2 PR #2163, langkah 3a PR #2166, langkah 3b PR #2170, langkah 4 (laporan dampak `bun run identity-access:granter-bounds:report`) PR #2172, langkah 5 (flag `assignable` dan picker bertanda) PR #2174, langkah 6 (dokumen) PR #2177. Jalankan laporan dampak sebelum mengaktifkan `enforce`. Batas ini dikirim dalam `report`; tindak lanjut yang masih terbuka tercantum di akhir ADR ini.
- **Tanggal:** 2026-12-11
- **Pengambil keputusan:** ahliweb (pemilik). Diterima 2026-12-17. Arahan pemilik 2026-12-11 adalah aturan subset ketat dengan pengecualian untuk peran `owner`, ditambah penolakan pemberian peran ke grup yang memuat pelaku; rincian di bawah adalah rancangan yang diajukan untuk persetujuan itu.
- **Terkait:** [ADR-0004](0004-rbac-abac-default-deny.id.md) (RBAC + ABAC default-deny), [ADR-0030](0030-business-scope-hierarchy-generic-authorization-layer.id.md) (business scope, yang sudah menolak assignment yang diberikan ke diri sendiri), [ADR-0031](0031-segregation-of-duties-conflict-enforcement.id.md) (SoD), [ADR-0053](0053-platform-scoped-permissions.id.md) (permission lingkup platform), [ADR-0078](0078-a-grant-carries-its-own-scope.id.md) dan [ADR-0079](0079-the-legacy-grant-table-becomes-read-only-history.id.md) (satu tabel grant, satu fragmen pembaca), [ADR-0081](0081-a-user-group-is-a-subject-that-grants-roles.id.md) (grup adalah subjek yang memegang peran), [ADR-0082](0082-an-invitation-carries-its-own-policy.id.md) (undangan menyebut peran), [ADR-0090](0090-delegated-access-prints-a-real-tenant-user.id.md) (akses terdelegasi), dan PR #2024 (menolak assignment peran per orang yang targetnya adalah pelaku).

## Konteks

Diverifikasi di `origin/main` `b7d78913`.

**Apa yang diperiksa jalur pemberian peran hari ini.**

- `assignRole` (`identity-access/application/user-admin.ts`) memastikan user dan role ada di tenant, menolak role `is_system`, menolak duplikat, lalu memanggil `grantRolePolicy`. `assignRoleToGroup` melakukan hal yang sama untuk sebuah grup.
- `grantPermissionToRole` (`role-admin.ts`) menolak role `is_system` dan permission lingkup platform di luar tenant platform, lalu menyisipkan baris role-permission.
- `addUserGroupMember` (`user-group-admin.ts`) menyisipkan baris keanggotaan tanpa membaca apa yang diberikan peran milik grup itu.
- Undangan yang menyebut peran dijaga oleh `invitations.create` ditambah `access_control.assign`; peran yang disebut diperiksa keberadaannya dan `is_system`, bukan apa yang diberikannya. Pemberian terdelegasi dijaga `access_control.assign` dengan cara yang sama, dan persetujuan permintaan registrasi memberi peran yang dipilih peninjau, di belakang `registration_requests.approve`, dengan dua pemeriksaan yang sama.
- Tidak ada jalur yang membandingkan permission yang diberikan sebuah peran dengan permission yang dipegang orang yang memberi. PR #2024 menambah satu pemeriksaan sempit di jalur per orang (target bukan pelaku); jalur grup dan jalur lain tidak disentuhnya.

**Apa yang sudah ada untuk dipakai.**

- `fetchGrantedPermissionKeys` mengembalikan setiap key yang dipegang seseorang (grant langsung dan grant turunan grup, yang berlaku sekarang, role yang dihapus lunak dibuang). `holdsTenantWidePermissionKey` menjawab pertanyaan yang sama terbatas pada grant seluruh tenant, karena grant yang dibatasi scope tidak memberi permission di seluruh tenant (ADR-0080).
- Role `owner` adalah `is_system`. Bootstrap mengisinya dengan setiap permission lingkup tenant kecuali key di `OWNER_GRANT_EXCLUDED_PERMISSION_KEYS` (hari ini `hr_workforce.geolocation_evidence.configure`, yang diberikan administrator dengan sengaja ke role bernama), dan permission lingkup platform hanya untuk tenant wizard setup (`grantPlatformScope`). Grant dan himpunan permission-nya tidak dapat diubah lewat API.
- `tests/access-assignment-writers.test.ts` sudah memindai setiap berkas yang menyebabkan grant peran (`grantRolePolicy(` atau `INSERT INTO awcms_access_policies`) dan mewajibkan masing-masing menolak role sistem atau menjadi pengecualian bernama dengan alasan. Mekanisme yang sama dapat mengunci aturan kedua.
- Deskriptor modul (komentar pada permission grup, ADR-0081) sudah mencatat kekhawatiran untuk grup: memberi peran ke grup tetap di `access_control.assign`, terpisah dari keanggotaan grup, supaya administrator grup tidak dapat memberi peran ke grup yang ia ikuti.
- Registry SoD dasar hanya memuat aturan untuk `data_lifecycle`. `high-risk-sod-guard.ts` tidak punya pengecualian untuk peran `owner`, dan peran `owner` memegang `access_control.assign` dan `access_control.configure` sekaligus lewat seeding.

**Apa yang diubah pemberian di luar key permission.** Sebuah peran juga menjadi masukan ABAC (`subject.roles`, ADR-0081) dan fakta SoD, yang dikunci pada grant peran. Jadi peran yang key permission-nya sudah dipegang pelaku tetap dapat mengubah cara pelaku dievaluasi. Uji subset pada key permission perlu untuk pemberian ke orang lain, tetapi tidak cukup untuk mengizinkan pemberian ke diri sendiri.

**Celahnya.** Akses yang diberikan platform kepada seseorang diputuskan oleh siapa pun yang memegang `access_control.assign`, hanya dibatasi aturan bahwa role sistem tidak pernah di-assign. Aturan bahwa pelaku tidak memutuskan aksesnya sendiri sudah ada untuk assignment business scope dan, setelah PR #2024 di-merge, untuk assignment peran per orang; ia belum mencakup jalur grup, keanggotaan grup, maupun batas atas apa yang boleh dibagikan.

## Keputusan

### 1. Pemberian tidak boleh melebihi apa yang dipegang pemberinya (subset ketat)

Setiap jalur yang menambah apa yang boleh dilakukan sebuah subjek dibatasi oleh satu pemeriksaan yang sama, dijalankan di dalam transaksi dan sebelum tulis pertama:

- (a) memberi peran ke seseorang (`assignRole`);
- (b) memberi peran ke grup (`assignRoleToGroup`);
- (c) menambah seseorang ke grup, yang memberinya peran milik grup (`addUserGroupMember`);
- (d) menambah permission ke role kustom (`grantPermissionToRole`);
- (e) membuat undangan yang menyebut peran;
- (f) membuat pemberian terdelegasi yang menyebut sebuah peran;
- (g) menyetujui permintaan registrasi dengan peran yang dipilih peninjau (`approveRegistrationRequest`).

**Aturannya.** Himpunan key permission yang diberikan role target (untuk (c): setiap role hidup yang dipegang grup) HARUS menjadi subset dari **batas** pemberi. Bila tidak, permintaan ditolak dengan `409 ROLE_NOT_WITHIN_HOLDINGS`. Untuk (d), satu permission yang ditambahkan HARUS ada di batas pemberi. Respons tidak menyebut key permission; ia hanya menyatakan bahwa role itu memberi lebih banyak daripada yang dipegang pemberi.

**Batasnya.** Key permission yang dipegang pemberi lewat grant **seluruh tenant** yang berlaku sekarang, langsung atau lewat grup, sebagaimana dihitung `fetchGrantedPermissionKeys` dan `holdsTenantWidePermissionKey`. Permission yang dipegang pemberi hanya di dalam satu business scope tidak masuk batas, karena grant yang ditulis jalur-jalur ini berlaku seluruh tenant. Kebijakan ABAC allow dan deny tidak dibandingkan (ia kondisi, bukan himpunan); batasnya adalah himpunan key RBAC, dan keputusan ABAC pada saat pemakaian tidak berubah.

**Pengecualian untuk peran `owner`.** Pemberi yang memegang role sistem `owner` lewat grant seluruh tenant yang berlaku punya batas berupa setiap permission yang boleh dipegang sebuah role di tenant itu (predikat `mayTenantHoldPermission` yang sudah dipakai untuk edit role): semua permission lingkup tenant, termasuk pengecualian grant owner, dan permission lingkup platform hanya di tenant platform. Pengecualian ini perlu karena himpunan owner sendiri bukan superset dari apa yang sah dibawa sebuah role kustom (pengecualian tadi), dan owner adalah akar tenant. Ia tidak melebarkan apa pun yang sudah ditolak platform: role sistem tetap tidak dapat di-assign dan lingkup platform tetap terkurung (ADR-0053). Pengecualian hanya untuk aturan subset; bagian 2 berlaku juga untuk owner.

**Bootstrap platform.** `bootstrapPlatformTenant` (wizard setup, dijaga singleton satu baris `awcms_setup_state`) dan `createTenantWithOwner` (provisioning tenant oleh operator platform, dijaga permission lingkup platform) menulis grant `owner` pertama tanpa tenant user yang bertindak: grant dicap diberikan oleh owner baru itu sendiri, dengan alasan `tenant bootstrap`. Keduanya bukan orang yang membagikan akses yang ia pegang; mereka menanam akar sebuah tenant. Keduanya tetap di luar aturan dan menjadi pengecualian bernama, dengan alasan itu, di gerbang statis pada bagian 4. Penulis baru apa pun gagal di gerbang sampai diklasifikasikan.

**Pada satu titik waktu.** Batas dievaluasi saat pemberian dilakukan. Perubahan akses pemberi di kemudian hari tidak menjalar ke pemberian yang sudah dibuat, dan perubahan permission sebuah role di kemudian hari dibatasi oleh jalur penambah permission, yang masing-masing menerapkan aturan yang sama kepada siapa pun yang mengedit role. Grant yang sudah ada tidak diubah ADR ini.

### 2. Tidak ada pemberian yang sampai ke pemberinya

- **Per orang.** Sebuah peran tidak pernah di-assign ke tenant user yang bertindak, apa pun isi perannya dan walaupun pelaku adalah owner: `409 SELF_ASSIGN_DENIED`, ditolak sebelum pembacaan apa pun. Ini aturan yang diperkenalkan PR #2024. Uji subset tidak menggantikannya, karena alasan di Konteks (identitas peran masuk ke ABAC dan SoD).
- **Per grup.** `assignRoleToGroup` ditolak dengan `409 SELF_ASSIGN_DENIED` bila tenant user yang bertindak adalah anggota grup target saat ini, lokal maupun dikelola direktori. Pemegang `access_control.assign` lain yang melakukan assignment.
- **Keanggotaan.** `addUserGroupMember` ditolak dengan `409 SELF_ASSIGN_DENIED` bila targetnya adalah tenant user yang bertindak dan grup itu memegang sedikitnya satu grant peran hidup. Menambah diri ke grup yang tidak memegang peran diperbolehkan; assignment peran ke grup itu kemudian ditolak oleh aturan per grup, dan orang kedua yang memutuskannya.
- Menambah orang lain ke grup yang diikuti pelaku, dan mengelola grup itu (ganti nama, anggota lain), tetap diperbolehkan, dengan tunduk pada batas di bagian 1(c).

### 3. Interaksi dengan SoD, RLS, audit, dan alur admin yang ada

- **SoD.** Tidak ada aturan SoD bawaan yang dikirim. Aturan bawaan yang memasangkan `access_control.assign` dengan `access_control.configure` digantikan bagian 1: dengan kedua aturan berlaku, memegang kedua key tidak lagi memungkinkan siapa pun membuat permission yang tidak ia pegang. Aturan pemasangan juga akan menyala pada setiap `owner`, yang memegang keduanya lewat seeding dan tidak dikecualikan guard SoD. Tenant dan aplikasi turunan tetap dapat mendaftarkan aturan sendiri; registry tidak berubah. Bagian 1 dan guard SoD saling melengkapi: batas mempersempit apa yang dapat diberikan, guard tetap menolak pasangan kepemilikan yang bertentangan pada saat pemakaian.
- **RLS.** Tidak berubah. `awcms_access_policies` dan `awcms_user_group_members` mempertahankan kebijakan isolasi tenantnya; pembacaan baru berjalan di dalam `withTenant`, sehingga batas dan role target diselesaikan di tenant yang sama. Isolasi antar tenant bukan yang ditambah aturan ini, dan tidak ada kebijakan yang ditulis untuknya (lihat opsi tingkat database yang ditolak).
- **Audit.** Penolakan dicatat di jejak audit dengan pelaku, target (id role dan id orang atau grup), dan aturan mana yang menolak (`self_assign` atau `role_not_within_holdings`), berseverity `warning`, tanpa daftar permission. Pemberian yang berhasil mempertahankan event audit yang ada.
- **Alur admin.**
  - Administrator terdelegasi (misalnya staf SDM) hanya dapat meng-assign peran di dalam kepemilikannya sendiri. Peran yang lebih luas dari miliknya di-assign oleh orang yang memegang lebih banyak, biasanya owner.
  - Administrator yang mengelola grupnya sendiri tetap dapat mengelola keanggotaan dan pengaturan grup. Ia tidak dapat memberinya peran atau menambah dirinya ke grup itu setelah grup memegang peran; pemegang `access_control.assign` kedua yang melakukannya. Tenant dengan satu administrator karena itu membutuhkan pemberi assignment kedua untuk dua tindakan ini (owner tenant satu orang juga tidak dapat meng-assign diri peran yang membawa key terkecuali seperti key konfigurasi geolokasi; lihat Pertanyaan 2).
  - Sesi akses terdelegasi tidak terpengaruh: ia sudah tidak dapat menulis di `identity_access` (ADR-0090).
  - Pemilih peran di layar admin SEBAIKNYA hanya menampilkan peran yang dapat di-assign (flag read model, aditif), sehingga penolakan adalah pengecualian, bukan cara administrator mengetahui aturannya.
- **Kompatibilitas.** Penolakan baru adalah kode 409 aditif pada endpoint yang sudah mengembalikan 409 untuk role sistem dan duplikat; bentuk permintaan dan respons tidak berubah. Perilaku berubah untuk tenant yang pemberi assignment-nya memegang kurang dari peran yang mereka assign, sehingga peluncuran (bagian 5) dimulai dalam mode lapor saja.
- **Konkurensi.** Pemeriksaan membaca permission role dan kepemilikan pemberi, lalu menulis. Agar keduanya tidak bergeser, baris role dikunci `FOR SHARE` selama pemberiannya diperiksa, dan `grantPermissionToRole` menguncinya `FOR UPDATE`, sehingga permission yang ditambah bersamaan mendahului pemeriksaan atau menunggunya.
- **Performa.** Satu kueri selisih himpunan per permintaan pemberian, pada jalur administratif yang tidak berada di chokepoint otorisasi. Tidak ada efek pada otorisasi permintaan.

### 4. Gerbang statis

`tests/access-assignment-writers.test.ts` diperluas (atau uji saudara ditambahkan) agar setiap berkas yang menyebabkan grant peran atau grant keanggotaan memanggil pemeriksa batas bersama atau menjadi pengecualian bernama dengan alasan. Pengecualian saat penulisan adalah dua penulis bootstrap di atas dan penulis yang menerapkan peran yang sudah dipilih dan diperiksa sebelumnya tanpa administrator yang bertindak pada saat itu (penerimaan undangan dan penebusan akses terdelegasi); peran itu dibatasi di tempat ia dipilih (bagian 1(e) dan 1(f)), bukan di tempat ia mendarat. Persetujuan registrasi bukan pengecualian: peninjau memilih peran pada saat itu, sehingga ia dibatasi sebagai bagian 1(g).

### 5. Rencana implementasi (PR terpisah, setelah persetujuan)

1. **PR #2024 (berjalan).** Penolakan assignment ke diri sendiri per orang.
2. **Penolakan pemberian ke diri sendiri lewat grup.** Aturan per grup dan keanggotaan di bagian 2, dengan `SELF_ASSIGN_DENIED` untuk keduanya, deskripsi 409 OpenAPI untuk route grup dan keanggotaan (fragmen modul, kontrak ter-bundel, referensi API hasil generate, fixture kontrak), README modul (en/id), dan changeset. Uji: uji unit dengan transaksi palsu untuk setiap penolakan dan tetangga yang diizinkan (grup kosong, anggota lain, bukan anggota); uji integrasi yang memperluas `tests/integration/user-groups.integration.test.ts`, termasuk grup yang dikelola direktori.
3. **Pembantu batas dan pemasangannya, dalam dua PR.**
   - 3a: `assertRolesWithinGranterBounds` dan pembaca himpunan key seluruh tenant di `identity-access/application`, dengan pengecualian owner, dipasang ke `assignRole`, `assignRoleToGroup`, dan `grantPermissionToRole`. Uji: uji unit aritmetika himpunan (subset, sama, lebih satu key, pengecualian owner, kepemilikan terbatas scope dikecualikan, kepemilikan turunan grup disertakan, kasus key terkecuali) dan uji integrasi pada tenant nyata, termasuk perilaku kunci.
   - 3b: penambahan anggota orang lain, pembuatan undangan, pembuatan pemberian terdelegasi, dan persetujuan registrasi. Uji: matriks yang sama per jalur, dan gerbang statis yang diperluas di bagian 4.
4. **Mode lapor saja.** Satu saklar dengan tiga keadaan, `off`, `report`, dan `enforce`, dibaca dari environment. Pada `report` pemeriksaan berjalan dan mencatat di jejak audit apa yang akan ditolaknya tanpa menolak, dan laporan dampak mendaftar, per tenant, pemberi assignment yang assignment terbarunya melebihi kepemilikan mereka, mengikuti bentuk laporan dampak scope pada ADR-0181. Bagian 1 dikirim dalam `report`, pindah ke `enforce` satu rilis kemudian, dan saklar dipertahankan satu rilis lagi sebagai jalan mundur. Penolakan ke diri sendiri di bagian 2 tidak berada di balik saklar.
5. **Layar admin.** Flag `assignable` aditif pada read model peran dan perubahan pemilih.
6. **Dokumen.** Threat model (`docs/awcms/20_threat_model_security_architecture.md`, baris kontrol akses), README modul `identity_access` (en/id), catatan rujukan silang di ADR-0081, dan status ADR ini pindah ke Diterima.

## Konsekuensi

- **Positif:** pemegang permission assign tidak lagi dapat melebarkan himpunan permission yang berlaku melampaui miliknya, dan tidak ada yang memutuskan aksesnya sendiri, langsung atau lewat grup; aturan ditegakkan di satu pembantu yang dikunci gerbang statis; susunan owner, bootstrap, dan lingkup platform yang ada tidak berubah.
- **Negatif / trade-off:** assignment menjadi tindakan orang yang memegang sedikitnya apa yang dibagikan, sehingga administrator terdelegasi tidak lagi dapat meng-assign peran yang lebih luas dari miliknya, dan tenant satu administrator membutuhkan pemberi assignment kedua untuk pemberian peran ke grup dan keanggotaan grup yang memegang peran. Pemeriksaan bersifat satu titik waktu dan tidak mengikuti perubahan akses pemberi di kemudian hari. Kondisi ABAC tidak dibandingkan.
- **Netral:** biaya performa satu kueri per pemberian administratif. Aksesibilitas, SEO, dan perilaku situs publik tidak terpengaruh. Registry modul, katalog permission, dan kebijakan RLS tidak berubah.
- **Kompleksitas operasional:** satu saklar environment tiga keadaan selama dua rilis, dan laporan dampak untuk dibaca sebelum `enforce`.
- **Jangka panjang:** aturan menyatu dengan jalur pemberian berikutnya karena penulis baru tidak dapat masuk tanpa diklasifikasikan gerbang.

## Alternatif yang dipertimbangkan

- **Hanya penolakan ke diri sendiri, tanpa batas.** Ditolak: batas tidak diperiksa untuk pemberian ke orang lain dan ke grup, sehingga himpunan permission yang berlaku masih dapat tumbuh melampaui yang dipegang pemberi.
- **Tanpa pengecualian untuk peran `owner`.** Ditolak: himpunan owner tidak memuat key yang sah dibawa role kustom (misalnya key konfigurasi geolokasi, yang diberikan eksplisit), sehingga owner sama sekali tidak dapat menyusun role itu.
- **Batas menurut identitas peran (hanya peran yang juga dipegang pelaku) alih-alih key permission.** Ditolak: ia melarang menyusun role baru yang lebih sempit dari kepemilikan yang luas dan tidak mengikuti peran yang saling beririsan.
- **Batas pada setiap kepemilikan, termasuk grant terbatas scope.** Ditolak: permission yang dipegang hanya di satu business scope akan dibagikan ke seluruh tenant oleh jalur-jalur ini (ADR-0080).
- **Aturan SoD bawaan yang memasangkan permission assign dengan pengeditan role-permission.** Ditolak: digantikan oleh batas, dan akan menyala pada setiap `owner`.
- **Trigger tingkat database pada `awcms_access_policies`.** Ditolak sebagai mekanisme utama: baris bootstrap dan self-registration sah memiliki pelaku sama dengan target atau tanpa pelaku, dan uji subset membutuhkan join role-permission. Trigger sempit untuk kasus assignment ke diri sendiri saja dapat dipertimbangkan lagi bila muncul penulis di luar jalur aplikasi.
- **Pencabutan berantai saat akses pemberi menyempit.** Ditolak: tak terbatas dan mengejutkan (akses pemegang peran berubah karena sunting orang lain), bertentangan dengan prinsip audit bahwa grant tetap dapat dikaitkan ke orang yang membuatnya.
- **Langsung ditegakkan tanpa rilis lapor saja.** Ditolak untuk batas (bagian 1) karena sebagian tenant akan punya pemberi assignment yang memegang kurang dari apa yang mereka assign; dipertahankan untuk penolakan ke diri sendiri, yang tidak punya pemakaian sah yang sudah ada.

## Pertanyaan untuk pemilik

Dijawab pemilik pada 2026-12-11 dengan semua opsi yang direkomendasikan (PR #2042); ADR ini diterima pada 2026-12-17.

1. Menolak penambahan diri ke grup yang sudah memegang peran (disarankan), atau hanya menolak pemberian peran ke grup seperti itu? **Jawaban:** tolak penambahan diri ke grup yang sudah memegang peran.
2. Mempertahankan penolakan assignment ke diri sendiri juga untuk `owner` (disarankan), dengan konsekuensi tenant satu orang membutuhkan orang kedua untuk key terkecuali seperti key konfigurasi geolokasi; atau mengizinkan owner meng-assign diri hanya peran yang membawa pengecualian grant owner, dengan step-up dan event audit kritis? **Jawaban:** penolakan tetap berlaku untuk `owner`.
3. Mengirim batas dalam mode `report` satu rilis dahulu (disarankan), atau langsung ditegakkan? **Jawaban:** mode `report` satu rilis dahulu.
4. Membandingkan hanya kepemilikan seluruh tenant (disarankan), atau semua kepemilikan? **Jawaban:** hanya kepemilikan seluruh tenant.
5. Membawa peran assignment business scope ke batas yang sama dalam pekerjaan ini, atau memperlakukannya sebagai tindak lanjut (disarankan, karena ADR-0030 sudah menolak assignment ke diri sendiri dan membatasinya per scope)? **Jawaban:** tindak lanjut.

## Amandemen 1 (2026-12-17): pemulihan peran adalah jalur pemberian, dan jendela artefak yang tertunda

Diputuskan pemilik pada 2026-12-17 lewat dialog pilihan baku, saat tinjauan independen PR #2170.

- **(A) `restoreRole` dibatasi.** Memulihkan peran yang dihapus lunak menghidupkan kembali izinnya bagi setiap pemegang saat ini, termasuk anggota grup yang ditambahkan ketika peran itu terhapus. Maka pemulih harus memegang setiap izin peran yang dipulihkan: helper yang sama, saklar yang sama (`off` / `report` / `enforce`), aksi audit yang sama (`grant_bound_would_refuse` / `grant_bound_refused`, path `restore_role`), `409 ROLE_NOT_WITHIN_HOLDINGS` pada `POST /api/v1/roles/{id}/restore`, dan pengecualian `owner` yang sama. Bagian 1 mendapat jalur (h): memulihkan peran. Hanya peran yang benar-benar terhapus lunak yang diperiksa; percobaan ulang pada peran yang hidup atau tidak ada tetap 404 biasa.
- **(B) Artefak yang tertunda tidak diperiksa ulang saat ditebus.** Undangan atau pemberian terdelegasi yang dibuat sebelum `enforce` diterapkan sebagaimana dipilih saat diterima atau ditebus (saat itu tidak ada administrator yang bertindak; bagian 4). Sebagai gantinya, laporan dampak langkah 4 WAJIB mendaftar undangan yang masih tertunda dan pemberian terdelegasi yang belum ditebus yang perannya melebihi pegangan pembuatnya, dan runbook enforce meminta mencabut serta menerbitkan ulang sebelum beralih ke `enforce`. Tidak ada perubahan runtime.
- **Belum dibatasi:** assignment business scope (Pertanyaan 5, tindak lanjut). Gerbang statis mendaftarkannya sebagai pengecualian bernama agar tetap terlihat. (Dibatasi sejak Amandemen 4.)

## Amandemen 2 (2026-12-17): kirim ulang undangan adalah jalur pemberian, dan undangan tertunda yang kedaluwarsa didaftar

Diputuskan pemilik pada 2026-12-17 lewat dialog pilihan baku ("laporkan dan batasi kirim ulang"), saat tinjauan independen PR #2172.

- **Temuan.** Undangan tertunda tidak pernah dipindah ke `expired`, dan `resendInvitation` (`POST /api/v1/invitations/{id}/resend`) memperbarui `expires_at` tanpa pengecekan batas, sehingga menghidupkan kembali undangan, lengkap dengan peran yang dipilih pembuatnya sebelumnya, bagi siapa pun yang mengirim ulang.
- **(A) Kirim ulang dibatasi.** Peran undangan dibatasi oleh pegangan tenant-wide PENGIRIM ULANG: helper yang sama, saklar yang sama, aksi audit yang sama (path `resend_invitation`) dan pengecualian `owner` yang sama; `409 ROLE_NOT_WITHIN_HOLDINGS` pada rute kirim ulang. Bagian 1 mendapat jalur (i): kirim ulang undangan. Penolakan dikembalikan sebagai outcome di dalam transaksi sehingga baris auditnya tersimpan.
- **(B) Laporan dampak mendaftar setiap undangan `status = 'pending'`**, berapa pun `expires_at`-nya, dengan hitungan terpisah untuk yang sudah lewat kedaluwarsa (masih bisa dikirim ulang), dan semuanya menghalangi verdict kesiapan seperti undangan melebihi-batas lainnya. Verdict juga tidak siap bila saklar `off`, dan laporan mencetak `grant_bound_would_refuse` paling awal di jendelanya agar operator bisa memastikan mode `report` mencakup jendela itu.

## Amandemen 3 (2026-12-17): sikap pemilih peran selama batas belum diberlakukan

Diputuskan pemilik pada 2026-12-17 lewat dialog pilihan baku, saat tinjauan PR #2174 (langkah 5).

- Flag `assignable` bersifat penasihat dan dihitung di setiap mode saklar. Pada `report` dan `off` server masih menerima pemberian yang ditandai false, sehingga pemilih mempertahankan peran itu TETAP AKTIF dan menampilkan catatan peringatan yang terlihat ("memberi akses lebih banyak daripada yang Anda pegang; akan ditolak setelah penegakan aktif", dan "tidak diberlakukan" untuk `off`). Hanya pada `enforce` peran itu dinonaktifkan (`aria-disabled` ditambah alasan yang terlihat). Penjaga tombol Assign di `/admin/users` dan keadaan kosong `/admin/partners` mengikuti aturan yang sama.
- Peran sistem tidak ditawarkan di pemilih mana pun.

## Amandemen 4 (2026-12-27): penetapan business scope dibatasi, begitu juga cakupannya

Diputuskan pemilik pada 2026-12-27 lewat dialog pilihan baku (issue #2176): cakupannya ikut dibatasi, di bawah saklar yang sama, dimulai pada `report`. Ini menutup Pertanyaan 5. Bagian 1 mendapat jalur (j): membuat penetapan business scope (`POST /api/v1/identity/business-scope/assignments`, path audit `assign_business_scope`). Pencabutan dan kedaluwarsa penetapan berada di luar batas ini. Keduanya tidak hanya mempersempit akses: saat sebuah pembatasan berakhir, seseorang dapat menjangkau lebih banyak daripada sebelumnya. (Pencabutan punya aturan sejak Amandemen 5.)

**Apa yang diberikan sebuah penetapan, apa adanya.** Perannya hari ini tidak memberi kunci permission apa pun: penetapan scope menyatakan DI MANA seseorang boleh bertindak, bukan APA yang boleh ia lakukan ([ADR-0080](0080-a-scoped-grant-covers-only-what-its-role-confers.id.md)). Perannya hanya dibaca sebagai fakta pemisahan tugas. Jadi aturan kunci di bawah melindungi maksud yang tercatat dan pembaca peran itu di kemudian hari; ia tidak menghapus akses yang ada sekarang. Yang benar-benar diperluas oleh penetapan hari ini adalah cakupannya, dan itulah yang dibatasi aturan cakupan.

- **(A) Aturan kunci.** Kunci peran yang ditetapkan harus berada dalam kunci tenant-wide pemberi, digabung dengan kunci dari grant bercakupan milik pemberi ([ADR-0078](0078-a-grant-carries-its-own-scope.id.md)) pada scope yang ditetapkan atau leluhurnya. Grant bercakupan pada turunan atau saudaranya tidak dihitung, begitu juga peran pada penetapan scope milik pemberi sendiri. Helper yang sama, pengecualian `owner` yang sama, aturan lingkup platform yang sama, `409 ROLE_NOT_WITHIN_HOLDINGS`. Belum ada yang menulis grant bercakupan, jadi hari ini hasilnya sama dengan batas tenant-wide. Penetapan tanpa peran tidak menyebut kunci, jadi hanya aturan cakupan yang berlaku baginya.
- **(B) Aturan cakupan.** Pemberi yang dibatasi pada beberapa scope hanya boleh memberikan scope yang ia pegang, atau yang berada di bawah scope yang ia pegang; bila tidak, `409 SCOPE_NOT_WITHIN_HOLDINGS`. Pemberi yang tidak dibatasi dan `owner` tenant-wide bebas. Arti dibatasi sama dengan yang sudah dipakai modul-modul pembatas baris: pemberi tidak dibatasi hanya bila ia tidak punya penetapan scope sendiri yang belum berakhir, dan memegang permission tindakan ini (`identity_access.business_scope_assignments.create`) lewat grant tenant-wide. Pembatasan yang belum mulai tetap membatasi dan tidak memegang apa pun. Hanya penetapan scope yang dihitung sebagai pegangan. Grant peran bercakupan tidak, karena ia hanya mencakup tindakan perannya, sedangkan penetapan mencakup setiap tindakan di scope-nya.
- **Letak.** Kedua aturan berjalan setelah scope ter-resolve, sehingga scope yang tidak ter-resolve tetap `SCOPE_UNRESOLVED` dan hanya daftar leluhur yang ter-resolve yang dapat memperluas batas, dan sebelum evaluasi pemisahan tugas, yang menulis baris. Penolakan hanya meninggalkan baris auditnya; tidak ada catatan idempotensi yang disimpan.
- **Saklar dan audit.** `off` tidak memeriksa apa pun, `report` mencatat dan tidak menolak siapa pun, `enforce` menolak. Aksi auditnya adalah dua yang sudah ada. Baris aturan cakupan memuat `rule: scope_not_within_holdings` dan tipe scope, tidak pernah id scope. Permintaan yang melanggar kedua aturan menulis dua baris pada `report`.
- **Laporan dampak.** Percobaan pada jalur ini dihitung bersama yang lain dan memengaruhi verdict; yang dari aturan cakupan dicetak sebagai `assign_business_scope(scope)`. Bagian informasi yang baru mendaftar penetapan aktif yang perannya melebihi pegangan pemberinya saat ini. Bagian itu tidak memengaruhi verdict, karena `enforce` tidak mencabut apa pun.
- **Id** dibandingkan dalam bentuk ternormalisasi.
- **Meng-upgrade deployment yang sudah memakai `enforce`.** Aturan baru menolak sejak versi baru pertama kali berjalan. Untuk melihat dampaknya lebih dulu, setel `report` selama upgrade, baca laporan dampak setelah satu masa pemakaian normal, lalu kembali ke `enforce`. Ada biayanya: saklarnya satu untuk semua jalur, jadi selama `report` batas ini juga tidak menolak apa pun di sembilan jalur lain, (a) sampai (i). Operator yang tidak menerima itu tetap memakai `enforce` dan menangani penolakan saat muncul.
- **Yang tidak dihentikannya.** Dua orang yang masing-masing memegang scope berbeda masih dapat saling menetapkan scope miliknya; kedua barisnya ada di jejak audit. Pemeriksaannya sesaat, seperti bagian lain ADR ini: ia tidak mengikuti perubahan scope pemberi sesudahnya, dan tidak membandingkan tanggal akhir penetapan dengan milik pemberi sendiri.

## Amandemen 5 (2026-12-27): orang yang dibatasi tidak mengakhiri pembatasan terakhir seseorang

Diputuskan pemilik pada 2026-12-27 (issue #2176); bahwa `owner` tenant-wide bebas, dan bahwa tanggal akhir ikut dihitung, diputuskan pada hari yang sama lewat dialog pilihan baku. Penetapan business scope juga membatasi: selama seseorang memilikinya, modul-modul pembatas baris hanya menampilkan baris dari scope miliknya. Mengakhiri yang terakhir mengangkat batas itu. Karena itu pencabutan (`POST /api/v1/identity/business-scope/assignments/{id}/revoke`, path audit `revoke_business_scope`) mendapat aturan, di bawah saklar yang sama dan dimulai pada `report`.

- **Aturan.** Orang yang dibatasi tidak boleh mencabut pembatasan berlaku terakhir miliknya sendiri, begitu juga pembatasan berlaku terakhir milik orang lain; bila tidak, `409 LAST_SCOPE_ASSIGNMENT`. Orang yang tidak dibatasi dan `owner` tenant-wide bebas.
- **Yang terakhir adalah yang berakhir paling akhir.** Pembatasan berlaku lain hanya dihitung bila berakhir pada waktu yang sama dengan yang dicabut, atau sesudahnya. Yang tanpa tanggal akhir dihitung untuk semua; yang bertanggal akhir tidak pernah dihitung untuk yang tanpa tanggal akhir. Bila tidak, orang itu menjadi tidak dibatasi, hanya lebih lambat.
- **Satu definisi.** Siapa yang dibatasi, dan bahwa `owner` tenant-wide bebas, memakai definisi yang sama dengan aturan cakupan di Amandemen 4, dan satu fungsi menjawabnya untuk kedua aturan. Yang berbeda hanya permission-nya: di sini permission tindakan ini (`identity_access.business_scope_assignments.revoke`).
- **Pembatasan berlaku.** Penetapan aktif yang tidak tenant-wide dan belum berakhir. Yang belum mulai ikut dihitung, begitu juga yang scope-nya sudah tidak ada. Penetapan yang tidak membatasi siapa pun, karena sudah berakhir atau tenant-wide, selalu dapat dicabut.
- **Kedaluwarsa bukan pencabutan.** Tanggal akhir ditentukan saat penetapan dibuat, di bawah aturan pembuatannya. Job yang menandai penetapan yang sudah berakhir sebagai kedaluwarsa tidak bertindak atas nama siapa pun dan tetap menjadi pengecualian bernama.
- **Tidak ada jalur lain yang mengakhirinya.** Tidak ada endpoint yang mengubah tanggal, scope, atau orang pada penetapan yang sudah ada, atau menghapusnya; gerbang statis gagal bila sebuah berkas mulai melakukannya. Gerbang itu alarm, bukan bukti: ia hanya membaca teks berkas TypeScript di bawah `src`. Menonaktifkan seseorang, dan menutup atau menghapus kantor, membiarkan penetapannya aktif, sehingga orang itu tetap dibatasi.
- **Letak.** Setelah pemeriksaan penetapan yang tidak dikenal dan yang tidak aktif, sebelum tulis pertama. Pembatasan berlaku milik orang itu dikunci lebih dulu dan baru dibandingkan sesudahnya, dengan nilai dan jam basis data, sehingga dua pencabutan pada saat yang sama tidak dapat mengambil dua yang terakhir, dan yang berakhir selama menunggu tidak dihitung.
- **Saklar dan audit.** Seperti Amandemen 4: `off` tidak memeriksa apa pun, `report` mencatat dan tidak menolak siapa pun, `enforce` menolak dan tidak menyimpan catatan idempotensi. `report` tidak pernah menolak, tetapi untuk pelaku yang dibatasi ia juga mengambil kunci baris, sehingga timeout basis data tetap dapat mengakhiri permintaan itu. Satu baris audit, `rule: last_confinement`, tentang orang pemilik pembatasan itu, dengan tipe scope dan tidak pernah id scope.
- **Laporan dampak.** Percobaan pada jalur ini memengaruhi verdict. Baris informasi yang baru memuat jumlah orang yang punya pembatasan berlaku, berapa di antaranya yang punya satu pembatasan yang berakhir setelah semua yang lain (`withSoleLongest`, yang dilindungi aturan ini), dan berapa orang yang dapat masuk dan dapat mengakhirinya pada `enforce`. Bila angka terakhir 0, beri permission revoke kepada owner atau orang yang tidak dibatasi sebelum beralih.
- **Mengganti pembatasan permanen.** Pada `enforce` admin yang dibatasi tidak dapat mengganti pembatasan permanen dengan yang bertanggal akhir, atau yang bertanggal akhir dengan yang berakhir lebih awal; owner, atau orang yang tidak dibatasi, yang melakukannya. Menggantinya dengan yang berakhir tidak lebih awal tetap bisa: buat penetapan barunya dulu, lalu cabut yang lama.
- **Memperbaiki kekeliruan.** Penetapan yang keliru diberikan kepada orang yang sebelumnya tidak punya satu pun adalah yang terakhir bagi orang itu. Pada `enforce` pemberi yang dibatasi tidak dapat menariknya kembali; owner, atau orang yang tidak dibatasi, yang melakukannya.
- **Yang tidak dilakukannya.** Aturan ini membandingkan tanggal akhir dan tidak membandingkan scope: pembatasan lain dihitung di scope mana pun ia berada. Saran upgrade di Amandemen 4 berlaku juga di sini.

## Tindak lanjut yang masih terbuka (2026-12-17, diperbarui 2026-12-27)

Rencana bagian 5 sudah lengkap; yang tersisa berikut, tidak ada yang memblokir ADR ini:

- **Menaikkan batas dari `report` ke `enforce`.** Keputusan pemilik. Baca dulu laporan dampak tiap tenant, selesaikan yang terdaftar, baru beralih; pertahankan `IDENTITY_ACCESS_GRANTER_BOUND_MODE` satu rilis lagi sebagai rollback.
- Ditutup 2026-12-27: penetapan business scope sudah dibatasi (Pertanyaan 5, issue #2176, Amandemen 4). Pencabutan juga punya aturan (Amandemen 5). Jalankan lagi laporan dampak sebelum `enforce`, karena kini ia mencakup keduanya.
- **Risiko sisa yang dicatat** (threat model, `docs/awcms/20_threat_model_security_architecture.md`): pemeriksaan bersifat sesaat, kondisi ABAC tidak dibandingkan, flag `assignable` tidak mencerminkan `SELF_ASSIGN_DENIED`. Setiap penolakan pemberian ke diri sendiri menulis event audit `grant_self_assign_refused` sejak PR #2178.

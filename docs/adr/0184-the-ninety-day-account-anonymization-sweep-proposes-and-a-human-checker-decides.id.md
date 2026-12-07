🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0184-the-ninety-day-account-anonymization-sweep-proposes-and-a-human-checker-decides.md)

<!-- i18n-source-hash: sha256:41933bc048cdf25a5b20fae396ee5b8c44a90a9e2fde3e5095e8bb15e247fccd -->

# ADR-0184 — Sapuan anonimisasi akun 90 hari MENGUSULKAN, dan checker manusia memutuskan

- **Status:** Diusulkan
- **Tanggal:** 2026-12-07
- **Pengambil keputusan:** pemilik, untuk keputusan terbuka di bawah. Kebijakannya sendiri (kelas "Identitas & akun": ditahan selama akun aktif, dianonimkan 90 hari setelah dinonaktifkan, lewat ADR-0094) diputuskan pemilik pada 2026-12-06 dan dicatat di Issue #1397. ADR ini mencatat bagaimana sapuan dibangun di bawah kebijakan itu dan pertanyaan mana yang tidak dijawab kebijakan tersebut.
- **Dibangun di atas:** [ADR-0094](0094-a-data-subject-is-answered-per-tenant.id.md) (Keputusan 3: penghapusan itu maker/checker), [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.id.md) (`anonymizedColumns`), [ADR-0182](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.id.md) (lima kolom nilai pada tabel pengenal), [ADR-0087](0087-mfa-moves-to-the-principal.id.md) (principal itu global dan tidak disentuh).
- **Terkait:** Issue [#1834](https://github.com/ahliweb/awcms/issues/1834), epik [#1397](https://github.com/ahliweb/awcms/issues/1397).

## Konteks

Tabel retensi pemilik menahan rekaman identitas dan profil selama akun aktif dan menganonimkannya 90 hari setelah akun dinonaktifkan. Tiga fakta membentuk pembangunannya:

1. **Tidak ada waktu penonaktifan yang andal.** `awcms_tenant_users` tidak punya `deleted_at`; penonaktifan adalah `status = 'inactive'`, ditulis tiga jalur (API admin, API akses terdelegasi, dan `awcms_expire_delegated_access_grants`, fungsi SECURITY DEFINER). `updated_at` bergerak karena suntingan lain yang tak berkaitan.
2. **ADR-0094 menjadikan penghapusan maker/checker.** Eksekutornya hanya terjangkau lewat permintaan yang satu orang buka dan orang LAIN putuskan, dan basis data menolak keputusan oleh pembuatnya. Sapuan yang menganonimkan sendiri akan menjadi jalur kedua yang melewati checker itu.
3. **Eksekutor ADR-0094 menghapus seluruh orang** (deskriptor `subjectData` setiap modul). Keputusan pemilik per KELAS: komentar, draf, media, dan analitik punya kelas dan jam sendiri.

## Keputusan

1. **Jamnya adalah kolom yang diturunkan basis data.** `awcms_tenant_users.deactivated_at` (sql/880) hanya ditulis trigger BEFORE yang menurunkannya dari `status` pada setiap insert dan update: distempel saat baris menjadi nonaktif, dipertahankan selama tetap nonaktif (sebuah statement tidak bisa memundurkan atau mengatur ulangnya), dikosongkan saat diaktifkan kembali. Sebuah CHECK mengikat `status = 'inactive'` ke jam yang tidak null. Baris yang sudah nonaktif saat ini mendarat mulai menghitung dari waktu migrasi, bukan dari tebakan (fail-safe: tak seorang pun jatuh tempo lebih awal dari 90 hari setelah rilis).
2. **Sapuan mengusulkan; ia tidak pernah menghapus.** Job terjadwal (`data-lifecycle:retention-anonymization:propose`, sebagai `awcms_worker`) memanggil `awcms_propose_retention_anonymizations` (sql/881), fungsi SECURITY DEFINER sempit yang membuka permintaan penghapusan `pending_approval` di ledger `awcms_subject_requests` yang sudah ada untuk setiap akun yang jatuh tempo. Permintaan itu ber-`origin = 'retention_sweep'`, tanpa maker (`requested_by` NULL; CHECK mengizinkannya hanya untuk origin ini) dan `scope = 'account_class'`. Manusia pemegang `data_lifecycle.subject_erasure.approve` memutuskannya lewat endpoint decide biasa. Tidak ada yang lain yang menjalankan penghapusan.
3. **"Jatuh tempo" didefinisikan sekali, di basis data** (`awcms_retention_anonymization_eligible`): nonaktif sedikitnya 90 hari menurut jam basis data; bukan administrator terakhir (aturan yang diterapkan `setTenantUserStatus`, atas join grant aktif yang sama dengan `activeRoleGrants`); tidak ada legal hold aktif yang menjangkau kelas ini (hold seluruh tenant, atau pada deskriptor `identity_access.*` atau `profile_identity.*`; hold itu per deskriptor, bukan per orang, sehingga kelasnya menunggu secara utuh); tidak ada penghapusan orang itu yang sudah selesai; dan, untuk sapuan, tidak ada permintaan tertunda dan tidak ada permintaan sapuan yang sudah dibuka pada episode penonaktifan ini (usulan yang ditolak tidak dibuka ulang tiap malam).
4. **Persetujuan memeriksa ulang, dan hanya mengeksekusi kelas itu.** Endpoint decide menanyakan fungsi yang sama lagi untuk satu akun itu (setelah kunci SHARE pada baris keanggotaan) sebelum klaim menulis apa pun, dan menolak usulan yang tidak lagi jatuh tempo dengan `409 SUBJECT_NOT_DUE`. Permintaan `account_class` yang disetujui hanya menyerahkan deskriptor `identity_access` dan `profile_identity` ke eksekutor. `awcms_tenant_users.id` tidak pernah ditulis ulang.
5. **Hak akses.** Worker mendapat EXECUTE pada dua fungsi dan tidak ada hak tabel baru. Pemilik keduanya adalah role NOLOGIN tanpa anggota (`awcms_retention_proposer`) yang memegang SELECT per kolom pada tujuh tabel yang dibaca predikat dan INSERT per kolom atas tujuh kolom usulan di ledger, tanpa UPDATE, tanpa DELETE; kedua fungsi menolak tenant selain tenant transaksi. `security:readiness` mem-pin trigger dan kedua fungsi secara persis, menahan role pada hak yang sudah ditinjau, dan memprobe seluruh perilakunya (89 versus 91 hari, administrator terakhir, tenant lain) sebagai worker dalam transaksi yang di-rollback.

## Alternatif yang dipertimbangkan

- **Sapuan otonom yang menjalankan penghapusan sendiri.** Ditolak seperti dibangun di sini: ia menghapus checker ADR-0094 untuk tindakan yang tak bisa dibalik tanpa pemilik menyatakannya. Ini keputusan terbuka pertama di bawah. Semua yang dibangun di sini (jam, daftar jatuh tempo, pemeriksaan ulang, scope) dipakai ulang tanpa perubahan bila pemilik memilihnya.
- **Maker akun layanan.** Tenant user fiktif yang berlagak sebagai peminta akan menaruh fiksi di satu-satunya tabel yang tujuannya menyatakan siapa yang meminta.
- **Jam dari `updated_at`.** Bergerak karena suntingan lain, dan langkah yang tak bisa dibalik tidak boleh bertumpu pada nilai yang dapat digeser penulis lain.
- **Baris yang sudah nonaktif mulai dari `updated_at`.** Mencapai kebijakan lebih cepat tetapi memercayai nilai di atas; dapat mengusulkan massal pada hari rilis.

## Konsekuensi

- Seseorang harus menyetujui setiap usulan. Inbox (`/admin/subject-requests`) menampilkan permintaan dengan "Sapuan retensi (otomatis)" sebagai makernya.
- `awcms_subject_requests.requested_by` untuk pertama kalinya dapat NULL; setiap pembaca memperlakukannya sebagai nullable.
- Akun yang dinonaktifkan sebelum rilis dianonimkan paling cepat 90 hari setelahnya.

## Keputusan terbuka (pemilik)

1. **Hapus checker untuk kelas ini?** Rekomendasi: **tidak**, pertahankan. Tambahkan aksi setujui-massal di inbox bila volume membuat persetujuan satu per satu memberatkan. Penghapusan checker akan menjadi ADR baru yang men-supersede Keputusan 2 ADR ini.
2. **Profil dan pengenal tanpa akun.** Profil pelanggan atau pemasok terdaftar yang soft delete selama 90 hari, atau satu pengenal yang soft delete sendiri, tidak punya tenant user sehingga tidak punya permintaan ADR-0094; ia TIDAK dicakup sapuan ini (profil sebuah AKUN dicakup, lewat persetujuan akunnya). Rekomendasi: sub-isu terpisah yang menganonimkannya secara otonom, karena soft delete (berizin, teraudit, dapat dipulihkan) adalah tindakan manusianya dan tidak ada permintaan subjek untuk disetujui; worker bertindak lewat fungsi definer sempit dengan floor RESTRICTIVE pada `deleted_at`.
3. **Akun nonaktif sebelum rilis.** Rekomendasi: pertahankan awal pada waktu migrasi. Alternatif: `updated_at`, yang hanya bisa lebih lambat dari penonaktifan sebenarnya tetapi bukan jam yang tepercaya.
4. **Granularitas legal hold.** Hold itu per deskriptor; kelasnya menunggu untuk seluruh tenant di bawah hold apa pun yang menjangkaunya. Rekomendasi: pertahankan (fail-closed) sampai ada hold per orang.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0188-profiles-and-identifiers-no-account-owns-are-anonymised-autonomously-90-days-after-a-soft-delete-by-a-definer-function-floored-in-the-database.md)

<!-- i18n-source-hash: sha256:a24b44019e92aa6cfce48dbeca1897c5bd1adf105364299e9db84db54e4865d8 -->

# ADR-0188 — Profil dan pengenal yang tidak dimiliki akun dianonimkan SECARA OTONOM, 90 hari setelah soft delete, oleh fungsi definer yang dilantai di basis data

- **Status:** Diterima (2026-12-08)
- **Tanggal:** 2026-12-08
- **Pengambil keputusan:** pemilik. Kebijakan: kelas "Identitas & akun" (Issue #1397, 2026-12-06): ditahan selama rekaman hidup, dianonimkan 90 hari setelah soft delete. Cara sub-isu ini dibangun: diputuskan pemilik pada 2026-12-07 ±16:00 WIB lewat dialog pilihan, opsi "Sub-isu: anonimisasi otonom", dicatat di badan Issue #1843.
- **Dibangun di atas:** [ADR-0184](0184-the-ninety-day-account-anonymization-sweep-proposes-and-a-human-checker-decides.id.md) (Keputusan pemilik 2 menyerahkan profil dan pengenal tanpa akun ke sub-isu; jam, fungsi "jatuh tempo" dan pola role dipakai ulang), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.id.md) dan [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.id.md) (kolom dan sentinel yang ditulis penghapusan), [ADR-0182](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.id.md) (lima kolom nilai pada tabel pengenal).
- **Tidak mengamandemen** ADR-0184: kelas akun tetap MENGUSULKAN dan checker manusia memutuskan. ADR ini mencatat satu kelas yang oleh pemilik dipilih berjalan tanpa checker, dan mengapa perbedaannya aman.
- **Terkait:** Issue [#1843](https://github.com/ahliweb/awcms/issues/1843), epik [#1397](https://github.com/ahliweb/awcms/issues/1397).
- **Diamandemen:** 2026-12-27 oleh [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md), lihat amandemen di akhir.

## Konteks

Profil yang di-soft-delete (`awcms_profiles.deleted_at`: pelanggan, pemasok atau pihak lain) dan pengenal yang di-soft-delete sendiri (`awcms_profile_identifiers.deleted_at`) bukan akun. Ledger permintaan ADR-0094 berkunci tenant user, sehingga sapuan akun ADR-0184 tidak menjangkaunya. Pemilik memutuskan: soft delete (berizin, teraudit, dapat dipulihkan) adalah tindakan manusianya; setelah 90 hari anonimisasi berjalan sendiri, tanpa checker.

Itu perbedaan yang disengaja dari kelas akun, jadi pembangunannya harus membuat perbedaan itu kecil. Tiga fakta:

1. **Rekaman sudah hilang dari setiap pembaca.** Profil yang di-soft-delete tersembunyi dari setiap query yang menyaring `deleted_at IS NULL`; yang tersisa adalah nama dan nilai pengenal, yang ditimpa perubahan ini. Tidak ada orang yang dihapus: tidak ada login, sesi, grant atau keanggotaan yang disentuh.
2. **`softDeleteParty` tidak melakukan cascade.** Pengenal milik pihak yang dihapus tetap hidup (`deleted_at IS NULL`). Pengenal karena itu harus mengikuti profil yang jatuh tempo, atau nilai pengenal akan bertahan lebih lama dari profilnya.
3. **Grant berkata kolom mana, bukan nilai apa.** Penulis otonom harus dibatasi basis data, bukan badan fungsi yang kelak bisa diedit.

## Keputusan

1. **"Jatuh tempo" satu fungsi SQL** (`awcms_retained_profile_eligible`, `sql/940`), dibaca job, dry run dan anonimiser, sehingga ketiganya tidak bisa berselisih. Sebuah **profil** jatuh tempo bila `deleted_at` berumur sedikitnya 90 hari menurut jam BASIS DATA, tidak ada baris `awcms_identities` yang merujuknya, dan namanya belum dihapus. Sebuah **pengenal** jatuh tempo bila ia sendiri di-soft-delete sedikitnya 90 hari lalu, atau profilnya jatuh tempo menurut aturan di atas, dan kelima kolom nilainya belum dihapus. Pengenal yang di-soft-delete sendiri dianonimkan bahkan pada profil milik akun (kebijakan pemilik untuk pengenal); profil yang dirujuk akun tidak pernah disentuh job ini, karena penghapusan akun yang disetujui menurut ADR-0184 mencakupnya.
2. **Baris dicocokkan lewat id baris itu sendiri, tidak pernah lewat stempel aktor.** `created_by`, `updated_by`, `deleted_by` dan `restored_by` menyatakan siapa yang menyentuh baris, bukan milik siapa; menghapus staf yang menghapus seorang pemasok tidak boleh menyentuh pemasok itu (pelajaran HIGH-1 #1842, sebab eksekutor hanya menulis kolom `kind: "subject"`). Anonimiser memilih berdasarkan `awcms_profiles.id` dan `awcms_profile_identifiers.id`.
3. **Yang ditulis persis yang ditulis eksekutor ADR-0094.** Profil: `display_name` dan `legal_name` menjadi `[erased]`. Pengenal: `normalized_value`, `masked_value` dan `value_encrypted` menjadi `[erased]`; `value_hash` dan `value_hash_keyed` menjadi `[erased]:<uuid>` (masing-masing di bawah indeks unik parsial, ADR-0108). Kelima kolom ADR-0182 ditimpa bersama, dalam satu pernyataan, sehingga tidak ada keadaan dengan plaintext hilang dan ciphertext tertinggal. `risk_level` dan `verification_status` tetap (enum ber-CHECK yang tidak mengidentifikasi siapa pun setelah nama hilang). `awcms_profile_entity_links` tidak disentuh: barisnya asosiasi tanpa nama atau nilai.
4. **Legal hold menghentikan semuanya.** Hold aktif tanpa descriptor key, atau pada descriptor `profile_identity.*`, mengosongkan daftar jatuh tempo untuk tenant (fail closed, per descriptor bukan per orang, seperti ADR-0184 Keputusan 3).
5. **Hak akses: lantainya di basis data.** Kedua fungsi SECURITY DEFINER, dimiliki role NOLOGIN tanpa anggota `awcms_profile_anonymizer`. UPDATE-nya dibatasi kolom pada kolom yang ditimpa plus `updated_at`, dan tidak mencakup `deleted_at`, jam tempat lantai bertumpu (lantai retensi tidak boleh bergantung pada kolom yang dapat ditulis role yang dibatasinya). Policy RESTRICTIVE membatasinya: SELECT/UPDATE hanya pada baris yang di-soft-delete 90 hari atau lebih (pengenal juga lewat profilnya), dan UPDATE WITH CHECK hanya nilai sentinel dan `updated_at = now()`. `awcms_worker` mendapat EXECUTE pada kedua fungsi dan TANPA hak tabel; `awcms_app` tidak mendapat keduanya. Kedua fungsi menolak tenant selain milik transaksi, masing-masing dengan penjaganya sendiri (scan target kosong membuat penjaga fungsi lain tak pernah dievaluasi dan tenant id yang salah terbaca sebagai "tidak ada yang dikerjakan").
6. **Berbatas, tanpa kelaparan.** Tiap putaran membaca paling banyak `p_limit` (di-clamp 1000) baris tiap jenis, terlama dulu, dan menyaring di SQL hanya baris yang akan diproses (baris yang sudah dihapus tidak lagi jatuh tempo), sehingga backlog di atas batas terkuras lewat putaran. Job mengulang putaran per tenant sampai batas dan melapor `partial` bila menyentuhnya; kegagalan satu tenant tidak menghentikan yang lain.
7. **Audit.** Satu baris audit per tenant per putaran dengan HITUNGAN profil dan pengenal yang ditimpa, tidak pernah nama, alamat atau pengenal.
8. **`security:readiness`** mem-pin kedua fungsi persis (badan, pemilik, eksekutor, `search_path`), keempat policy RESTRICTIVE pada ekspresi kanonik persis, dan hak role pemilik pada daftar kolom yang ditinjau, dan memprobe seluruh perilaku dalam transaksi ber-rollback: 89 versus 91 hari, profil milik akun, legal hold dan lantai SEBAGAI role pemilik, masing-masing dengan kontrol positif.

## Alternatif yang dipertimbangkan

- **Mengusulkan dan checker memutuskan, seperti kelas akun.** Ditolak pemilik untuk kelas ini: ledger tidak punya permintaan untuk sebuah pihak, dan soft delete sudah merupakan keputusan manusia. Semua yang dipakai ulang dari ADR-0184 tetap dapat dipakai bila pemilik membalikkannya.
- **Trigger baris atau purge langsung oleh `awcms_worker`.** Grant UPDATE langsung pada tabel profil ke worker membiarkan worker yang dibobol menulis ulang setiap nama, apa pun policy-nya; fungsi definer plus role pemilik berlantai menjaga jangkauan worker pada "memanggil dua fungsi".
- **Mencocokkan lewat descriptor subject-data ADR-0094.** Descriptor itu berkunci orang (tenant user, identity, atau profil sebuah akun); kelas ini tidak punya orang untuk di-resolve.

## Konsekuensi

- Pihak atau pengenal yang di-soft-delete dan tidak pernah dipulihkan kehilangan nama dan nilainya 90 hari kemudian, tanpa langkah manusia. Pemulihan dalam 90 hari mengosongkan `deleted_at`, dan baris tidak lagi jatuh tempo.
- Baris yang di-soft-delete sebelum rilis dianonimkan pada putaran pertama setelahnya bila sudah lewat 90 hari (`deleted_at`-nya fakta yang sudah ada dan diisi manusia, tidak seperti jam akun ADR-0184 yang harus mulai pada migrasi). Dry run (`--dry-run`) menunjukkan hitungannya lebih dulu.
- Perilaku ini dicakup `tests/integration/retained-profile-anonymization.integration.test.ts` dan probe readiness, dan lantai diuji SEBAGAI role pemilik.

## Penguatan hasil tinjauan (tinjauan independen PR #1867, 2026-12-08)

1. **Profil yang masih dirujuk record hidup TIDAK jatuh tempo (batas fail-closed dari orchestrator).** Keputusan pemilik adalah otonomi untuk profil yang di-soft-delete dan tidak dimiliki akun. Keputusan itu tidak berkata bahwa nama pemasok, hubungan kerja atau pesan WhatsApp boleh ditulis ulang di bawahnya. Maka profil dikecualikan selama salah satu berikut memegang rujukan hidup, dan pengenal profil itu tidak mengikutinya: `awcms_identities` (baris apa pun), `awcms_procurement_suppliers` dan `awcms_hr_employments` (baris yang tidak di-soft-delete), `awcms_whatsapp_messages` dan `awcms_profile_entity_links` (baris apa pun). Daftarnya `src/modules/data-lifecycle/domain/retained-profile-referrers.ts`; tes integrasi dan satu cek `security:readiness` menurunkan setiap foreign key ke `awcms_profiles` dari katalog dan gagal bila ada yang tidak terdaftar maupun dialasankan (self-reference `merged_into_profile_id` dialasankan: tak ada yang menulisnya dan role pemilik tidak dapat melihat profil hidup). Retensi statutori payroll dan pajak TIDAK dicakup job ini; tabelnya punya aturan sendiri, dan pengecualian ini hanya menahan job agar tidak menulis ulang nama yang masih ditampilkan record itu. Pengenal yang di-soft-delete sendiri tetap jatuh tempo bahkan pada profil yang dirujuk (kebijakan pemilik untuk pengenal).
2. **Lantai membawa pengecualian itu.** Kedua policy RESTRICTIVE UPDATE kini juga mensyaratkan tanpa rujukan hidup dan tanpa legal hold aktif (predikat `sql/881`), sehingga badan fungsi yang diedit tetap tidak dapat menulis profil yang dirujuk atau menulis saat hold. `security:readiness` mem-pin ekspresi barunya persis dan memprobe keduanya (positif dan negatif); SELECT role pemilik hanya diperlebar dengan kolom minimal tabel perujuk.
3. **Restore profil yang sudah dianonimkan ditolak.** `POST /api/v1/profiles/{id}/restore` menjawab `409 PROFILE_ANONYMIZED` untuk profil yang di-soft-delete dan namanya sentinel penghapusan (restore akan menghidupkan profil bernama `[erased]`; nama tak dapat dipulihkan). Restore dalam 90 hari tidak berubah.
4. **Hal kecil.** Anonimiser memanggil daftar jatuh tempo sekali per putaran; indeks `(tenant_id, deleted_at)` melayani sapuan pengenal; role pemilik masuk `DEFINER_OWNER_ROLES`; cek readiness menolak policy mana pun yang menyebut role pemilik selain empat policy RESTRICTIVE yang ditinjau (policy PERMISSIVE akan memperlebarnya). Baris audit hanya memuat hitungan dengan sengaja (nama dan pengenal adalah data pribadi). Tenant yang tidak `active` (misalnya ditangguhkan) dilewati job, seperti setiap job batch tenant di repo ini.

## Keputusan pemilik 2026-12-08 (dialog pilihan): "tunggu dry-run operator"

Pertanyaan backlog hari rilis diputuskan: job dikirim TERDAFTAR TETAPI TIDAK AKTIF. Jadwalnya `{ mode: "cron", backlog: "review-before-first-run", backlogNote }` (mekanisme `ModuleJobSchedule` yang sudah ada), sehingga `jobs:crontab:generate` merender barisnya DIKOMENTARI beserta alasannya di `ops/awcms-jobs.crontab`, dan `jobs:crontab:check` menghitungnya sebagai "awaiting a first-run review". Memasang crontab tidak dapat memicu penimpaan massal pertama.

**Prosedur aktivasi (operator, per deployment):**

1. Jalankan `bun run data-lifecycle:retained-profile-anonymization:run --dry-run` dan baca hitungan per tenant (tenant yang menyentuh batas hitung melapor batas bawah). Pulihkan lebih dulu baris yang harus dipertahankan (pemulihan dalam jendela mengosongkan `deleted_at`).
2. Pasang legal hold pada kelas `profile_identity` untuk tenant yang barisnya harus dipertahankan karena alasan yang tidak ditangkap soft delete.
3. Hapus tanda komentar baris itu pada crontab terpasang (jangan mengaktifkan untuk semua orang dengan mengedit baris berkomentar di repo; untuk aktif secara default, ubah descriptor menjadi `backlog: "bounded"` lewat perubahan yang ditinjau).
4. Setelah run pertama, cocokkan baris audit `retained_profile.anonymized` dengan hitungan dry run.

## Keputusan terbuka

Tidak ada. (Rekomendasi dicatat dan diimplementasikan: aturan 90 hari berlaku untuk pengenal yang di-soft-delete sendiri bahkan bila profilnya milik akun, sebagaimana teks kebijakan.)

## Amandemen 2026-12-27 — orang yang dapat dihubungi diberi tahu (ADR-0201)

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27 (ADR-0201).
- Ini pembacaan proyek sendiri atas hukum, bukan nasihat hukum: [`legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md).

- Mulai 16 Januari 2027, PP 33/2026 Pasal 87(3) dan (5) meminta pemberitahuan sebelum **dan** sesudah penghapusan pada akhir masa retensi. Sapuan di ADR ini tidak mengirim satu pun.
- Profil di sini tidak dimiliki akun. Bila ada alamat yang dapat dipakai, orangnya mendapat pemberitahuan sebelum dan sesudah; bila tidak ada, pemberitahuan privasi permanen menyebut 90 hari itu. Separuh kedua adalah inferensi. **Sudah dibangun** (#2405), lihat amandemen berikutnya. Angka 90 hari tidak berubah.

## Amandemen 2026-12-27 — cara pemberitahuan dibangun (#2405)

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27: orang yang tidak dapat diberi tahu dihapus tepat waktu ("Hapus tepat waktu"), dan semua penghapusan otomatis lain hanya disebut di kebijakan privasi ("Cukup kebijakan privasi"). Selebihnya adalah rancangan pembangunannya.

1. **Penghapusan menunggu pemberitahuan, di basis data.** `sql/1191` membuat ulang `awcms_retained_profile_eligible` dan menambah dua policy UPDATE RESTRICTIVE (jumlahnya menjadi enam). Profil dihapus hanya bila pemberitahuan sebelum sudah masuk antrean paling sedikit 72 jam lalu, atau bila transaksi itu sendiri menemukan bahwa orangnya tidak dapat diberi tahu; dalam kedua hal, pemberitahuan sesudah dicatat dalam transaksi yang sama. Pengenal milik profil dihapus bersama atau sesudah profilnya, karena pemberitahuan sesudah membutuhkan alamatnya.
2. **Yang berubah pada Keputusan 5 dan 6.** Run pertama setelah rilis tidak lagi menghapus orang yang punya alamat email: run itu memberi tahu orangnya, dan run 72 jam kemudian yang menghapus. Worker tetap tidak punya hak atas tabel profil.
3. **Satu catatan per penghapusan.** `awcms_data_lifecycle_erasure_notices` (`sql/1190`) memuat id profil, hasil sebelum dan sesudah, dan waktu menurut jam basis data; tanpa nama dan tanpa alamat. Profil yang dipulihkan lalu dihapus lagi mendapat catatan baru dan pemberitahuan baru.
4. **Satu fungsi memasukkan email ke antrean.** `awcms_record_profile_erasure_notice` (SECURITY DEFINER, pemilik `awcms_erasure_notifier`, NOLOGIN) membaca sendiri alamat, bahasa, dan kontaknya, menulis catatan, dan memasukkan email ke antrean. Sebuah trigger pada `awcms_email_messages` menyediakan kedua kategori email itu hanya untuk pemilik tersebut. Jadi `data_lifecycle` menulis satu baris ke tabel milik `email`, lewat satu fungsi ini dan bukan di kode; teksnya milik `email` dan tenant tidak dapat mengubahnya.
5. **Biayanya.** Selama job pemberitahuan tidak berjalan, sapuan sendiri yang memberi tahu orangnya lalu menunggu, sehingga penghapusan terjadi lebih lambat dari 90 hari. `security:readiness` memberi peringatan bila sebuah profil melewati 91 hari.
6. **Tanpa saklar mati.** `EMAIL_ENABLED` sudah cukup. Job memberi peringatan bila tidak seorang pun dalam sebuah run diberi tahu karena email dimatikan.
7. **Yang diterima basis data dari job.** Basis data menjaga 72 jam hanya setelah sebuah email masuk antrean. `suppressed` dan `email_off` adalah keterangan dari job; yang dilihatnya sendiri: alamat yang tidak ada, organisasi yang tidak aktif, dan profil yang merupakan organisasi (`not_a_person`: tanpa email).
8. **Alamatnya keluar dari antrean email.** `awcms_clear_erasure_notice_mail` (pemilik yang sama) menimpa alamat dan variabel kedua email dengan `[erased]`, setelah profil dihapus dan emailnya mencapai status akhir; legal hold pada tabel email menang. Sebelumnya, fungsi itu membatalkan email pertama yang masih menunggu, dalam transaksi yang menghapus, dan email mana pun dari keduanya yang masih menunggu 7 hari setelah penghapusan, juga di bawah hold, karena baris dan teksnya tetap ada. Email yang dipegang dispatcher dengan lease yang masih berlaku ditinggalkan. Kedua job memanggilnya. Role itu hanya boleh mengubah status menjadi `cancelled`, dan hanya untuk email orang yang sudah dihapus. Hash berkuncinya tetap bersama barisnya sampai pembersihan antrean 90 hari, dan catatan pemberitahuan tetap sebagai bukti. Email tidak menyebut nama orangnya.
9. **Pemberitahuan tidak dapat dibatalkan.** Penjaga email juga menolak pemindahan pesan keluar dari kedua kategori itu, dan endpoint pembatalan menjawab `409 ERASURE_NOTICE_NOT_CANCELLABLE`: bila tidak, 72 jam berjalan untuk orang yang tidak diberi tahu.

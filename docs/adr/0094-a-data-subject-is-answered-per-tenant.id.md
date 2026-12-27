🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0094-a-data-subject-is-answered-per-tenant.md)

<!-- i18n-source-hash: sha256:89d7be708ad9ec47b36ef8df10271a5fe1b1d508e8cbea561ec783fad11c38dd -->

# ADR-0094 — Seorang subjek data dijawab PER TENANT, dan tiap tabel menjawab sendiri

- **Status:** Diterima (2026-08-13).
- **Konteks:** Issue #542, dari
  [`privacy-analysis.md`](../awcms/privacy-analysis.md) §4 yang menempatkan
  ekspor per-subjek dan penghapusan per-subjek di kolom **celah**, bukan
  pengurangan cakupan.
- **Membangun di atas:**
  [ADR-0037](0037-data-lifecycle-module-admission.md) (deskriptor retensi
  per-tabel, dideklarasikan pemiliknya, dibaca satu mesin),
  [ADR-0076](0076-infrastructure-tables-may-hold-lifecycle-descriptors.md)
  (tabel milik `src/lib/` mendapat registry KEDUA),
  [ADR-0087](0087-mfa-moves-to-the-principal.md) (principal itu GLOBAL, dan
  menjangkau keluar tenant adalah tindakan platform), dan
  [ADR-0003](0003-postgresql-rls-multi-tenant.md) (FORCE RLS).

## Kenapa ADR, dan kenapa bukan satu endpoint

Seorang subjek data menyebar ke identitas, profil, sesi, audit, decision log,
komentar, draft form, media, dan analytics — sembilan modul dengan pemilik tabel
berbeda dan aturan retensi berbeda. Menuliskan daftar tabel dengan tangan di satu
modul akan menyimpang **diam-diam** pada modul berikutnya yang mendarat: kelas
cacat yang persis melahirkan gerbang `data-lifecycle:table-coverage:check`
(#437).

Jadi bentuknya sama dengan yang sudah terbukti: **tiap tabel menjawab
pertanyaannya sendiri, dan sebuah gerbang membuat "tidak menjawab" mustahil.**
Pertanyaan barunya satu kalimat — _bagaimana tabel ini menjawab tentang seorang
subjek_ — dan satu-satunya jawaban yang tidak diterima adalah diam.

## Keputusan 1 — Subjeknya adalah TENANT USER, dan permintaannya dijawab PER TENANT

Bukan `awcms_principals` yang global.

Ini pertanyaan pertama Definition of Ready, dan repo ini sudah membayarnya dua
kali: **ADR-0087 dan ADR-0088 sama-sama merencanakan pembacaan lintas-tenant yang
FORCE RLS larang**, dan keduanya baru ketahuan saat implementasi. Ekspor untuk
satu principal di seluruh tenant adalah rencana yang sama untuk ketiga kalinya.

Dan RLS di sini bukan sekadar hambatan teknis yang harus disiasati — ia
**memodelkan hal yang benar**. Tiap tenant adalah pengendali data yang terpisah.
Satu pengendali tidak boleh menyerahkan data yang dipegang pengendali lain, dan
seorang manusia yang menjadi anggota tiga tenant memang punya tiga hubungan yang
berbeda. Menjawab per tenant bukan kompromi; ia jawaban yang benar, yang
kebetulan juga satu-satunya yang bisa ditulis.

Konsekuensinya dinyatakan terus terang: **tidak ada satu tombol yang menjawab
"lupakan saya di mana-mana"**, dan tidak boleh ada yang berpura-pura ada.

## Keputusan 2 — Penghapusan MENGANONIMKAN secara default, dan tabel yang menyatakan lain wajib beralasan

Baris audit yang merujuk seorang aktor adalah foreign key, dan menghapusnya
menghapus bukti bahwa sesuatu pernah terjadi — termasuk bukti bahwa
penghapusannya sendiri terjadi.

Kosakatanya sudah ada di `LifecycleDeletionMode` dan dipakai ulang, bukan
ditemukan lagi: `hard_delete`, `anonymize`, `status_transition_then_purge`,
ditambah satu yang khas pertanyaan ini — `retain_under_obligation`, untuk baris
yang memang tidak boleh dihapus (kewajiban statutori, legal hold aktif).
"Hapus segalanya" bukan yang dikatakan hukum, dan deskriptor yang berpura-pura
begitu akan berbohong pada operator yang memercayainya.

Defaultnya `anonymize` karena arah kesalahannya asimetris: menganonimkan baris
yang sebenarnya boleh dihapus meninggalkan baris tanpa orang di dalamnya,
sementara menghapus baris yang seharusnya dianonimkan menghancurkan jejak audit
yang tak bisa dipulihkan.

## Keputusan 3 — Ekspor dan penghapusan adalah DUA otoritas, dan penghapusan maker/checker

Ekspor adalah pengungkapan: siapa pun yang bisa mengekspor subjek mana pun bisa
mengeksfiltrasi seluruh basis pengguna satu permintaan pada satu waktu. Ia
digerbangi izinnya sendiri, dan setiap ekspor **diaudit sebagai pengungkapan**,
bukan sebagai pembacaan.

Penghapusan tak bisa dibalik. Ia high-risk, menuntut alasan, diaudit `critical`,
dan menjadi pasangan **maker/checker** lewat registry SoD yang sudah ada — mesin
yang persis baru mendapat inbox-nya di #545, sehingga checker-nya punya tempat
melihat apa yang menunggu alih-alih diberi tahu lewat jalur di luar sistem.

## Yang mendarat di PR ini, dan yang TIDAK

Issue #542 menulis sendiri bahwa ini bukan satu PR. Yang mendarat adalah
FONDASINYA — bentuk yang membuat sisanya mekanis, dan gerbang yang membuat modul
berikutnya tidak bisa lupa:

| Mendarat                                                            | Belum                |
| ------------------------------------------------------------------- | -------------------- |
| `SubjectDataDescriptor` di kontrak modul                            | endpoint ekspor      |
| `subject-data:coverage:check` — tiap tabel `awcms_*` wajib MENJAWAB | endpoint penghapusan |
| ledger hanya-menyusut untuk tabel yang mendahului aturannya         | layar admin          |
| deskriptor gelombang pertama                                        | izin + migrasi seed  |
| perencana murni yang merakit daftar tabel seorang subjek            | eksekutor            |

Alasan urutannya bukan kenyamanan. Endpoint yang mendarat lebih dulu akan
mengekspor **tabel yang kebetulan diingat penulisnya**, dan diam untuk sisanya —
laporan lengkap yang tidak lengkap adalah kegagalan yang lebih buruk daripada
tidak punya laporan, karena ia ditandatangani. Gerbangnya mendarat lebih dulu
supaya kelengkapan menjadi sifat yang dipaksa, bukan sifat yang diklaim.

## Amandemen — ekspor mengembalikan baris utuh hanya bila baris itu MILIK orang tersebut (Issue #1845, 2026-12-08)

Keputusan 1 berkata ekspor membaca "setiap tabel yang menyebut orang itu". Ia
melakukannya lewat SEMUA kolom subjek, termasuk stempel aktor (`created_by`,
`invited_by_tenant_user_id`, `reviewed_by_tenant_user_id`), sehingga ekspor
seorang staf memuat nama dan alamat rekan yang ia undang, pendaftar yang ia
tinjau, dan profil pemasok yang ia buat: data pihak ketiga yang diungkap kepada
orang yang tidak berhak.

Sejak kontrak modul 4.23.0 `kind` kolom (4.22.0, diperkenalkan untuk
penghapusan) juga mengatur ekspor. Baris yang cocok lewat kolom `subject`
diekspor utuh, persis seperti sebelumnya. Baris yang cocok HANYA lewat kolom
`actor` dikembalikan sebagai metadata di `actorStampedRows`: id, stempel yang
cocok, timestamp, dan `actorRowColumns` allow-list deskriptor. Allow-list,
bukan `redactedColumns` yang lebih panjang, karena `redactedColumns` berlaku
untuk seluruh tabel dan akan menyembunyikan alamat si undangan dari si undangan
sendiri, dan karena kebocorannya berupa block-list yang hanya menyebut satu
kolom. Kolom yang belum diklasifikasikan dibaca sebagai `actor` (fail-closed),
dan `subject-data:registry:check` menolak deskriptor yang dapat diekspor dengan
kolom tak terklasifikasi. Dicatat sebagai keputusan, bukan bawaan: tabel yang
mencatat perbuatan orang itu SENDIRI (audit, keputusan, jendela baca) memberi
kolom aktornya `subject`, karena catatan atas apa yang ia lakukan berhak ia
lihat; tabel tempat ia hanya mengurus baris orang lain memberinya `actor`.

## Amandemen: apa yang ditinggalkan penghapusan DILAPORKAN, dan dua residu dicatat (Issue #1845, keputusan pemilik 2026-12-09)

**F-4: kredensial mesin yang DIBUAT orang tersebut.** Penghapusan mencabut
kredensial yang diterbitkan KEPADA orang itu (akun layanannya sendiri, ADR-0092,
`status_transition_then_purge`), tetapi tidak yang ia terbitkan untuk akun
layanan orang lain: kredensial itu milik akun tersebut dan mungkin menjalankan
job produksi, sehingga mencabutnya saat penghapusan akan menghentikan pekerjaan
yang tak diminta siapa pun. Pemilik memilih membiarkannya dan MENAMPILKANNYA,
sehingga administrator mencabutnya secara manual
(`POST /api/v1/access/machine-credentials/{id}/revoke`) atau sengaja
mempertahankannya:

- **Di ekspor akses subjek**, kredensial semacam itu adalah metadata stempel
  aktor (`actorStampedRows`): id-nya, NAMA-nya dan instan-instannya (dibuat,
  kedaluwarsa, dicabut, terakhir dipakai). Tidak pernah hash, kunci izin,
  rentang IP, maupun id akun layanannya. Nama adalah teks bebas, yang ditolak
  gerbang baris-aktor (`ACTOR_ROW_COLUMN_PERSONAL`) menurut pola; ia diterima
  oleh SATU pengecualian persis, `identity_access.machine_credentials.name`
  (`ACTOR_ROW_COLUMN_EXCEPTIONS`, di-pin sebagai daftar), karena ia label yang
  diketik administrator untuk kredensial mesin, aset tenant dan bukan nama orang.
- **Di laporan penghapusan** (respons persetujuan `POST
/subject-requests/{id}/decide`), `credentialsCreatedBySubject` mendaftar
  kredensial yang dibuat orang itu yang masih hidup (belum dicabut, belum
  kedaluwarsa), terlama dahulu, dibatasi 100 dengan
  `credentialsCreatedBySubjectTruncated` yang menyatakannya. Baris audit memuat
  id-nya (`stillLiveCreatedIds`), tidak pernah nama. Nama dan instan hanya
  dikirim ke pemanggil yang JUGA memegang izin baca
  `identity_access.machine_credentials` (diputuskan di transaksi yang sama);
  tanpa itu, item hanya `{id}` plus `credentialsCreatedBySubjectCount`. Catatan
  idempotency yang disimpan tidak pernah memuat nama (replay membawa id saja).
  Penolakan melaporkan daftar kosong.
- Menjalankan ini untuk pertama kali menemukan bahwa penghapusan orang yang
  memegang kredensial mesin HIDUP gagal dengan SQLSTATE 23514: UPDATE
  `status_transition_then_purge` menulis `revoked_at` tanpa
  `revoked_by_tenant_user_id`, yang ditolak CHECK tabelnya sendiri, sehingga
  seluruh persetujuan di-rollback. Eksekutor kini menulis penyetuju sebagai
  pencabut (WAJIB, tanpa fallback ke akun yang dihapus), dan gerbang registry
  menolak mode itu pada tabel tanpa kolom tersebut.

**F-5: surat.** Setiap pesan yang ditujukan kepada seseorang, termasuk email uji
yang ia antrekan ke alamatnya SENDIRI, adalah baris `awcms_email_messages`
(`to_address` adalah alamat apa adanya, yang dibutuhkan provider). Ia hilang
bersama retensi antrean email sendiri (baris terminal, 90 hari setelah selesai,
`email:queue:purge`), dan hanya dengannya. Khususnya ia TIDAK hilang bersama
retensi daftar penerima uji Issue #1829 (180 hari, `sql/735`): tabel itu memuat
alamat PIHAK KETIGA yang diizinkan administrator menerima uji, sebagai hash
berkunci dan bentuk tersamar, dan alamat login seseorang tidak pernah ada di
dalamnya. **Surat yang dikirim seseorang ke dirinya atau DITERIMANYA adalah
residu yang dicatat:** pesan dikunci hash alamat, bukan akun, sehingga
penghapusan tidak menjangkaunya sampai retensi antrean menghapusnya, dan ekspor
tidak mengembalikannya. Penghapusan menganonimkan alamat login akun itu sendiri,
bukan antreannya.

## Amandemen — pengulangan ekspor membaca ulang (Issue #2417, 2026-12-27)

Dulu ekspor disimpan utuh di `awcms_idempotency_keys` selama masa simpan
penyimpanan itu (bawaan 30 hari, 7 sampai 90), dengan tabel penggajian sebagai
satu-satunya pengecualian (Issue #1018). Penghapusan tidak menjangkau penyimpanan
itu, jadi sebuah salinan bertahan sesudah data orangnya dihapus.

Catatan yang disimpan kini tanda terima tanpa isi untuk semua tabel: id baris,
metadata tabel, dan id catatan pengungkapan. Pengulangan dengan kunci yang sama
membaca barisnya lagi. Karena itu jawabannya memakai nilai **saat ini**: nilai
yang sudah dihapus atau diubah tidak diulang, dan baris yang sudah dihapus tidak
ada. Tabel yang barisnya tidak punya `id` tidak dibaca ulang: pengulangan
menyebutnya di `withheld`, dan permintaan baru membacanya.

Pengulangan juga dicatat sebagai pengungkapan: aksi yang sama dan id permintaan
yang sama, bertanda `replay: true`, dengan jumlah baris dan tabel yang ditahan.
Catatan permintaannya tetap satu. Dari dua permintaan pertama yang bersamaan
dengan satu kunci, satu dijawab; yang lain mendapat 409, dan percobaan ulangnya
adalah pengulangan.

`sql/1170` menghapus jawaban ekspor yang disimpan sebelum perubahan ini
(keputusan pemilik 27 Desember 2026) dan menambah CHECK yang menolak baris di
catatan tersimpan untuk scope ini. Permintaan lama yang diulang sesudahnya adalah
ekspor baru. Instance yang masih menjalankan rilis sebelumnya ditolak ekspornya
sampai diganti.

Ditolak: menghapus salinan di dalam transaksi penghapusan. Penghapusan harus
menemukan setiap catatan yang menyebut orangnya, dan route yang melupakannya akan
meninggalkan salinan lagi.

## Ditolak

- **Satu endpoint yang tahu segalanya.** Daftar tabel tulis-tangan yang
  menyimpang diam-diam pada modul berikutnya — cacat yang sama yang melahirkan
  `#437`.
- **Subjek = `awcms_principals`, dijawab lintas tenant.** FORCE RLS melarangnya,
  DUA ADR sudah tergelincir di situ, dan ia juga salah secara substansi: satu
  pengendali menyerahkan data pengendali lain.
- **`hard_delete` sebagai default.** Menghapus baris audit menghapus bukti bahwa
  penghapusan itu terjadi.
- **Satu izin untuk ekspor dan penghapusan.** Pengungkapan dan penghancuran
  adalah dua hal yang berbeda, dan yang satu tidak menyiratkan yang lain.
- **Menunggu sampai semuanya siap.** Gerbang tanpa endpoint tetap menutup celah
  yang paling mahal — modul berikutnya yang mendarat dengan tabel ber-data
  pribadi dan tak seorang pun tahu.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0189-leads-past-their-retention-window-are-anonymised-autonomously-by-a-definer-function-floored-in-the-database-and-a-converted-lead-only-loses-its-free-text.md)

<!-- i18n-source-hash: sha256:7d55f782f5666cb8a5582b81767e4396137d0d3132376f491191b93b759234ba -->

# ADR-0189 — Lead yang melewati jendela retensinya dianonimkan SECARA OTONOM oleh fungsi definer yang dilantai di basis data, dan lead terkonversi hanya kehilangan teks bebasnya

- **Status:** Diterima (2026-12-08)
- **Tanggal:** 2026-12-08
- **Pengambil keputusan:** pemilik. Jendela retensi (pertanyaan terbuka O4 ADR-0153) diputuskan 2026-12-06 (dialog pilihan, "terima semua rekomendasi kebijakan crm_leads") dan dipertegas 2026-12-08 05:25 WIB: lead tak terkonversi tanpa perubahan tahap selama **12 bulan** dan lead `lost` atau `disqualified` **6 bulan** setelah ditutup dianonimkan oleh sapuan (catatan, referensi bukti, dan nilai ekstensi ikut terhapus); lead terkonversi menyimpan fakta corong tetapi **kehilangan teks bebasnya 90 hari setelah konversi**; tenant boleh memperpendek jendela dan TIDAK boleh memperpanjang batas platform. Tercatat di Isu #1682 dan #1830.
- **Dibangun di atas:** [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md) (bagian 7 dan O4), [ADR-0188](0188-profiles-and-identifiers-no-account-owns-are-anonymised-autonomously-90-days-after-a-soft-delete-by-a-definer-function-floored-in-the-database.id.md) (pola yang dipakai ulang: fungsi definer milik role NOLOGIN, kebijakan RESTRICTIVE pada umur dan pada nilai yang boleh ditulis, registry perujuk, legal hold yang menjeda kelas, baris crontab yang menunggu tinjauan run pertama), [ADR-0184](0184-the-ninety-day-account-anonymization-sweep-proposes-and-a-human-checker-decides.md), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) dan penghapusan oleh subjek data sendiri (`anonymizeLead`), yang efeknya direproduksi persis oleh sapuan ini.
- **Diamandemen:** 2026-12-26 (Isu #2338): nama dan titik kontak lead terkonversi boleh hilang setelah masa simpan yang ditetapkan tenant. Lihat amandemen di akhir; ia menggantikan kalimat terakhir Konteks 4, bagian terkonversi pada Keputusan 4 dan 5, dan keputusan terbuka 1.
- **Diamandemen:** 2026-12-27 oleh [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md), lihat amandemen di akhir.
- **Terkait:** Isu [#1682](https://github.com/ahliweb/awcms/issues/1682), [#1830](https://github.com/ahliweb/awcms/issues/1830), [#1843](https://github.com/ahliweb/awcms/issues/1843).

## Konteks

`crm_leads` menyimpan calon pelanggan sebelum kontrak apa pun: nama, titik kontak (sebagai ciphertext, hash berkunci, dan masker), catatan staf, alasan dan catatan teks bebas, nilai bertipe, dan referensi bukti. ADR-0153 meminta jendela retensi dan membiarkannya terbuka (O4); tabel-tabelnya menjawab pertanyaan data-lifecycle dengan `BOUNDED_BY_DESIGN` dan "tindak lanjutnya adalah sapuan", karena purge `generic` berbasis umur akan menghapus lead TERKONVERSI, yang catatan konversinya adalah bukti, dan tidak dapat menghormati anak yang append-only (`transitions`, `conversions`, `milestones`, `source_touches` tak dapat diubah kecuali satu perubahan yang dilakukan penghapusan).

Empat fakta membentuk pembangunannya:

1. **Penghapusan oleh subjek data sudah ada** (`anonymizeLead`, `POST /leads/{id}/anonymize`): ia menghapus nama, setiap titik kontak, referensi kontak setiap tautan (dan mencabutnya), setiap alasan dan catatan, teks setiap catatan staf, setiap nilai ekstensi dan setiap referensi bukti milestone, serta menyimpan baris lead, tahap, source touch, fakta transisi dan konversi, dan milestone, sehingga corong yang dilaporkan tidak berubah. Sapuan harus menghasilkan keadaan akhir yang SAMA, bukan yang kedua dan berbeda.
2. **Tidak ada checker.** Pemilik memilih sapuan otonom (seperti #1843), sehingga yang membatasinya harus basis data, bukan badan fungsi yang kelak bisa disunting.
3. **Jam harus berupa kolom yang tidak dapat ditulis role yang dibatasi** (pelajaran lantai retensi): lantai yang bertumpu pada kolom yang dapat diisi role itu bukan lantai.
4. **Kelas terkonversi bukan tindakan yang sama.** Lead terkonversi adalah asal hubungan pelanggan. Hanya teks bebasnya yang dihapus, 90 hari setelah konversi; lead itu sendiri tidak pernah dianonimkan atau dihapus.

## Keputusan

1. **Jamnya adalah `stage_entered_at` milik lead sendiri.** Ditulis kode siklus hidup saat lead berganti tahap (pembuatan, pemindahan, konversi, pembalikan yang memindahkan kembali, migrasi tahap) dan berstandar waktu pembuatan; role sapuan TIDAK punya grant UPDATE padanya. Sentuhan yang tidak mengganti tahap (catatan, penugasan, suntingan) tidak mengatur ulang jam, sesuai kata pemilik ("tanpa perubahan tahap"). `lost` / `disqualified`: perpindahan tahap ke kategori itu ADALAH penutupan. `converted`: kategori lead `converted` jika dan hanya jika ia punya konversi hidup (trigger konsistensi `sql/344`), dan perpindahan ke tahap terkonversi adalah konversinya, sehingga kolom yang sama menjadi jam konversi. `recorded_at` catatan konversi TIDAK dipakai karena kebijakan pada `awcms_crm_lead_conversions` yang membaca `awcms_crm_leads` sementara kebijakan lead membaca konversi akan rekursif. Jam hanya maju oleh perubahan tahap berikutnya, yang menunda (fail-closed) dan tidak pernah mempercepat sapuan. **Dilaporkan:** `stage_entered_at` andal untuk keperluan ini tetapi merupakan kolom biasa role aplikasi; tidak ada trigger yang melarang aplikasi memundurkannya. Itu tidak memengaruhi lantai (role yang dibatasi tidak dapat menulisnya) dan dicatat sebagai keputusan terbuka.
2. **"Jatuh tempo" adalah satu fungsi SQL** (`awcms_crm_lead_retention_due`, `sql/981`), dibaca job, dry-run-nya, dan sapuan sendiri. Tak terkonversi (`new`, `working`, `qualified`): `stage_entered_at` berumur sekurangnya 12 bulan. `lost`, `disqualified`: sekurangnya 6 bulan. Keduanya hanya untuk lead ber-`status = 'open'` (lead yang sudah dianonimkan tidak dihitung lagi), dan untuk lead `merged` yang jendela undo-nya sudah tutup (Keputusan 13). Terkonversi: sekurangnya 90 hari DAN masih ada teks bebas (alasan transisi, catatan konversi, catatan staf hidup, catatan merge), sehingga lead yang sudah dibersihkan tidak pernah membuat yang belum kelaparan, dan catatan yang ditulis sesudahnya terjaring pass berikutnya.
3. **Tenant boleh memperpendek jendela, tidak pernah memperpanjang.** Tiga kolom pada `awcms_crm_leads_settings` (`sql/980`) berstandar batas platform dan di-CHECK ke `1..12` bulan, `1..6` bulan, dan `7..90` hari; fungsi jatuh tempo dan lantai sama-sama membacanya lewat `LEAST(COALESCE(setting, platform), platform)`, sehingga CHECK yang dihapus pun tetap tidak dapat memperpanjang jendela. Batas platform tidak dapat dikonfigurasi. (API dan layar pengaturan belum menampilkan kolom itu, lihat Keputusan terbuka.)
4. **Yang dihapus sapuan (anonimisasi lead tak terkonversi, `lost`, atau `disqualified`)** persis yang dihapus `anonymizeLead`: nama tampilan, setiap titik kontak, referensi kontak tautan (tautan dicabut dengan `lead_anonymized`, tanpa stempel orang), alasan transisi, catatan konversi, catatan merge kedua sisi, teks catatan staf (tombstone tetap), nilai ekstensi, dan referensi bukti milestone; lead menjadi `status = 'anonymized'` dan penunjuk merge-nya dikosongkan. **Lead terkonversi** hanya kehilangan alasan transisi, catatan konversi, catatan merge, dan teks catatan staf (tombstone `retention_sweep`); baris, nama tampilan, titik kontak, nilai bertipe, bukti milestone, dan setiap fakta corongnya tetap. Source touch dan penugasan pemilik dipertahankan dalam kedua kasus (non-personal / stempel staf).
5. **Hak istimewa: lantai ada di basis data.** Fungsinya SECURITY DEFINER, dimiliki role NOLOGIN tanpa anggota `awcms_crm_lead_retainer`. Setiap hak istimewa dibatasi per kolom; UPDATE hanya mencakup kolom yang ditimpa penghapusan, tidak pernah `stage_entered_at`, tahap, `deleted_at`, pengaturan, atau legal hold, tidak pernah DELETE. Delapan belas kebijakan RESTRICTIVE membatasinya: lantai SELECT `awcms_crm_leads` hanya membiarkannya melihat lead yang melewati jendelanya (yang dibatasi); setiap lantai anak adalah "lead saya terlihat oleh role ini" (tak ada kebijakan tabel lead yang membaca tabel anak, jadi tak ada yang rekursif); setiap lantai UPDATE menambahkan legal hold; setiap UPDATE WITH CHECK mengunci NILAI-nya (NULL, stempel `now()`, alasan penghapusan dan kelas lead tempat ia berlaku), dan WITH CHECK lead menolak menulis lead terkonversi sama sekali. `awcms_worker` mendapat EXECUTE pada fungsi sapuan dan tanpa hak TULIS pada tabel lead mana pun; satu-satunya hak bacanya adalah grant kolom pusat read-only ADR-0187 O2 (`WORKER_COLUMN_GRANTS`: id, tenant, status, dan stempel soft delete lead, serta lima kolom bukti tautan kontak), yang diturunkan `security:readiness` dari sumber itu dan ditahan persis. Kedua fungsi menolak tenant selain tenant transaksi, masing-masing dengan penjaganya sendiri.
6. **Penguncian dan validasi ulang.** Sapuan mengunci baris lead kandidat (`FOR UPDATE`, lewat lantai UPDATE) dan hanya memakai baris yang kembali, sehingga lead yang berganti tahap, dianonimkan seseorang, atau terkena hold sejak daftar dibaca tidak dihapus. Trigger konsistensi konversi yang ditangguhkan dijalankan di dalam fungsi, sebagai role pemilik, bukan saat commit sebagai worker (yang tak punya hak tabel).
7. **Legal hold menjeda semuanya.** Hold aktif tanpa kunci deskriptor, atau pada deskriptor `crm_leads.*`, mengosongkan daftar jatuh tempo tenant dan menolak setiap lantai UPDATE (fail closed, per deskriptor dan bukan per orang, seperti ADR-0184).
8. **Terbatas, tanpa kelaparan.** Setiap pass membaca paling banyak `p_limit` (dijepit 1000) lead tiap jenis, terlama dulu, dan menyaring di SQL hanya lead yang akan diproses; backlog di atas batas terkuras lewat beberapa pass. Job mengulang pass per tenant sampai batas dan melapor `partial` bila mencapainya; kegagalan satu tenant tidak menghentikan yang lain. Ia mengunjungi SETIAP tenant aktif, saklar `crm_leads` menyala atau mati: penghapusan yang terutang tidak bergantung pada bendera fitur.
9. **Audit.** Satu baris audit per tenant per pass (`crm_leads.lead.retention_swept`, warning) berisi HITUNGAN saja; tidak pernah id lead, nama, kontak, atau catatan.
10. **Registry perujuk** (`src/modules/crm-leads/domain/lead-retention-referrers.ts`) menyatakan, untuk setiap tabel berkunci asing ke `awcms_crm_leads`, apakah sapuan menghapusnya, menghapus teksnya, atau menyimpannya dan mengapa; `security:readiness` menurunkan kunci asing dari katalog dan gagal pada yang tak terdaftar, sehingga tabel yang ditambahkan kelak tidak dapat tertinggal oleh sapuan yang lalu terbaca "dianonimkan".
11. **`security:readiness`** mem-pin kedua fungsi persis (badan, pemilik, eksekutor), delapan belas kebijakan RESTRICTIVE pada ekspresi kanonik persisnya, role pemilik pada hak kolom yang ditinjau, dan memprobe perilakunya dalam transaksi ber-rollback (jendela, lead terkonversi, legal hold, lantai SEBAGAI role pemilik, ketiadaan hak tabel worker), dengan kontrol positif.
12. **Run pertama menunggu operator.** Job dikirim TERDAFTAR TAPI TIDAK AKTIF (`backlog: "review-before-first-run"`): baris crontab-nya dikomentari beserta alasannya, seperti #1843 (keputusan pemilik 2026-12-08). Setiap lead yang sudah lebih tua dari jendelanya jatuh tempo pada pass pertama dan dianonimkan seketika dan tak terbalikkan, sehingga operator meninjau `--dry-run` per tenant produksi lebih dulu.

13. **Lead yang di-merge disapu seperti lead lain, pada jamnya SENDIRI** (audit PR #1874, MEDIUM-1; keputusan orchestrator, selaras aturan pemilik bahwa tenant maupun proses tidak boleh memperpanjang retensi). Me-merge lead basi ke lead segar tidak boleh menghidupkan data pribadi lead basi, dan sapuan tidak boleh diam-diam meninggalkan duplikat ber-PII. Lead `merged` jatuh tempo bila `stage_entered_at`-nya sendiri melewati jendela kelasnya (tak terkonversi 12 bulan, `lost`/`disqualified` 6 bulan) DAN merge-nya tak dapat dibatalkan lagi. Jendela undo paling lama 720 jam (CHECK) dan merge menulis `updated_at` lead, sehingga `updated_at` berumur sekurangnya 30 hari membuktikan jendela tutup (penulisan berikutnya hanya menunda); kebijakan lead tidak dapat membaca tabel merge (kebijakan merge membaca tabel lead, yang akan rekursif). Lantai menyatakan hal yang sama (`status IN ('open','merged')` dengan syarat itu), dan baris audit serta job melaporkan `mergedAnonymized` (himpunan bagian `leadsAnonymized`).
14. **Sapuan mengunjungi setiap tenant, apa pun statusnya** (audit PR #1874, MEDIUM-2): tenant yang ditangguhkan tetap memegang data pribadi prospeknya, sehingga job dan dry-run-nya memakai daftar tenant tanpa filter status, bukan daftar `active` bersama.
15. **Pengerasan kecil dari audit yang sama.** Pencabutan tautan kontak tanpa orang hanya diizinkan untuk baris yang referensi kontaknya sudah dihapus (CHECK), dan lantai mensyaratkan `revoked_at = now()`; sapuan menulis `updated_by = NULL` (tak ada stempel staf pada baris yang ditulis proses otomatis; lantai mensyaratkannya); batas bawah tiap jendela berlaku di kedua lapis (`GREATEST(.., 1 bulan / 1 bulan / 7 hari)`, sehingga CHECK yang dihapus tak dapat membuat semuanya jatuh tempo); sapuan melempar `40001` dan membatalkan pass bila legal hold muncul saat berjalan, bukan meng-commit setengah penghapusan; dry run melaporkan tenant yang ditahan hold (`tenantsHeld`) agar 0 tidak dibaca "tak ada yang jatuh tempo"; fungsi hitung `sql/982` di-pin persis; dan `security:readiness` menandai setiap kebijakan PERMISSIVE yang menjangkau role dan bukan isolasi tenant tabelnya sendiri. Pin dan probe adalah check tersendiri (`checkCrmLeadRetentionSweep`), bukan bagian `checkWorkerSetupRoleGrants` yang dipanggil berulang oleh tesnya.

## Alternatif yang dipertimbangkan

- **Deskriptor purge `generic` berbasis umur.** Ditolak (seperti tindak lanjut ADR-0153): ia menghapus lead terkonversi dan tak dapat menghormati anak yang append-only.
- **Jam dari riwayat transisi (`max(recorded_at)`) atau `recorded_at` konversi.** Lebih "mirip bukti", tetapi masing-masing membuat kebijakan lead membaca tabel yang kebijakannya membaca tabel lead, yang ditolak PostgreSQL sebagai rekursi tak terhingga; `stage_entered_at` ditulis dalam pernyataan yang sama dengan setiap baris itu.
- **Mengusulkan, dengan checker manusia (ADR-0184).** Diputuskan tidak oleh pemilik untuk kelas ini.
- **Menganonimkan lead terkonversi setelah jendela lebih panjang.** Belum diputuskan; lead terkonversi adalah asal hubungan pelanggan dan menyimpan identitasnya sampai otoritas pelanggan atau subjek data menyatakan lain.

## Konsekuensi

- Lead yang tidak dipindahkan siapa pun selama setahun (atau enam bulan setelah ditutup) kehilangan data pribadinya tanpa langkah manusia. Seseorang tetap dapat menganonimkan lead lebih awal lewat endpoint penghapusan, dan restore backup menghidupkan kembali yang telah dihapus sapuan (deskriptor menyuruh menjalankan ulang sapuan sebelum melayani).
- Lead yang sudah lebih tua dari jendelanya dianonimkan pada pass pertama setelah operator mengaktifkannya; dry run menunjukkan hitungannya lebih dulu.
- `awcms_contact_link_evidence` kini boleh memuat pencabutan tanpa `revoked_by` untuk kode `lead_anonymized`; `awcms_crm_lead_notes.erase_reason` bertambah `retention_sweep`.

## Keputusan terbuka

1. **DIPUTUSKAN pada 2026-12-26, lihat amandemen di bawah.** Lead terkonversi: titik kontak dan nama tampilan tetap. Pemilik berkata "teks bebasnya" untuk kelas terkonversi; sapuan menghapus persis itu. Apakah titik kontak dan nama lead terkonversi juga harus dihapus setelah jendela lebih panjang belum diputuskan.
2. **Lead yang di-merge: DIPUTUSKAN orchestrator (audit PR #1874, MEDIUM-1), lihat Keputusan 13.** Ia disapu pada jamnya sendiri setelah jendela undo tutup, karena membiarkannya akan membuat merge lead basi ke lead segar memperpanjang retensinya.
3. **Jendela tenant belum ditampilkan.** Kolomnya, CHECK-nya, dan pembacaan sapuan sudah dibangun dan diuji; `PATCH /api/v1/crm-leads/settings` dan layar pengaturan belum membawanya (perubahan OpenAPI dan layar tersendiri).
4. **`stage_entered_at` dapat ditulis aplikasi.** Trigger yang membuatnya hanya maju bersama perubahan tahap akan mengeraskan jam lebih lanjut; ia juga mengubah cara tes memundurkan fixture. Tidak dilakukan di sini.

## Amandemen 2026-12-26 — nama dan titik kontak lead terkonversi hilang setelah masa simpan yang ditetapkan tenant (Isu #2338)

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-26, untuk titik mulainya, apa yang dihapus, tenggang 30 hari, dan penolakan nama baru.

### Yang diputuskan

1. **Tenant boleh menetapkan masa simpan, dan bawaannya mati.** `retention_converted_identity_months` (`sql/1008`), 1 sampai 120 atau kosong. Kosong berarti seperti semula di ADR ini: lead terkonversi menyimpan nama dan titik kontaknya.
2. **Dihitung dari akhir hubungan pelanggan yang DILAPORKAN.** Modul pemilik hubungan melaporkannya lewat port (`recordRelationshipEnd`, `crm_lead` 1.5.0), dan bisa melaporkannya aktif lagi. Tanpa laporan tidak ada yang dihapus. Tanggal konversi bukan pengganti: itu akan menghapus nama pelanggan yang masih aktif.
3. **Hanya nama tampilan dan titik kontak yang hilang.** Tautan percakapan dan tautan profil, rujukan pelanggan dan persetujuan, nilai bertipe, bukti milestone, dan jejak sumber tetap, begitu juga salinan di modul lain. Lead tetap `open` dan terhitung di funnel seperti semula. Karena itu ia tidak anonim, dan `identity_erased_at` mencatat bahwa nama dan titik kontaknya dihapus, selama hubungannya dilaporkan berakhir.
4. **Tiga puluh hari untuk membetulkan kekeliruan.** Ini jam pertama sapuan yang diisi pemanggil, dan boleh berada di masa lalu. Lead baru jatuh tempo bila laporan dan pengaturannya sama-sama sudah berumur 30 hari. Trigger menulis kedua cap itu; memendekkan masa simpan memulai 30 harinya lagi, memperpanjang tidak.
5. **Lantainya tetap di basis data.** Role pemilik tetap tidak bisa menulis akhir yang dilaporkan, capnya, atau pengaturannya. Dua ekspresi WITH CHECK mendapat satu cabang masing-masing: nama kosong dari lead terkonversi yang masa simpannya lewat, dan titik kontaknya. Lantai SELECT dan USING tidak berubah, jadi lead juga belum jatuh tempo sebelum jendela teks 90 harinya lewat. Pengaturan dibandingkan apa adanya, tanpa nilai bawaan, sehingga yang kosong tidak pernah terbaca sebagai satu bulan.
6. **Setelah masa simpan lewat, nama atau titik kontak baru ditolak** (`409 RELATIONSHIP_ENDED`), karena putaran berikutnya akan menghapusnya. Mencabut titik kontak diizinkan.
7. **Penyetelannya dijaga seperti pengaturan lain yang tak bisa dibatalkan:** `crm_leads.pipelines.configure`, tenant-wide, dan faktor MFA terdaftar untuk menyalakan atau memendekkannya.
8. **Legal hold menjedanya** seperti bagian sapuan lainnya.
9. **"Aktif lagi" disimpan walaupun modulnya mati.** Sapuan berjalan apa pun posisi saklarnya, jadi koreksi yang ditolak akan membuatnya menghapus nama pelanggan yang masih aktif. Laporan yang satu ini hanya bisa menghentikan penghapusan. Ini pengecualian dari ADR-0153 bagian 1 atas keputusan pemilik; laporan AKHIR tetap ditolak selama modul mati.

### Konsekuensi

- **Positif:** pengendali bisa menepati batas yang ia janjikan, dan funnel tidak berubah.
- **Negatif:** pengaturan ini tidak berbuat apa-apa sampai modul produk melaporkan akhirnya. Belum ada modul di repo ini yang melakukannya, dan konversi yang dicatat dengan tangan tidak punya modul yang bisa.
- **Negatif:** nama yang terhapus tidak kembali bila masa simpan dikosongkan atau hubungannya dilaporkan aktif lagi. Pemulihan dari cadangan mengembalikan nama, dan juga kehilangan laporan yang masuk sesudahnya: pemilik hubungan melapor lagi. Sampai itu selesai, legal hold harus mencakup lead-nya, sebab putaran harian berikutnya akan menjalankan akhir yang dibetulkan setelah cadangan dibuat.
- **Negatif:** port menulis lead sebagai role permintaan. Job atau konsumen event yang berjalan sebagai `awcms_worker` tidak bisa memanggilnya.
- Lead yang diserap merge memakai jamnya sendiri (Keputusan 13) dan tidak mengikuti hubungan lead yang menyerapnya.
- **Rollback:** kosongkan pengaturannya. Itu menghentikan penghapusan berikutnya dan tidak memulihkan apa pun.

### Alternatif yang ditolak

- **Memakai tanggal konversi bila tidak ada laporan.** Ditolak pemilik.
- **Menghapus semua yang dihapus anonimisasi.** Ditolak pemilik: hanya nama dan titik kontak.
- **Menerima nama baru dan membiarkan sapuan menghapusnya lagi.** Orang yang mengetiknya akan melihatnya hilang tanpa keterangan.

### Masih terbuka

- Tautan profil lead seperti ini menahan profil yang tertaut dari retensi 90 hari ADR-0188 selama lead-nya ada.

## Addendum 2026-12-26: judul tugas tindak lanjut buatan staf (Issue #2337)

`crm_follow_up` kini menyimpan satu teks bebas tentang lead: judul tugas buatan staf (ADR-0159, addendum hari yang sama). Sapuan ini tidak menyentuhnya dan tetap berada di dalam `crm_leads`. Judul itu dihapus di sisi pemiliknya:

- ia dikosongkan dalam pernyataan yang menyelesaikan atau membatalkan tugas, jadi tidak ada yang tersisa saat tugas milik lead terkonversi ditutup. Selama legal hold mencakup catatan tindak lanjut, judul tetap di baris data, dan langkah harian mengosongkannya setelah hold berakhir;
- satu langkah harian `crm-follow-up:retention:purge` bertanya ke `CrmLeadPort.listErasedLeadIds` (`crm_lead` 1.4.0) lead mana dari tugas staf hidupnya yang sudah dianonimkan atau tidak ada lagi, lalu mengosongkan judul-judul itu. Anonimisasi tidak menerbitkan event, siapa pun pelakunya, jadi judul seperti itu bisa bertahan sampai run harian berikutnya. Legal hold pada catatan tindak lanjut menjeda langkah ini.

Lead yang terkonversi, dan karena itu tidak pernah dianonimkan, mempertahankan judul tugas staf yang hidup sampai seseorang menutup tugasnya. Konversinya sendiri mencatat penghentian yang membatalkan tugas itu.

## Amandemen 2026-12-27 — kewajiban memberi tahu orangnya dikonfirmasi (ADR-0201)

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27 (ADR-0201).
- Ini pembacaan proyek sendiri atas hukum, bukan nasihat hukum: [`legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md).

- UU PDP Pasal 45 sudah meminta pengendali memberi tahu orangnya tentang penghapusan. Mulai 16 Januari 2027, PP 33/2026 Pasal 87(3) dan (5) meminta dua pemberitahuan bila data dihapus pada akhir masa retensi. Yang **sebelum** dikirim paling lambat 72 jam sebelum penghapusan (lebih awal boleh). Yang **sesudah** dikirim paling lambat 72 jam setelahnya.
- Pasal 87(2) menyebut isi minimum pemberitahuan: (a) Subjek Data Pribadi, (b) informasi penghapusan, (c) jenis datanya, (d) alasannya, (e) tanggal efektifnya, dan (f) informasi kontak pengendali.
- **#2378 memakai jendela 7 hari** (pemilik, 27 Desember 2026, sekitar 11.20 WIB; menggantikan 96 jam): base menjawab lead mana yang akan dihapus dalam 7 hari. Belum dibangun.
- **Siapa yang mengirim:** base menjawab "segera dihapus" (#2378) dan "sudah dihapus" (`listErasedLeadIds`, sudah ada di port). Modul aplikasi yang mengirim wajib mengirim **kedua** pemberitahuan.
- Teks lead terkonversi tidak masuk pemberitahuan. Teks itu dapat memuat data pribadi, jadi melewatkannya adalah risiko kecil yang diketahui.
- Masa retensi di ADR ini tidak berubah.

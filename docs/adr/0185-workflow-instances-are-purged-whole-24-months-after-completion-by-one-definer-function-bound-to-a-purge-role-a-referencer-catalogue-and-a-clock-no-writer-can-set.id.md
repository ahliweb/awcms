🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0185-workflow-instances-are-purged-whole-24-months-after-completion-by-one-definer-function-bound-to-a-purge-role-a-referencer-catalogue-and-a-clock-no-writer-can-set.md)

<!-- i18n-source-hash: sha256:b804e4b726ebe66f30ea91f958399fff5b2c6c6b27d12eb1d5d7612ea9ba9110 -->

# ADR-0185 — Instance workflow dipurge utuh, 24 bulan setelah selesai, oleh satu fungsi definer yang terikat ke role purge, katalog pereferensi, dan jam yang tidak dapat ditulis penulis mana pun

- **Status:** Diterima; diamandemen 1 Januari 2027 (periode bawaan 1.825 hari, lihat Amandemen)
- **Tanggal:** 2026-12-07
- **Pengambil keputusan:** ahliweb (pemilik). **Periode retensi** sudah diputuskan: tabel kelas pemilik 2026-12-06 (Issue #1397, komentar tercatat di sana) menyatakan "Workflow `awcms_workflow_*`: 24 bulan setelah instance selesai". Yang diputuskan ADR ini adalah **bagaimana** purge boleh ada sama sekali: ia melonggarkan invarian append-only (#999) dan menyentuh bukti yang dipakai modul lain. Pemilik **menerima ADR ini pada 2026-12-07 dengan rekomendasi pada masing-masing dari tujuh pertanyaan** (bagian Keputusan pemilik; tercatat di Issue #1818). Tanpa kode dan tanpa migrasi dalam perubahan ini.
- **Terkait:** Issue [#1818](https://github.com/ahliweb/awcms/issues/1818) (keputusan ini, dipecah dari #1693 pada 2026-12-07), Issue #1693 (`[#1397/8]` tinjauan retensi tabel workflow), Issue #1397 (program retensi), Issue #999 dan `sql/252` (decision log append-only, instance final), `sql/301` (pengikatan engine, penjaga delete), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) (hak subjek per tenant), [ADR-0132](0132-hr-payroll-module-family-admission.md) (koreksi absensi HR disetujui lewat `workflow_approval`), [ADR-0134](0134-descriptor-declared-domain-event-consumers.md), [ADR-0175](0175-payroll-boundary-moves-to-allow-lists-pinned-definer-functions-atomic-bodies-and-table-fingerprints.md) (fungsi definer terpin, pola yang dipakai ulang di sini), serta preseden purge terdelegasi `sql/550`, `sql/610`, dan dua irisan terbuka program yang sama, migrasi retensi PR #1835 (kredensial sementara) dan PR #1840 (registry media).

## Konteks

Tabel retensi pemilik mencakup setiap baris `awcms_workflow_*`. Hari ini **tidak ada yang dapat menghapus satu pun**, sengaja, dan deskriptor modul tidak mencatat kebijakan umur. Terverifikasi di `origin/main` pada `fb457d92`:

**Apa yang ditolak database, per tabel**

| Tabel                                                                          | Siapa yang ditolak DELETE                                                                                                                                                                        | Sumber                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `awcms_workflow_decisions`                                                     | **semua role**: badan trigger adalah `RAISE` tanpa syarat untuk UPDATE dan DELETE; `awcms_app` juga kehilangan UPDATE, DELETE, dan TRUNCATE                                                      | `sql/252`                                   |
| `awcms_workflow_instances`                                                     | **semua role**: DELETE ditolak mutlak; baris terminal tidak menerima **satu pun** UPDATE (bahkan no-op); `awcms_app` kehilangan DELETE dan TRUNCATE                                              | `sql/252`                                   |
| `awcms_workflow_tasks`, `awcms_workflow_task_assignments`, `..._join_arrivals` | semua role **kecuali pemilik tabel dan superuser** (`awcms_workflow_role_is_exempt`); `awcms_app` kehilangan DELETE dan TRUNCATE                                                                 | `sql/301`                                   |
| `awcms_workflow_delegations`                                                   | **tidak dibatasi sama sekali** oleh trigger; apakah `awcms_app` memegang DELETE adalah soal grant yang diserahkan ADR ini ke irisan 1 untuk dibaca dari katalog (kode tidak pernah menghapusnya) | `sql/013`                                   |
| `awcms_workflow_definitions`                                                   | di luar cakupan: ditahan selama ada instance yang mem-pin sebuah versi (baris inventaris 65)                                                                                                     | `docs/awcms/legacy-ledger-pii-inventory.md` |

**Dua sifat data yang menentukan desain**

1. **Tidak ada cap waktu selesai.** Instance punya `created_at`, `updated_at`, `due_at`, dan `cancelled_at`. Engine menulis `updated_at = now()` pada UPDATE terminalnya (`workflow-graph-engine.ts`, pemulihan di `workflow-recovery.ts`), **memakai nilai jam aplikasi, ditulis oleh role yang sama yang lantainya harus dijaga agar tidak dimundurkan**. Baris terminal dibekukan sesudahnya, jadi `updated_at` stabil, tetapi tidak ada di database yang memaksanya jujur saat perpindahan terminal. Lantai retensi yang bertumpu padanya persis "lantai di atas kolom yang dapat ditulis role yang dibatasinya" yang ditolak program audit (aturan 5 brief umum), hanya saja penulisnya di sini bukan role purge melainkan `awcms_app`, dan akibatnya sama: siapa pun yang dapat memundurkan sebuah putusan dapat membuat bukti memenuhi syarat purge lebih awal.
2. **Tabel lain bersandar pada decision log.** Terverifikasi:
   - `awcms_hr_attendance_corrections.workflow_instance_id` adalah `NOT NULL REFERENCES awcms_workflow_instances (id)` **tanpa aksi** (`sql/198:161`), ditambah FK komposit `(tenant_id, workflow_instance_id)` tanpa aksi (`sql/541:61`). Trigger koreksi membaca baris decision workflow untuk menolak pemohon atau subjek yang menyetujui (`sql/198`, "HR_CORRECTION_SELF_APPROVAL", termasuk delegasi lewat `on_behalf_of`). Pembacaan itu terjadi **saat status koreksi berpindah**, tak lama setelah putusan. Koreksi tidak pernah dihapus, dan deskriptor HR menyatakan retensi `financial_tax` (2555 sampai 3650 hari, tanpa purge) untuk tabel terkait.
   - `awcms_omes_operation_requests.workflow_instance_id` dan `awcms_omes_ai_egress_approvals.workflow_instance_id` adalah FK dengan **`ON DELETE SET NULL`** (`sql/157`, `sql/160`, komposit dan terbatas kolom di `sql/541:80-89`). Menghapus instance akan diam-diam menjadikan "persetujuan mana yang memutuskan ini" NULL, tanpa error.
   - `awcms_procurement_documents.approval_instance_id` adalah **kolom `uuid` biasa tanpa foreign key** (`sql/174:283`). Trigger membaca instance dengan `FOR SHARE` saat persetujuan dokumen berpindah (`sql/300`). Tidak ada yang menahan delete instance; dokumen akan menggantung.
   - Resource type yang memulai instance di kode hari ini: `hr_attendance_correction`, `procurement_document`, `omes_operation_request`, `omes_ai_egress_approval`. Pengikatan instance ke resource-nya adalah `resource_type text` + `resource_id text`: pasangan longgar, bukan rujukan.
   - Tidak ada kode payroll yang membaca `awcms_workflow_*` hari ini (grep `src/` dan `sql/`). Hubungan bukti dari absensi ke payroll adalah **kewajiban**, bukan query: sengketa payroll berbulan-bulan kemudian akan bertanya "siapa yang menyetujui koreksi yang mengubah jam ini", dan jawabannya hanya ada di baris decision.

**Mengapa purge tetap diinginkan.** Tabel memuat `tenant_user_id` (assignment, delegasi, decision, pemohon), teks bebas `reason`, `override_reason`, `cancel_reason`, `reassign_reason`, dan jsonb `facts`. Ia tumbuh dengan setiap persetujuan di setiap tenant dan tidak berujung. Pemilik memutuskan 24 bulan. Penyimpanan tanpa batas atas rujukan personal dan teks bebas adalah bawaan yang justru hendak diakhiri program ini.

**Yang tidak dapat dilakukan engine generik.** Purge generik `data_lifecycle` menghapus per tabel menurut kolom kursor. Instance workflow adalah pohon (instance, task, assignment, join arrival, decision): purge per tabel dapat menghapus decision sebuah instance yang masih ada, yaitu keadaan yang menghancurkan bukti pemisahan tugas sambil membiarkan putusannya berdiri. Purge harus per instance, atomik, dan terdelegasi.

## Keputusan

### 1. Unit purge adalah satu instance terminal utuh, tidak pernah irisan tabel

Satu panggilan menghapus, dalam satu transaksi, satu instance terminal dan semua yang menggantung padanya: decision, assignment, join arrival, task, lalu instance. Tidak ada role yang boleh menghapus baris decision, task, assignment, atau join arrival yang instance-nya tidak sedang dipurge dalam panggilan yang sama, dan tidak ada yang menghapus instance `pending` (instance pending yang macet adalah urusan pemulihan, `workflow.recovery.*`, bukan retensi).

Status yang dihitung selesai: `approved`, `rejected`, `cancelled`.

### 2. Cara invarian append-only dilonggarkan: satu fungsi definer, satu role pemilik, satu role login, tidak ada yang lain

Pelonggarannya adalah **jalur hapus tersempit yang dapat dinyatakan**, dan jalur update #999 **sama sekali tidak dilonggarkan** (tidak ada role, termasuk yang baru, yang boleh meng-UPDATE decision atau instance terminal).

- **`awcms_workflow_purge_owner`**: role `NOLOGIN` yang **memiliki** fungsi definer dan memegang `DELETE` pada enam tabel runtime plus `SELECT` tingkat kolom yang dibutuhkan fungsi (id, tenant id, status, jam selesai, dan kolom pereferensi bagian 5). Tanpa `BYPASSRLS`, tanpa `INSERT`/`UPDATE`, tanpa keanggotaan di role lain. Ia tunduk pada `FORCE ROW LEVEL SECURITY` seperti semua orang.
- **`awcms_workflow_purge`**: role `LOGIN` job baru `workflow:purge`, sebuah **job role khusus** di `scripts/jobs-env-allowlist.ts` (pola `telegram-engagement:dispatch` dan `awcms_social_dispatch`: tidak mewarisi `DATABASE_URL` atau `WORKER_DATABASE_URL`, memeriksa `current_user` saat mulai). Ia memegang `EXECUTE` pada tepat dua fungsi dan **tidak ada hak tabel sama sekali**.
- **`awcms_workflow_purge_instance(p_tenant_id uuid, p_instance_id uuid)`**: `SECURITY DEFINER`, pemilik `awcms_workflow_purge_owner`, `SET search_path = public, pg_temp`, `REVOKE ALL ... FROM PUBLIC`, `EXECUTE` hanya ke `awcms_workflow_purge`. Ia gagal tertutup kecuali `p_tenant_id` sama dengan `current_setting('app.current_tenant_id')` (pemilik berada di bawah FORCE RLS, jadi konteks tenant memang menentukan apa yang terlihat). Ia mengunci instance `FOR UPDATE`, mengevaluasi ulang kelayakan (bagian 4) pada jam database **di dalam panggilan**, menghapus pohon dalam urutan dependensi, menulis tombstone (bagian 7), dan mengembalikan hitungan. Id kandidat dari job hanyalah **petunjuk**; fungsi tidak pernah memercayainya.
- **`awcms_workflow_purge_candidates(p_tenant_id uuid, p_limit int)`**: bentuk sama, hanya mengembalikan id, sehingga role login tidak pernah memerlukan `SELECT` pada tabel workflow.

**Pengecualian trigger** (menggantikan penolakan tanpa syarat lewat `CREATE OR REPLACE FUNCTION`; `sql/252` dan `sql/301` sudah terapan dan tidak diedit):

- trigger decisions menolak UPDATE untuk semua orang, dan menolak DELETE untuk semua orang **kecuali** `current_user = 'awcms_workflow_purge_owner'` **dan** `awcms_workflow_instance_purge_eligible(OLD.tenant_id, <instance dari OLD>)` bernilai benar;
- penjaga instances, sama, hanya untuk DELETE;
- penjaga delete tasks, assignments, dan join arrivals mempertahankan pengecualian pemilik/superuser dan mendapat cabang terikat-role yang sama (pengecualian mereka hari ini berdasarkan _kepemilikan_ tabel, yang bukan milik pemilik fungsi definer karena tabelnya dimiliki role migrasi).

Mengapa pengecualiannya nama role dan bukan flag: setting lokal-transaksi (`SET LOCAL app.workflow_purge = on`) dapat diatur oleh **role mana pun** yang bisa menjalankan SQL, termasuk `awcms_app`, sehingga akan membuka kembali #999 untuk role yang justru hendak dikunci. `current_user` di dalam fungsi `SECURITY DEFINER` adalah pemilik fungsi, yang tidak dapat dijadi­kan role lain tanpa keanggotaan; `security:readiness` mem-pin daftar keanggotaan itu kosong.

**Tiga lapis independen**, masing-masing gagal dengan cara berbeda, bergaya `sql/252`, `sql/550`, dan `sql/610`:

1. **Privilege**: hanya `awcms_workflow_purge_owner` memegang DELETE; `awcms_app` dan `awcms_worker` mempertahankan grant sekarang (`REVOKE` di `sql/252` dan `sql/301` tetap, dan `security:readiness` mem-pin daftar verba persis lalu bertanya ke katalog sesudahnya, karena `REVOKE` hanya mencabut hak yang diberikan oleh grantor yang sama, `sql/304`).
2. **Trigger**: menolak setiap DELETE yang tidak dilakukan role pemilik pada baris layak, dan setiap UPDATE dari semua role.
3. **Lantai DELETE per-baris RESTRICTIVE**, `AS RESTRICTIVE FOR DELETE TO awcms_workflow_purge_owner USING (awcms_workflow_instance_purge_eligible(tenant_id, <instance>))`, pada masing-masing enam tabel, di-AND dengan kebijakan isolasi tenant sehingga kebijakan PERMISSIVE di kemudian hari tidak dapat melebarkannya.

### 3. Jam selesai yang tidak dapat ditulis penulis mana pun

Kolom baru nullable `awcms_workflow_instances.completed_at timestamptz`, diisi **oleh trigger `BEFORE UPDATE`** dengan `clock_timestamp()` saat baris berpindah dari `pending` ke status terminal, dan ditolak pada perpindahan lain. Klien tidak dapat menyuplainya dan engine tidak menulisnya. Ini pola yang dipakai `sql/198` untuk `recorded_at`.

- **Baris terminal yang sudah ada tidak disentuh.** Penjaga menolak setiap UPDATE baris terminal dan tidak ada alasan membuka jendela untuk backfill. Kelayakan membaca `COALESCE(completed_at, updated_at)`: untuk baris sebelum migrasi `updated_at` sudah beku (baris tak dapat lagi di-update siapa pun), jadi sebaik yang akan pernah ada, dan 24 bulan berjalan dari saat engine menuliskannya. Ini diterima dan dicatat sebagai keterbatasan: untuk populasi lama jam itu disuplai aplikasi pada waktunya dan kini tak dapat diverifikasi.
- Baris terminal dengan `completed_at IS NULL` yang ditulis **setelah** migrasi expand adalah cacat. Constraint tidak dapat menyatakannya terhadap baris lama, jadi trigger sendiri menolak perpindahan terminal yang meninggalkannya NULL, dan probe readiness menegaskan tidak ada baris yang terminal setelah migrasi yang memilikinya NULL.
- Lantai memakai `now()` (awal transaksi purge): ia hanya dapat **lebih awal** dari instan sebenarnya, sehingga instance layak sedikit lebih lambat, tidak pernah lebih cepat (bias aman, seperti `sql/550`).

### 4. Kelayakan adalah satu fungsi, dievaluasi di tiga titik

`awcms_workflow_instance_purge_eligible(p_tenant_id, p_instance_id)` adalah satu-satunya pernyataan kapan instance boleh pergi; query kandidat, trigger, dan kebijakan semuanya memanggilnya, sehingga tidak dapat menyimpang. Ia benar hanya bila **semua** berlaku:

1. status `approved`, `rejected`, atau `cancelled`, dan `COALESCE(completed_at, updated_at) < now() - interval '24 months'`;
2. lantai resource-type bagian 6 juga terpenuhi (`completed_at` ditambah lantai `resource_type` instance, bawaan 24 bulan);
3. tidak ada pereferensi bagian 5 yang memegang instance;
4. **tidak ada legal hold aktif** yang mencakupnya: baris `awcms_data_lifecycle_legal_holds` milik tenant dengan `status = 'active'`, `starts_at <= now()`, `ends_at` null atau di masa depan, dan `descriptor_key` NULL (seluruh tenant) atau salah satu dari tujuh kunci `workflow.*`. Hold itu **per deskriptor atau seluruh tenant**, karena `scope_description` adalah teks bebas dan tidak dapat dievaluasi; hold pada satu `resource_type` karena itu dinyatakan sebagai lantai retensi (bagian 6), bukan sebagai hold.

### 5. Katalog pereferensi: sisi data dari kewajiban bukti

Satu fungsi SQL, `awcms_workflow_instance_referenced(p_tenant_id, p_instance_id)`, adalah **satu-satunya** tempat yang tahu tabel mana menunjuk ke instance. Hari ini ia menamai:

| Pereferensi                                            | Jenis                    | Aturan                                                                                                                                                                                    |
| ------------------------------------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awcms_hr_attendance_corrections.workflow_instance_id` | FK, tanpa aksi           | memblokir selama baris koreksi ada (hari ini tak pernah dihapus); pemeriksaan eksplisit, sehingga penolakannya "tidak layak" yang bersih, bukan `23503` terlempar yang menggugurkan batch |
| `awcms_procurement_documents.approval_instance_id`     | uuid biasa, **tanpa FK** | memblokir selama ada dokumen yang merujuknya                                                                                                                                              |
| `awcms_omes_operation_requests.workflow_instance_id`   | FK, `ON DELETE SET NULL` | memblokir (**purge tidak pernah melakukan `SET NULL` senyap**)                                                                                                                            |
| `awcms_omes_ai_egress_approvals.workflow_instance_id`  | FK, `ON DELETE SET NULL` | memblokir, aturan sama                                                                                                                                                                    |

Konsekuensi jujurnya: **instance yang dirujuk koreksi HR, dokumen procurement, atau permintaan OMES tidak dipurge oleh job ADR ini sampai baris perujuknya sendiri hilang**, dan tak satu pun tabel itu punya purge hari ini. Untuk keempat resource type itu "24 bulan" adalah **langit-langit yang tidak akan tercapai** sampai retensi mereka sendiri diputuskan (koreksi HR mengikuti kelas `financial_tax`; baris OMES belum punya kebijakan). Itu perilaku gagal-tertutup yang dimaksud, dan laporan dry-run (bagian 10) menunjukkan berapa instance ditahan oleh pereferensi mana sehingga pemilik melihatnya sebelum mengaktifkan job.

Kolom baru yang menyimpan id instance adalah mode kegagalan yang sudah pernah memakan satu putaran desain `media_library`: tidak ada yang memaksa konsumen mendeklarasikannya. Karena itu **gerbang statis** (`tests/workflow-instance-reference-catalogue.test.ts`, pola `media-registry-reference-catalogue.test.ts` di PR #1840) memindai `sql/*.sql` untuk kolom apa pun yang merujuk `awcms_workflow_instances` atau bernama `*workflow_instance_id` / `*approval_instance_id`, dan gagal kecuali fungsi atau daftar pengecualian beralasan yang eksplisit menamainya.

### 6. Kewajiban per `resource_type`: lantai yang hanya dapat memanjang

**Tabel rujukan global** `awcms_workflow_resource_retention (resource_type text primary key, min_retention_months integer not null check (min_retention_months >= 24), basis text not null)`, **ditulis hanya oleh migrasi** (tidak ada role aplikasi yang punya INSERT/UPDATE/DELETE; tidak ada tenant yang mengeditnya). Kelayakan menambahkan `completed_at + min_retention_months`. `resource_type` yang tak terdaftar bawaannya 24 bulan, yaitu yang diputuskan pemilik untuk "yang lain".

Gerbang statis kedua gagal bila sebuah `resourceType:` yang diteruskan ke awal workflow di `src/` tidak terdaftar, sehingga modul baru tidak dapat mulai menyetujui resource beregulasi tanpa menyatakan lantainya. Nilai seed adalah **Keputusan pemilik 3**.

Registri sengaja **tidak** dapat diedit tenant: tenant tidak boleh dapat memendekkan lantai bukti yang menjadi sandaran kewajiban payroll atau pajak, dan satu hal yang sah dibutuhkan tenant ("simpan ini untuk audit") adalah legal hold yang sudah ada, yang hanya memperpanjang.

### 7. Penghancuran meninggalkan catatan: tombstone

`awcms_workflow_purge_tombstones` (tenant, id instance, `resource_type`, `resource_id`, status akhir, `completed_at`, `purged_at`, hitungan per tabel anak, dan **digest SHA-256** atas teks kanonik baris decision: keputusan, id pengguna pemutus, id atas-nama, instan, urut id). Ia tidak memuat teks bebas, `facts`, maupun alasan. Ia append-only (trigger plus tanpa UPDATE/DELETE bagi role mana pun, dua lapis yang sama), disimpan tanpa purge sendiri, dan ditulis **hanya** oleh fungsi definer. Tujuan: "sebuah catatan dengan digest ini pernah ada dan dihancurkan menurut kebijakan pada tanggal ini" adalah satu-satunya pernyataan terbukti yang tersisa, untuk sengketa yang datang setelah jendela. `resource_id` adalah id bisnis (teks uuid) dan deskriptor mengklasifikasikannya demikian; bila sampling Keputusan pemilik 5 menemukan sebuah resource id membawa seseorang, tombstone menyimpan hash berkuncinya (pola ADR-0179).

### 8. Delegasi: jam sendiri, ditahan selama otoritasnya masih dibuktikan

`awcms_workflow_delegations` tidak punya instance, sehingga mendapat aturan sendiri: layak saat `COALESCE(revoked_at, effective_to) < now() - interval '24 months'`. Delegasi dengan `revoked_at` null **dan** `effective_to` null (tanpa akhir dan masih aktif) tidak pernah layak.

Dua tambahan yang tidak dinyatakan jam usulan isu:

- **Delegasi adalah otoritas di balik setiap keputusan `on_behalf_of` yang dibuat di bawahnya.** Ia ditahan selama ada baris decision **yang masih ada** yang cocok: tenant sama, `on_behalf_of_tenant_user_id` = delegator, `decided_by_tenant_user_id` = delegate, `created_at` dalam `[effective_from, COALESCE(revoked_at, effective_to, now())]`. Decision tidak punya id delegasi, jadi ini pencocokan atas jendela; ia memerlukan indeks parsial pada decisions `WHERE on_behalf_of_tenant_user_id IS NOT NULL`. Tanpa aturan ini, decision koreksi HR yang ditahan akan hidup lebih lama daripada delegasi yang membuat `on_behalf_of`-nya bermakna.
- Hold mencakup delegasi seperti tabel instance (kunci deskriptor `workflow.workflow_delegations` atau seluruh tenant).

Jalur hapusnya adalah fungsi definer kedua dengan role pemilik yang sama, di irisannya sendiri, sehingga purge instance dapat dikirim tanpanya.

### 9. Kolom `facts`: ditahan utuh sampai instance pergi; tanpa jalur pseudonimisasi

`facts` tetap persis seperti ditulis, beku, sampai seluruh instance dipurge. Tabel pemilik menyatakan kolom berverdict "unknown" **ditahan sampai ada sampling PII**, dan ADR ini mengikutinya. Memseudonimkan `facts` lebih awal memerlukan pengecualian kedua dari imutabilitas instance (baris terminal tidak menerima update, invarian #999) untuk kolom yang status PII-nya tidak diketahui; itu ditolak di sini dan dicatat di alternatif. Bila sampling kelak menemukan field personal, obat pertama ada di **hulu** (`factsSchema` definisi menamai kunci fact yang diizinkan, sehingga kunci bermasalah adalah perubahan definisi), dan obat kedua adalah lantai lebih pendek untuk _instance_ resource type itu, yang hanya membantu bila aturan pereferensi mengizinkan.

Deskriptor mempertahankan `redactedColumns: ["facts"]` untuk ekspor.

### 10. Menjalankan job

- Job `workflow:purge`, jadwal mati secara bawaan, **dry-run secara bawaan**; `--commit` (konvensi `idn-regions:import`) dan gerbang lingkungan `WORKFLOW_PURGE_ENABLED` (bawaan `false`) keduanya diperlukan untuk menghapus.
- Per run: tenant dalam urutan stabil, masing-masing terisolasi sehingga satu kegagalan tidak pernah menghentikan yang lain (aturan 7 brief umum), batch terbatas per tenant (`awcms_workflow_purge_candidates` mengembalikan paling banyak N), **satu transaksi per instance** (satu panggilan definer), diurutkan menurut instan selesai menaik sehingga yang tertua selalu terjangkau dan batas batch tidak dapat membuat baris kelaparan (aturan 13 brief). Pemilihan kandidat menyaring di SQL hanya instance yang **dapat** dipurge (fungsi kelayakan), sehingga baris tak layak tidak menempati batch.
- Dry-run dan commit mengeluarkan laporan yang sama: per tenant dan `resource_type`, hitungan layak, ditahan oleh tiap pereferensi, ditahan legal hold, ditahan lantai, ditahan keputusan atas-nama. Ini yang dibaca pemilik sebelum mengaktifkan.
- Satu baris audit ringkasan per run dan tenant (hitungan, rentang id tombstone); catatan per instance adalah tombstone, bukan seribu baris audit.
- Domain event tidak dipancarkan untuk purge: event yang mengumumkan penghapusan sebuah decision akan membawa id yang justru dihancurkan ke setiap konsumen.

### 11. Deskriptor dan ledger

Deskriptor `workflow_approval` mencatat kebijakan 24 bulan dengan dasarnya dan `executionMode: "delegated"`, `deletion.mode: "hard_delete"` dengan fungsi purge sebagai `existingAdopter`; deskriptor `tasks` dan `join_arrivals` (`unreachableBySubject`, `retain_under_obligation`) mengubah alasan erasure-nya menjadi "mengikuti instance". Entri ledger tabel workflow menyusut di irisan yang membuat tiap purge nyata (tidak pernah sebelumnya: deskriptor yang mengklaim purge yang tidak berjalan adalah ketidakakuratan yang diperingatkan `docs/awcms/data-lifecycle.md`).

### 12. Rencana: irisan, masing-masing PR dan audit sendiri

| Irisan | Isi                                                                                                                                                                                     | Menghapus sesuatu?                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| S0     | ADR ini                                                                                                                                                                                 | tidak                                 |
| S1     | expand: `completed_at` + trigger, indeks parsial, `awcms_workflow_resource_retention`, fungsi kelayakan dan referenced, gerbang katalog, tabel tombstone; deskriptor mencatat kebijakan | tidak                                 |
| S2     | role `awcms_workflow_purge_owner` / `awcms_workflow_purge`, fungsi definer, cabang trigger, lantai RESTRICTIVE, pin dan probe `security:readiness`; belum ada job                       | hanya lewat panggilan langsung di tes |
| S3     | job `workflow:purge`: dry-run bawaan, laporan, `--commit` + gerbang env, entri crontab **mati**                                                                                         | saat diaktifkan                       |
| S4     | jalur delegasi (fungsi kedua, lantai, aturan atas-nama)                                                                                                                                 | saat diaktifkan                       |
| S5     | pemilik meninjau laporan dry-run di sebuah lingkungan, mengaktifkan, dan entri ledger menyusut                                                                                          | ya                                    |

Nomor migrasi ditetapkan per irisan oleh orchestrator; migrasi terapan tetap immutable.

### 13. Rencana tes: apa yang harus memerah saat kontrol dirusak

Setiap kontrol mendapat tes yang diperlihatkan merah terhadap kontrol yang dirusak, di PR, dan setiap tes yang menjalankan role **login sebagai role itu** (bukan `SET ROLE` dari superuser: trigger membaca `current_user`, dan kebijakan lantai per role).

| Mutasi (sementara)                                                                                      | Harus memerah                                                                                          |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `awcms_app` menjalankan `DELETE` pada decision / task / instance lebih tua dari 24 bulan                | ditolak oleh privilege dan, dengan privilege diberikan kembali, oleh trigger                           |
| `awcms_app` mencoba `SET LOCAL app.workflow_purge = on` (atau setting apa pun) lalu DELETE              | tetap ditolak: pengecualian bukan flag                                                                 |
| hapus tes `current_user` dari pengecualian trigger decisions                                            | tes DELETE `awcms_app`                                                                                 |
| hapus panggilan kelayakan dari pengecualian trigger (hanya tes role)                                    | tes "role pemilik menghapus pohon berumur 23 bulan"                                                    |
| hapus lantai RESTRICTIVE pada `awcms_workflow_decisions`                                                | DELETE langsung sebagai role pemilik (di tes) atas decision tak layak berhasil, sehingga probe memerah |
| mundurkan: `awcms_app` menulis `updated_at` lama pada UPDATE terminal                                   | `completed_at` diisi trigger dan mengabaikannya; instance tetap tak layak                              |
| klien menyuplai `completed_at` di INSERT atau UPDATE                                                    | ditolak atau ditimpa                                                                                   |
| perpindahan terminal yang meninggalkan `completed_at` NULL                                              | ditolak trigger                                                                                        |
| panggil fungsi untuk instance **pending**, instance 23 bulan, instance tenant lain                      | masing-masing mengembalikan "tidak layak" dengan bentuk sama; tidak ada yang terhapus                  |
| GUC tenant berbeda dari `p_tenant_id`                                                                   | fungsi melempar, tidak ada yang terhapus                                                               |
| hapus decision tetapi bukan instance (kegagalan sebagian disuntikkan setelah DELETE pertama)            | transaksi rollback; pohon utuh                                                                         |
| koreksi HR merujuk instance                                                                             | tidak layak, **tidak** ada `23503` muncul, batch lanjut                                                |
| dokumen procurement merujuk instance (tanpa FK)                                                         | tidak layak (kasus yang tidak ditangkap constraint mana pun)                                           |
| baris OMES merujuk instance                                                                             | tidak layak; `workflow_instance_id`-nya **tidak** di-NULL-kan                                          |
| legal hold aktif (seluruh tenant, dan menurut `workflow.workflow_instances`), lalu hold dilepas / habis | ditahan, lalu layak; hold pada deskriptor lain tidak menahannya                                        |
| lantai resource 120 bulan pada tipe terdaftar                                                           | instance 30 bulan tipe itu tidak layak                                                                 |
| migrasi yang menambah kolom `*workflow_instance_id` tak terdaftar                                       | gerbang katalog                                                                                        |
| `resourceType:` yang memulai instance tanpa baris registri                                              | gerbang resource                                                                                       |
| delegasi: dicabut 25 bulan lalu, ada decision atas-nama yang masih ada dalam jendela                    | tidak layak; setelah instance dipurge, layak                                                           |
| delegasi tanpa akhir dan aktif                                                                          | tidak pernah layak                                                                                     |
| jalankan fungsi sebagai `awcms_app`, `awcms_worker`, `PUBLIC`                                           | `permission denied`                                                                                    |
| `awcms_workflow_purge` memilih atau menghapus dari tabel workflow langsung                              | `permission denied`                                                                                    |
| tambah role ke keanggotaan `awcms_workflow_purge_owner`; ubah `search_path` atau pemilik fungsi         | `security:readiness` gagal                                                                             |
| tombstone: UPDATE atau DELETE sebagai role mana pun; digest tombstone yang tak cocok dengan baris       | ditolak; tes digest                                                                                    |
| 250 instance layak dengan batch 100                                                                     | tiga run menjangkau semuanya, tertua dahulu                                                            |

Ditambah: tes plan (index scan, tanpa sequential scan) untuk query kandidat terhadap tabel dengan banyak baris tak layak, parameter diikat seperti pemanggil mengikatnya; tes anggaran query bahwa pernyataan per instance yang dipurge tidak bertambah menurut jumlah decision-nya; tinjauan keamanan independen (ini melonggarkan invarian append-only di modul persetujuan, dan buktinya memberi makan HR).

## Opsi yang ditolak

**A. Arsipkan, lalu hapus.** Salin pohon ke penyimpanan dingin (jalur arsip `data_lifecycle`), lalu hapus. Arsip adalah salinan kedua dari rujukan personal dan teks bebas yang sama dengan kewajiban retensi yang sama, di sistem yang tidak memiliki invarian database, dan restore darinya membuat ulang baris yang melewati setiap trigger. Ia tidak mengurangi paparan; ia menambah penyimpanan. Ditolak sebagai bawaan. (Legal hold, bukan arsip, adalah cara yang didukung untuk menyimpan lebih lama.)

**B. Pseudonimkan di tempat, tidak pernah hapus.** Tulis ulang `decided_by`, `on_behalf_of`, dan `requested_by` menjadi id tombstone. Memerlukan jalur UPDATE #999 dibuka kembali pada decisions dan pada instance **terminal**, pelonggaran jauh lebih lebar daripada DELETE terbatas (kolom mana pun, nilai apa pun, role mana pun yang mendapat pengecualian). Ia juga **merusak bukti**: trigger HR dan sengketa kelak membandingkan id pengguna untuk mendeteksi persetujuan diri sendiri, dan pseudonim tidak dapat dibandingkan dengan id pemohon. Ia menyimpan setiap baris selamanya, sehingga pertumbuhan tak berubah. Ditolak.

**C. Tidak pernah hapus (status quo dengan penolakan terdokumentasi).** Invarian teraman dan termurah. Ditolak karena pemilik memutuskan 24 bulan, rujukan personal dan teks bebas disimpan tanpa batas, dan tabel tumbuh tanpa batas. Ia tetap menjadi **keadaan bawaan**: dengan job mati, database berperilaku persis seperti hari ini.

**D. Beri `awcms_worker` DELETE langsung dan pengecualian trigger bernama-role (tanpa fungsi definer).** Lebih sederhana, dan lantai retensi saudara memang melakukannya. Ditolak di sini karena tabel saudara itu datar. Yang ini pohon yang bagian-bagiannya harus pergi bersama; role yang memegang DELETE mentah dapat menghapus decision tanpa instance-nya, dalam urutan apa pun, dan setiap dari enam tabel lalu memerlukan lantai yang benar terhadap yang lain. Fungsi definer yang menerima id instance dan mengerjakan seluruh pohon adalah satu tempat untuk bernalar, dan role job tidak memegang hak tabel untuk disalahgunakan.

**E. Job superuser memakai `session_replication_role = replica`.** Konvensi pemeliharaan yang ada. Melewati setiap trigger **dan** foreign key (sehingga rujukan HR dan OMES bahkan tidak diperiksa), menaruh kredensial superuser di job terjadwal, dan PaaS terkelola dapat memberi login aplikasi superuser, yang membuat konvensi itu tak dapat dipakai sebagai batas (`docs/awcms/deploy-coolify.md` mewajibkan model dua role justru karena itu). Ditolak untuk jalur terjadwal; ia tetap alat purge tenant operator.

**F. Flag lokal-transaksi untuk mematikan trigger.** Dapat diatur role mana pun yang bisa menjalankan SQL, termasuk `awcms_app`; membuka kembali #999 untuk role yang dilindungi darinya. Ditolak (bagian 2).

**G. Partisi enam tabel menurut bulan selesai dan drop partisi.** Jawaban efisien pada volume sangat besar. Ditolak untuk sekarang: ia menulis ulang enam tabel dengan foreign key dari modul lain (kunci partisi harus masuk ke setiap kunci perujuk), tidak dapat melihat pereferensi, dan tidak dapat menghormati legal hold pada satu tenant. Tetap menjadi opsi performa kelak setelah volume terukur.

**H. Engine generik `data_lifecycle` per tabel.** Menghapus menurut kolom kursor, per tabel; tidak dapat menyatakan "pohon utuh ini atau tidak sama sekali" maupun pemeriksaan pereferensi. Ditolak (lihat Konteks).

**I. Retensi per resource type yang dapat diedit tenant.** Membiarkan tenant memendekkan bukti yang menjadi sandaran payroll-nya sendiri. Ditolak; tenant memperpanjang lewat legal hold.

**J. Purge decision log tetapi pertahankan instance dan task.** Meninggalkan putusan tanpa catatan siapa yang memberikannya, keadaan yang tidak dapat dilewati bukti pemisahan tugas HR. Ditolak.

## Konsekuensi

- Positif: kebijakan 24 bulan pemilik menjadi dapat ditegakkan tanpa melemahkan invarian update #999; jalur penghancuran tidak punya hak tabel untuk dicuri, terikat ke role yang tak dapat diambil siapa pun, di-AND tiga lapis, dan meninggalkan tombstone yang dapat diverifikasi; bukti yang disandari modul lain ditahan oleh katalog yang dijaga build agar lengkap; keadaan bawaan (job mati) adalah perilaku hari ini.
- Biaya: dua role, tiga fungsi, satu kolom dengan trigger, satu tabel rujukan, satu tabel tombstone, dua gerbang statis, satu job role-khusus baru, dan katalog yang harus diikuti setiap modul pereferensi di masa depan.
- Negatif: untuk koreksi HR, dokumen procurement, dan permintaan OMES 24 bulan tidak tercapai sampai retensi resource itu sendiri ada; jam populasi lama disuplai aplikasi dan tak dapat diverifikasi; legal hold per deskriptor atau seluruh tenant, bukan per resource type.

## Risiko

- **Bahaya fungsi definer.** Search path, penyimpangan kepemilikan, grant EXECUTE yang melebar. Mitigasi: `search_path` terpin, `security:readiness` mem-pin pemilik, ACL, `proconfig`, keanggotaan role pemilik kosong, dan probe yang menjalankan fungsi sebagai role yang salah.
- **Pereferensi non-FK yang tak dideklarasikan siapa pun.** Kolom procurement adalah contoh yang ada. Mitigasi: gerbang katalog; dan fungsi kelayakan adalah satu-satunya pembaca, sehingga pereferensi yang terlewat ditambahkan di satu tempat.
- **Bukti dihapus pada jam yang dilampaui sengketa.** 24 bulan dapat lebih pendek dari masa daluwarsa. Mitigasi: lantai resource, legal hold, digest tombstone; pemilik telah memutuskan angkanya (Keputusan pemilik 2 dan 3).
- **Jam baris terminal untuk baris lama** (bagian 3): `updated_at` yang dimundurkan sebelum perubahan ini tidak dapat dideteksi. Diterima dan dicatat.
- **Interaksi kunci.** Fungsi mengunci instance `FOR UPDATE`; trigger HR dan procurement mengambil `FOR SHARE` padanya. Purge dan penyelesaian instance yang sama berserial; instance terminal berumur 24 bulan tidak diselesaikan dalam praktik.
- **Pertumbuhan sampai diaktifkan.** Dengan job mati, tabel terus tumbuh. Laporan dry-run mengukurnya.

## Pertanyaan yang diajukan ke pemilik (semuanya terjawab, lihat Keputusan pemilik)

1. **Apakah 24 bulan adalah bawaan, atau langit-langit mutlak?** Inventaris (`legal-ledger-pii-inventory.md`, kelompok WF) menawarkan 1825 hari, 3650 hari, atau "ikuti sumber daya yang diatur", dan `data-lifecycle.md` memperingatkan bukti keuangan dan payroll berada di bawah kewajiban KUP. Tabel kelas menyatakan 24 bulan. **Rekomendasi:** baca sebagai **bawaan untuk resource tanpa kewajiban lebih panjang**, dan biarkan aturan pereferensi dan lantai per-resource (Keputusan pemilik 3) menimpanya. Ini pembacaan yang diimplementasikan ADR ini; bila pemilik bermaksud 24 bulan mutlak untuk bukti HR dan procurement, bagian 5 dan 6 berubah dan konsekuensi HR di atas berlaku.
2. **Bolehkah instance yang dirujuk koreksi HR, dokumen procurement, atau permintaan OMES dipurge sebelum baris perujuknya?** **Rekomendasi:** tidak (gagal-tertutup), sesuai desain. Bila ya untuk OMES, alternatifnya `SET NULL` setelah baris OMES terminal 24 bulan, diaudit; ADR ini tidak melakukannya tanpa jawaban eksplisit.
3. **Lantai mana per `resource_type`?** **Rekomendasi:** `hr_attendance_correction` dan `procurement_document` **120 bulan** (tepi atas jendela `financial_tax` repo, 3650 hari), `omes_operation_request` dan `omes_ai_egress_approval` 24 bulan. Pemilik, bersama penanggung jawab kewajiban pajak dan ketenagakerjaan, memutuskan; tabel di-seed migrasi, sehingga mengubahnya kelak adalah migrasi, bukan edit.
4. **Delegasi:** jam `COALESCE(revoked_at, effective_to) + 24 bulan`, ditahan selama ada decision atas-nama yang masih cocok. **Rekomendasi:** terima jam dan penahanan atas-nama; penahanan itu bagian yang tidak dinyatakan isu dan yang menjaga baris decision tetap bermakna.
5. **`facts`:** ditahan utuh sampai instance dipurge; tanpa jalur pseudonimisasi. **Rekomendasi:** terima, dan jadwalkan sampling PII (kunci `facts_schema` definisi yang benar-benar diterbitkan tenant, plus sampel nilai) sebagai isu tersendiri, karena jawabannya menentukan apakah sebuah resource type butuh lantai lebih pendek.
6. **Isi dan umur tombstone.** Digest baris decision, tanpa batas waktu. **Rekomendasi:** terima: ia tidak memuat data pribadi maupun teks bebas, dan satu-satunya bukti setelah purge. Alternatifnya (tanpa tombstone) membuat penghancuran tak dapat dibuktikan.
7. **Siapa yang boleh mengaktifkan job di produksi.** **Rekomendasi:** pemilik mengaktifkan `WORKFLOW_PURGE_ENABLED` per lingkungan **setelah** membaca laporan dry-run, dengan laporan dilampirkan pada catatan pengaktifan (EKS-19). Run commit pertama dibatasi pada satu tenant oleh flag eksplisit.

## Keputusan pemilik (2026-12-07)

Pemilik menjawab ketujuh pertanyaan pada 2026-12-07 (sekitar 16.45 WIB, dialog pilihan; tercatat di Issue #1818) dan memilih opsi yang direkomendasikan pada masing-masing:

1. **24 bulan adalah bawaan**, bukan langit-langit mutlak: aturan pereferensi dan lantai per-resource (keputusan 3) dapat memperpanjangnya.
2. **Instance yang dirujuk koreksi HR, dokumen procurement, atau permintaan OMES tidak dipurge** sebelum baris perujuknya (gagal-tertutup; tanpa `SET NULL` senyap).
3. **Lantai per `resource_type`:** `hr_attendance_correction` dan `procurement_document` 120 bulan; `omes_operation_request` dan `omes_ai_egress_approval` 24 bulan. Di-seed migrasi.
4. **Delegasi:** jam `COALESCE(revoked_at, effective_to)` ditambah 24 bulan, ditahan selama ada decision atas-nama yang cocok; delegasi tanpa akhir yang aktif tidak pernah dipurge.
5. **`facts`:** ditahan utuh sampai instance dipurge, tanpa jalur pseudonimisasi; sampling PII adalah isu tersendiri.
6. **Tombstone:** digest baris decision, disimpan tanpa batas waktu.
7. **Mengaktifkan job di produksi:** pemilik mengaktifkannya per lingkungan setelah membaca laporan dry-run; run commit pertama dibatasi pada satu tenant.

Implementasi mengikuti irisan bagian 12, masing-masing PR sendiri; perubahan ADR ini sendiri tanpa kode dan tanpa migrasi.

## Catatan implementasi (irisan S2, Issue #1818)

Dicatat setelah audit independen S2; keputusan di atas tidak berubah.

- **Instance tidak dikunci `FOR UPDATE`.** Bagian 2 menyebut fungsi purge mengunci instance `FOR UPDATE`; itu butuh hak UPDATE dan pemilik purge tidak boleh memilikinya. Fungsi mengambil advisory lock transaksi per instance (purger bersamaan berantre) dan tidak memegang kunci baris.
- **Apa yang menutup balapan dengan perujuk terlambat.** "Pemeriksaan terakhir" sebelum DELETE instance hanya mempersempit jendela dan tidak menutup apa pun. Baris perujuk yang di-commit sesi lain setelah pemeriksaan itu dihentikan dua lapis, masing-masing dibuktikan sendiri oleh tes dua koneksi: (1) guard BEFORE DELETE instance (`sql/793`) menyala setelah DELETE menunggu kunci baris yang diambil pemeriksaan foreign key INSERT perujuk, lalu mengevaluasi ulang kelayakan dengan snapshot baru (READ COMMITTED), sehingga menolak (SQLSTATE 55000); (2) sejak `sql/796` dan `sql/797` keempat kunci OMES ke instance adalah NO ACTION tervalidasi seperti HR, sehingga foreign key menolak (23503) alih-alih meng-NULL-kan kolom. Sebelum `sql/796` hanya lapis 1 yang berdiri dan mutasinya membuat purge berhasil serta meng-NULL-kan kolom OMES diam-diam. `security:readiness` mem-pin setiap kunci ke instance sebagai NO ACTION tervalidasi. Konsekuensi bagian 5 tetap: baris OMES tak pernah kehilangan instance-nya diam-diam.
- **Poison pill.** Kolom tombstone dibatasi (`resource_type` 1 sampai 100, `resource_id` 1 sampai 200 karakter) sedangkan kolom instance tidak. `awcms_workflow_purge_candidates` tak pernah mengusulkan instance yang tak dapat di-tombstone, sehingga tak dapat melaparkan antrean; purge langsung atasnya melempar dan tidak menghapus apa pun.
- **`search_path` definer** adalah `public, pg_temp`, pin tepat yang diminta `security:readiness` (X3, `schema-create-and-tenant-policy-readiness`) untuk setiap fungsi `SECURITY DEFINER`; `pg_catalog` tetap dicari lebih dulu secara implisit. Fungsi trigger dan fungsi SECURITY INVOKER tahap ini tetap `pg_catalog, public, pg_temp`.
- **Untuk job S3.** Satu transaksi per instance, READ COMMITTED (bawaan). Perlakukan SQLSTATE 55000 (guard menolak: instance tak lagi layak) dan 40001 (purge me-rollback dirinya) sebagai "lewati dan coba lagi pada run berikutnya", bukan kegagalan; 23503 juga. Satu instance gagal tak pernah menghentikan yang lain atau tenant lain.
- **Prasyarat S5**, dibuat sebagai isu terpisah: legal hold tak boleh dapat dihapus atau ditulis ulang `awcms_app` (#1918), dan dokumen pengadaan draft tak boleh menancapkan instance workflow sembarang (#1919).

## Catatan implementasi (irisan S3, Issue #1818)

Dicatat bersama perubahan S3 (`sql/947`, `scripts/workflow-purge.ts`); keputusan di atas tidak berubah.

- **Role job memegang tiga hal lebih banyak daripada "EXECUTE pada dua fungsi dan tanpa hak tabel sama sekali"** (bagian 2), tiga hal yang sama yang dipegang setiap job role-dedicated di repo ini: `SELECT (id)` pada `awcms_tenants` (ia menelusuri setiap tenant, apa pun statusnya), INSERT kedua belas kolom audit yang dibatasi kebijakan RESTRICTIVE (modul `workflow`, aksi `purge`, tipe resource `workflow_purge`, pesan konstan, tanpa aktor, tanpa resource id, correlation id yang NULL atau UUID, atribut yang persis tujuh penghitung, masing-masing bilangan bulat non-negatif paling banyak sembilan digit), dan batas sesi role dedicated. Ia tetap tidak punya hak apa pun pada tabel workflow, legal hold, atau tombstone. `security:readiness` mem-pin daftar kolom persis, kebijakan, dan batas itu, dan sebuah uji memperlihatkan tiap pelebaran menjadi merah.
- **Jam hold (Issue #2107).** Fungsi kelayakan membandingkan `starts_at` hold dengan `now()`; hold yang commit setelah transaksi purge dimulai tetapi sebelum ia mengambil kunci retensi bersama terlewat. Kini ia membandingkan dengan `clock_timestamp()`. Pembungkus mengambil kunci bersama lebih dulu, sebagai pernyataan terpisah dalam transaksi yang sama dengan pemanggilan, dan `tests/legal-hold-sweep-serialization.test.ts` menamai keduanya. Dibuktikan uji dua sesi yang gagal bila `now()` dikembalikan.
- **Kursor.** Fungsi kandidat mendapat `(p_after_completed_at, p_after_id)`, keduanya default NULL, sehingga backlog tertahan tidak dievaluasi ulang tiap pemindaian dan kandidat yang belum bisa dipurge tidak membuat kelaparan yang di belakangnya. Job menggeser kursor melewati setiap kandidat yang dilihat sebuah pass dan mulai lagi dari awal pada run berikutnya.
- **Dua kunci, dry run bawaan.** `--commit` dan `WORKFLOW_PURGE_ENABLED` bagian 10 keduanya wajib untuk menghapus; `--commit` tanpa gerbang ditolak dengan exit 1; `--tenant=<uuid>` membatasi satu run pada satu tenant (keputusan pemilik 7). Baris crontab dikirim dikomentari.
- **Yang belum dilaporkan dry run S3.** Bagian 10 meminta rincian hitungan layak menurut perujuk, lantai, legal hold dan keputusan on-behalf. Role job tidak punya hak tabel untuk membacanya, sehingga rincian itu butuh fungsi definer teruji ketiga; S3 hanya melaporkan hitungan layak dan instan penyelesaian tertua. Sisa untuk S5, bersama masa tenggang setelah legal hold dilepas (komentar di Issue #1818 setelah audit PR #1920) dan pengaktifan oleh pemilik.
- **Baris audit** ditulis dalam transaksi sendiri setelah purge ter-commit: insert audit yang gagal tidak bisa membatalkan penghapusan yang tak terpulihkan, sehingga ia dicatat dan membuat run `partial`.

## Amandemen

- **2026-12-17 (Issue #1818, keputusan pemilik).** Legal hold yang dilepas kurang dari 30 hari lalu, menurut `released_at` yang dicap database, masih menahan purge (masa tenggang yang diminta audit keamanan PR #1920). 30 hari yang sama berlaku untuk hold `active` yang `ends_at`-nya sudah lewat: ia menahan sampai 30 hari setelah `ends_at`. Kedua aturan adalah `interval '30 days'` pada fungsi kelayakan (`sql/956`) dan berlaku untuk instance maupun delegasi. Irisan delegasi S4 (bagian 8) dikirim pada perubahan yang sama, dengan trigger penjaga yang membuat jam delegasi tidak dapat diatur penulis mana pun. Isi ADR di atas tidak ditulis ulang.
- **2026-12-17 (Issue #1818, persiapan S5).** Rincian dry run yang diminta bagian 10 hadir di `sql/957`: fungsi definer teruji ketiga, `awcms_workflow_purge_dry_run_breakdown(tenant)`, hanya-baca, pemilik NOLOGIN yang sama, EXECUTE hanya untuk role job, menolak tenant selain tenant transaksi, mengembalikan hitungan saja. `workflow:purge` tanpa `--commit` mencetaknya per tenant dan total (lantai, perujuk per jenis, legal hold beserta masa tenggang, tidak dapat ditombstone, layak; delegasi dikutip, ditahan, layak). Pemisahan per `resource_type` pada bagian 10 tidak dilaporkan: fungsi tidak mengembalikan konten, dan `resource_type` adalah teks yang ditulis pemanggil. "Dirujuk" ditanyakan ke `awcms_workflow_instance_referenced` (sumber tunggal; keempat jenis yang dikenal adalah tambahan non-eksklusif dan `heldByOtherReferrer` menangkap yang datang kemudian). Pemindaian dibatasi: `p_row_cap` instance selesai dan delegasi berakhir tertua (bawaan 1000, dijepit 1..5000, job memakai 20 x 50 seperti pemindaian kandidatnya), tenant yang lebih besar dilaporkan sebagai batas bawah, dan kegagalan rincian tidak pernah mengubah status job atau exit code. Catatan "Yang belum dilaporkan dry run S3" di atas digantikan baris ini; jalur commit dan pengaktifan oleh pemilik tidak berubah.
- **2027-01-01 (Issue #1397, keputusan pemilik).** Riwayat workflow disimpan **1.825 hari**, bukan 24 bulan. Pemilik menyetujui periode itu pada 2026-12-31 (bersama periode retensi lain di Issue #1397) dan menegaskan pada 2027-01-01 bahwa ia berlaku untuk riwayat workflow dan mengamandemen ADR ini. Ia berlaku untuk instance selesai (jam `COALESCE(completed_at, updated_at)`) dan untuk delegasi (jam `COALESCE(revoked_at, effective_to)`), yang oleh ADR ini diikat ke 24 bulan yang sama (keputusan pemilik 4). Lantai resource tetap hanya memperpanjang: yang lebih lama antara 1.825 hari dan lantai yang berlaku, sehingga `hr_attendance_correction` dan `procurement_document` tetap 120 bulan, dan baris 24 bulan kedua tipe OMES tidak lagi berpengaruh. Selebihnya tidak berubah: aturan perujuk, legal hold dengan masa tenggang 30 hari, role, grant, trigger dan lantai RESTRICTIVE, tombstone, dan job yang dikirim mati. `sql/1480` mengganti dua fungsi kelayakan, dua pemindaian kandidat, dan rincian dry run (dua kolom `_24m`-nya kini `_period`). Di mana pun teks di atas menyebut 24 bulan sebagai bawaan, baca 1.825 hari; badan ADR tidak ditulis ulang, dan judul serta nama berkas mempertahankan angka aslinya.

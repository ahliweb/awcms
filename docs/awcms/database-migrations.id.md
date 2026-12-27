🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](database-migrations.md)

<!-- i18n-source-hash: sha256:92a4010781657b8e1f9c5331f11e12ff489387b0ad5d7648a069ccdf818fae58 -->

# Database Migration Runner

> **Status dokumen (AWCMS).** Mekanisme runner migrasi ini diwarisi
> langsung dari base teknis `awcms-mini` (Issue 0.2 di repo asal) dan
> belum diadaptasi/diverifikasi ulang di repo AWCMS — belum ada migrasi
> domain ERP yang ditulis. Konvensi di bawah adalah standar yang berlaku
> begitu migration pertama modul ERP ditambahkan.

Dokumen ini mencatat runner migrasi PostgreSQL AWCMS.

## Langkah 0 — ambil DAN verifikasi backup

Berlaku untuk setiap environment bersama — produksi, dan environment
kedua apa pun yang seseorang dirikan di sampingnya. Bukan
saran, melainkan langkah pertama: migrasi di repo ini **forward-only**
(tidak ada `down`), jadi satu-satunya jalur pembatalan yang nyata adalah
restore. Backup yang belum pernah diuji-restore bukan jalur pembatalan —
ia hanya berkas.

```bash
# 1. ambil backup (custom format + sidecar sha256, diverifikasi saat itu juga)
DATABASE_URL=<url owner/privileged> \
BACKUP_DIR=/var/backups/awcms \
./deploy/backup/backup-postgres.sh

# 2. buktikan dump itu benar-benar bisa di-restore — drill verify-only:
#    restore ke database sekali-pakai, diperiksa, lalu di-DROP.
#    Tanpa --target skrip ini TIDAK PERNAH menyentuh database live.
DATABASE_URL=<url owner/privileged> \
./deploy/backup/restore-postgres.sh /var/backups/awcms/awcms_<db>_<timestamp>.dump
```

Langkah 2 tidak opsional. `backup-postgres.sh` hanya membuktikan berkasnya
terbaca; `restore-postgres.sh` yang membuktikan isinya kembali menjadi
database — termasuk bahwa tabel ber-`FORCE ROW LEVEL SECURITY` selamat
melewati round-trip. Isolasi tenant yang hilang saat restore adalah
kegagalan senyap: semuanya tampak sehat, tak ada satu pun tenant yang
terpisah.

Database PostgreSQL di sini adalah container yang dikelola Coolify tanpa
port ter-publish, jadi kedua skrip dijalankan sebagai container one-shot
yang berbagi network namespace container DB — pola yang sama persis
dengan menjalankan migrasi itu sendiri (lihat
[`environments.md`](environments.md) §Menjalankan migrasi, dan header
komentar di masing-masing skrip untuk perintah `docker run` lengkapnya).

Catat nama berkas dump, `sha256`-nya, dan waktu drill di catatan deploy —
itulah bukti yang diminta
[`production-preflight-runbook.md`](production-preflight-runbook.md)
Stage 2 sebelum `--backup-verified` boleh dipakai.

> Enkripsi at-rest dan manifest bertanda tangan HMAC yang disebut runbook
> itu **belum ada**; kedua skrip menolak jalan (bukan diam-diam
> mengabaikan) bila variabel kuncinya diset, supaya tak ada yang mengira
> dump polos itu terenkripsi.

## Perintah

```bash
DATABASE_URL=postgres://awcms:awcms_password@localhost:5432/awcms bun run db:migrate
```

`DATABASE_URL` wajib berasal dari environment. Jangan commit `.env`, dump database, atau kredensial production.

## Kontrak runner

- Runtime memakai Bun melalui `bun scripts/db-migrate.ts`.
- Driver memakai `Bun.SQL`, bukan `pg` atau adapter Node.js.
- File migrasi dibaca dari `sql/` dan diurutkan berdasarkan nilai numerik awalan mereka, dengan nama file lengkap sebagai tie-break (lihat ADR-0130, Issue #911).
- Nama file wajib mengikuti `NNN_awcms_<area>_<description>.sql` atau `NNNN_awcms_<area>_<description>.sql`. Berkas baru memakai nomor di atas nomor tertinggi di `sql/`; tidak ada pita yang dicadangkan, dan area pada namanya menunjukkan pemilik berkas (ADR-0130, diamendemen 2026-12-27). Tepat tiga atau empat digit; awalan lima-digit dan dua-digit ditolak, begitu pula satu nomor yang ditulis dalam dua lebar (`0100_` di samping `100_`).
- Runner memastikan tabel `awcms_schema_migrations` tersedia.
- Migration yang sudah tercatat akan di-skip.
- Checksum SHA-256 disimpan untuk setiap migration yang applied.
- Jika migration yang sudah applied berubah, runner berhenti dan meminta migration baru.
- Setiap migration baru dijalankan dalam transaction runner; wrapper `BEGIN; ... COMMIT;` luar boleh ada pada file lama dan akan dilepas sebelum eksekusi.
- Runner menyetel `lock_timeout = 5s` dan `statement_timeout = 15min` pada sesinya sendiri, tepat setelah advisory lock diambil — bukan tanggung jawab operator di command line. `lock_timeout` mencegah satu DDL yang menunggu `ACCESS EXCLUSIVE` mengantrikan seluruh request di belakangnya (cara paling umum sebuah `ALTER TABLE` "cepat" menjatuhkan situs); `statement_timeout` memberi batas atas pada backfill yang meleset. Migration yang memang butuh lebih lama menyatakannya sendiri dengan `SET LOCAL statement_timeout` di dalam berkasnya, sehingga niat itu terbaca di tempat reviewer melihatnya.
- Error menghentikan proses dengan exit code non-zero.
- Pesan error tidak mencetak nilai `DATABASE_URL`.

## Alur

```mermaid
flowchart TD
  A[Baca sql/*.sql] --> B[Validasi nama file]
  B --> C[Hitung checksum]
  C --> D[Ambil advisory lock]
  D --> E{Sudah tercatat?}
  E -- Ya --> F{Checksum sama?}
  F -- Ya --> G[Skip]
  F -- Tidak --> H[Stop non-zero]
  E -- Tidak --> I[Jalankan dalam transaction]
  I --> J[Catat name + checksum]
  J --> K[Lanjut]
  G --> K
```

## Aturan membuat migration baru

1. Tambahkan file baru di `sql/` dengan nomor berikutnya.
2. Jangan edit migration yang sudah pernah applied di environment bersama atau production.
3. Jangan menaruh secret, dump data customer/finansial/payroll, atau nilai environment nyata di SQL.
4. Schema tenant-scoped (termasuk entitas ERP: ledger, inventory, procurement, manufacturing, HR/payroll) wajib mengikuti standar PostgreSQL + RLS pada dokumen governance/ADR terkait (lihat ADR-0001 dan ADR foundation lain yang akan menyusul untuk RLS/RBAC-ABAC).
5. Resource yang bisa dihapus wajib memakai kolom soft delete sesuai standar ADR soft-delete/immutability yang diwarisi dari base.
</content>
6. Setiap trigger function (`RETURNS trigger`) dan setiap fungsi `SECURITY DEFINER` wajib berakhir dengan `SET search_path = pg_catalog, public, pg_temp` (Issue #1046). `awcms_app` dan `awcms_worker` memegang `TEMP`, dan PostgreSQL mencari schema temp _sebelum_ `public` untuk nama relasi tanpa schema, sehingga sebuah role bisa `CREATE TEMP TABLE` bayangan bernama sama dan menyuapi guard dengan baris palsu. `pg_temp` harus disebut, dan di posisi terakhir: `SET search_path = public` saja tidak menolong. Taruh klausa itu pada `CREATE`, dan ulangi di setiap `CREATE OR REPLACE` (yang mengganti seluruh definisi, termasuk `SET`); atau tambahkan `ALTER FUNCTION … SET search_path = …` di migration berikutnya. `bun run db:function-search-path:check` melipat `sql/` secara berurutan, menilai definisi AKHIR tiap fungsi, dan menjadi bagian dari `bun run check`; `tests/integration/function-search-path.integration.test.ts` memeriksa `pg_proc.proconfig` pada database yang sudah dimigrasi.
7. Foreign key baru antara dua tabel ber-tenant (keduanya punya `tenant_id`; parent bukan `awcms_tenants`) wajib komposit, `FOREIGN KEY (tenant_id, <kolom>) REFERENCES <parent> (tenant_id, id)` (parent memerlukan `UNIQUE (tenant_id, id)`), atau dipasangkan dengan trigger same-tenant (preseden: `sql/327`). `<kolom> REFERENCES <parent> (id)` polos hanya membuktikan parent ada, bukan bahwa ia milik tenant yang sama. `tests/integration/tenant-scoped-foreign-keys.integration.test.ts` membaca `pg_constraint` pada database yang sudah dimigrasi dan gagal untuk setiap kunci kolom-tunggal berbentuk itu yang tidak ada di `scripts/lib/tenant-scoped-fk-ledger.ts`. Ledger memuat kunci yang ada hari ini (masing-masing hanya ditulis setelah aplikasi me-resolve parent di dalam tenant pemanggil; `tests/integration/cross-tenant-parent-reference.integration.test.ts` mengunci jalur prioritas) dan hanya mengecil: hapus entri pada perubahan yang sama dengan migrasi kuncinya, karena entri basi juga gagal. Referensi lintas-tenant yang disengaja memerlukan entri ledger berklasifikasi `cross-tenant-by-design` dengan alasan tertulis. Issue #1747 memperluas katalog: `tests/integration/tenant-fk-catalogue.integration.test.ts` (logikanya di `scripts/lib/tenant-fk-catalogue.ts`) juga gagal untuk tabel tanpa pemilik di `scripts/lib/table-ownership-registry.ts`, untuk foreign key yang pasangan pemiliknya (modul child ke modul parent, parent bukan `awcms_tenants`) tidak ada di `CROSS_OWNER_FK_PAIRS`, dan untuk `ON DELETE CASCADE` lintas pemilik tanpa entri beralasan di `CASCADE_EXCEPTIONS`; tabel baru karena itu butuh entri registry-nya dalam perubahan yang sama dengan migrasinya.
8. Memigrasikan key satu kolom yang ada menjadi komposit (Issue #1640) adalah tiga migrasi, karena runner menahan lock sebuah berkas sampai akhir transaksinya sehingga tidak bisa `CREATE INDEX CONCURRENTLY`: (1) parent mendapat `UNIQUE (tenant_id, id)` lewat `CREATE UNIQUE INDEX` (lock SHARE: baca jalan terus, tulis ke parent itu menunggu) lalu `ADD CONSTRAINT … UNIQUE USING INDEX` (ACCESS EXCLUSIVE hanya untuk katalog); (2) key child ditambahkan `NOT VALID` (SHARE ROW EXCLUSIVE, tanpa scan; mulai saat ini setiap baris baru atau yang diubah diperiksa); (3) berkas terpisah menjalankan `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE: tidak menghalangi baca maupun tulis) agar scan tidak berjalan di dalam lock yang lebih kuat. Key nullable memakai `ON DELETE SET NULL (col)` (PostgreSQL 15+) agar `tenant_id` tidak pernah di-null; key non-null mempertahankan aksi key lama. Key satu kolom TIDAK dihapus pada rilis yang sama (ia cadangan). Begitu kembaran komposit-nya TERVALIDASI, kedua gerbang (`tests/integration/tenant-scoped-foreign-keys.integration.test.ts` dan gerbang katalog, `hasValidatedCompositeTwin` di `scripts/lib/tenant-fk-catalogue.ts`) menganggapnya terlindungi, sehingga entri ledger-nya dihapus dalam perubahan YANG SAMA dengan penambahan kembarannya (entri sisa gagal, ledger hanya menyusut), dan menjatuhkan atau membatalkan validasi sebuah kembaran memerahkan gerbang; penghapusan key satu kolom di kemudian hari tidak perlu mengubah ledger. `VALIDATE` yang gagal berarti ada baris yang menunjuk parent tenant lain: perbaiki atau null-kan sebagai pemilik tabel, jangan menjatuhkan key demi lolos. Fase 1 adalah `sql/540`-`sql/542` (sembilan key lintas-modul: `awcms_abac_decision_logs.tenant_user_id`, `awcms_engagement_source_domains.tenant_domain_id`, `awcms_hr_attendance_corrections.workflow_instance_id`, `awcms_news_portal_ad_placements.media_object_id`, `awcms_omes_ai_egress_approvals.requested_by_tenant_user_id` dan `.workflow_instance_id`, `awcms_omes_operation_requests.workflow_instance_id`, `awcms_visit_events.identity_id`, `awcms_visitor_sessions.identity_id`); rollback sebuah fase adalah menjatuhkan key child-nya (key satu kolom tetap melindungi dari parent yang tidak ada), dan fase identity wajib digladi dulu di salinan produksi hasil restore (Step 0 di atas) karena menyentuh tabel yang jauh lebih besar. `tests/integration/tenant-scoped-composite-fk-phase1.integration.test.ts` mengunci tiap key (tervalidasi, aksi ON DELETE, insert dan update lintas-tenant ditolak oleh key itu sendiri). Fase 2 adalah `sql/780`-`sql/782` (lima belas key satu kolom modul comments, 6, dan modul blog_content, 9; semuanya NO ACTION, semua kolom child sudah ber-index sehingga tanpa index baru): `tests/integration/tenant-scoped-composite-fk-phase2.integration.test.ts` mengunci semuanya dan membuktikan, atas katalog sungguhan, bahwa menjatuhkan atau membatalkan validasi satu key memerahkan gerbang katalog. Fase 3 adalah `sql/700`-`sql/702` (sepuluh key satu kolom, masing-masing di dalam satu modul: sync_storage 4 (`node_id` pada `awcms_sync_inbox`, `awcms_sync_push_batches`, `awcms_sync_conflicts`, `awcms_object_sync_queue`), reporting 1 (`awcms_reporting_export_runs.scheduled_export_id`), theming 2 (`awcms_theming_tenant_state.active_version_id`, `awcms_theming_preview_sessions.version_id`) dan profile_identity 3 (`awcms_profiles.merged_into_profile_id`, `awcms_profile_identifiers.profile_id`, `awcms_profile_entity_links.profile_id`); semuanya NO ACTION, semua kolom child sudah ber-index sehingga tanpa index baru; tiga parent mendapat `UNIQUE (tenant_id, id)` di `sql/700` dan `awcms_profiles` sudah memilikinya sejak `sql/174`): `tests/integration/tenant-scoped-composite-fk-phase3.integration.test.ts` mengunci semuanya dengan bukti mutasi yang sama seperti fase 2. Fase 3 hanya expand: key satu kolom tidak di-drop. Fase 4 adalah `sql/703`-`sql/705` (tiga key satu kolom, masing-masing di dalam satu modul: identity_access 1 (`awcms_role_permissions.role_id`), email 1 (`awcms_email_delivery_attempts.message_id`) dan omes 1 (`awcms_omes_jobs.operation_request_id`, satu-satunya SET NULL: kembarannya `ON DELETE SET NULL (operation_request_id)`); dua lainnya NO ACTION; semua kolom child sudah ber-index sehingga tanpa index baru; dua parent mendapat `UNIQUE (tenant_id, id)` di `sql/703` (`awcms_email_messages`, `awcms_omes_operation_requests`) sedangkan `awcms_roles` sudah memilikinya): `tests/integration/tenant-scoped-composite-fk-phase4.integration.test.ts` mengunci semuanya dengan bukti mutasi yang sama seperti fase 2, ditambah perilaku `SET NULL (col)`. Dari tabel fase 4 hanya `awcms_email_messages` dan `awcms_email_delivery_attempts` yang besar: membangun index parent `sql/703` menahan lock SHARE pada `awcms_email_messages` selama satu scan tabel, dan `VALIDATE` key delivery-attempt di `sql/705` adalah scan yang panjang (tidak menghalangi baca maupun tulis). Fase 4 juga hanya expand: key satu kolom tidak di-drop, dan kelompok identity serta workflow masih tersisa (kelompok identity tetap memerlukan gladi di salinan produksi). Fase 4 sengaja tidak memuat dua key tabel legacy yang sudah pensiun `awcms_access_assignments` (`role_id` dan `tenant_user_id`): ia adalah riwayat baca-saja sejak `sql/103` (ADR-0079), dan backfill ADR-0078 meninggalkan baris legacy yang menamai role atau subjek tenant lain (dikunci `tests/integration/access-policy-equivalence.integration.test.ts`), sehingga key komposit akan ditolak oleh VALIDATE-nya sendiri pada database berisi. Keduanya tetap di ledger beserta alasannya; pembersihan baris itu yang ditinjau harus diputuskan lebih dulu sebelum keduanya bisa pindah (keputusan terbuka). Fase 5 adalah `sql/706`-`sql/708` (seluruh kelompok domain events, empat key satu kolom di dalam satu modul domain_event_runtime: `awcms_domain_event_deliveries.event_id` dan `.replay_of_delivery_id`, `awcms_domain_event_replays.original_delivery_id` dan `.replay_delivery_id`; keempatnya NO ACTION, dibaca dari katalog hasil migrasi sebelum kembarannya ditulis, dan kembarannya juga NO ACTION; `replay_of_delivery_id` yang nullable sengaja TIDAK memakai `SET NULL (col)` karena key lamanya tidak men-set null; semua kolom child sudah ber-index sehingga tanpa index baru; dua parent mendapat `UNIQUE (tenant_id, id)` di `sql/706`: `awcms_domain_events` dan `awcms_domain_event_deliveries`): `tests/integration/tenant-scoped-composite-fk-phase5.integration.test.ts` mengunci semuanya dengan bukti mutasi yang sama seperti fase 2 dan menjalankan purge retensi delivery yang sebenarnya sebagai `awcms_worker` untuk menunjukkan urutan dan privilege-nya tidak berubah (purge hanya menghapus delivery settled yang tidak dinamai baris replay maupun anak replay; event dan replay tidak pernah dihapus, dan pemeriksaan foreign key berjalan sebagai pemilik tabel sehingga tidak ada role yang butuh privilege baru). Inilah dua tabel terbesar di seri ini: `sql/706` membangun index parent dengan lock SHARE sehingga setiap append domain event (dan setiap tulis delivery) menunggu satu scan tabel. Pernyataannya memakai `IF NOT EXISTS` agar operator dapat membangun lebih dulu index bernama sama dengan `CREATE UNIQUE INDEX CONCURRENTLY` di luar migrasi dan migrasi hanya memasang constraint-nya; `sql/707` mengambil SHARE ROW EXCLUSIVE pada tiga tabel hanya untuk perubahan katalog (`lock_timeout` 5 dtk me-rollback bila ada penulis panjang yang terbuka, aman diulang) dan `VALIDATE` di `sql/708` memindai tabel (tidak menghalangi baca maupun tulis; jalankan satu per satu manual tanpa `statement_timeout` bila terkena batasnya). Fase 5 juga hanya expand: key satu kolom tidak di-drop.
9. Penulis tabel lead di luar aplikasi (Issue #1674, `sql/721`). Guard tertunda "lead berada di tahap converted jika dan hanya jika punya konversi hidup" (`awcms_crm_leads_conversion_consistency_guard`) adalah `SECURITY DEFINER`, dimiliki role NOLOGIN `awcms_crm_lead_consistency`, dan berjalan saat COMMIT. Ia menolak (`42501`) baris yang tenant-nya bukan `app.current_tenant_id`, juga setelan kosong atau tak ada. Jadi SETIAP sesi yang menulis `awcms_crm_leads` atau `awcms_crm_lead_conversions` di luar aplikasi (skrip operator, sesi superuser, migrasi ber-DML, restore data-saja) harus menjalankan `SELECT set_config('app.current_tenant_id', '<uuid tenant>', true)` di dalam transaksi, untuk tenant setiap baris yang ia tulis, sebelum commit; bila tidak, COMMIT gagal tertutup. Restore membutuhkan role `awcms_crm_lead_consistency` sudah ada di klaster tujuan (restore tanpa skema atau tanpa globals harus membuatnya: `CREATE ROLE awcms_crm_lead_consistency NOLOGIN NOSUPERUSER NOBYPASSRLS`, lalu grant dari `sql/721`); restore yang memutar ulang migrasi mendapatkannya dari `sql/721`. Hal yang sama berlaku untuk dua role pemilik INTAKE lead milik dispatcher event (`sql/720`, `sql/945`): `awcms_crm_lead_intaker` (formulir website) dan `awcms_crm_lead_inbound_intaker` (pesan masuk, role-nya sendiri) masing-masing harus ada di klaster tujuan, NOLOGIN, NOSUPERUSER, NOBYPASSRLS, tanpa anggota, dengan hak per kolom dan lantai RESTRICTIVE yang persis seperti migrasinya, dan masing-masing harus memiliki fungsinya (`awcms_crm_lead_website_intake`, `awcms_crm_lead_inbound_intake`); restore tanpa globals membuatnya dengan `CREATE ROLE <nama> NOLOGIN NOSUPERUSER NOBYPASSRLS` sebelum grant dan kepemilikan dipulihkan, dan `bun run security:readiness` ("Lead intake writers") harus lulus sesudahnya. Produksi harus PostgreSQL 17 atau lebih baru (perilaku diuji pada 18).
10. Policy pada migrasi bernomor `983` atau lebih menulis setelan sesi sebagai subquery skalar, `(SELECT current_setting('app.current_tenant_id')::uuid)`, bukan `current_setting(...)` telanjang (Issue #2003). Pemanggilan telanjang dievaluasi per baris bila planner tidak dapat melipatnya menjadi kondisi indeks (sequential scan besar: sekitar 450 ms berbanding sekitar 115 ms per 2.000.000 baris pada pengukuran di #2003); dengan indeks `(tenant_id, ...)` kedua bentuk berada dalam derau. Ini aturan performa, bukan keamanan, dan hanya berlaku untuk migrasi baru: policy yang ada tidak ditulis ulang (tanpa `ALTER POLICY` massal), sehingga dua gaya hidup berdampingan. `bun run db:rls-policy-wrapper:check` memberi peringatan (exit 0; `--strict` gagal) untuk policy baru yang tidak mengikutinya. Karena `security:readiness` mengunci ekspresi isolasi tenant hasil deparse pada setiap tabel `FORCE` (`CANONICAL_TENANT_ISOLATION_EXPRESSIONS`), tabel pertama yang memakai pembungkus harus menambahkan ejaan `pg_get_expr`-nya ke daftar itu dalam PR yang sama, dibaca dari basis data sementara, bukan ditebak.

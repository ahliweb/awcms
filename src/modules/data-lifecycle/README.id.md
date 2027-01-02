🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:3dafe05b7be400a1ca01b249d5f9281b98557f8e131bc11f86d9d2386aec0fd9 -->

# Data Lifecycle

Di-port dari awcms-micro Issue #745 (ADR-0037). `type: "system"` — modul System
Foundation selapis dengan `logging`/`sync_storage`/
`visitor_analytics`: infrastruktur tata kelola platform yang mekanismenya dipakai
bersama setiap tenant, bukan fitur bisnis yang menghadap tenant.

## Kenapa modul ini ada

Base ini sudah punya beberapa job retensi/purge spesifik-sumber-daya
(`logs:audit:purge`, `analytics:purge`, ...), masing-masing merakit sendiri
semantik retensi, batching, dan jejak auditnya. Semakin banyak tabel bervolume
tinggi menumpuk, pola itu tidak berskala — setiap modul menurunkan ulang
pertanyaan tata kelola yang sama (berapa lama data disimpan, apakah diarsipkan
sebelum dihapus, bagaimana legal hold berinteraksi dengan purge, bagaimana
membatch dengan aman) dengan cara yang sedikit berbeda-beda.

Modul ini menambahkan **registry yang dikontribusikan modul** (kontrak statis,
kode-saja, yang dideklarasikan tiap modul pemilik tentang tabel bervolume
tingginya sendiri) plus **engine lifecycle yang aman** (perencanaan dry-run,
archive/purge terbatas, legal hold) yang bekerja di atas kontrak itu — tidak
pernah langsung di atas schema modul lain.

## Yang TIDAK dilakukan modul ini

- **Memiliki tabel modul lain.** Sesuai ADR-0013 §6 ("no shared-table write"),
  `data_lifecycle` tidak pernah menulis ke `awcms_audit_events`,
  `awcms_visit_events`, atau tabel modul lain mana pun secara langsung. Ia
  memiliki tepat empat tabel miliknya sendiri (di bawah).
- **Menduplikasi mekanisme purge yang sudah ada.** Tabel dengan deskriptor
  `executionMode:
"delegated"` (mis. `logging.audit_events`) tetap memakai job yang sudah ada
  (`bun run logs:audit:purge`) sebagai satu-satunya pemutasi — modul ini hanya
  membacanya untuk visibilitas backlog dry-run. Tetapi fungsi purge MILIK
  adopter delegated itu sendirilah titik penegakan legal-hold yang sebenarnya
  (lihat Legal hold di bawah).
- **Menetapkan satu periode retensi legal universal.** Setiap deskriptor
  mendeklarasikan `retentionClass`/batasnya sendiri.
- **Mengotomasi partisi.** `partition.eligible` semata metadata
  panduan/runbook — tidak ada deskriptor yang memicu migrasi
  `CREATE TABLE ... PARTITION OF` sungguhan.

## Kontrak deskriptor (`HighVolumeTableDescriptor`)

Didefinisikan di `src/modules/_shared/module-contract.ts` (berdampingan dengan
`ModulePermissionDescriptor`/`ProjectionDescriptor`/dst. — bentuk "modul
mendeklarasikan array-nya sendiri, satu agregator terpusat membaca
`listModules()`" yang sama). Sebuah modul mengontribusikan satu entri per tabel
bervolume tinggi di array `dataLifecycle` pada `module.ts` miliknya:

```ts
dataLifecycle: [
  {
    key: "logging.audit_events", // "<ownerModuleKey>.<tableShortName>", unik
    tableName: "awcms_audit_events",
    ownerModuleKey: "logging", // wajib sama dengan key modul ini sendiri
    scope: "tenant", // "tenant" | "global"
    cursorColumn: "created_at", // kolom batching/pengurutan
    retentionClass: "audit_security",
    retentionMinDays: 365,
    retentionMaxDays: 1825,
    defaultRetentionDays: 730,
    partition: { eligible: true, granularity: "monthly", rationale: "..." },
    archive: { archivable: false, rationale: "..." },
    deletion: { mode: "hard_delete", rationale: "..." },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [{ columns: ["tenant_id", "created_at"], purpose: "..." }],
    batchLimit: 5000,
    backupRestoreNotes: "...",
    executionMode: "delegated",
    existingAdopter: {
      jobCommand: "bun run logs:audit:purge",
      purgeFunctionRef:
        "src/modules/logging/application/audit-purge.ts#purgeExpiredAuditEvents",
      description: "..."
    }
  }
];
```

Ini adalah **metadata tepercaya yang hanya hidup di kode** — tidak pernah
dikendalikan tenant/request, tidak pernah diduplikasi ke tabel setelan yang bisa
diubah.

### `executionMode`: `"delegated"`, `"generic"`, dan `"definer"`

- **`"delegated"`** — modul pemilik sudah punya fungsi/job purge rakitan
  tangannya sendiri. Engine `data_lifecycle` boleh MEMBACA tabel itu untuk
  penghitungan dry-run (aman, baca-saja) tetapi tidak pernah memutasinya. Wajib
  ber-`existingAdopter`.
- **`"generic"`** — belum ada mekanisme; modul pemilik meng-opt-in-kan tabelnya
  ke eksekusi archive/purge terbatas milik `data_lifecycle`, memakai HANYA
  metadata yang dideklarasikan di sini (nama tabel/tenant/kolom cursor, batas
  batch, dan baris mana yang boleh dihapus). TIDAK BOLEH sekaligus
  mendeklarasikan `existingAdopter`.
- **`"definer"`** — seperti `"generic"`, tetapi untuk tabel yang tidak memberi
  peran job hak apa pun (Isu #1397). Deskriptor menyebut fungsi-fungsi
  `SECURITY DEFINER`-nya di `definerPurge`: satu menghitung baris yang jatuh tempo,
  satu menghapus sebatch, dan dua yang opsional menghitung baris yang ditahan purge
  (`heldCountFunction`) serta baris tabel tertaut yang ikut dihapus
  (`linkedCountFunction`), keduanya untuk dry run. Fungsi itu yang memutuskan baris mana yang boleh dihapus
  dan memegang batas umur, sehingga deskriptor tidak mendeklarasikan
  `purgeableRows`, `restrictionHolds`, `existingAdopter`, maupun arsip. Hanya mode
  ini yang boleh `scope: "global"` dan berefek: engine menjalankannya sekali per
  run job, ia tidak boleh mendeklarasikan legal hold yang berlaku, dan hold yang
  menyebutnya ditolak. Fungsi purge tenant juga menanyakan hold aktif sendiri. Gerbang
  `data-lifecycle:worker-grants:check` menagih fungsi itu di migrasi, dan
  `security:readiness` mem-pin fungsi beserta peran pemiliknya
  (`scripts/lib/definer-purge-readiness.ts`).

### `purgeableRows`: baris lama mana yang boleh dihapus (Issue #2434)

Engine mencari baris menurut umur. Umur tidak memberi tahu apakah sebuah baris
masih berlaku: pelanggan newsletter yang sudah konfirmasi dan server yang aktif
itu lama, tetapi tetap dipakai. Karena itu setiap deskriptor `"generic"`
menyatakan baris mana yang boleh dihapus, selalu **di samping** syarat umur:

| `rows`   | Arti                                                            | Perlu                                                               |
| -------- | --------------------------------------------------------------- | ------------------------------------------------------------------- |
| `"all"`  | Semua baris lama boleh dihapus.                                 | `stateColumns`: setiap kolom yang tampak seperti status atau akhir. |
| `"none"` | Umur tidak pernah menghapus baris. Worker tidak butuh `DELETE`. |                                                                     |
| `"only"` | Baris dihapus bila memenuhi semua syarat dari salah satu grup.  | `anyOf`: grup-grup syarat.                                          |

Syarat ditulis bertipe, bukan SQL: kolom dengan daftar nilai, waktu yang lebih
awal dari batas (`before: "cutoff"`), waktu yang sudah lewat lebih dari jumlah hari tetap
(`olderThanDays`), kolom kosong, atau baris yang ada atau tidak
ada di tabel lain milik tenant yang sama (`rowIn`, `noRowIn`), atau baris tabel lain yang
menyebut orang pemilik baris ini (`personVia`): barisnya menunggu selama orang itu punya
permintaan pembatasan pemrosesan atau pembatasan yang berlaku (Issue #2403).

- **Hitung dari akhirnya.** Bila baris punya akhir (`expires_at`, `decided_at`,
  `updated_at` dari job yang selesai), masa simpan dihitung dari sana. Tidak ada
  masa simpan yang menjadi lebih pendek.
- **Satu tempat.** `domain/purgeable-rows.ts` mengubah pernyataan itu menjadi
  klausa `WHERE`. Purge, arsip, dan hitungan dry-run memakainya. `DELETE` membawa
  klausa itu sekali lagi pada barisnya sendiri, sehingga baris yang berubah saat
  purge menunggu kuncinya diperiksa ulang.
- **Tabel yang diarsipkan** hanya diarsipkan sampai baris tertua yang belum boleh
  dihapus. Tanpa itu, baris tersebut kelak bisa dihapus tanpa pernah diarsipkan.
- **Gagal tertutup.** Tanpa pernyataan, gerbang menolak deskriptornya dan engine
  tidak menghapus apa pun dari tabel itu (`MissingPurgeableRowsError`).
- **Kunci kedua di database** (`sql/1210`, `sql/1230`): policy hapus RESTRICTIVE untuk
  `awcms_worker` pada pelanggan newsletter, akses bantuan, server OMES,
  pendaftaran worker OMES, dan job OMES. Kunci ini berlaku walaupun job dari rilis lama yang
  berjalan.

Di antara tabel yang terdaftar sebagai
adopter `"delegated"` (kini jauh lebih banyak) adalah `logging.audit_events`,
`visitor_analytics.visit_events` dan, sejak Issue #1686,
`visitor_analytics.visitor_sessions` — pilot tinjauan retensi PII (epik #1397):
deskriptor terdelegasi yang job-nya menganonimkan pada hari ke-90 dan menghapus
pada bulan ke-13, menggantikan entri tabel itu di ledger warisan.

## Gerbang validasi registry

`validateLifecycleRegistry` di `domain/lifecycle-registry.ts` — kode murni, tanpa
I/O — memeriksa setiap deskriptor yang dikontribusikan: `key`/`tableName` unik,
`ownerModuleKey` cocok dengan modul yang mendeklarasikan, `scope`/`retentionClass`
valid, `retentionMinDays
<= defaultRetentionDays <= retentionMaxDays`, kebijakan
partition/archive/deletion/legalHold hadir dan konsisten secara internal
(khususnya: `legalHold.applicable:
true` WAJIB berpasangan dengan `precedence: "overrides_retention"` — ini tidak
bisa dideklarasikan-hilang), minimal satu indeks wajib (komposit tenant+cursor
khusus untuk deskriptor `"generic"`), `batchLimit` yang masuk akal, serta
konsistensi `executionMode`/`existingAdopter`/`purgeableRows`. Skrip di sekitarnya juga membaca `sql/`: kolom
yang disebut `purgeableRows` harus ada, dan `rows: "all"` harus menyebut setiap
kolom yang tampak seperti status atau akhir (`status`, `revoked_at`,
`expires_at`…), sehingga kolom status yang ditambahkan kelak menggagalkan gerbang.

Terpasang ke `bun run check` lewat `bun run data-lifecycle:registry:check`
(`scripts/data-lifecycle-registry-check.ts`). Diperiksa ulang juga oleh
`checkDataLifecycleRegistryValid` milik `security:readiness` (pertahanan
berlapis: terlihat dari checklist go-live juga, bukan hanya CI).

## Legal hold

`domain/legal-hold.ts` (aturan murni) + `application/legal-hold-service.ts`
(persistensi + audit). Sebuah rekaman legal hold — scope (key deskriptor
tertentu, atau `null` untuk seluruh tenant), alasan, referensi otoritas,
mulai/selesai, persetujuan, audit — **mengalahkan retensi/purge biasa** kapan pun
ia berlaku, diperiksa SEBELUM apa pun yang bisa melaporkan sebuah baris layak
di-purge.

**Tidak bisa dilewati diam-diam**: `legalHold.applicable` pada deskriptor semata
dokumentasi/panduan, dan sengaja TIDAK dikonsultasikan oleh jalur penegakan
(`evaluateLegalHoldForDescriptor`) — rekaman hold sungguhan yang menyasar `key`
sebuah deskriptor (atau seluruh tenant) selalu berlaku, tak peduli apa yang
diklaim metadata deskriptor itu sendiri. `retentionDaysOverride` pun tidak bisa
melebarkan kelayakan di sekitar sebuah hold — pemeriksaan hold berjalan lebih
dulu dan tanpa syarat.

**Penegakan lintas batas modul** (`_shared/ports/legal-hold-guard-port.ts`):
fungsi purge MILIK adopter `"delegated"` sendirilah titik penegakan sebenarnya
untuk tabelnya sendiri, karena engine `data_lifecycle` tidak pernah memutasi
tabel delegated. Tiap fungsi purge semacam itu menerima `LegalHoldGuardPort` dan
melewati DELETE yang dicakup deskriptornya ketika deskriptor tersebut sedang
di-hold. Adapter konkretnya
(`application/legal-hold-guard-port-adapter.ts`) dipasang di composition root
(`scripts/audit-log-purge.ts`, `scripts/visitor-analytics-purge.ts`,
`src/pages/api/v1/analytics/retention/purge.ts`) — tidak pernah diimpor langsung
dari dalam pohon `application`/`domain` milik `logging`/`visitor_analytics`, yang
akan menciptakan impor melingkar terlarang (ADR-0011).

**Pembuatan hold dan sapuan retensi terserialisasi per tenant** (Issue #1938): sapuan memeriksa guard lalu menghapus atau menganonimkan, dan pada READ COMMITTED hold yang di-commit di antara keduanya dulu terlewat untuk batch itu. Kini setiap sapuan mengambil advisory lock SHARED tenant (`src/lib/database/tenant-retention-lock.ts`) untuk transaksi yang memeriksa hold DAN menjalankan statement pengubah data (adapter guard mengambilnya untuk Anda, sehingga memakai guard tanpa lock tidak mungkin; sapuan berbasis fungsi SQL mengambilnya di pembungkus TypeScript-nya), dan `createLegalHold` mengambil bentuk EXCLUSIVE sebelum `INSERT`, sehingga ia menunggu batch yang sedang berjalan dan setiap batch berikutnya melihat hold. Melepas hold tidak mengambil lock. Sapuan WAJIB menjalankan `DELETE`/`UPDATE` di transaksi yang sama dengan pemanggilan guard dan menjaga batch tetap pendek; tunggunya dibatasi oleh batch dan statement timeout. Lihat `docs/awcms/data-lifecycle.id.md` §Legal hold.

**Endpoint purge manual juga memakai guard** (Issue #2107): `POST /api/v1/blog/{posts,pages,institutions}/{id}/purge` dan `POST /api/v1/media/objects/{id}/purge` memanggilnya lewat `src/lib/retention/manual-purge-legal-hold.ts` di transaksi yang sama dengan penghapusan dan menjawab `409 LEGAL_HOLD_ACTIVE` selama hold berlaku. Post dan halaman punya descriptor `delegated` terdaftar (`blog_content.blog_posts`, `blog_content.blog_pages`, Issue #2127), sehingga hold bisa dicakup ke keduanya atau ke seluruh tenant; descriptor itu tidak menambah sweep.

**Pelepasan default-deny**: `legal_hold.create` dan `legal_hold.release` adalah
permission terpisah — role yang memegang `create` tidak otomatis memegang
`release`. Aturan SoD `data_lifecycle.legal_hold_maker_checker` (`module.ts`)
menegakkan ini sebagai konflik maker/checker sungguhan. Keduanya wajib beralasan,
digerbangi permission, wajib ber-`Idempotency-Key`, dan diaudit `critical`.
`release` adalah `AccessAction` high-risk
(`identity-access/domain/access-control.ts`).

**Register tidak bisa diubah atau dihapus oleh role runtime** (Issue #1918, `sql/710`, gerbang untuk ADR-0185 S5): setiap jalur purge dan anonimisasi berkonsultasi ke `awcms_data_lifecycle_legal_holds`, sehingga lantai yang bertumpu pada baris yang bisa ditulis `awcms_app` bukan lantai. `awcms_app` memegang `SELECT`, `INSERT` dan `UPDATE` tanpa `DELETE`, dan tiga trigger baris menjadikan tabel ini mesin status yang mengikat setiap role, termasuk owner dan superuser: `BEFORE DELETE` menolak mutlak (hold dilepas, tidak pernah dihapus); `BEFORE INSERT` mewajibkan hold lahir `active` tanpa stempel release dan mengecap `created_at`/`updated_at` dari jam database; `BEFORE UPDATE` hanya mengizinkan hold `active` berpindah ke `released`, dengan hanya mengubah `status`, `released_by`, `released_at`, `release_reason` dan `updated_at` (sehingga `descriptor_key`, `starts_at`, `ends_at` dan sisa cakupan tidak dapat digeser), dan mengecap `released_at` dari jam database (`clock_timestamp()`; nilai kiriman penulis diabaikan, sehingga release tidak bisa di-backdate maupun diberi tanggal masa depan); hold `released` bersifat final (tidak bisa dihidupkan lagi, stempel tidak bisa ditulis ulang). **Memperpanjang hold berarti membuat hold baru DULU, baru melepas yang lama**: `ends_at` tidak bisa diedit, dan melepas lebih dulu membuka celah saat data tidak terlindungi. `security:readiness` mem-pin isi ketiga trigger secara persis, himpunan trigger tabel dan matriks grant `awcms_app`, lalu memeriksa perilakunya dalam transaksi ber-rollback sebagai `awcms_app` (`checkLegalHoldIntegrity`). Tidak tercakup: trigger tidak menyala pada jalur operator `session_replication_role = replica`, dan `TRUNCATE` bukan peristiwa baris (superuser atau owner tabel tetap dapat `TRUNCATE`).

Hold berlaku per tenant, sehingga tidak dapat menjangkau tabel `scope: "global"`:
hold baru yang menyebut deskriptor global dengan `legalHold.applicable: false`
ditolak (`collectHoldableLifecycleDescriptorKeys`, Isu #1397).

## Retensi register legal hold (Issue #1696, epik #1397)

Keputusan pemilik 6 Desember 2026, kelas "Bukti tata kelola": `awcms_data_lifecycle_legal_holds` dipertahankan sebagai bukti audit **tanpa purge berbasis umur**. Ia membawa penolakan beralasan di `module.ts` (`exemptions.boundedByDesign`) dan telah keluar dari ledger retensi warisan (83 menjadi 82). Satu baris adalah satu hold buatan manusia (`createLegalHold`, izin `legal_hold.create`), diakhiri hanya oleh `releaseLegalHold` yang membalik status dan menstempel pelepasan sementara barisnya tetap; tidak ada kode yang menghapusnya. Pertumbuhan mengikuti aksi administrator dan tanpa batas waktu, berdasarkan keputusan. Hold adalah catatan bahwa sebuah aturan retensi ditangguhkan dan atas wewenang siapa, sehingga menghapusnya berdasarkan umur dapat menghilangkan bukti itu, dan descriptor generik berbasis umur juga akan menghapus hold yang masih aktif. Ketiga stempel aktor tetap di bawah kewajiban yang diwakili hold (`subjectData`, ADR-0037).

**Terbuka, dicatat dan tidak diputuskan di sini:** `scope_description` dan `reason` adalah teks bebas dan dapat menyebut subjek data; status PII-nya `unknown` dan ditahan sampai sampling (keputusan pemilik untuk setiap kolom unknown). `tests/legal-holds-retention.test.ts` memerah bila `DELETE` tabel ini muncul di `src/`. Tanpa perubahan skema, API, event, atau perilaku runtime; tidak ada yang dihapus.

## Perencanaan lifecycle dry-run

`planLifecycleDryRun` di `application/dry-run-planner.ts` — generik untuk
deskriptor `scope: "tenant"` mana pun, seluruhnya pernyataan `SELECT count(*)`,
nol mutasi. Melaporkan
`eligibleCount`/`heldCount`/`archivedCount`/`purgeableCount`/
`blockedCount`. Sesuai permintaan lewat `POST /api/v1/data-lifecycle/dry-run`
(nol persistensi, tak butuh `Idempotency-Key` — benar-benar nol efek samping)
atau sebagai bagian job terjadwal (yang MEMANG mempersistenkan satu baris riwayat
jalan per deskriptor per tenant per pemanggilan).

## Engine archive/purge terbatas

`runDataLifecycleArchivePurge` di `application/archive-purge-job.ts`, dibungkus
`scripts/data-lifecycle-archive-purge.ts` (`bun run data-lifecycle:archive-purge`)
memakai worker runner bersama (`src/lib/jobs/*`) — advisory lock, timeout,
pembatalan yang sadar SIGTERM/SIGINT, telemetri JSON.

- Iterasi tenant-dahulu; legal hold diambil ulang segar tiap lintasan batch
  (hold yang dibuat di tengah backlog berlaku pada lintasan berikutnya persis).
- Deskriptor `"generic"`: lintasan archive terbatas (SELECT batch -> tulis lewat
  port archive DI LUAR transaksi DB mana pun -> catat manifest + majukan cursor
  di transaksi baru), lalu lintasan purge terbatas atas baris yang boleh dihapus
  (`purgeableRows`, di atas; `DELETE ... RETURNING`
  terbatas dalam satu transaksi, hanya mem-purge baris yang sudah dicakup sebuah
  manifest archive bila `archive.archivable`). Hanya
  `deletion.mode === "hard_delete"` yang dieksekusi.
- **Tanda per baris** (`archive.archivedColumn`, Issue #2463): tabel seperti ini tidak
  dilanjutkan dari satu titik waktu. Lintasan arsip mengambil baris yang boleh dihapus dan
  belum bertanda lalu menandainya menurut primary key bersama manifest; purge hanya menghapus
  baris bertanda. Baris yang belum boleh dihapus dilewati sendiri, tidak menahan apa pun, dan
  diarsipkan setelah ia boleh dihapus. Tanpa tanda, arsip berhenti di baris tertua seperti
  itu, jadi gerbang registry mewajibkan kolomnya pada tabel yang diarsipkan dan bertanya soal
  orang. Role job memerlukan `UPDATE` pada kolom itu.
- Deskriptor `"delegated"`: hanya snapshot dry-run, dicatat ke
  `awcms_data_lifecycle_runs` — tidak pernah dimutasi.

### Presisi timestamp (baca sebelum menyentuh perbandingan cursor)

Setiap perbandingan batas-cursor diberi bantalan
`CURSOR_BOUNDARY_SAFETY_MARGIN_MS` (1ms, `domain/cursor-boundary.ts`). Ini BUKAN
hiasan — `timestamptz` beresolusi mikrodetik tetapi nilai yang dibaca balik lewat
Bun.SQL sebagai `Date` JS hanya beresolusi milidetik, diam-diam memangkas nilai
sebenarnya KE BAWAH. Versi kode ini yang lebih awal membandingkan nilai terpangkas
tanpa bantalan secara langsung, yang secara permanen mengecualikan baris batas
(kurang satu baris tiap siklus archive) dan membuat resume archive berputar pada
baris terakhir yang sama. Bila Anda menyentuh logika batas ini, jalankan ulang
`tests/data-lifecycle-cursor-boundary.test.ts` dan test integrasi yang
digerbangi DB.

### Tipe kolom kursor: `timestamptz` (bawaan) dan `date` (hanya purge)

Deskriptor boleh menyatakan `cursorColumnType: "date"` untuk agregat harian
(`day` proyeksi pelaporan). Diikat sebagai `($N::timestamptz AT TIME ZONE 'UTC')::date`
(`cursorBoundSql`, `domain/cursor-boundary.ts`), sehingga batas retensi adalah
tanggal kalender UTC dari cutoff dan tidak bergeser mengikuti TimeZone sesi
database; sebuah hari dipertahankan sampai benar-benar lebih tua dari hari
cutoff (audit Isu #1276). Kursor `date` **hanya purge**: gerbang registry menolak
`archive.archivable: true` bersamanya, dan engine melempar bila ada yang sampai
ke sana, karena semua baris satu hari berbagi satu nilai kursor, dan kursor
lanjut arsip tidak bisa melangkahi lebih dari satu `batchLimit` baris berbagi
nilai (batas atas purge lalu menutupi baris yang tak pernah diarsip). Mencabut
larangan ini perlu kursor komposit `(cursor, id)`. Risiko seri yang sama, jauh
lebih jarang, ada pada kursor `timestamptz` (lihat header
`application/archive-purge-job.ts`).

## Port archive netral-provider

`domain/archive-port.ts` (antarmuka) +
`infrastructure/local-archive-adapter.ts` (adapter DEFAULT, satu-satunya yang
diimplementasikan): artefak JSONL/CSV di filesystem di bawah
`DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` (doc 18), ber-checksum SHA-256, satu baris
manifest per artefak (`awcms_data_lifecycle_archive_manifests`).
`external_object_storage` adalah nilai `archive.port` valid yang boleh
dideklarasikan sebuah deskriptor (pengetikan kompatibel-ke-depan) tetapi belum
punya adapter konkret. Adapter lokal menulis direktori 0700 dan berkas 0600.
Untuk deskriptor dengan `archive.requiresConfiguredStore` ia hanya menulis ke
root yang memuat berkas `.awcms-archive-store` milik operator, dan tidak pernah
membuat root itu (Issue #1397).

Arsip CSV bebas-formula (Issue #978, PS-18) lewat `src/lib/security/csv-formula.ts`
bersama, dalam mode **reversible**-nya: sel yang diawali `=`, `+`, `-`, `@`, TAB,
atau CR ditulis dengan satu tanda kutip tunggal di depan, sel yang sudah diawali
`'` plus salah satunya juga diberi awalan, dan `ArchivePort.read()` membuang tepat
satu kutip, sehingga prosedur restore di bawah mendapat byte aslinya kembali.
Modul ini dengan sengaja TIDAK terikat batas data payroll
(`src/modules/_shared/payroll-data-boundary.ts`): retensi dan legal hold harus
menyebut setiap tabel payroll (PS-17).

### Prosedur restore (archive lokal/offline)

`ArchivePort.read()` membaca balik sebuah artefak untuk
rekonsiliasi/pengujian; ia sengaja tidak pernah menulis balik ke tabel sumbernya.
Restore sungguhan ke tabel yang hidup adalah prosedur operator manual yang
terdokumentasi: (1) temukan artefaknya lewat baris
`awcms_data_lifecycle_archive_manifests` miliknya (`artifact_location`,
`checksum_hex`); (2) verifikasi checksum-nya dengan `ArchivePort.verify(location,
expectedHex)`; (3) baca barisnya dengan `ArchivePort.read(location)` — nilainya
kembali sebagai tipe native JSON/CSV (kolom `timestamptz` pulang-pergi sebagai
string ISO, bukan `Date`), jadi cast ulang per kolom sebelum INSERT; (4) INSERT
ke tabel modul PEMILIKNYA lewat kode modul itu sendiri (jangan pernah menulis
lintas-modul), di dalam transaksi `withTenant` untuk tenant milik artefak itu.
Batas "no shared-table write" yang sama (ADR-0013 §6) berlaku selama restore.

## Schema (migrasi `055_awcms_data_lifecycle_schema.sql`)

Empat tabel ber-scope tenant (`ENABLE`+`FORCE ROW LEVEL SECURITY`, kebijakan
`tenant_isolation`) di migrasi ini:

- **`awcms_data_lifecycle_legal_holds`** — satu-satunya override
  runtime/tenant sungguhan yang dibutuhkan sistem ini.
- **`awcms_data_lifecycle_cursors`** — state jeda/lanjut job terbatas per
  (tenant, deskriptor, fase).
- **`awcms_data_lifecycle_archive_manifests`** — bukti artefak archive.
- **`awcms_data_lifecycle_runs`** — riwayat eksekusi dry-run/archive/purge, hanya
  hitungan AGREGAT terkategori. Sekaligus deskriptor `"generic"` terdaftar
  miliknya sendiri.

Grant `awcms_worker` (sql/022) sempit dan eksplisit: `SELECT` SAJA pada legal
hold (worker membaca hold, tidak pernah membuat/melepasnya — itu tetap aksi
admin/API), `SELECT,INSERT,UPDATE` pada cursor/manifest, `SELECT,INSERT,
DELETE` pada runs. `awcms_app` tidak butuh grant eksplisit — keempat tabel
ber-scope tenant dan RLS-FORCE, sudah tercakup `ALTER DEFAULT
PRIVILEGES` menyeluruh dari sql/019.

## Seed permission (migrasi `056_awcms_data_lifecycle_permissions.sql`)

Cocok kata-per-kata dengan `DATA_LIFECYCLE_PERMISSIONS` di
`domain/data-lifecycle-permissions.ts`:

| Kunci permission                    | Aksi      | Catatan                                                |
| ----------------------------------- | --------- | ------------------------------------------------------ |
| `data_lifecycle.registry.read`      | `read`    | Hanya metadata yang dideklarasikan di kode             |
| `data_lifecycle.legal_hold.read`    | `read`    |                                                        |
| `data_lifecycle.legal_hold.create`  | `create`  | Tidak menyiratkan pelepasan                            |
| `data_lifecycle.legal_hold.release` | `release` | `AccessAction` baru; default-deny terpisah dari create |
| `data_lifecycle.plan.analyze`       | `analyze` | Pemicu dry-run sesuai permintaan                       |
| `data_lifecycle.runs.read`          | `read`    | Hanya hitungan teragregasi                             |

## API (`src/pages/api/v1/data-lifecycle/*`)

- `GET /api/v1/data-lifecycle/registry` — daftar deskriptor (hanya metadata).
- `POST /api/v1/data-lifecycle/dry-run` — rencana sesuai permintaan untuk satu deskriptor.
- `GET /api/v1/data-lifecycle/runs` — riwayat jalan.
- `GET`/`POST /api/v1/data-lifecycle/legal-holds` — daftar/buat.
- `POST /api/v1/data-lifecycle/legal-holds/{id}/release` — lepaskan.
- `GET`/`POST /api/v1/data-lifecycle/processing-restrictions`, serta `POST …/{id}/decide`,
  `…/informed`, dan `…/lift` — permintaan membatasi pemrosesan (di bawah).

Eksekusi archive/purge sungguhan sengaja **tidak** dipaparkan lewat HTTP — ia
operasi pemeliharaan tanpa penjaga, bukan aksi pengguna.

## Permintaan membatasi pemrosesan (Issue #2403, ADR-0203)

Satu baris per permintaan di `awcms_processing_restrictions` (`sql/1233`), paling banyak
satu baris terbuka per orang. Langkah untuk operator ada di
[`docs/awcms/data-lifecycle.id.md`](../../../docs/awcms/data-lifecycle.id.md#permintaan-membatasi-pemrosesan-issue-2403).

- **Database menjaga langkahnya.** Trigger menolak setiap perubahan yang bukan langkah
  berikutnya, `awcms_app` tidak punya `DELETE`, dan profil dengan baris terbuka tidak bisa
  digabungkan ke profil lain. `security:readiness` mem-pin trigger dan grant-nya.
- **Cara modul bertanya:** `_shared/ports/processing-restriction-port.ts`. Yang bertanya
  memegang kunci bersama atas orang itu sampai transaksinya selesai; penerapan mengambil
  kunci eksklusifnya, setelah kunci retensi tenant (mencatat permintaan juga mengambil kunci
  itu, sehingga sapuan yang sedang berjalan selesai dulu). Bila menunggu terlalu lama, jawabannya
  `503 RESTRICTION_BUSY` dan tidak ada yang berubah.
- **Penghapusan otomatis bertanya di basis data** (`sql/1250`, #2463), bukan lewat port:
  aturan jatuh tempo akun dan profil, daftar siapa yang diberi tahu, penjaga yang
  menyelesaikan usulan, dan dua lantai pada `awcms_profile_anonymizer` melewati orang dengan
  baris `requested` atau `applied`. Sebuah putaran mengambil kunci retensi bersama sebelum
  membaca.
- **Purge antrean Telegram, push, dan WhatsApp bertanya di `DELETE`-nya sendiri** (#2463,
  langkah 2), sebelum `LIMIT`. Ketiganya memegang kunci retensi bersama, dan `awcms_worker`
  hanya membaca `tenant_id`, `profile_id`, dan `status` sebuah permintaan. Tidak perlu
  migrasi.
- **Purge antrean surel mencocokkan lewat alamat** (#2463): pesan dan percobaan kirimnya tetap
  ada bila `to_address` sama dengan identitas login atau identifier email orang yang
  dibatasi. `sql/1280` membolehkan `awcms_worker` membaca baris email identifier profil, dan
  bukan jenis lain.
- **Purge kunjungan dan sapuan komentar bertanya lewat akun pada barisnya** (#2463,
  langkah 3): `identity_id` pada event atau sesi kunjungan, `author_user_id` pada komentar.
  Tidak perlu migrasi.
- **Draf formulir, undangan, dan permintaan pendaftaran bertanya lewat akun pada barisnya**
  (#2463, langkah 4): `created_by` pada draf, `accepted_tenant_user_id` pada undangan,
  `created_identity_id` pada permintaan pendaftaran. Dua yang terakhir adalah syarat
  `personVia` pada mesin generik, dan di sana penghapusan akun yang sudah selesai
  meloloskan barisnya. `sql/1290` membolehkan `awcms_worker` membaca akun yang menerima
  undangan. Undangan atau permintaan tanpa akun dicocokkan lewat alamatnya
  (`personByAddress`, `sql/1300`), seperti antrean surel.
- **Ikatan sisanya (#2463, langkah 5):** pelanggan buletin lewat alamat, catatan pemberitahuan penghapusan lewat `profile_id` atau
  `tenant_user_id` (modul ini), permintaan intake komisi lewat hubungan kerja, serta prospek
  dan tugas tindak lanjut lewat tautan ke profil (`sql/1310`, `sql/1311`, `sql/1321`).
- **Catatan permintaan subjek data bertanya lewat akun yang dibicarakannya**
  (`subject_tenant_user_id`, `sql/1320`). Karena tabelnya diarsipkan sebelum di-purge, ia
  memakai tanda per baris, di bawah. Baris yang tidak terikat ke orang tanpa aturan identitas
  baru berada di luar cakupan (ADR-0203 bagian 7 butir 9); legal hold menyimpannya. Begitu
  juga hibah akses delegasi, instance dan riwayat workflow, sebagai catatan kewenangan dan
  siapa bertindak (butir 10).
- **Tiga riwayat yang diarsipkan bertanya lewat setiap akun yang disebut barisnya,** termasuk
  yang bertindak (`restrictionHolds`, ADR-0203 bagian 7 butir 12, Issue #1397): event
  penugasan business scope, transisi status tenant, dan replay event. Baris tidak disalin dan
  tidak dihapus, dan dry run menghitungnya sebagai ditahan. Operator platform ditanyakan
  dengan konteks tenant platform (`application/restriction-hold-accounts.ts`).
- **Modul yang mulai bertanya** mengubah barisnya di `_shared/processing-coverage.ts` dalam
  pull request yang sama. Bila tidak, `tests/processing-coverage.test.ts` gagal.
- **Izin** (`sql/1234`): `data_lifecycle.processing_restriction.read`, `.create`,
  `.approve`, `.release`. Izinnya ada di katalog dan tidak diberikan ke role mana pun.
- **Permintaan atas diri sendiri** boleh diterapkan, tetapi hanya boleh ditolak, ditutup,
  atau dicabut bila tidak ada akun aktif lain di tenant itu yang bisa melakukannya.
- **Layar:** `src/components/admin/ProcessingRestrictions.astro` di `/admin/subject-requests`.
  Tanda membaca lewat `application/processing-restriction-marks.ts`, yang tidak mengembalikan
  teks bebas dan tidak mengambil kunci, jadi untuk ditampilkan dan tidak pernah untuk
  memutuskan boleh tidaknya memproses.
- **Membaca daftarnya adalah pembacaan sensitif** (`_shared/sensitive-reads.ts`), di layar dan
  di rute `GET`.

## Usulan anonimisasi akun 90 hari (Issue #1834, ADR-0184 Diterima)

Kelas "Identitas & akun" dari epik #1397 (keputusan pemilik 6 Desember 2026) dianonimkan 90 hari setelah akun dinonaktifkan, lewat ADR-0094. Modul ini memiliki ledger yang membawanya dan job yang mengisinya.

- **`bun run data-lifecycle:retention-anonymization:propose`** (harian, `awcms_worker`) memanggil `awcms_propose_retention_anonymizations` (`sql/881`, fungsi SECURITY DEFINER sempit) yang membuka satu permintaan penghapusan `pending_approval` per akun yang jatuh tempo, yang tertua dulu, dibatasi per pass. **Ia tidak menghapus apa pun.** Permintaannya ber-`origin = 'retention_sweep'`, `scope = 'account_class'` dan tanpa maker (`requested_by` NULL, diizinkan CHECK hanya untuk origin ini), dan paling banyak satu tertunda per akun (indeks unik parsial).
- **Manusia memutuskannya** lewat `POST /api/v1/data-lifecycle/subject-requests/{id}/decide` (`data_lifecycle.subject_erasure.approve`). Sebelum klaim menulis apa pun, endpoint menanyakan lagi `awcms_retention_anonymization_eligible` untuk akun itu (setelah kunci NO KEY UPDATE pada baris keanggotaan) dan menolak usulan yang tak lagi jatuh tempo dengan `409 SUBJECT_NOT_DUE`: akun diaktifkan kembali, menjadi administrator terakhir, berada di bawah legal hold yang menjangkau kelas ini, atau sudah dihapus. Bila penyebabnya legal hold, permintaan dibiarkan menunggu lalu disetujui setelah hold dilepas, karena penyapu tidak mengusulkan akun itu lagi dalam episode penonaktifan yang sama; selain itu permintaan ditolak. Permintaan `account_class` yang disetujui hanya menyerahkan deskriptor `identity_access` dan `profile_identity` ke eksekutor; permintaan `full` milik seseorang tidak berubah.
- **Pemegang akunnya diberi tahu (Issue #2405).** `bun run data-lifecycle:account-erasure-notices:queue` (harian, `awcms_worker`) mengirim email mulai 7 hari sebelum masa 90 hari berakhir. Persetujuan bisa dilakukan 72 jam setelah email itu masuk antrean; sebelum itu jawabannya `409 ERASURE_NOTICE_PENDING` dengan `details.approvableFrom`. Persetujuan memasukkan email kedua ke antrean dalam transaksinya dan membatalkan email pertama bila masih menunggu. `sql/1192` memutuskan siapa yang diberi tahu dan menulis surelnya, dan sebuah trigger (`sql/1193`) menolak menyelesaikan usulan tanpa pemberitahuan. Permintaan orang itu sendiri tidak membutuhkannya. Aturannya: [`docs/awcms/data-lifecycle.id.md`](../../../docs/awcms/data-lifecycle.id.md#email-tentang-akun-yang-tidak-aktif).
- **`--dry-run`** mendaftar berapa akun yang akan diusulkan run sungguhan, per tenant, dan tidak membuka apa pun.
- **Keputusan pemilik 2026-12-07** (ADR-0184): checker tidak dihapus, dan persetujuan usulan adalah SATU manusia (tanpa maker, sehingga maker-bukan-checker tidak terlibat; sebuah CHECK menjaga permintaan sapuan tetap pending sampai sebuah keputusan menamai checker selain orang yang dituju); profil dan pengenal tanpa akun adalah sub-isu terpisah; akun nonaktif sebelum rilis mulai dari waktu migrasi; legal hold per deskriptor dan fail-closed.
- **Checker diperlihatkan apa yang ditulis persetujuan** (tabelnya dan apakah masing-masing dianonimkan, dihapus, atau dicabut) di `/admin/subject-requests`, dan baris audit persetujuan mencatat `origin`, `scope`, dan tabel yang ditulis beserta jumlah barisnya.
- **Ekspor hanya mengembalikan baris UTUH bila baris itu MILIK orang tersebut.** Baris yang menyebut orang itu HANYA lewat kolom `actor` (undangan yang ia kirim, permintaan registrasi yang ia tinjau, profil pemasok yang ia buat) adalah milik orang lain: ia kembali sebagai METADATA di `actorStampedRows` (id baris, stempel yang cocok, timestamp, dan `actorRowColumns` allow-list deskriptor), tidak pernah di `rows`, sehingga ekspor seorang staf tidak lagi memuat nama atau alamat rekan, pendaftar, atau pemasok (Issue #1845, kontrak 4.23.0). Baris yang cocok lewat kolom `subject` diekspor utuh seperti sebelumnya dan muncul sekali. Kolom yang belum diklasifikasikan dibaca sebagai `actor` (fail-closed) dan `subject-data:registry:check` mewajibkan setiap kolom deskriptor yang dapat diekspor diklasifikasikan. Kedua daftar berbagi satu batas baris, dan replay tabel payroll membaca ulang kedua kelas lewat id.
- **Penghapusan hanya menulis baris yang MILIK orang itu.** Setiap kolom deskriptor yang menulis diklasifikasikan `kind: "subject"` atau `"actor"` (kontrak 4.22.0, ADR-0184 Keputusan 6); eksekutor menulis lewat kolom subjek saja, baik untuk sapuan maupun permintaan `full` milik seseorang, dan `subject-data:registry:check` gagal pada kolom tak terklasifikasi. Sebelumnya, menghapus orang yang terakhir menyunting seorang pemasok menimpa nama pemasok itu.
- **Laporan penghapusan menyebut apa yang ditinggalkannya hidup (Issue #1845, F-4, keputusan pemilik 2026-12-09).** Respons persetujuan `.../decide` membawa `credentialsCreatedBySubject` (id, nama, status, instan dibuat dan kedaluwarsa; tidak pernah rahasia, kunci izin, rentang IP, maupun id akun layanan) dan `credentialsCreatedBySubjectTruncated`: kredensial mesin yang DIBUAT orang yang dihapus untuk akun layanan lain yang masih hidup, terlama dahulu, paling banyak 100. Kredensial itu TIDAK dicabut (milik akun tersebut), sehingga administrator mencabutnya secara manual; nama dan instan hanya dikirim ke pemanggil yang JUGA memegang `identity_access.machine_credentials.read` (selain itu item hanya `{id}` plus `credentialsCreatedBySubjectCount`), dan badan replay yang disimpan hanya memuat id; id-nya ada di baris audit (`stillLiveCreatedIds`). Kredensial yang diterbitkan KEPADA orang itu dicabut oleh penghapusan, dengan penyetuju sebagai pencabut, WAJIB bagi `runSubjectErasure` (`revoked_by_tenant_user_id` dulu tidak ditulis, sehingga penghapusan siapa pun yang memegang kredensial mesin hidup gagal dengan 23514 hingga #1845). Kredensial yang sama muncul di ekspor subjek sebagai metadata stempel aktor, nama disertakan lewat satu pengecualian gerbang yang persis (amandemen ADR-0094).
- **Penahanan hukum menang atas penghapusan subjek.** Penahanan yang menjaga tabel yang akan ditulis penghapusan untuk orang itu membuat `.../decide` menjawab `409 ERASURE_BLOCKED` (beserta kunci deskriptor yang ditahan bagi pemanggil yang boleh membaca penahanan); tidak ada yang dihapus dan permintaan tetap menunggu. Lihat `docs/awcms/data-lifecycle.id.md` untuk penahanan mana menjaga tabel mana.
- **Modul dapat menambah penghapusannya sendiri, dan penahanan atasnya menghentikan persetujuan (Issue #2341, adendum ADR-0108).** `SubjectDataDescriptor.eraser` berjalan sebelum penulisan generik dan hanya di modulnya sendiri; `whatsapp_delivery` memilikinya, dan `hr_workforce` memiliki satu yang merupakan seluruh penghapusan putusan lokasi (Issue #2402: tabel yang dijangkau lewat baris induk, amandemen ADR-0142). Bila ia melaporkan penahanan hukum atas data orang itu, `.../decide` menjawab `409 ERASURE_BLOCKED`, tidak ada yang dihapus, dan permintaan tetap menunggu. Yang tidak terjangkau tercantum bersama kolom yang dilewati di baris audit.
- **Residu yang dicatat (F-5, Issue #1845): surat yang DITERIMA orang itu.** Pesan antrean dikunci hash alamat, bukan akun, sehingga penghapusan tidak menjangkaunya dan ekspor tidak mengembalikannya; ia hilang bersama retensi antrean email (baris terminal, 90 hari setelah selesai), dan hanya dengannya. Itu mencakup email uji yang diantrekan seseorang ke alamatnya SENDIRI (baris `awcms_email_messages`, alamat apa adanya): ia TIDAK ditutup oleh retensi daftar penerima uji Issue #1829 (180 hari), yang memuat alamat pihak ketiga sebagai hash berkunci dan tidak pernah alamat login seseorang. ADR-0094 mencatat ini.

## Anonimisasi otonom profil dan pengenal tanpa akun (Issue #1843, ADR-0188)

Kelas yang sama, bagian yang oleh ADR-0184 diserahkan ke sub-isu. Sebuah profil (`awcms_profiles`, pelanggan, pemasok atau pihak lain) atau pengenal (`awcms_profile_identifiers`) yang di-soft-delete 90 hari atau lebih lalu dan tidak dirujuk akun mana pun dianonimkan oleh **`bun run data-lifecycle:retained-profile-anonymization:run`** (harian, `awcms_worker`) **tanpa checker**: pemilik memutuskan pada 2026-12-07 bahwa soft delete yang berizin dan teraudit adalah tindakan manusianya.

- **Satu penulis.** `awcms_anonymize_retained_profiles` (`sql/940`, SECURITY DEFINER, dimiliki role NOLOGIN `awcms_profile_anonymizer`) menimpa `display_name`/`legal_name` dan kelima kolom nilai pengenal (`normalized_value`, `value_hash`, `masked_value`, `value_encrypted`, `value_hash_keyed`) dengan sentinel ADR-0094, dalam satu pernyataan per jenis. `awcms_worker` hanya punya EXECUTE, tanpa hak tabel.
- **Lantainya di basis data.** Role pemilik punya UPDATE hanya pada kolom itu dan `updated_at` (tidak pernah `deleted_at`), dan policy RESTRICTIVE membatasinya pada baris yang di-soft-delete 90 hari atau lebih dan pada nilai sentinel, sehingga badan fungsi yang diedit pun tidak dapat menjangkau lebih jauh.
- **"Jatuh tempo" satu fungsi** (`awcms_retained_profile_eligible`): 90 hari menurut jam BASIS DATA, tidak ada baris `awcms_identities` yang merujuk profil, belum dihapus, tidak ada legal hold aktif tanpa descriptor atau pada descriptor `profile_identity.*` (seluruh kelas berhenti). Pengenal milik profil yang jatuh tempo mengikutinya (`softDeleteParty` tidak melakukan cascade). Baris dicocokkan lewat id-nya sendiri, tidak pernah lewat stempel aktor.
- **Profil yang masih dirujuk record hidup tidak jatuh tempo** (ADR-0188, fail-closed): akun (`awcms_identities`), pemasok atau hubungan kerja yang hidup, pesan WhatsApp atau entity link menahannya, dan pengenal profil itu tidak mengikutinya. Daftarnya `domain/retained-profile-referrers.ts`; tes dan cek `security:readiness` gagal bila foreign key baru ke `awcms_profiles` tidak didaftarkan. Lantai UPDATE role pemilik membawa pengecualian yang sama ditambah legal hold. Restore profil yang sudah dianonimkan dijawab `409 PROFILE_ANONYMIZED`. Retensi statutori payroll dan pajak tidak dicakup job ini.
- **Berbatas, tanpa kelaparan.** Paling banyak 100 baris per jenis per putaran, terlama dulu, baris yang sudah dihapus keluar dari predikat; job mengulang putaran per tenant sampai batas dan melapor `partial` bila menyentuhnya. Kegagalan satu tenant tidak menghentikan yang lain. Baris audit hanya memuat hitungan.
- **`--dry-run`** menghitung apa yang dijangkau satu run per tenant dan tidak menulis apa pun. Job dikirim terdaftar tetapi TIDAK aktif (`backlog: "review-before-first-run"`, keputusan pemilik 2026-12-08, ADR-0188): baris crontab-nya dikomentari sampai operator membaca `--dry-run` per tenant produksi, karena baris yang di-soft-delete lebih dari 90 hari sebelum rilis jatuh tempo pada putaran pertama dan ditimpa tanpa bisa dibalik. Prosedur aktivasi ada di ADR-0188.
- **Orangnya diberi tahu (Issue #2405).** `bun run data-lifecycle:erasure-notices:queue` (harian, juga dikomentari sampai tinjauan pertama) mengirim email mulai 7 hari sebelum tanggalnya. Sapuan memasukkan email kedua ke antrean dalam transaksi yang menghapus. `sql/1191` menolak penghapusan orang yang belum diberi tahu paling sedikit 72 jam sebelumnya; orang yang tidak dapat diberi tahu dihapus tepat waktu dan dihitung. Setelah penghapusan, kedua job membatalkan email yang tidak boleh keluar lagi dan menghapus alamat dari email lainnya. Siapa, apa, dan kapan: [`data-lifecycle.id.md`](../../../docs/awcms/data-lifecycle.id.md#penghapusan-otomatis-dan-siapa-yang-diberi-tahu).

## Konfigurasi

Satu env var baru: `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` (doc 18) — root filesystem
adapter archive lokal/offline. Selebihnya (hari retensi, batas batch) dimiliki
tiap deskriptor di kode, atau oleh env var milik adopter delegated sendiri yang
sudah ada (mis. `AUDIT_LOG_RETENTION_DAYS`) — tidak pernah dideklarasikan ulang
di sini.

## Keterbatasan yang diketahui

- **Snapshot delegated yang tak bisa dibaca worker (Issue #1040, diselesaikan
  oleh #1042).** Per tenant, `data-lifecycle:archive-purge` mencatat snapshot
  backlog dry-run untuk setiap deskriptor `delegated`. 25 tabel inventori,
  procurement, HR, dan booking sengaja TIDAK dapat dibaca `awcms_worker` (batas
  payroll menjauhkan role worker dari data itu), sehingga snapshot tidak
  men-`SELECT`-nya: ia memanggil fungsi `SECURITY DEFINER` hanya-hitung dari
  `sql/303` (`awcms_{inventory,procurement,hr_workforce,booking}_lifecycle_eligible_count(p_table,
p_tenant_id, p_cutoff)`) yang mengembalikan SATU integer, jumlah baris tenant
  yang lebih tua dari cutoff. Held, purgeable, dan blocked diturunkan di
  TypeScript dari angka itu dan catatan legal hold, sehingga kunci hold tidak
  masuk ke SQL (semua deskriptor ini tidak dapat diarsipkan, jadi eligible sama
  dengan purgeable). Pemetaannya adalah `DELEGATED_COUNT_FUNCTIONS` di
  `domain/known-unreadable-delegated.ts`. Pengaman: `search_path` dipin ke
  `public, pg_temp`; `EXECUTE` hanya untuk `awcms_worker`; satu role pemilik
  NOLOGIN khusus per modul dengan `SELECT` tingkat kolom `(tenant_id, kolom
cursor)` saja; RLS tidak diubah (pembatasan tenant bertumpu pada `app.current_tenant_id` milik pemanggil
  ditambah `p_tenant_id`; ini tidak menambah kemampuan di luar iterasi per-tenant yang sudah
  dilakukan worker dan bukan batas terhadap worker); SQL statis per tabel, tabel tak dikenal memunculkan `22023`.
  Tidak ada relasi payroll yang terlibat. Snapshot direkam sebagai run
  `completed` beserta hitungan.
  Deskriptor yang gagal tetap diisolasi: dicatat di log
  (`data_lifecycle.descriptor_failed`, hanya kunci deskriptor dan SQLSTATE,
  tanpa data baris), direkam sebagai run `dry_run` dengan `status: failed` dan
  `errorCount: 1`, lalu pass berlanjut, termasuk ke deskriptor generik. Isolasi
  yang sama berlaku bagi deskriptor generik yang melempar error. Baseline
  shrink-only `KNOWN_UNREADABLE_DELEGATED_TABLES` kini KOSONG; mekanismenya
  dipertahankan untuk deskriptor mendatang yang tak boleh dibaca worker.
  Kegagalan snapshot DIHARAPKAN hanya bila tabelnya ada di baseline DAN
  SQLSTATE-nya `42501` (dihitung sebagai `knownUnreadableDelegated` dan tidak
  membuat job `partial`); hal lain membuat job `partial` dan keluar non-nol.
  `data-lifecycle:worker-grants:check` gagal untuk deskriptor delegated tak
  terbaca yang tidak punya `SELECT` worker maupun fungsi hitung terpetakan yang
  di-grant ke worker dengan cabang untuk tabelnya, dan untuk entri baseline
  basi. Purge sebenarnya tidak terpengaruh (job milik modul pemiliknya).
- **Eksekusi lintas-tenant/ber-scope global**: engine archive/purge mengeksekusi
  deskriptor `scope: "global"` hanya bila `executionMode: "definer"`
  (`module_management.module_health_checks`), sekali per run job, tanpa baris
  riwayat run dan tanpa legal hold. Deskriptor global bermode lain diterima
  validator registry dan dilewati, bukan diam-diam dieksekusi keliru. API dry-run
  tetap ber-scope tenant.
- **Seri/nyaris-seri cursor dalam 1ms**: lihat "Presisi timestamp" di atas —
  kasus tepi sempit yang terdokumentasi, tidak terlatih oleh pola tulis nyata
  deskriptor terdaftar mana pun.
- **Adapter archive object-storage eksternal**: belum diimplementasikan — hanya
  `local_offline`.
- ~~**Belum ada layar admin UI khusus**~~ — sudah mendarat:
  `/admin/data-lifecycle` merender registry, ledger legal-hold (memasang dan
  melepas), perencana dry-run sesuai permintaan, dan riwayat jalan, dan modul ini
  kini mendeklarasikan entri `navigation`-nya. Layar itu tidak pernah menulis:
  pembacaan memakai ulang fungsi application milik modul ini sendiri di dalam
  satu transaksi `withTenantOrThrow`, dan setiap mutasi menuju endpoint
  `/api/v1/data-lifecycle/*` yang terjaga. `legal_hold.create` dan
  `.release` digerbangi TERPISAH di sana, karena aturan SoD di bawah menjadikan
  pemegangan keduanya sebagai konflik `critical`. Archive/purge sungguhan tetap
  job-saja — layar itu tak punya kendali untuknya karena tidak ada permukaan HTTP
  yang bisa dipanggil.
- **Partisi semata panduan**: tanpa otomasi.
- **Adopter**: `form_drafts` dan `comments` SUDAH terdaftar di sini — keduanya
  mendeklarasikan deskriptor `dataLifecycle` sungguhan (`form-drafts/module.ts`,
  `comments/module.ts`). Butir ini dulu berbunyi "belum di-port di base ini …
  tidak terdaftar sebagai adopter", kalimat yang persis sama dengan yang
  `tests/module-absence-claims.test.ts` dibangun untuk menangkap di skill; ia
  duduk satu direktori di luar korpus gerbang itu sampai korpusnya dilebarkan ke
  `src/modules/**`. `newsletter` satu-satunya yang masih absen, dan di bawah
  ADR-0055 ia DIBANGUN di sini dengan admission ADR-nya sendiri, bukan di-port.

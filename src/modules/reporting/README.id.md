🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:10ea96e35838668443aad6ca9cbfd1ec9635af04f751f684f54fc223b8de09fc -->

# Management Reporting

Implementasi Issue 9.1 (`docs/awcms/06_github_issues_detail.md` §Issue 9.1 — Add Management Reporting Views).

## Scope

Lima view reporting **generik** (aplikasi turunan menambah view domainnya sendiri di atas base ini):

1. **Tenant activity summary** (`GET /api/v1/reports/tenant-activity`) — nama/status/tanggal dibuat tenant, jumlah user tenant aktif (`awcms_tenant_users` — tidak punya kolom `deleted_at`, jadi hanya difilter `status = 'active'`), jumlah office aktif (`awcms_offices`, `status = 'active' AND deleted_at IS NULL`), dan waktu login terakhir se-tenant (`MAX(awcms_identities.last_login_at)`).
2. **Access/audit summary** (`GET /api/v1/reports/access-audit`) — jumlah keputusan ABAC `allow`/`deny` dalam 30 hari terakhir plus total count all-time dari `awcms_abac_decision_logs`, dan total entri `awcms_profile_audit_logs` sebagai proxy generik "ada aktivitas audit lain" (base ini belum punya tabel `audit_events` umum — lihat `src/modules/sync-storage/README.md` §Belum tersedia).
3. **Sync health** (`GET /api/v1/reports/sync-health`) — jumlah sync node total/aktif dan waktu push/pull terakhir (`awcms_sync_nodes`), jumlah conflict `open` (`awcms_sync_conflicts`), dan jumlah objek `pending`/`failed` (`awcms_object_sync_queue`). Response menambah flag turunan `hasOpenConflicts`, `hasFailedObjects`, `isHealthy` (`activeNodeCount > 0` dan tidak ada conflict terbuka/objek gagal) — lihat `domain/sync-health.ts` (`shapeSyncHealth`, pure function, unit test terpisah dari I/O).
4. **Module usage** (`GET /api/v1/reports/module-usage`) — untuk setiap modul terdaftar di `src/modules/index.ts`, satu sinyal "ada data" generik: `tenant_admin` → jumlah office, `profile_identity` → jumlah profile, `identity_access` → jumlah identity, `sync_storage` → jumlah sync node, `reporting` sendiri → jumlah baris `awcms_permissions` (katalog **global**, tidak tenant-scoped — beda dari metrik lain). Modul yang tidak dikenali fungsi ini mendapat `metricLabel: "No metric defined yet"` alih-alih error, supaya generic terhadap modul baru di masa depan.
5. **Email queue health** (`GET /api/v1/reports/email-health`, Issue #499) — kesehatan antrian `email_messages`/`_delivery_attempts`: jumlah pesan per status (`queued`/`sending`/`sent`/`failed`/`cancelled`), pesan gagal terbaru, dan backlog retry (`application/email-health-report.ts`'s `fetchEmailHealthReport`). Menambah dependency modul `email` ke `dependencies` array (`module.ts`).

**Tidak ada tabel baru.** Kelima view adalah live read-aggregation atas tabel yang sudah dibuat migrasi 002-009 dan `020`-`021` (email). Migration `010_awcms_management_reporting_permission_schema.sql` hanya menambah **satu** permission (`reporting.dashboard.read`) ke katalog global `awcms_permissions` — cukup untuk seluruh lima view (satu fitur dashboard, sengaja tidak dipecah jadi permission per view, termasuk saat `email-health` ditambahkan di #499).

## Guard

Kelima endpoint memakai pola identik dengan `GET /api/v1/sync/conflicts` dan `POST /api/v1/access/evaluate`: bearer session (`Authorization: Bearer <token>` + header `X-AWCMS-Tenant-ID`), `resolveTenantContext` + `fetchGrantedPermissionKeys` + `evaluateAccess` (default deny) + `recordDecisionLog` (dicatat untuk setiap panggilan, allow maupun deny), digerbang oleh `{ moduleKey: "reporting", activityCode: "dashboard", action: "read" }`. Akses ditolak → `403 ACCESS_DENIED`, bukan data kosong diam-diam.

## Dashboard SSR (`/admin`)

`src/pages/admin/index.astro` (yang sebelumnya placeholder "Dashboard belum tersedia — lihat Issue 9.1" sejak Issue 8.1) sekarang SSR-fetch keempat aggregasi **langsung** lewat `withTenant` + fungsi `application/*-report.ts` di modul ini — bukan HTTP round-trip ke endpoint `/reports/*` milik aplikasi sendiri (itu redundan; endpoint tetap ada untuk kontrak API/klien lain). Jika `Astro.locals.ssrContext.permissions` tidak memuat `reporting.dashboard.read`, halaman merender panel "Akses ditolak" (bukan card kosong, bukan 500).

## SyncIndicator

`src/layouts/AdminLayout.astro` memakai `application/sync-indicator.ts` (`fetchSyncIndicatorActive`) untuk topbar `<SyncIndicator active={...} />` — ini bukan pemanggilan ulang agregasi penuh `GET /reports/sync-health`, melainkan satu query `EXISTS` ringan (layout ini render di setiap request `/admin/*`), dengan formula "sehat" yang sama: minimal satu node aktif, tidak ada conflict terbuka, tidak ada objek gagal.

## Projections (Issue #753, epic `platform-evolution` #738 Wave 3)

Extension to this module (not a new module): module-contributed
read-model projection descriptors, incremental cursor/domain-event
updates, idempotent rebuild, freshness/staleness signals, source
reconciliation, and scheduled exports. Full design rationale lives as
dense header comments in the source files below — this section is a
map, not a duplicate.

### The descriptor contract (`ProjectionDescriptor`)

Defined in `src/modules/_shared/module-contract.ts` (same "module
declares its own array, a central aggregator reads `listModules()`"
shape `dataLifecycle`/`sodRules` already established). A module
contributes ONE entry per projection in its own `module.ts`'s
`reportingProjections` array — `reporting`'s own three entries
(`module.ts`) are the only ones registered in this PR. `reporting`'s
engine never writes another module's transactional table; it only ever
reads a source table (via a bounded cursor re-scan, or a `domain_event`
consumer) and writes its own `awcms_reporting_projection_*` tables.

Registry validation: `domain/projection-registry.ts`'s
`validateProjectionRegistry`, wired into `bun run check` via `bun run
reporting:projections:registry:check`.

### Two update strategies

- **`cursor_table`** — a bounded, cursor-ordered poll of one or more
  source tables (`ProjectionCursorStream`), incrementing/decrementing
  named metric counters via row-matching rules. This is the ONLY safe
  strategy for a table with no domain-event producer yet — but it is
  only CORRECT for a genuinely append-only source (no hard delete, no
  soft-delete-then-restore): the engine can only ever ADD, so a source
  row that later disappears or gets un-deleted would silently desync
  the count. This is why `access_audit_summary` (ABAC decision log,
  truly append-only) and `module_activity_summary` (identities/sync
  nodes, no delete mechanism at all in this base) were chosen to wrap —
  NOT `sync-health`/`email-health`/office-and-profile counts from
  `module-usage`, which are mutable-state or soft-delete-with-restore
  and would need row-level CDC/delta tracking to project safely
  (a legitimate, larger follow-up, not attempted here).
- **`domain_event`** — steady-state updates are PUSHED by a registered
  `domain_event_runtime` consumer (Issue #742), reusing that module's
  shared jobs/locks/batching/idempotency/retry/pause-resume machinery
  instead of building a second one. The ONE real (non-reference) new
  consumer this issue registers, `reporting.event_activity_projector`, is
  declared in THIS module's own `module.ts` (`domainEventConsumers`,
  ADR-0134) and the runtime builds its registry from it — the edge points
  `reporting -> domain_event_runtime` (a declared dependency), so there is
  no cross-module import from the runtime into `reporting` and no
  documented boundary exception. The runtime wraps its `handle` in
  `applyConsumerEffectOnce` (`runtime_effect_once`).

Every projection — REGARDLESS of its steady-state strategy — is
REBUILT via the exact same bounded `cursor_table` re-scan mechanism
(`rebuildSource`, always present), reading the authoritative source
table directly (for `event_activity_summary`, that's
`awcms_domain_events` itself, never by re-triggering delivery).

### Idempotent rebuild — the correctness-critical part

`application/projection-rebuild.ts`'s own header comment is the primary
reference; summary:

1. `triggerOrResumeRebuild` is the ONLY place cursors/metrics reset to
   zero — done in the CALLER's own transaction (the API route's), atomic
   with the new run row, audit log, and idempotency record. Migration
   069's partial unique index (`... WHERE status = 'running'`) makes a
   concurrent double-reset impossible at the database level;
   `createRebuildRun` uses `INSERT ... ON CONFLICT DO NOTHING` (never a
   raw unique-violation exception) so a lost race doesn't poison the
   transaction.
2. `continueRebuildPasses` NEVER resets anything — only ever advances an
   already-`'running'` run's cursor forward, one bounded pass = one
   transaction (select batch -> apply deltas -> advance cursor -> bump
   `rows_processed`), the same crash-safe shape `data_lifecycle`'s
   archive/purge engine already proved. A crash between passes leaves
   cursor/metrics/`rows_processed` consistent at exactly the last
   COMPLETED pass; resuming (a retried API call, the next scheduled
   `reporting:projections:refresh` tick, or a re-triggered rebuild that
   finds one already `'running'`) picks up exactly there — never
   double-counts, never skips.
3. While a rebuild owns a (tenant, projection), the `cursor_table`
   steady-state worker SKIPS it entirely (no-op, not an error) — the
   rebuild's own full re-scan shares the SAME cursor, so it is guaranteed
   to already cover any row written during its window. The `domain_event`
   live consumer instead THROWS (deferring via the normal retry/backoff
   path) and, on retry, compares the event's own `occurredAt` against the
   rebuild-source stream's cursor WATERMARK to tell "already counted by a
   rebuild that has since completed/cancelled/failed" apart from "never
   counted by anything" — a plain skip-with-blind-retry would either
   permanently lose an event (if the blocking rebuild was cancelled
   before reaching it) or double-count it (if the rebuild went on to
   complete normally); see `application/event-activity-projection.ts`'s
   own header comment for the full analysis (security-auditor finding,
   PR #781).

Mutual exclusion between a rebuild and the steady-state incremental path
rests on a per-(tenant, projection) `pg_advisory_xact_lock`
(`application/projection-lock.ts`) taken as the first statement of every
transaction that writes a projection's cursor/metric rows — read that
file's header before touching any of them (Issue #151). It is covered by
`tests/reporting-projection-rebuild-lock.test.ts`, which runs against a
real PostgreSQL and skips cleanly when `REPORTING_TEST_DATABASE_URL` is
unset.

Not yet ported from awcms-mini: that repo's adversarial test (bounded
pass -> simulated crash -> resumed continuation -> exact correct total)
and its `provisionWorkerRole()`-based least-privilege test. This
repository has no `tests/integration/` suite for them to live in yet.

### Freshness — computed live, never cached

`domain/freshness.ts`'s `computeProjectionFreshness` is a PURE function
of raw persisted facts (`last_success_at`, `consecutive_failures`) vs.
`now` — never a stored status enum. If the worker that's supposed to
keep a projection fresh stops running ENTIRELY, no write ever happens
again, but the READ path still correctly ages the reported status from
`current` -> `delayed` -> `stale` purely from elapsed time. Five states:
`current` / `delayed` / `stale` / `rebuilding` (always wins) / `failed`
(consecutive-failure threshold, checked after `rebuilding`).

### Reconciliation

`application/projection-reconciliation.ts`'s `reconcileProjection`
computes a FRESH, full control total straight from the same
`rebuildSource` contract and compares it to the live projection
metrics — on-demand only (`POST /api/v1/reports/projections/{key}/
reconcile`), no `Idempotency-Key` (zero mutation of business state,
only appends a history row, same posture `data_lifecycle`'s dry-run
endpoint already established). A mismatch while a projection is merely
`delayed` is EXPECTED, not a bug — read freshness alongside reconcile,
never instead of it.

### Kuantitas dan batas halaman (Issue #944)

Dua perluasan kecil yang memungkinkan modul domain melewatkan angka nyata lewat
engine ini alih-alih engine kedua (pengguna pertama adalah `booking`, yang tiga
proyeksi `booking.*`-nya menghitung jenis transisi dan menjumlah detik terpesan
serta unit-malam):

- **`sumColumn`** pada aturan metrik (`ProjectionCursorMetricRule`, kontrak 4.5.0):
  menjumlah kolom integer non-negatif atas baris yang cocok alih-alih
  menghitungnya. `computeRuleDelta` di `domain/projection-metric-delta.ts` adalah
  satu-satunya tempat worker dan rebuild mengubah batch menjadi delta;
  rekonsiliasi menghitung kuantitas yang sama sebagai `SUM(col)`. Nilai yang bukan
  integer non-negatif melempar error dan pass di-rollback, dan registry menolak
  kuantitas yang mengurangi (store menjepit di nol, sehingga decrement akan
  menyimpang diam-diam).
- **Halaman tak pernah berakhir di tengah satu milidetik**
  (`trimIncompleteTail`, `domain/cursor-boundary.ts`). Sumber yang menulis
  beberapa baris dalam satu transaksi (`created_at DEFAULT now()` adalah awal
  transaksi) dulu kehilangan baris dari kelompok seri yang terpotong `LIMIT`,
  karena batas lanjutan adalah `cursor + 1 ms`. Engine kini membaca `limit + 1`
  baris; bila baris pengintip itu sebaya milidetiknya dengan baris terakhir
  halaman, halaman membuang baris milidetik itu dan pass berikutnya membacanya
  utuh. Sumber dengan timestamp berbeda berperilaku seperti sebelumnya.
  Bila `limit + 1` baris sebaya dalam SATU milidetik, pass gagal keras (rollback
  dan mencatat kegagalan proyeksi): naikkan `batchLimit` deskriptor.
  **Setelah men-deploy perubahan ini, rebuild proyeksi `cursor_table` yang ada atas
  sumber yang menulis beberapa baris per transaksi (`procurement.*`,
  `inventory.*`, ...)** (`POST /api/v1/reports/projections/{key}/rebuild`):
  sebelumnya mereka mungkin kehilangan baris di batas halaman, dan
  ketidakcocokan rekonsiliasi adalah tandanya. Catatan keputusan: ADR-0143.

### Scheduled exports

Minimal, self-contained (not built on Issue #752 `data_exchange`, which
was still in parallel development when this issue shipped — its
staged-import/large-dataset machinery is the right fit for arbitrary
business-record export, not this projection's small metric-snapshot
export). `application/export-generation.ts` writes a CSV/JSON snapshot
(one row per metric) to `REPORTING_EXPORT_ROOT_PATH` (doc 18,
`infrastructure/local-export-adapter.ts`, SHA-256 checksummed, CSV
formula-injection neutralized) OUTSIDE any DB transaction, then records
one `awcms_reporting_export_runs` manifest row (checksum, row
count, expiry). Run yang gagal menyimpan `error_message` yang sudah disamarkan, tanpa path, dan dibatasi panjangnya (`toPersistedErrorText`, Issue #1974: rahasia, email, telepon, NIK, NPWP, dan IP diganti, path absolut tampil sebagai `<path>`); hal yang sama berlaku untuk kolom kegagalan rebuild dan incremental proyeksi. `bun run reporting:exports:dispatch` mengisolasi tiap tenant (Issue #1970): tenant yang pencarian atau ekspornya melempar error dicatat hanya kelas error-nya dan run berlanjut, berakhir `partial` (exit non-nol) dengan `tenantsFailed` di telemetri. It reuses the exact
same generation function for every enabled, due
`awcms_reporting_scheduled_exports` config. Download
(`GET /api/v1/reports/exports/runs/{id}/download`) re-checks RBAC/ABAC
and tenant scope at DOWNLOAD time and refuses an expired artifact with
`410 Gone`. The returned `X-Checksum-Sha256` header is the manifest's
stored value, not recomputed from the bytes actually read at download
time (a minor defense-in-depth gap — on-disk tampering detection, not
the primary access control, which stays ABAC+RLS — noted here rather
than silently assumed, security-auditor finding PR #781).

**`filter` is accepted/persisted but not yet applied** — `POST
/api/v1/reports/exports`'s `filter` field is stored on the scheduled
export config and returned by every read, but `generateProjectionExport`
never consults it: every export always contains the full metric
snapshot. Rather than silently ignore a submitted filter (a false sense
of scoping), the create endpoint rejects a non-empty `filter` with `400
NOT_IMPLEMENTED` until a follow-up issue defines its schema and wires it
into generation (reviewer + security-auditor finding, PR #781).

**Data payroll tidak pernah dapat diekspor (Issue #978, PS-18).** Ekspor adalah
berkas yang hidup lebih lama dari request dan dibuka di spreadsheet, sehingga ia
adalah salinan proyeksi yang paling lebar. Tidak ada proyeksi yang boleh membaca
tabel `awcms_hr_payroll_*`, `awcms_hr_compensation`, `awcms_hr_payout_accounts`,
atau `awcms_hr_payslips`, atau dideklarasikan oleh `hr_payroll`:
`reporting:projections:registry:check` menolak deskriptornya, ketiga engine menolak
membangun SQL untuk tabel itu, dan `generateProjectionExport` menolak lagi saat
menulis (`assertProjectionExportable`). Daftar tunggal nama terlarang ada di
`src/modules/_shared/payroll-data-boundary.ts`; jalan menuju laporan payroll
mendatang (izin sendiri, ukuran kohort minimum, ADR sendiri) ada di
`docs/awcms/hr-payroll.id.md` bagian 13.3. Sel CSV yang diawali `=`, `+`, `-`, `@`,
TAB, atau CR diberi satu tanda kutip tunggal di depan lewat
`src/lib/security/csv-formula.ts` bersama.

### Retensi ekspor (Issue #1969)

`expires_at` dulu hanya melakukan satu hal, menolak unduhan. Tidak ada yang
menghapus berkas artefak maupun baris `awcms_reporting_export_runs`, sehingga
disk dan tabel tumbuh linear terhadap (tenant x jadwal x frekuensi) dan berkas
kedaluwarsa tetap memuat data tenant di `REPORTING_EXPORT_ROOT_PATH`. Tabel ini
kini punya descriptor `dataLifecycle` `delegated` (`reporting.export_runs`) dan
sudah keluar dari ledger retensi warisan. Purge-nya adalah
`bun run reporting:exports:purge` (`scripts/reporting-exports-purge.ts`, fungsi
di `application/export-retention-purge.ts`), harian pukul 03:16.

| Apa                                                     | Aturan                                                                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Run dengan `expires_at` lewat lebih dari 1 hari         | berkas artefaknya dihapus, lalu barisnya                                                                        |
| Run yang belum kedaluwarsa, atau masih di masa tenggang | tidak disentuh (rute unduh masih melayaninya sampai `expires_at`)                                               |
| Run gagal (`expires_at` NULL)                           | tidak pernah dipilih: ia tidak punya artefak. Membatasi run gagal adalah pertanyaan terpisah yang masih terbuka |
| Tenant di bawah legal hold                              | dilewati, berkas dan baris, apa pun statusnya                                                                   |

- **Berkas dulu, baru baris.** Baris memegang satu-satunya penunjuk ke berkas.
  Menghapus baris lebih dulu lalu mati sebelum berkas akan menyisakan artefak yang
  tidak bisa ditemukan siapa pun; berkas dulu menyisakan baris yang menunjuk
  berkas yang hilang, yang diselesaikan pass berikutnya (berkas yang sudah tidak
  ada dihitung terhapus). Sejak Issue #1938 satu pass adalah
  SATU transaksi: legal hold ditanyakan (mengambil lock retensi shared tenant),
  baris yang jatuh tempo dibaca, berkasnya dihapus, dan baris yang berkasnya sudah
  hilang dihapus, sehingga hold yang dibuat pada saat itu menunggu batch dan tidak
  ada hold yang bisa di-commit di antara pemeriksaan dan penghapusan berkas yang
  tidak bisa dibatalkan. Loop berkas berhenti mengambil berkas baru setelah
  anggaran 10 dtk (idle-in-transaction timeout role worker 30 dtk). Bila transaksi
  di-rollback setelah berkas dihapus, baris run yang sudah kedaluwarsa itu tetap
  ada dan menunjuk berkas yang hilang (unduhan memang ditolak setelah kedaluwarsa)
  dan pass berikutnya menghapusnya.
- **Berkas yang tidak bisa dihapus mempertahankan barisnya**, dicatat hanya
  dengan kelas galat, dan membuat run `partial` (exit non-nol). Path harus
  teresolusi tepat di bawah `<REPORTING_EXPORT_ROOT_PATH>/<tenantId>/`, penghapusan
  tidak pernah rekursif, dan direktori kosong dibiarkan. Jalankan job di host yang
  menyimpan berkasnya, dengan root path dan direktori kerja yang sama dengan
  `reporting:exports:dispatch`.
- **Satu hari masa tenggang, tidak dapat dikonfigurasi.** `awcms_app` menghitung
  `expires_at` dari jamnya sendiri dan rute unduh membandingkan dengannya; purge
  membandingkan dengan jam database, jadi sehari itu menyerap selisihnya. Jendela
  ini adalah `retentionMinDays` = `retentionMaxDays` = 1 milik descriptor,
  konstanta job, dan lantai database; mengubahnya adalah migrasi.
- **Dua lapis.** Aturannya ada di predikat purge sendiri dan lagi sebagai policy
  RESTRICTIVE `FOR DELETE TO awcms_worker` (`sql/191`), sehingga predikat yang
  salah menghapus lebih sedikit, tidak pernah lebih banyak. `awcms_worker` sudah
  memegang `SELECT` dan `INSERT` (ia menulis run); `sql/191` hanya menambah
  `DELETE`, dan `security:readiness` mematok grant serta ekspresi policy-nya.
- **Jam tidak dapat dimundurkan oleh role runtime (`sql/192`, Issue #2091).**
  `awcms_app` masih memegang `UPDATE` pada tabel (jalur penghapusan data subjek
  memutus `requested_by`), sehingga ia dulu bisa memundurkan `expires_at` dan
  membuat baris tenant-nya sendiri jatuh tempo lebih awal dari yang diiklankan.
  Trigger penjaga `BEFORE UPDATE OF expires_at`
  (`awcms_reporting_export_runs_expiry_guard`, pola `sql/998`, dikunci pada
  `awcms_app` dan anggotanya; superuser dan pemilik tabel di luar penjaga) kini
  menolak dengan `23514`: perpindahan ke nilai yang lebih awal, dan mengosongkan
  jam yang sudah terisi menjadi NULL (jam NULL tidak pernah jatuh tempo di bawah
  lantai, jadi mengosongkannya akan menyimpan berkas dan baris melewati jendela).
  Run yang gagal berjam NULL; ia boleh diberi nilai yang tidak di masa lalu,
  tidak pernah nilai masa lalu (yang membuatnya langsung jatuh tempo). Maju,
  nilai yang tidak berubah, dan setiap pernyataan yang tidak menyebut
  `expires_at` (jalur penghapusan) lolos. `security:readiness` mematok trigger
  itu (isi fungsi, `UPDATE OF expires_at`, tanpa `WHEN`, himpunan trigger tabel
  yang tertutup). `INSERT` tidak dijaga: jam ditulis sekali, bersama barisnya.
  Berkas artefak tidak ikut backup database, jadi database yang dipulihkan
  menghidupkan kembali baris yang berkasnya sudah hilang; purge berikutnya
  menghapusnya lagi.
- **Role runtime tidak bisa menghapus run (`sql/948`, Issue #2109).** `sql/019`
  meninggalkan `DELETE` pada tabel ini di `awcms_app`, sehingga lantai `sql/191`
  hanya mengikat worker sementara role runtime (setiap jalur request) dapat
  menghapus run tenantnya sendiri kapan saja. Inventaris penulis, per titik
  panggil: `INSERT` hanya `generateExportRun` (`awcms_app`); `UPDATE` hanya
  penghapusan data subjek yang memutus `requested_by`; `DELETE` hanya
  `purgeExpiredExportRuns` (`awcms_worker`, di dalam lantai). Purge generik
  data-lifecycle melewati tabel ini (descriptor `delegated`), erasure tidak
  pernah menghapus barisnya, dan tenant tidak pernah dihapus permanen.
  Maka `sql/948` mencabut `DELETE` dari `awcms_app`; `security:readiness`
  mengunci kondisi akhir (`SELECT`, `INSERT`, `UPDATE`) di
  `RETIRED_TENANT_TABLE_PRIVILEGES`, sehingga grant yang dilebarkan lagi membuat
  pemeriksaan grant role runtime merah.
- **Run pertama.** Artefak yang lewat masa berlakunya sudah menjawab `410`, jadi
  tak ada yang bisa mengambil apa yang dihapus run pertama; jalankan
  `bun run reporting:exports:purge --dry-run` untuk melihat jumlah run yang jatuh
  tempo per tenant lebih dulu.

### API

`GET /api/v1/reports/projections[/{key}]`,
`POST .../projections/{key}/rebuild[/cancel]`,
`POST .../projections/{key}/reconcile`,
`GET/POST /api/v1/reports/exports`, `POST .../exports/{id}/disable`,
`POST .../exports/trigger`, `GET .../exports/runs`,
`GET .../exports/runs/{id}/download` — see
`openapi/modules/reporting.openapi.yaml`. Every mutation
(`rebuild`, `rebuild/cancel`, `exports` create/disable/trigger) requires
`Idempotency-Key`; `reconcile` and every `GET` do not (no business-state
mutation).

### Permissions

Additive to the pre-existing `reporting.dashboard.read` (migration 010,
unchanged): `reporting.projections.{read,rebuild,analyze}`,
`reporting.exports.{read,configure,export}` (migration 070,
`domain/projection-permissions.ts`'s `REPORTING_PROJECTION_PERMISSIONS`
single source of truth).

**Two enforcement layers for reading a projection** (list/get-detail/
reconcile): the route's own coarse `authorizeInTransaction` gate
(`reporting.projections.read`/`.analyze`) is necessary but NOT
sufficient — every descriptor also declares its OWN
`ProjectionDescriptor.requiredPermission`, additionally enforced by
`domain/projection-permission-filter.ts` (filters the list, 403s a
single-key lookup) — same pattern
`module-management/domain/navigation-registry.ts`'s
`filterVisibleNavigationEntries` already established for admin nav. All
three descriptors registered in this PR happen to share the same
`requiredPermission`, so this second layer is not yet distinguishable
from the first for any REAL descriptor today — but it is what stops a
caller holding only the coarse permission from seeing a FUTURE
narrower-permissioned projection a derived module registers (reviewer
finding, PR #781).

### Admin UI

`/admin/reporting` (`src/pages/admin/reporting.astro`, ADR-0051) — the
projection cards with live freshness status, metric values and the most
recent reconciliation; rebuild / cancel-rebuild / reconcile actions;
rebuild history; scheduled-export management (create, disable) and
on-demand trigger; export-run history with checksum-verified download
links. It also renders `email-health`, the one dashboard view `/admin`
never picked up.

Every mutation goes through the real `/api/v1/reports/*` endpoints — no
privileged shortcut, no SQL in the page. Five of them send a fresh
per-click `Idempotency-Key`; `reconcile` sends none, because that
endpoint mutates no business state and requires none.

<!-- historis:mulai -->

> This section previously described `/admin/reporting/projections` and a
> `submitJson` helper. Neither existed in this repo — the text came over
> with the port and was never true here. Nothing rendered any of this
> until the page above landed; the module simply had no `navigation`
> entry, so the registry gate that would have caught a dangling path had
> nothing to check. Docs are not gated the way descriptors are.

<!-- historis:selesai -->

## Belum tersedia

- **Tidak ada worker, materialized view, atau caching layer** untuk KELIMA endpoint live di atas — endpoint-endpoint ini sengaja tetap live aggregation setiap request, tidak berubah oleh §Projections di bawah. Untuk tenant dengan volume data besar (banyak sync node/decision log), latensi dashboard akan mengikuti biaya query langsung; optimasi (materialized view terjadwal, cache, dsb.) sengaja **di luar scope** issue 9.1 ini. Issue #753 (§Projections di bawah) menambahkan jalur BARU dan TERPISAH (proyeksi read-model + worker + freshness) yang membungkus SEBAGIAN dari dua endpoint ini (access-audit, module-usage) tanpa mengubah endpoint live itu sendiri — keduanya tetap tersedia berdampingan, bukan salah satu digantikan.
- Tidak ada pagination/filter tanggal kustom pada `access-audit` — window 30 hari saat ini hardcoded (`ACCESS_AUDIT_DECISION_WINDOW_DAYS`).
- Modul domain turunan (mis. AWPOS) menambah view reporting domainnya sendiri (penjualan, stok, pajak) di modul terpisah, bukan di modul generik ini.
- `GET /api/v1/reports/email-health` (#5 di atas) tetap **belum** ada di SSR dashboard (`src/pages/admin/index.astro`) — dashboard admin masih menampilkan empat view pertama (tenant activity, access/audit, sync health, module usage). Sejak ADR-0051 view kelima ini dirender di `/admin/reporting` (§Admin UI di atas), jadi ia tidak lagi API-only; memindahkannya/menduplikasinya ke kartu `/admin` sengaja tidak dilakukan — satu view satu tempat.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:43271dcb61f781cb5271f15a75444c60a249db9e318d9f1d2344ef0d19e37920 -->

# Module Management

Registry modul berbasis basis data yang sadar-tenant. Infrastruktur generik untuk
mengelola setiap modul terdaftar lainnya — bukan fitur spesifik domain.
Diport dan diadaptasi dari modul module-management awcms-mini.

## Apa yang dikerjakannya

- **Sinkronisasi deskriptor** (`application/descriptor-sync.ts`) — membaca
  registry kode dalam-proses yang tepercaya (`listModules()`,
  `src/modules/index.ts`) lalu meng-upsert-nya ke registry basis data
  (`awcms_modules` +
  `awcms_module_dependencies`/`_navigation`/`_jobs`, migrasi 008). Idempoten
  secara alami. Menolak menulis bila registry gagal validasi graf dependensi
  (`_shared/module-dependency-graph.ts`).
- **Katalog modul** (`application/module-catalog.ts`) — menggabungkan metadata
  statis tiap deskriptor yang selalu mutakhir dengan state siklus hidup yang
  dilacak basis data. `GET /api/v1/modules`, `GET /api/v1/modules/{moduleKey}`.
- **Siklus hidup modul per tenant** (`application/tenant-module-lifecycle.ts`) —
  enable/disable per tenant, tervalidasi dependensi. Baris
  `awcms_tenant_modules` yang tidak ada berarti "aktif secara bawaan"
  (kompatibel mundur). Modul `isCore` tidak bisa dinonaktifkan (mencegah admin
  terkunci di luar). Hanya menulis `awcms_tenant_modules`, tidak pernah
  melepas-muat kode.
- **Pengaturan modul** (`application/module-settings.ts`) — preferensi
  operasional yang sadar-tenant dan **bukan rahasia**. `PATCH` melakukan
  shallow-merge. Kunci berbentuk-rahasia dan nilai berbentuk-rahasia ditolak
  saat request (tidak pernah disimpan), memakai ulang
  `findSensitiveKeys`/`findSecretShapedValues` dari `_shared/redaction.ts`.
- **Sinkronisasi/status izin** (`application/permission-sync.ts`) — laporan
  baca-saja `synced`/`missing`/`orphaned`/`mismatched_description` terhadap
  `awcms_permissions`. Tidak pernah menulis ke katalog.
- **Registry navigasi** (`application/navigation-registry.ts`) — menyaring entri
  navigasi yang dideklarasikan modul berdasarkan status modul, keaktifan tenant,
  dan izin yang dibutuhkan, sebagai daftar datar untuk `GET /api/v1/modules`.
  Penyaringan navigasi **bukan** otorisasi.
- **Model sidebar** (`domain/sidebar-menu.ts`) — deklarasi yang sama,
  dikelompokkan ke dalam pohon `type -> module -> entries` milik shell admin.
  `src/layouts/AdminLayout.astro` merender dari sini; sebelumnya ia menyimpan
  array tulisan-tangannya sendiri, yang sudah melenceng menjadi tiga entri
  menunjuk halaman yang tidak ada dan delapan halaman yang tak pernah didengar
  registry. `tests/admin-navigation-registry.test.ts` mengikat deklarasi ke
  sistem berkas dalam dua arah.

  **Label dan ikon pada deskriptor (Issue #1462, kontrak 4.12.0).** Entri
  `navigation` boleh membawa `label` (teks Inggris, sekaligus msgid gettext-nya)
  dan `icon` (glyph yang dimiliki `ADMIN_ICON_PATHS`), sehingga modul yang
  menambah layar tidak lagi mengedit tabel pusat `SIDEBAR_LABELS` /
  `DEFAULT_SIDEBAR_ICONS`. Kedua sumber dibaca selama masa transisi; tabel pusat
  menang bila memiliki kuncinya, dan tes registry gagal pada pertentangan, label
  kosong, entri tanpa kedua sumber, glyph tak dikenal, atau label deklarasi yang
  tak ada di `locales/`. Sudah dipindah: `form_drafts`, `site_search`,
  `newsletter`, `site_profile` (sidebar ter-render identik byte). Tanpa
  deklarasi, tabel pusat menentukan, persis seperti sebelumnya.

  **Layar yang masih tertunda, di deskriptor (Issue #1463, kontrak 4.13.0).**
  Modul boleh mendeklarasikan `screensPending: [{ permission, reason }]` untuk
  permission miliknya yang belum punya layar admin, tanpa mengedit ledger pusat
  `scripts/admin-screen-coverage-ledger.ts`. `admin:screen-coverage:check`
  membaca keduanya dengan aturan shrink-only yang sama. Plafon pusat: hanya
  permission yang dideklarasikan modul itu sendiri, alasan tidak kosong, tanpa
  duplikat, tanpa tumpang tindih dengan ledger pusat, dan tidak pernah sebuah
  keputusan `DELIBERATELY_UNSCREENED`. Sudah dipindah: `comments` (3) dan
  `form_drafts` (2).

  **Urutan registry di deskriptor (Issue #1465, kontrak 4.14.0).** Modul boleh
  mendeklarasikan `registerAfter: "<kunci modul>"` alih-alih bergantung pada
  posisinya di `src/modules/index.ts`. Registry dasar = `positionalModules` +
  `anchoredModules` (urutan array tak berarti, dijaga alfabetis), diselesaikan
  `orderByRegisterAfter` di `_shared/module-registry-order.ts`: pengikut
  mendarat tepat setelah blok jangkarnya, jangkar boleh berjangkar, dan
  deklarasi yang tak terselesaikan ditaruh paling akhir tanpa melempar (load
  modul tidak pernah memvalidasi). `modules:dag:check` gagal pada jangkar tak
  dikenal, diri sendiri, atau kosong, dan pada siklus. Sudah dipindah:
  `telegram_engagement`, `crm_follow_up`, `omnichannel_inbox`; urutan hasilnya
  tidak berubah.

  **Environment di deskriptor (Issue #1466, kontrak 4.15.0).** Modul boleh
  mendeklarasikan `environment: { rules, exampleFragment, computedReads,
jobScoped }` untuk variabel miliknya, tanpa mengedit aturan pusat
  `validate-env`, `.env.example`, `COMPUTED_ENV_READS`, dan `JOB_SCOPED`.
  `config:validate` menerapkan aturan deklarasi sesudah aturan pusat;
  `config:env:coverage:check` menerima nama fragmen sebagai terdokumentasi dan
  membaca computed read deklarasi; `jobs:env-allowlist` menggabungkan scoping job
  deklarasi ke berkas `ops/awcms-jobs.env-*` ter-generate (identik byte untuk yang
  dipindah). Plafon pusat, ditegakkan `jobs:env-allowlist:check` lewat
  `scripts/lib/module-environment.ts`: deskriptor hanya MENAMBAH atau
  MEMPERSEMPIT. Aturan harus nama baru, tidak pernah `required`, dan dibaca kode
  modul itu sendiri; nama mirip-secret di fragmen hanya sebagai placeholder
  ber-komentar; computed read berada di berkas modul sendiri dan harus tetap
  cocok dengan kode; scoping job hanya boleh mempersempit secret yang dibaca
  modul itu ke skrip yang ada, dan tidak boleh menyentuh nama yang sudah
  diklasifikasi `JOB_SCOPED`/`WEB_ONLY`/`TOOLING_ONLY`/`GLOBAL_SECRETS`. Daftar
  terlarang global dan kelas job peran-khusus tetap pusat. Sudah dipindah:
  scoping job `push_delivery` (3 secret) dan dua aturan, dua aturan bukti DNS
  sender milik `email`, dan dua aturan pertukaran token milik
  `social_publishing` (saklar Facebook dan id aplikasi Meta). Login role-khusus
  (`EMAIL_SENDERS_VERIFY_DATABASE_URL`, `SOCIAL_TOKEN_DATABASE_URL`), aturan
  proses platform (`APP_PROCESS_COUNT`, `APP_SHUTDOWN_TIMEOUT_MS`), dan setiap
  aturan lintas-variabel tetap di `scripts/lib/env-rules.ts` /
  `scripts/validate-env.ts`.

  **Penolakan beralasan di deskriptor (Issue #1467, kontrak 4.16.0).** Modul
  boleh mendeklarasikan `exemptions: { boundedByDesign, noSubjectData,
grantReaders }` untuk tabel dan berkas miliknya, tanpa mengedit
  `BOUNDED_BY_DESIGN` (`data-lifecycle:table-coverage:check`), `NO_SUBJECT_DATA`
  (`subject-data:coverage:check`) dan `GRANT_READERS`
  (`access:grant-readers:check`). Tiap gerbang membaca daftar pusat ditambah
  deklarasi, dan mencetak masalah deklarasi itu sendiri. Plafon pusat,
  `scripts/lib/module-exemptions.ts`: tabel harus ada di `sql/` dan DITULIS
  kode modul itu sendiri (`INSERT INTO` / `UPDATE` / `DELETE FROM` literal di
  luar `module.ts`, komentar dibuang, identifier utuh: deskriptor yang menyebut
  sebuah tabel bukan bukti ia memilikinya, Issue #1748); pembaca grant harus berkas yang ada
  di direktori modul sendiri; alasan harus sesubstantif batas pusat (120 / 60 /
  60 karakter); satu entri muncul sekali dan tidak mengulang entri atau baris
  ledger pusat; dan `identity_access`, pemilik model grant, tidak boleh
  mendeklarasikan pembaca grant. Daftar tabel grant, tabel pensiun, dan
  kelonggaran `tableName` deskriptor tetap pusat. Sudah dipindah: `crm_leads` (5
  bounded, 2 tanpa-subjek); daftar gabungan identik dengan sebelumnya. Tanpa
  deklarasi, hanya daftar pusat yang berlaku.

  **Hook request harness di deskriptor (Issue #1469, kontrak 4.17.0).** Modul
  yang rutenya sendiri butuh sesuatu ditambahkan ke setiap request tes integrasi
  (mis. bukti terselesaikan) mendeklarasikan `harnessHooks: [{ key, file, paths,
reason }]`, tanpa menambah baris `await` di `invoke` pada
  `tests/integration/harness.ts`. `file` adalah `src/modules/<key>/testing/*.ts`
  yang mengekspor `harnessRequestHook`; harness memuatnya sesudah hook `challenge`
  pusat, menjalankannya hanya untuk path yang dideklarasikan, dan setiap hook
  punya opt-out per kunci (`invoke(..., { hooks: { "kunci": false } })`). Plafon
  pusat, `harness:hooks:check` lewat `scripts/lib/module-harness-hooks.ts`: berkas
  berada di direktori `testing/` modul sendiri dan mengekspor fungsinya; path
  adalah path literal fragmen OpenAPI modul sendiri; kunci unik dan bukan kunci
  pusat yang dicadangkan (`challenge`); runner memberi hook deskripsi request
  baca-saja dan menggabungkan hasilnya DI BAWAH field body milik pemanggil (tanpa
  header, `locals`, handler, maupun database). Belum ada modul yang
  mendeklarasikannya; hook challenge yang ada pindah ke runner yang sama tanpa
  perubahan. Tanpa deklarasi, hanya hook pusat yang berjalan.

  **Setelan migrasi di deskriptor (Issue #1470, kontrak 4.18.0).** Modul yang
  migrasinya sendiri membaca setelan sesi non-tenant dengan `current_setting(...)`
  mendeklarasikan `migrationSettings: [{ name, reason }]`, tanpa mengedit
  allow-list di `tests/migration-tenant-guc-consistency.test.ts`. Gerbang (tes itu)
  mengizinkan daftar pusat ditambah setiap deklarasi valid. Plafon pusat,
  `scripts/lib/module-migration-settings.ts`: nama harus
  `awcms.<kunci_modul_ini>.<setelan>` (satu segmen huruf kecil, jadi modul hanya
  bisa menambah setelan yang terikat padanya), tidak pernah GUC tenant, `app.*`,
  atau tiruan `tenant`; satu migrasi di `sql/` harus benar-benar membacanya
  (deklarasi basi gagal); tidak mengulang entri pusat; alasan nyata. GUC tenant dan
  entri pusat (`transaction_isolation`, `awcms.realtime_wake` yang tidak terikat
  modul) tetap pusat. Belum ada modul yang mendeklarasikannya. Tanpa deklarasi,
  hanya daftar pusat yang berlaku.

  **Hak `awcms_app` yang dipersempit di deskriptor (Issue #1471, kontrak 4.19.0,
  ditinjau keamanan).** Modul boleh mendeklarasikan `expectedPrivileges: [{ table,
appMay, reason }]` untuk tabel tenant-scoped (FORCE RLS) miliknya yang hak
  `awcms_app`-nya LEBIH SEDIKIT dari default empat verba, tanpa mengedit peta pusat
  `RETIRED_TENANT_TABLE_PRIVILEGES` di `scripts/security-readiness.ts`.
  `security:readiness` menggabungkan entri valid ke perbandingan yang sama terhadap
  database termigrasi (himpunan tepat, dua arah, plus pemeriksaan
  TRUNCATE/TRIGGER/REFERENCES dan tingkat-kolom) dan gagal tertutup pada entri tak
  valid; `db:expected-privileges:check` memvalidasi tanpa database. Deklarasi
  adalah EKSPEKTASI, bukan pemberian hak: hak tetap hanya datang dari migrasi, dan
  tidak ada field untuk role selain `awcms_app`, sehingga `awcms_worker`, role
  setup, dan semua job role-khusus tak terjangkau. Plafon pusat,
  `scripts/lib/module-expected-privileges.ts`: tabel ada, ber-FORCE RLS, dan
  DITULIS kode modul itu sendiri (fakta kepemilikan yang sama dengan `exemptions`:
  tulis literal di luar `module.ts`, Issue #1748); bukan RLS-free (`GLOBAL_TABLE_FORBIDDEN_PRIVILEGES`
  tetap pusat) dan bukan milik matriks pusat mana pun
  (`RETIRED_TENANT_TABLE_PRIVILEGES`, `WORKER_ROLE_GRANTS`, matriks setup, dispatch,
  dan credential-report): entri pusat selalu menang, dan juga di-spread terakhir
  saat penggabungan; `appMay` himpunan tak kosong dari
  SELECT/INSERT/UPDATE/DELETE yang LEBIH SEMPIT dari keempatnya; alasan nyata; satu
  deklarasi per tabel. Sudah dipindah: `crm_leads` (12 tabel), peta gabungan
  identik byte dengan sebelumnya; pin audit/ledger dan semua entri pusat lain tetap
  pusat. Tanpa deklarasi, hanya matriks pusat yang berlaku.

  Diport dari `domain/sidebar-menu.ts` milik awcms-micro **dikurangi lapisan
  override per tenant** — tabel `sidebar_menu_types`/`sidebar_menu_items` dan
  editor admin di sana membolehkan tenant mengurutkan ulang, menyembunyikan,
  melabel ulang, dan memindah-kelompokkan entri. Itu butuh migrasi dan merupakan
  inkremen terpisah; model di sini adalah bawaan yang di atasnya override
  tersebut diterapkan, jadi ia datang tanpa kerja ulang.

- **Seksi sidebar** (`ModuleNavigationEntry.sectionLabelKey` / `sectionLabel` / `sectionScope`, kontrak `4.20.0`, Issue #1779) — modul menamai lipatan berlabel tempat tiap entri berada; entri satu modul yang menyebut satu seksi dirender sebagai satu lipatan, dan `sectionScope: "shared"` menghimpun entri beberapa modul pada satu tipe menu menjadi satu. Hanya presentasi (izin, rute, guard tidak berubah); `tests/sidebar-sections.test.ts` membuktikan path yang terlihat identik sebelum dan sesudah pengelompokan.
- **Menu platform ("Sistem")** (Issue #1781) — `tenant_admin`, `tenant_domain`, `idn_admin_regions`, `identity_access`, `profile_identity`, `logging`, `domain_event_runtime`, `reporting`, `data_lifecycle`, `form_drafts`, `module_management`, `sync_storage`, `workflow` dan `email` mendeklarasikan entrinya ke enam seksi bersama yang tetap (`_shared/platform-sidebar-sections.ts`: Tenant & organisasi, Pengguna & akses, Log & audit, Data & privasi, Modul, menu & sinkronisasi, Email) dan berada di tipe menu `system`; shell menempatkan keenamnya tepat setelah Dasbor sistem / Akun saya. `tests/sidebar-system-sections.test.ts` mengunci judul, urutan, penempatan tiap path, dan bahwa pengelompokan tidak mengubah path yang terlihat untuk setiap himpunan izin.
- **Indikator topbar** (`ModuleDescriptor.topbarIndicators`, kontrak `4.21.0`, Issue #1782) — modul mendeklarasikan ikon topbar berhitungan (`key`, `labelKey`/`label`, `icon`, `href`, `countPath`, `requiredPermission`, `order`); shell menggambarnya hanya untuk pemegang izin dan satu poller generik membaca `data.count` dari `countPath`. Visibilitas, bukan otorisasi: endpoint hitungan wajib mengotorisasi sendiri pemanggilnya (default-deny). `domain/topbar-indicators.ts` memuat aturan bentuk (dijalankan `modules:compose:check` sebagai `invalid_topbar_indicator`) dan komposernya. Belum ada modul base yang mendeklarasikannya.
- **Preset modul** (`domain/module-presets.ts`, `application/module-presets.ts`)
  — profil bernama (`minimal`, `website`, `news_portal`, `back_office`) yang
  sebuah tenant bisa dibawa KE sana dalam satu aksi. Sebuah preset MENGAKTIFKAN
  apa yang didaftarnya dan MENONAKTIFKAN setiap modul yang aktif, tak terdaftar,
  dan tak terlindungi; enable-saja akan membuat preset tak berguna sebagai cara
  mencapai sebuah profil. Dijalankan lewat primitif
  `enableTenantModule`/`disableTenantModule` yang sudah ada, satu panggilan per
  perubahan yang direncanakan, sehingga sebuah perubahan tetap bisa ditolak dan
  dilaporkan alih-alih ditelan (`complete: false` dengan alasan per modul).

  "Terlindungi" bukan `isCore`: hanya `module_management` yang menyetel flag itu,
  dan sisanya terlindungi secara tidak langsung oleh pemeriksaan dependensi
  balik. `resolveProtectedModuleKeys` membuatnya eksplisit untuk perencanaan.

  Tanpa izin baru: sebuah apply ADALAH deretan enable dan disable, jadi
  `POST .../presets/{name}/apply` menggerbangi pada
  `module_management.tenant_modules.disable` — yang lebih kuat di antara dua izin
  yang memang sudah dibutuhkan panggilan di bawahnya. Aksi baru akan butuh
  migrasi seed, dan aksi yang tak ter-seed men-deny bahkan sang owner.

- **Matriks tenant-modul** (`application/module-matrix.ts`) — setiap modul ×
  apa yang penting bagi tenant ini, dalam DUA kueri (katalog + entri tenant;
  sisanya murni). Menambahkan dua peringatan siklus hidup dengan menjalankan
  ulang `evaluateModuleEnable`/`evaluateModuleDisable` yang SESUNGGUHNYA terhadap
  state aktual tiap modul, bukan penurunan ulang di sisi UI yang bisa melenceng
  dari endpoint-nya.

  Satu arah dengan sengaja: `dependencyWarning` hanya untuk modul yang
  DINONAKTIFKAN, `reverseDependencyWarning` hanya untuk yang AKTIF. Dua kombinasi
  lainnya tidak mungkin muncul, dan menanyakan `evaluateModuleEnable` tentang
  modul yang sudah aktif akan korsleting ke `MODULE_ALREADY_ENABLED` — jawaban
  yang tampak seperti pemeriksaan padahal bukan.

  **Tanpa kolom health.** Matriks awcms-micro punya satu, disuapi pembaca health
  ter-BATCH yang basis ini tidak punya; `fetchModuleHealthReport` per baris akan
  menjadi 21 pembacaan dalam satu transaksi. Health tetap di
  `GET /api/v1/modules/{moduleKey}/health` sampai pembaca ter-batch ada.

- **Ringkasan audit modul** (`application/module-audit-summary.ts`) — aktivitas
  terkini yang tercatat terhadap satu kunci modul (`tenant_module`,
  `module_settings`, `module_health`, `module_preset`). Digerbangi
  `logging.audit_trail.read`, bukan izin module-management: baris-baris ini
  adalah baris audit-log, dan siapa pun yang tidak boleh membaca audit log tidak
  boleh mendapat tampilan tersaringnya lewat pintu lain. `module_registry`
  dikecualikan — `resource_id` milik sinkronisasi deskriptor bukan kunci modul,
  jadi ia takkan cocok apa pun sambil menyiratkan ia mungkin cocok.

- **Penataan sidebar** (paruh override `domain/sidebar-menu.ts`,
  `application/sidebar-menu-config.ts`, `sql/071`/`sql/072`) — pengurutan ulang,
  penyembunyian, pelabelan ulang, pemindahan antar seksi, dan seksi kustom per
  tenant, diterapkan di atas bawaan yang diturunkan dari kode.

  Disimpan sebagai DELTA, tidak pernah sebagai snapshot. Tenant tanpa baris apa
  pun merender persis bawaan kode, dan itulah yang membuat entri navigasi modul
  yang baru ditambahkan muncul di mana-mana tanpa migrasi data; snapshot akan
  membekukan sidebar tiap tenant pada momen mereka pertama kali menyentuhnya.

  **Tenant bisa meng-override, tidak pernah menyuntik.** Setiap baris tersimpan
  diresolusi BERDASARKAN KUNCI terhadap `buildDefaultSidebarModel`, dan yang tidak
  cocok apa pun diabaikan — tidak ada jalur kode dari badan request ke tautan
  menu baru. Override juga diterapkan SEBELUM `composeSidebarSections`, sehingga
  melabel ulang atau memindahkan sebuah entri tidak pernah bisa membawanya
  melewati `requiredPermission` atau modul yang dinonaktifkan.

  `module_management.navigation.configure` (`sql/072`) menggerbangi mutasinya;
  pembacaannya memakai ulang `navigation.read` yang sudah ada. Tenant yang sudah
  ada TIDAK otomatis memperoleh izin baru itu — lihat catatan operator pada
  migrasinya.

- **Registry job** (`application/job-registry.ts`) — metadata khusus dokumentasi
  tentang perintah operasional tiap modul. Tidak pernah menjadi permukaan
  eksekusi.
- **Health/kesiapan** (`application/health-registry.ts`) — sinyal murah dan
  terbatas (registry tersinkron, migrasi terterapkan, izin tersinkron,
  pengaturan valid, job terdokumentasi, OpenAPI/AsyncAPI terdokumentasi).
  `GET .../health` adalah pembacaan pasif; `POST .../health/check` mencatat
  riwayat dan menjalankan pemeriksaan provider langsung apa pun (belum ada di
  basis ini).

## "Sinkron dulu"

`awcms_tenant_modules`, `awcms_module_settings`, dan
`awcms_module_health_checks` semuanya punya foreign key ke
`awcms_modules.module_key`. Mendaftarkan sebuah modul di `src/modules/index.ts`
**tidak** otomatis membuat baris registry-nya. Setiap mutasi bercakupan tenant
yang butuh baris registry itu ada (`enableTenantModule`, `disableTenantModule`,
`updateModuleSettings`, `runModuleHealthCheck`) memanggil `syncModuleDescriptors(tx)`
sendiri terlebih dahulu — jangan mengandaikan seorang operator sudah menjalankan
`POST /api/v1/modules/sync` sebelumnya.

## Komposisi module-registry (Issue #178, ADR-0025; ADR-0034 §3)

Berbeda dari siklus hidup tenant di atas: **modul mana yang ada di dalam kode**
ditentukan saat build/kompilasi, bukan saat runtime dan tidak pernah dari masukan
tenant. ADR-0034 §3 menghapus jalur aplikasi turunan — mesin komposisi kini
memvalidasi registry **base** yang sudah ditinjau (bentuk yang sama dengan yang
dihasilkan modul domain baru yang ditambahkan langsung ke `src/modules/`).

- **`domain/module-composition.ts`** — mesin validasi murni.
  `composeModuleRegistry(registry)` / `validateComposedModuleRegistry(registry)`
  menolak: kunci modul duplikat, dependensi hilang/siklik (memakai ulang
  `_shared/module-dependency-graph.ts`), konflik/ketiadaan penyedia kapabilitas
  (`ModuleCapabilityContract`), ketidakcocokan profil deployment, konflik jalur
  navigasi, dan deskriptor job tidak valid (memakai ulang
  `domain/job-registry.ts`). Ia tinggal di sini — bukan `_shared/` — supaya kedua
  validator yang dipakai ulang diimpor secara bersih (DAG turun dari `_shared/`,
  job-registry sebagai saudara sejajar); lihat header berkasnya dan ADR-0025
  untuk alasan penempatannya.
- **`buildComposedModuleInventory()`** — snapshot deterministik, terurut
  berdasarkan kunci, bebas timestamp untuk bukti CI/rilis
  (`docs/awcms/module-composition-inventory.json`).
- **Gerbang** (semuanya di `bun run check` + CI): `modules:compose:check`,
  `modules:composition:inventory:generate`/`:check`.
- Fixture: `tests/fixtures/example-domain-modules/` (contoh modul domain
  pendukung pengujian), dijalankan oleh `tests/module-composition-fixture.test.ts`.

## Permukaan API

| Metode + Path                                       | Izin                                       |
| --------------------------------------------------- | ------------------------------------------ |
| `GET /api/v1/modules`                               | `module_management.modules.read`           |
| `GET /api/v1/modules/{moduleKey}`                   | `module_management.modules.read`           |
| `POST /api/v1/modules/sync`                         | `module_management.modules.sync`           |
| `GET /api/v1/modules/{moduleKey}/health`            | `module_management.health.read`            |
| `POST /api/v1/modules/{moduleKey}/health/check`     | `module_management.health.check`           |
| `GET /api/v1/modules/{moduleKey}/jobs`              | `module_management.jobs.read`              |
| `GET /api/v1/modules/{moduleKey}/permissions`       | `module_management.permissions.read`       |
| `GET /api/v1/tenant/modules`                        | `module_management.tenant_modules.read`    |
| `POST /api/v1/tenant/modules/{moduleKey}/enable`    | `module_management.tenant_modules.enable`  |
| `POST /api/v1/tenant/modules/{moduleKey}/disable`   | `module_management.tenant_modules.disable` |
| `GET /api/v1/tenant/modules/{moduleKey}/settings`   | `module_management.settings.read`          |
| `PATCH /api/v1/tenant/modules/{moduleKey}/settings` | `module_management.settings.update`        |
| `GET /api/v1/access/modules`                        | `identity_access.access_control.read`      |

Semua mutasi berisiko tinggi (sync, enable, disable, pembaruan pengaturan,
pemeriksaan health) menulis peristiwa audit ke `awcms_audit_events` dengan
`module_key = 'module_management'`.

## Diadaptasi untuk basis ini

Relatif terhadap sumber awcms-mini, komposisi module-registry MEMANG ada
(Issue #178 — `modules:compose:check`, `modules:composition:inventory:*`; lihat
seksi di atas). ADR-0034 §3 menghapus jalur aplikasi turunan (sambungan
`application-registry.ts`, namespace migrasi 900-999, dan gerbang
`extension:check`) — awcms adalah template yang dipakai langsung, jadi semua itu
tidak lagi ada. Berikut ini tetap dengan sengaja **tidak** diport (mereka
bergantung pada toolchain/UI yang tidak ada di repo ini, atau dijadwalkan
terpisah): preset modul tenant, matriks tenant-modul, ringkasan audit modul (UI
admin), dan pemeriksaan health provider email secara langsung. Registry inti,
siklus hidup, pengaturan, sinkronisasi izin, navigasi, job, health, dan layanan
komposisi semuanya ada.

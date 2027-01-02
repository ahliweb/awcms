🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:8ee96a90ecc5a6a2dc03862197c5229b429bd2339c467c8563c0dc366e4df1f5 -->

# Sync Storage

Fondasi sinkronisasi offline-first yang diport dari modul `sync-storage` awcms-mini
yang sudah terbukti. Menyediakan pertukaran event node-ke-node ber-autentikasi HMAC
(outbox/inbox), pelacakan konflik optimistic-concurrency, dan antrean unggah object
sync dengan dispatcher internal. Lihat skill `awcms-sync-hmac` dan dokumen
`08_sop_operasional_user_guide.md` / `10_template_kode_coding_standard.md`.

## Cakupan — Outbox/Inbox

- `awcms_sync_nodes` — registrasi node sync per tenant (`node_code` unik per
  tenant), status active/inactive, checkpoint (`last_pull_sequence`),
  `last_pushed_at`/`last_pulled_at`. Node meregistrasi diri otomatis saat kontak
  pertama.
- ~~`awcms_sync_outbox`~~ — **DIPENSIUNKAN** oleh
  [ADR-0077](../../../docs/adr/0077-one-outbox-sync-pull-reads-domain-events.md)
  (`sql/099`). Ia tidak pernah punya produsen, dan pertanyaan yang diangkatnya
  bukan bagaimana mengisinya melainkan apakah outbox kedua perlu ada sama sekali
  ketika `awcms_domain_events` sudah menjadi satu. `POST /api/v1/sync/pull` kini
  membaca `awcms_domain_events`, disaring oleh allow-list eksplisit berisi tipe
  event yang dapat direplikasi (`domain/sync-replication.ts`) yang **dirilis
  kosong** — jadi endpoint-nya tetap menjawab dengan daftar kosong, tetapi kini
  karena kebijakan yang ditulis di satu tempat, bukan karena kabel yang hilang.
- `awcms_sync_inbox` — event yang diterima dari node lain lewat push, disimpan
  dengan status `received` (fondasi ini tidak punya modul domain untuk benar-benar
  "menerapkan" event-nya — aplikasi turunan yang memprosesnya).
- `awcms_sync_push_batches` — ledger idempotensi berkunci
  `(tenant_id, node_id, batch_id)`; push yang diulang dengan `batch_id` yang sama
  diperlakukan sebagai sukses tanpa memproses ulang event-nya.
- Endpoint `POST /api/v1/sync/push`, `POST /api/v1/sync/pull` (**kosong sampai
  sebuah tipe event dideklarasikan dapat direplikasi** — lihat di atas),
  `GET /api/v1/sync/status`.

Skema: `sql/010_awcms_sync_storage_outbox_inbox_schema.sql`.

## Cakupan — Pelacakan konflik

- `awcms_sync_aggregate_versions` — versi terakhir yang diketahui server per
  `(aggregate_type, aggregate_id)`, dipakai oleh evaluator konflik
  optimistic-concurrency generik (tanpa pengetahuan domain tentang apa yang
  diwakili agregat itu).
- `awcms_sync_conflicts` — catatan konflik yang immutable (fakta intinya — node,
  batch, agregat, tipe konflik, payload — tidak pernah berubah setelah dibuat;
  hanya kolom resolusi yang diisi satu kali, saat penyelesaian). Dua tipe konflik
  generik:
  - `missing_base_version` — agregatnya sudah punya versi
    (`current_version > 0`) tetapi event yang di-push tidak membawa `baseVersion`.
  - `version_mismatch` — `baseVersion` yang dikirim berbeda dari versi terkini di
    server.
- `POST /sync/push` mencatat event yang berkonflik ke `sync_conflicts` (bukan
  `sync_inbox`) dan **tidak** memajukan versi agregat; responsnya menambahkan
  hitungan `conflicted`.
- `GET /sync/conflicts` (filter `?status=open|resolved`) dan
  `POST /sync/conflicts/{id}/resolve` — berbeda dari endpoint sync lainnya, keduanya
  **ber-autentikasi sesi** (bearer token atau cookie SSR), bukan HMAC,
  karena penyelesaian konflik adalah keputusan manusia, bukan aksi node.
  Digerbangi oleh `sync_storage.conflict_resolution.read`/`.approve`. Menyelesaikan
  konflik yang sudah `resolved` ditolak dengan `409`. Penyelesaiannya diaudit.

Skema: `sql/011_awcms_sync_storage_conflict_schema.sql`.

## Cakupan — Antrean object sync

- `awcms_object_sync_queue` — antrean objek lokal (mis. berkas struk/lampiran)
  yang menunggu unggahan ke object storage. Unik
  `(tenant_id, node_id, object_key)` — meng-enqueue ulang `objectKey` yang sama
  melakukan upsert (bukan duplikasi): `local_path`, `checksum_sha256`,
  `byte_size`, `requires_upload` diperbarui dan barisnya direset ke
  `status='pending'`.
- `requires_upload` diisi dari `R2_ENABLED` saat enqueue. Enqueue itu sendiri tidak
  pernah memanggil provider — ia adalah flag data, bukan pemicu jaringan
  (ADR-0006). Driver default adalah lokal (`STORAGE_DRIVER=local`,
  `LOCAL_STORAGE_PATH`); R2 bersifat opsional dan tidak pernah wajib.
- Endpoint `POST /api/v1/sync/objects` — body
  `{ objects: [{ objectKey, localPath, checksumSha256, byteSize }] }`, upsert
  per objek, respons `{ queued: <count> }`.
- Endpoint `GET /api/v1/sync/objects/status` — entri non-`sent` milik node
  pemanggil (pending+failed), limit 100.
- Logika domain murni di `domain/object-queue.ts`: `verifyObjectChecksum`
  (kesetaraan string biasa — checksum bukan rahasia), `evaluateObjectRetry`
  (backoff eksponensial `2^retryCount` menit, dibatasi
  `OBJECT_SYNC_MAX_RETRY_DELAY_MINUTES=60`, tak lagi memenuhi syarat begitu
  `retryCount >= OBJECT_SYNC_MAX_RETRIES=5`), dan
  `validateObjectSyncEnqueueRequestBody`.

Skema: `sql/012_awcms_object_sync_queue_schema.sql`.

## Autentikasinya berbeda dari endpoint lain

Endpoint node-ke-node (`/sync/push`, `/sync/pull`, `/sync/status`,
`/sync/objects`, `/sync/objects/status`) bersifat mesin-ke-mesin dan **tidak**
memakai bearer token/sesi. Semuanya berautentikasi lewat header HMAC
(`X-AWCMS-Node-ID`, `X-AWCMS-Timestamp`, `X-AWCMS-Signature`,
`X-AWCMS-Signature-Version`, dan untuk versi 3 `X-AWCMS-Key-ID` serta
`X-AWCMS-Nonce`), ditandatangani dengan rahasia se-deployment
(`AWCMS_SYNC_HMAC_SECRET`) atau dengan kunci milik node, dibandingkan dalam
waktu konstan terhadap skew maksimum (`AWCMS_SYNC_MAX_SKEW_SEC`, bawaan 300
detik, paling besar 600). `X-AWCMS-Tenant-ID` wajib demi isolasi tenant.

### Satu pemeriksaan untuk kelima rute (ADR-0200 slice 2)

`application/sync-request.ts` adalah satu-satunya pemeriksaan. Satu kunci per
node diputuskan di
[ADR-0200](../../../docs/adr/0200-each-sync-node-signs-with-its-own-key-and-the-shared-secret-ends-on-a-date-the-operator-sets.id.md).
Administrator menerbitkan kuncinya (slice 3, lihat "Permukaan admin").

- Node menandatangani dengan rahasia bersama (v2, atau v1 selama diizinkan) atau
  dengan kuncinya sendiri (v2 atau v3). Versi 3 menandatangani metode, path, id
  kunci, cap waktu, nonce, dan byte body, serta tidak menerima query string.
- Nonce versi 3 diterima satu kali (`awcms_sync_node_nonces`, disimpan 30
  menit). Versi 2 tidak membawa nonce.
- Permintaan pertama yang diterima dengan kunci sendiri menaikkan
  `awcms_sync_nodes.auth_scheme` menjadi `node-v2` atau `node-v3`. Nilainya
  hanya naik. Sesudah itu rahasia bersama, dan versi 2 sesudah versi 3, dijawab
  `401 SYNC_NODE_KEY_REQUIRED`.
- Pemakaian pertama kunci baru mengakhiri kunci lama sesudah masa tumpang
  tindihnya.
- Tanda tangan yang gagal dihitung terhadap sumbernya. Anggaran 600 permintaan
  per menit per node hanya laporan: ia mencatat log dan tidak pernah menolak.
- `last_contact_at` ditulis paling banyak sekali per jam.
- Satu tenant punya paling banyak 50 node menunggu (mendaftar sendiri, belum
  pernah dilayani atau diubah). Menyimpan salah satunya lewat
  `PATCH /api/v1/sync/nodes/{id}` membebaskan tempatnya.
- `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` adalah ring kuncinya. Deployment dengan ring
  tanpa rahasia bersama diterima.
- `awcms_app` tidak bisa men-`SELECT` `ciphertext`; ia memanggil
  `awcms_sync_node_keys_live(tenant, node_code)` (`sql/1560`).
- Node yang mendaftar sendiri hanya diaktifkan setelah punya kunci sendiri
  (`409 SYNC_NODE_HAS_NO_KEY`), dan pengaktifan memindahkannya ke `node-v2`,
  sehingga rahasia bersama langsung tidak berlaku baginya. Node dari sebelum
  slice 3 tidak terdampak. **Mengaktifkan node yang baru mendaftar memerlukan
  semuanya:** ring kunci, `AUTH_MFA_ENABLED=true`, faktor MFA yang terdaftar
  bagi orang yang menerbitkan kunci, dan backfill izin (lihat "Permukaan admin").

### Versi tanda tangan (advisory keamanan GHSA-c972-3q5p-g3h4)

- **v2 (kanonik)** — `HMAC-SHA256("v2:<tenantId>:<nodeCode>:<timestamp>:<body>")`.
  Tenant dan node berada **di dalam** materi yang ditandatangani, sehingga tanda
  tangan yang dicetak untuk satu tenant tidak lagi terverifikasi ketika
  `X-AWCMS-Tenant-ID` ditukar ke tenant lain. Node mengirim
  `X-AWCMS-Signature-Version: 2`. Inilah skema kanonik, dicerminkan di awcms,
  awcms-mini, dan skill `awcms-sync-hmac`. `tenantId` **wajib berupa UUID** dan hal
  ini ditegakkan di batas v2 (temuan audit L1): karena `nodeCode` boleh mengandung
  `:` (skema `node_code text`), `tenantId` non-UUID akan membuat batas tenant/node
  menjadi ambigu (`v2:A:x:y:…` cocok untuk `tenantId="A", nodeCode="x:y"` maupun
  `tenantId="A:x", nodeCode="y"`). UUID berpanjang tetap 36 karakter tanpa `:`,
  jadi batasnya tidak ambigu; `computeSyncSignatureV2` melempar dan
  `verifySyncSignatureV2` gagal tertutup pada tenant non-UUID. Format materinya
  tidak berubah (`nodeCode` tidak dibatasi), jadi ini transparan bagi node yang
  sudah ada.
- **v1 (legacy)** — `HMAC-SHA256("<timestamp>.<body>")`, dipakai ketika header
  `X-AWCMS-Signature-Version: 2` tidak dikirim. Baik tenant maupun node tidak
  diikat, sehingga ia **ditolak secara bawaan**. `SYNC_HMAC_ALLOW_LEGACY=true`
  menerimanya selama node lama dipindah ke v2; `security:readiness` gagal di
  production selama itu aktif.

**Urutan upgrade.** Perbarui setiap node agar mengirim v2 (header dan materi v2)
sebelum meng-upgrade server. Node yang belum bisa diperbarui membutuhkan
`SYNC_HMAC_ALLOW_LEGACY=true` di server sampai selesai.

Endpoint mengembalikan `403` ketika `AWCMS_SYNC_ENABLED` bukan `true`, dan `403`
untuk node mana pun yang statusnya bukan `active`. Node kontak-pertama kini
meregistrasi diri otomatis sebagai `inactive` (advisory GHSA-c972-3q5p-g3h4) —
admin wajib menyetujuinya lewat `PATCH /api/v1/sync/nodes/{id}`
(`status: "active"`) sebelum ia bisa push/pull. Ini mengarantina id node
kontak-pertama yang dipalsukan untuk tenant lain. Node yang sudah `active` tidak
terpengaruh; menonaktifkan node lewat endpoint admin berlaku seketika di
push/pull/status/objects.

## Permukaan admin (ber-autentikasi sesi)

- `GET /api/v1/sync/nodes` + `PATCH /api/v1/sync/nodes/{id}` — mendaftar node dan
  mengaktifkan/menonaktifkan/mengganti nama (digerbangi
  `sync_storage.node_management.*`, diaudit). `nodeCode` hanya berubah untuk
  kode yang tidak bisa menandatangani versi 3.
- `POST /api/v1/sync/nodes` — membuat node yang aktif dan hanya menandatangani
  dengan kuncinya sendiri (`node_management.create`, `Idempotency-Key`).
- `GET|POST /api/v1/sync/nodes/{id}/keys`,
  `POST .../keys/{keyId}/revoke` — mendaftar, menerbitkan, dan mencabut kunci.
  Penerbitan (`node_keys.create`, pendaftaran MFA, step-up) menampilkan kunci
  satu kali dan tidak menerima `Idempotency-Key`; paling banyak dua kunci hidup,
  `overlapDays` 0 sampai 30 (bawaan 7). Pencabutan (`node_keys.revoke`,
  `Idempotency-Key`) berlaku seketika.
- `POST /api/v1/sync/nodes/{id}/shared-scheme` — mengembalikan node yang
  mendaftar sendiri, atau yang lebih lama, ke rahasia bersama
  (`node_keys.create`, step-up, alasan).
- Sesudah upgrade, jalankan `bun run identity-access:permissions:backfill` untuk
  memberikan tiga izin baru ke peran owner yang sudah ada. Layarnya menyusul di
  slice 4.
- `GET /api/v1/sync/object-queue` (filter `?status=`, paginasi keyset
  `?cursor=`/`nextCursor`) — tampilan admin se-tenant untuk semua node, berbeda
  dari `GET /sync/objects/status` HMAC yang ber-scope node. Digerbangi
  `sync_storage.object_queue.read`.
- `POST /api/v1/sync/object-queue/{id}/retry` — override manual atas jadwal
  backoff otomatis: mereset entri `failed` kembali ke `pending`
  (`pending`/`sent` ditolak dengan `409`). Digerbangi
  `sync_storage.object_queue.retry`; diaudit. Ia adalah dorongan pada jadwal
  otomatis, bukan aksi destruktif, sehingga `isHighRiskAction("retry")` bernilai
  false.

### UI admin (`/admin/sync`)

`src/pages/admin/sync.astro` (ADR-0051) — konsol operator untuk ketiga
permukaan di atas: daftar node dengan aktifkan/nonaktifkan, daftar konflik dengan
ketiga resolusinya, dan antrean objek dengan retry pada entri `failed`.
Keenam izin dari sebelum kunci node digerakkan dari satu halaman ini; tiga izin
ADR-0200 hanya lewat API sampai slice 4-nya. Pembacaan melewati
`application/sync-directory.ts` di dalam satu `withTenantOrThrow` — persis
"halaman SSR `/admin/sync` masa depan" yang selalu disebut komentar header berkas
itu sendiri.

`fetchSyncConflicts` ditambahkan di sana dalam perubahan yang sama dan `GET
/api/v1/sync/conflicts` kini ikut memanggilnya; kuerinya dulu inline di rute
itu, yang tidak masalah selama ia satu-satunya pembaca.

**Tidak satu pun dari ketiga mutasi mengirim `Idempotency-Key`**, karena tidak ada
endpoint yang menuntutnya: ketiganya adalah transisi state yang idempoten secara
alami, bukan request yang mengerjakan pekerjaan baru tiap panggilan.
`tests/admin-sync-page-contract.test.ts`
memakukan itu di kedua arah, sehingga endpoint yang belakangan mulai menuntut kunci
membuat kontrak layar ini memerah alih-alih gagal senyap saat runtime.

## Dua string yang dipasok node, dan batasnya

`POST /api/v1/sync/objects` menerima `localPath` dan `objectKey` dari node.
Keduanya dipakai SERVER — yang pertama di `Bun.file(...)` oleh dispatcher cron,
yang kedua sebagai tujuan object storage — jadi keduanya dikurung (temuan A7).

- **`localPath`** harus berupa jalur relatif di dalam
  `OBJECT_SYNC_LOCAL_ROOT_PATH` (default `./var/object-sync`, doc 18). Diperiksa
  di batas enqueue supaya penolakan tak pernah menjadi baris antrian, dan
  diperiksa lagi di `infrastructure/object-storage-uploader.ts` tepat di sebelah
  syscall-nya, karena baris yang di-enqueue sebelum pemeriksaan itu ada masih
  tersimpan di tabel. Penolakan melaporkan satu kalimat ke node dan aturan
  spesifiknya ke log server: memberi tahu klien aturan mana yang dilanggarnya
  adalah sebagian besar dari yang dibutuhkan sebuah orakel keberadaan.
- **`objectKey`** harus berupa segmen dipisah garis miring berisi
  `[A-Za-z0-9._-]`, masing-masing diawali huruf atau angka. Tujuan yang ditulis
  ke storage adalah `<tenantId>/<objectKey>`, diterapkan saat PUT bukan disimpan
  — jadi tanpa migration, dan kunci yang dibaca balik node dari
  `/sync/objects/status` tetap kunci yang ia kirim. Tanpa prefix itu satu node
  bisa menyebut kunci tenant lain, dan PUT S3/R2 ke kunci yang sudah ada adalah
  penimpaan.

Protokol node HMAC (`push`/`pull`/`objects`/`status`) **tidak punya kendali di
halaman ini dan tidak akan mendapatkannya** — protokol itu mengautentikasi node
lewat tanda tangan, bukan administrator lewat sesi, jadi tombol untuknya akan
menjadi kendali yang tidak bisa dipakai peramban mana pun secara sah.

## Dispatcher

`application/object-dispatch.ts` — `dispatchObjectSyncQueue(sql, tenantId,
options?)`, worker internal (bukan endpoint HTTP) yang dipanggil oleh
`scripts/object-sync-dispatch.ts` (`bun run sync:objects:dispatch`), satu tenant
pada satu waktu. Pola tiga fase yang dituntut ADR-0006 (jangan pernah memanggil
provider di dalam transaksi):

1. **CLAIM** — satu transaksi pendek membalik baris yang memenuhi syarat dan sudah
   jatuh tempo ke status transien `sending` (`FOR UPDATE SKIP LOCKED`), memakai
   ulang `next_retry_at` sebagai kedaluwarsa lease klaim (tanpa kolom baru).
   Langsung commit.
2. **UPLOAD** — di luar transaksi mana pun, memanggil `ObjectUploader` yang
   diresolusi dari `requires_upload` baris itu
   (`infrastructure/object-storage-uploader.ts`): `createNoopObjectUploader`
   (requires_upload=false — R2 mati / `STORAGE_DRIVER=local`, tanpa jaringan/I/O,
   selalu sukses) atau `createR2ObjectUploader` (requires_upload=true — unggahan
   nyata lewat PUT presigned SigV4 dari `Bun.S3Client` native milik Bun, tanpa SDK npm; memverifikasi sha256
   sebenarnya dari berkas lokal terhadap checksum yang tercatat sebelum mengunggah,
   dan SEBELUM meminta izin ke breaker). Hasilnya: `ok`; `ok:false` (satu
   percobaan, satu retry terpakai; `Retry-After` provider pada 429/503
   memperpanjang, tak pernah memperpendek, backoff, dibatasi 60 menit);
   `ok:false, skipped:true` (breaker menolak, tak ada yang sampai ke provider:
   retry tidak terpakai, baris ditahan 30 dtk, dihitung `deferred`, #1432).
   Kesalahan lokal (berkas hilang, checksum melenceng, path tak terkurung)
   menggagalkan baris tetapi tak pernah menyentuh breaker `object-storage`.
3. **FINALIZE** — transaksi pendek kedua per baris membalik `sending` menjadi
   `sent`, atau kembali ke `pending` dengan backoff (`evaluateObjectRetry`), atau
   menjadi `failed` begitu retry habis.

Idempoten secara alami: baris `sent`/`failed` tidak pernah diklaim ulang, dan
`objectKey` tujuan itu sendiri adalah kunci dedup (PUT S3/R2 ke kunci yang sama
adalah penimpaan). Circuit breaker per-provider
(`getProviderCircuitBreaker("object-storage")`) melewatkan pengklaiman baris
`requires_upload=true` selama ia terbuka; baris `requires_upload=false` tetap
berjalan (mereka tidak pernah menyentuh provider). Setiap unggahan dibatasi
timeout (`OBJECT_SYNC_UPLOAD_TIMEOUT_MS`, default 10000). Tidak ada kontrak
OpenAPI/AsyncAPI baru — dispatcher-nya murni internal.

## Retensi (ditegakkan; Issue #1695, epik #1397)

Keputusan pemilik 6 dan 10 Desember 2026, kelas "Antrean/arsip". Kedua tabel
punya deskriptor `dataLifecycle` `delegated` (`sync_storage.sync_inbox`,
`sync_storage.sync_conflicts`) dan sudah keluar dari ledger retensi warisan
(`TABLES_PREDATING_THE_RULE`). Purge-nya `bun run sync:retention:purge`
(`scripts/sync-retention-purge.ts`, fungsi di
`application/sync-retention-purge.ts`), harian pukul 03:47.

| Tabel                  | Baris dihapus                                                                                       | Kolom ditahan                     |
| ---------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------- |
| `awcms_sync_inbox`     | 90 hari setelah `received_at`, apa pun statusnya (sudah diproses atau belum)                        | `payload_json`                    |
| `awcms_sync_conflicts` | 90 hari setelah `resolved_at`, dan hanya bila `status = 'resolved'`; yang open tidak pernah dihapus | `payload_json`, `resolution_note` |

`awcms_sync_push_batches` (hitungan per batch, tanpa payload) dihapus 90 hari
setelah `created_at` oleh job generik `data-lifecycle:archive-purge`
(`sync_storage.sync_push_batches`, Isu #1397). Untuk menyimpan apa yang dikirim
sebuah node, legal hold harus menyebutnya bersama `sync_storage.sync_inbox` dan
`sync_storage.sync_conflicts`; hold atas dua yang terakhir tidak menyimpan batch push.
Database menolak penghapusan oleh worker atas batch yang lebih muda dari 90 hari.

- **Delegated, bukan generic.** Penghapusan berdasarkan umur saja akan
  menghapus konflik OPEN. Fungsi purge menyebut `status = 'resolved'`.
- **Kolom "ditahan".** `payload_json` dan `resolution_note` berstatus PII
  tidak diketahui. Kebijakan baris di atas tetap berlaku untuknya; "ditahan"
  hanya berarti tidak ada klaim bebas-PII dan tidak ada anonimisasi per kolom.
  Barisnya dihapus utuh.
- **Dua lapis.** 90 hari ditulis di predikat purge sendiri dan sekali lagi
  sebagai kebijakan RESTRICTIVE `FOR DELETE TO awcms_worker` per tabel
  (`sql/990`), sehingga predikat yang salah menghapus lebih sedikit, bukan lebih
  banyak. `awcms_worker` memegang `SELECT` atas empat kolom per tabel (tidak
  pernah `payload_json` atau `resolution_note`) dan `DELETE`; ia tidak memegang
  `INSERT` maupun `UPDATE`, dan itulah dasar batas bawahnya. `awcms_app` tidak
  memegang `DELETE` pada kedua tabel (`sql/991`). `security:readiness`
  mengunci grant dan kedua kebijakan itu.
- **Role runtime tidak dapat memundurkan jam** (audit keamanan M-1 PR #1951).
  Mencabut `DELETE` dari `awcms_app` saja tidak menutup itu: ia masih memegang
  `UPDATE`, sehingga dapat menyetel `received_at` atau `resolved_at` ke masa
  lalu, atau menandai konflik open sebagai `resolved` dengan cap lama, dan pass
  worker berikutnya menghapus barisnya. Dua kontrol tambahan menutupnya.
  `sql/997` mencabut `UPDATE` pada `awcms_sync_inbox` (tidak ada kode di `src/`
  atau `scripts/` yang meng-UPDATE-nya; push hanya menyisipkan). `awcms_app`
  tetap memegang `UPDATE` pada `awcms_sync_conflicts` karena endpoint resolve
  membutuhkannya, sehingga `sql/998` menambah guard `BEFORE UPDATE` untuk role
  runtime beserta anggotanya (superuser dan pemilik berada di luarnya): baris
  yang statusnya tersimpan sudah `resolved` tidak di-UPDATE lagi, dan baris
  menjadi `resolved` hanya dengan `resolved_at = now()`. Karena itu endpoint
  resolve menulis jam database, bukan jam aplikasi. `INSERT` tidak dijaga:
  baris yang dibuat pemanggil sendiri adalah miliknya. `security:readiness`
  mengunci isi guard, himpunan trigger tabel, dan matriks privilese app.
- **Persyaratan role.** Job WAJIB memakai `WORKER_DATABASE_URL` dan role
  `awcms_worker` (`sql/990`) dan menolak start bila tidak, dengan pesan yang
  hanya menyebut nama role. `getWorkerDatabaseClient()` jatuh ke `DATABASE_URL`
  (`awcms_app`) bila `WORKER_DATABASE_URL` tidak diatur, dan sesudah `sql/991`
  role itu tidak punya `DELETE`, sehingga setiap pass gagal `permission denied`;
  bila URL cadangan itu pemilik tabel atau superuser, batas bawah RESTRICTIVE
  tidak berlaku sama sekali. Pemeriksaan awalnya adalah
  `assertConnectedAsDedicatedRole` milik job role-khusus lainnya: session dan
  current user adalah `awcms_worker`, bukan superuser, bukan `BYPASSRLS`, dan
  bukan anggota role lain.
- **`resolution_note` juga tinggal di jejak audit** (audit M-2). Endpoint
  resolve menyalin catatan itu ke atribut event audit (`{ resolution, note }`)
  dalam transaksi yang sama, dan `note` bukan kunci redaksi, sehingga salinan
  teks tulisan operator itu hidup lebih lama dari baris konflik, selama seluruh
  retensi audit. Menghapus konflik tidak menghapusnya. Endpoint tidak diubah
  dalam perubahan ini; salinan itu dicatat di sini, di rasional deskriptor, dan
  di inventaris PII ledger.
- **Setiap tenant.** Job mengunjungi setiap tenant apa pun `status`-nya
  (`active`, `inactive`, `suspended`): kebijakan kelas pemilik tidak punya
  pengecualian status tenant, sehingga baris kedaluwarsa tenant yang tidak aktif
  atau ditangguhkan ikut dihapus. Legal hold pada tenant atau pada deskriptor
  `sync_storage` melewati tabel itu untuk tenant itu, ditanyakan lewat guard
  bersama (`LegalHoldGuardPort`, `isDescriptorHeld`), persis seperti sweep
  lainnya. Jeda antara pengecekan itu dan DELETE adalah keterbatasan guard
  bersama yang sudah diketahui (Issue #1938), tidak ditutup di sini.
- **Isolasi kegagalan.** Tenant yang passnya melempar galat tidak menghentikan
  tenant sesudahnya, dan pass inbox tidak menghentikan pass konflik; run
  berakhir `partial` dengan exit code bukan nol. Tenant yang mencapai batas pass
  dengan baris yang masih jatuh tempo disebutkan dan juga membuat run `partial`.
- **Run pertama.** Kedua jam adalah fakta yang sudah lewat, sehingga run
  pertama menghapus seluruh timbunan kedaluwarsa sekaligus dan tidak dapat
  dibatalkan. Job didaftarkan `review-before-first-run`, baris crontab-nya
  dihasilkan dalam keadaan dikomentari, dan `--dry-run` menghitung per tenant
  dengan predikat dan pertanyaan legal hold yang sama.
- **Umur memakai jam database** (`now()` di dalam pernyataan), jam yang
  dibandingkan oleh batas bawahnya.

## Belum tersedia

- **Replikasi server → node** — issue #477 / ADR-0077. Outbox kedua sudah
  dipensiunkan dan `/sync/pull` kini membaca `awcms_domain_events`, tetapi
  `SYNC_REPLICABLE_EVENT_TYPES` dirilis **kosong** dan dua hal memblokir entri
  pertamanya, keduanya pekerjaan desain bukan sekadar mengetik:
  1. **proyeksi payload** — node ber-autentikasi HMAC, bukan sesi, jadi tiap
     tipe event yang dapat direplikasi menuntut modul pemiliknya mendeklarasikan
     field mana yang ikut berjalan. `redactEventPayloadForResponse` tidak bisa
     dipakai ulang: ia menutupi `email`/`phone`/`nik`/`npwp`, yaitu persis apa
     yang dibutuhkan replika;
  2. **visibilitas commit** — `event_sequence` diberikan saat `INSERT` dan
     terlihat saat `COMMIT`, sehingga cursor `event_sequence > checkpoint` bisa
     melewatkan event yang transaksinya commit belakangan. `appendDomainEvent`
     sudah menyelesaikan ini dengan benar bagi konsumen dengan menulis baris
     pengiriman di transaksi yang sama; replikasi seharusnya menumpang itu, bukan
     mengulang cursor.
- Penerapan otomatis event `awcms_sync_inbox` ke tabel domain (fondasi ini tidak
  punya modul domain untuk menerapkannya — event tetap `received`; aplikasi
  turunan yang memprosesnya).

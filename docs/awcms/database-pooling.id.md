🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](database-pooling.md)

<!-- i18n-source-hash: sha256:18bdb44dee74ad846af0edab5a5ef2253e5ad796c24638b78b708bd22a85a7f0 -->

# Database Connection Pooling and Backpressure

> **Status dokumen (AWCMS).** Tiga lapisan pooling/backpressure di bawah
> (`Bun.SQL` pool, work-class concurrency gate, circuit breaker) diwarisi
> dari base teknis `awcms-mini` (Issue 10.2 di repo asal) sebagai mekanisme
> generik yang sudah terverifikasi di sana. Di AWCMS, mekanismenya berlaku
> sejak fondasi, tetapi **contoh endpoint/klasifikasi work-class ERP di
> bawah (posting jurnal, payroll run, dsb.) adalah target rencana** — belum
> ada endpoint domain ERP yang benar-benar memanggil `withTenant` dengan
> klasifikasi tersebut, karena modulnya belum diimplementasikan.

Dokumen ini mencatat standar implementasi pooling/backpressure untuk AWCMS
(diwarisi dari base `awcms-mini`, doc governance/ADR terkait untuk
RLS/RBAC-ABAC dan threat model).

## Ringkasan

```mermaid
flowchart LR
  Req[Request] --> Gate{Pool gate per work class}
  Gate -->|slot ada| Conn[(Koneksi)]
  Gate -->|penuh| Queue[Antrean + timeout]
  Queue -->|timeout| Busy[503 DATABASE_BUSY]
  Conn --> CB{Circuit breaker}
  CB -->|open| Busy
```

Tiga lapisan independen bekerja bersama:

1. **`Bun.SQL` pool config** (`src/lib/database/client.ts`) — pool koneksi
   fisik ke PostgreSQL.
2. **Work-class concurrency gate** (`src/lib/database/work-class.ts`) —
   semaphore aplikasi murni di depan pool, membatasi konkurensi per jenis
   beban.
3. **Circuit breaker** (`src/lib/database/circuit-breaker.ts`) — fail-fast
   saat transaksi database berturut-turut gagal.

Keduanya (gate + breaker) diintegrasikan lewat satu titik: `withTenant`
(`src/lib/database/tenant-context.ts`) — setiap endpoint yang sudah ada
memanggil `withTenant`, sehingga perlindungan ini otomatis berlaku tanpa
mengubah setiap route.

## 1. Bun.SQL pool config

`getDatabaseClient()` mengonfigurasi `Bun.SQL` dengan:

| Opsi                           | Sumber                          | Default |
| ------------------------------ | ------------------------------- | ------- |
| `max`                          | `DATABASE_POOL_MAX`             | `20`    |
| `prepare`                      | `DATABASE_PGBOUNCER !== "true"` | `true`  |
| `connection.statement_timeout` | `DATABASE_STATEMENT_TIMEOUT_MS` | `15000` |

Catatan implementasi: `onconnect` pada `Bun.SQL.Options` (lihat
`node_modules/bun-types/sql.d.ts`) bertipe `(err: Error | null) => void` — ia
hanya melaporkan sukses/gagalnya percobaan koneksi, **bukan** memberi akses ke
client untuk menjalankan SQL (contoh JSDoc `onconnect: (client) => ...` di
file tipe yang sama tidak konsisten dengan signature aktualnya). Cara yang
type-correct dan didokumentasikan untuk menerapkan GUC sesi seperti
`statement_timeout` pada setiap koneksi pooled adalah opsi `connection`
("Postgres client runtime configuration options", lihat
postgresql.org/docs/current/runtime-config-client.html). `onconnect` tetap
dipakai, hanya untuk mencatat kegagalan koneksi ke logger terstruktur.

## 2. Work-class concurrency gate

`src/lib/database/work-class.ts` adalah semaphore in-memory per proses (bukan
lintas-instance). Lima work class dan batas konkurensinya:

| Work class             | Contoh (target ERP)                                | Prioritas | Max |
| ---------------------- | -------------------------------------------------- | --------- | --: |
| `critical_transaction` | Posting jurnal/ledger, payroll run, stock movement | Tertinggi |  10 |
| `interactive`          | CRUD admin, search master data                     | Tinggi    |   8 |
| `reporting`            | Laporan keuangan/inventori, dashboard              | Sedang    |   4 |
| `background_sync`      | Sync push/pull, outbox, integrasi eksternal        | Rendah    |   4 |
| `maintenance`          | Migration, backup                                  | Terjadwal |   1 |
| `realtime_stream`      | Pembacaan per tick stream progres SSE (#1171)      | Rendah    |   3 |

Angka ini kecil dan tetap (tidak env-tunable) secara sengaja — jumlahnya jauh
di bawah `DATABASE_POOL_MAX` (default 20) sehingga masih ada headroom di pool
`Bun.SQL` itu sendiri, dan urutannya mengikuti prioritas: `critical_transaction`
mendapat alokasi terbesar karena prioritas tertinggi; `maintenance`
diserialkan (`max: 1`) karena bukan concern HTTP interaktif.

Ketika sebuah class penuh, pemanggil berikutnya masuk antrean FIFO sampai
slot bebas atau `timeoutMs` habis. Timeout menolak dengan
`WorkClassTimeoutError` (bukan string-matching pesan error), sehingga
pemanggil bisa memetakannya ke `503 DATABASE_BUSY` secara type-safe.

**Antrean dibatasi** (diwarisi dari base, `awcms-mini` Issue #743): antrean
per work class TIDAK unbounded — begitu antrean mencapai `max konkurensi x
DATABASE_WORK_CLASS_QUEUE_MULTIPLIER` (default `4`, di-clamp `[1, 20]`),
pemanggil berikutnya ditolak SEKETIKA dengan `WorkClassQueueFullError` (beda
dari `WorkClassTimeoutError` — tidak pernah menunggu sama sekali), dipetakan
ke `503 DATABASE_BUSY` + header `Retry-After`. Ini menutup risiko "cascading
timeout chain" (antrean tumbuh tak terbatas, setiap pemanggil menunggu
`timeoutMs` penuh sebelum akhirnya gagal) — lihat
[`database-capacity-runbook.md`](database-capacity-runbook.md) §Graceful
saturation behavior.

`critical_transaction` dan `maintenance` sudah ada di tipe/konfigurasi untuk
kebutuhan modul ERP (mis. endpoint posting jurnal/payroll) tetapi **belum
dipakai oleh endpoint manapun** karena belum ada modul ERP yang
diimplementasikan — begitu modul finance/HR-payroll pertama ada, endpoint
posting-nya diharapkan mengklasifikasikan diri ke `critical_transaction`.

### Kerja berat-CPU tidak boleh berada di dalam slot (Issue #1962)

Slot work-class ditahan dari `BEGIN` sampai `COMMIT`, sehingga apa pun yang
lambat di dalam transaksi ikut menahan satu koneksi pool dan satu slot.
argon2id (64 MiB, puluhan sampai ratusan milidetik per operasi) dulu berjalan
di dalam transaksi login, yang membatasi satu proses pada sekitar delapan login
yang sedang berjalan dan membuat ledakan login mendorong permintaan
`interactive` lain ke `503 DATABASE_BUSY`. Login dan reset kata sandi kini
melakukan verify dan hash **di antara** dua transaksi singkat, dan argon2id
punya gerbangnya sendiri, `auth_hash` (`src/lib/auth/password-hash-gate.ts`),
yang ukurannya ditentukan CPU, bukan pool: vCPU / `APP_PROCESS_COUNT` operasi
serentak, antrean berbatas 4× itu, batas tunggu antrean 2 dtk, dan
`503 AUTH_BUSY` + `Retry-After: 2` + `Cache-Control: no-store` saat penuh. Gerbang ini berlingkup proses, bukan per tenant atau per sumber, sehingga mengandalkan pembatas laju login per IP dan per tenant di depannya untuk keadilan. Tidak ada lagi operasi argon2id yang berjalan di dalam transaksi di mana pun di `src`. Irisan kedua #1962 memindahkan sisanya juga: ganti sandi sendiri (verify sandi saat ini dan hash sandi baru), re-autentikasi sandi saat ini (pendaftaran MFA, end-everywhere), penerimaan undangan, provisioning tenant, dan wizard setup. Handler yang memegang `tx` meminta pekerjaan itu dengan **mengembalikan** `OutsideTransactionWork` (`src/lib/auth/outside-transaction-work.ts`); pabrik rute dan beberapa rute tulisan tangan menjalankannya di antara dua transaksi (`runWithOutsideWork`) lalu memanggil handler lagi dengan hasilnya sebagai `proof`, sehingga handler berjalan hingga dua kali per permintaan dan lintasan pertamanya tidak menulis apa pun. Lintasan kedua mengambil kunci baris principal lebih dulu (urutan kunci login dan reset), membaca ulang yang diputuskannya, dan menulis hanya bila kredensial masih hash yang diverifikasi. Kredensial yang tak akan pernah diketahui siapa pun (persetujuan pendaftaran, provisioning SSO, tenant kedua bagi orang yang sudah punya kredensial global) dibuat oleh `generateUnusablePasswordHash`, yang tidak memerlukan proses argon2id. `tests/password-hash-outside-transaction.test.ts` gagal bila ada panggilan hash atau verify di dalam transaksi.

## 3. Circuit breaker

`src/lib/database/circuit-breaker.ts` adalah breaker 3-state standar
(`closed → open → half_open → closed`), murni fungsi dari `now: Date` yang
di-inject oleh pemanggil (tidak ada `Date.now()` tersembunyi), sehingga
sepenuhnya unit-testable tanpa menunggu waktu nyata.

- **Closed → Open**: setelah `failureThreshold` (5) kegagalan berturut-turut.
- **Open → Half-open**: setelah `openDurationMs` (30 detik) berlalu sejak
  breaker terbuka, tepat satu percobaan diizinkan lewat. Percobaan itu
  **direservasi**: `tryAcquire(now)` memberi izin kepada pemanggil pertama dan
  `null` kepada semua pemanggil lain sampai probe itu melapor. (Isu #1409:
  `canAttempt` lama hanya membaca state, sehingga setiap pemanggil yang
  bertanya sebelum probe selesai ikut lolos.)
- **Half-open → Closed**: percobaan sukses.
- **Half-open → Open**: percobaan gagal; jendela `openDurationMs` dimulai
  ulang dari waktu kegagalan tersebut.

- **Siklus hidup probe**: `recordSuccess`/`recordFailure` menyelesaikan probe.
  Panggilan yang berakhir tanpa vonis untuk breaker (mis. penolakan per-pesan,
  galat input klien) memanggil `permit.release()` agar pemanggil berikutnya
  mengambil probe. Probe yang tidak pernah diselesaikan kedaluwarsa setelah
  `probeTimeoutMs` (bawaan `openDurationMs`), sehingga breaker tidak bisa
  macet di `half_open` selamanya.
- **Reservasi vs intip**: `tryAcquire` untuk pemanggil yang akan melakukan
  panggilan. `wouldAllowAttempt(now)` read-only (gerbang dispatcher, health
  check): tidak mereservasi dan tidak menjamin apa pun. Dispatcher batch
  WhatsApp, Telegram, dan push tetap hanya mengintip sekali per putaran; probe
  tunggal dipegang oleh ADAPTER-nya (Fonnte, Meta Cloud, StarSender, Telegram,
  Web Push, FCM): tiap `send` memanggil `tryAcquire` lebih dulu dan
  mengembalikan probe di `finally` bila panggilan tidak memberi vonis kepada
  breaker (masalah kredensial, langganan mati, pesan buruk, throw). Pengiriman
  yang ditolak mengembalikan `skipped: true` dan tidak ada yang sampai ke
  provider; dispatcher menahan barisnya (WhatsApp: `retry_wait` selama jendela
  tahan pengirim; Telegram: baris itu dan sisa batch dilepas 30 dtk; push:
  ditunda 30 dtk) dengan `retry_count` tidak berubah dan tanpa catatan upaya
  pengiriman. Kuncinya adalah kunci breaker adapter itu sendiri, sehingga probe
  yang dipegang satu pengirim WhatsApp tidak melewati pengirim lain.
- **Hanya per proses**: reservasi hidup di memori proses ini (atomik karena
  `tryAcquire` sinkron selesai tuntas di satu thread JS). Dengan beberapa
  replika, tiap replika meloloskan probe-nya sendiri; single-flight lintas
  replika **tidak** diklaim.
- **Metrik**: tidak berubah dan tetap terbatas. `provider_call_total`/
  `provider_circuit_state` hanya dipancarkan pada hasil yang tercatat,
  berlabel keluarga provider; `tryAcquire` yang ditolak tidak menambah seri.

Satu instance breaker dipakai bersama di seluruh aplikasi (module-level
singleton `getDatabaseCircuitBreaker()`), bukan per-request — sehingga
kegagalan yang terakumulasi lintas request/tenant memicu satu keputusan
fail-fast untuk semua trafik.

## 4. Integrasi ke `withTenant`

```ts
withTenant(sql, tenantId, fn, {
  workClass: "background_sync", // default: "interactive"
  queueTimeoutMs: 2000 // default: 2000
});
```

Alur:

1. Cek `circuitBreaker.tryAcquire(now)` — jika `false`, langsung
   `503 DATABASE_BUSY` + `Retry-After: 30` + `Cache-Control: no-store` (skip
   antrean sepenuhnya, fail-fast). Setiap jawaban `DATABASE_BUSY` membawa
   `Cache-Control: no-store`, sehingga CDN atau cache bersama tidak pernah
   menyimpannya.
2. `acquireWorkClassSlot(workClass, queueTimeoutMs)`:
   - Antrean sudah penuh (lihat §2 di atas) → tolak seketika
     dengan `WorkClassQueueFullError`; catat `database.pool.rejected`
     lewat logger terstruktur (`src/lib/logging/logger.ts`),
     lalu `503 DATABASE_BUSY` + `Retry-After: 2`.
   - Menunggu lalu timeout → `WorkClassTimeoutError`; catat
     `database.pool.saturated`, lalu `503 DATABASE_BUSY` +
     `Retry-After: 2`.
3. Jalankan transaction seperti biasa (`SET LOCAL app.current_tenant_id`,
   lalu `fn(tx)`).
4. `finally`: lepas slot work-class.
5. Sukses → `circuitBreaker.recordSuccess()`; transaction/`fn` melempar
   exception **infrastruktur** → `circuitBreaker.recordFailure()` lalu
   exception dilempar ulang (Issue #1967: hanya `Bun.SQL.PostgresError`
   dengan SQLSTATE kelas `08`, `53`, `57P01`-`57P03` atau `58`, atau error
   koneksi buatan Bun seperti `ERR_POSTGRES_CONNECTION_CLOSED`, yang dihitung;
   timeout query `57014`, deadlock/serialization `40*`, lock timeout `55P03`,
   dan exception non-Postgres dari handler dilempar ulang tanpa vonis dan
   dicatat sebagai `database.non_infrastructure_error_excluded`) (bukan `fail()` yang mengembalikan Response — response error
   ABAC/validasi dari `fn` yang tidak melempar tetap dihitung sebagai
   "sukses" pada level breaker, karena breaker mengukur kegagalan
   transaksi/koneksi database, bukan logika bisnis).

   Dua pengecualian di catch block yang **tidak** memanggil
   `recordFailure()` meski melempar exception, karena keduanya adalah
   outcome logika bisnis/concurrency yang wajar, bukan kegagalan
   infra database (diwarisi dari base):
   - `IdempotencyRaceLostError` — race benign pada
     `saveIdempotencyRecord`.
   - `Bun.SQL.PostgresError` dengan SQLSTATE kelas `23` (integrity
     constraint violation — `23503` foreign_key_violation, `23505`
     unique_violation, `23514` check_violation, dst.). Sebuah
     `INSERT`/`UPDATE` yang gagal karena FK/unique constraint (mis.
     caller mengirim `tenantId` yang tidak ada) tidak dihitung sebagai
     kegagalan infra — mencegah beberapa request dengan input invalid
     membuka breaker aplikasi-lebar.
   - `Bun.SQL.PostgresError` dengan SQLSTATE kelas `54` (program limit
     exceeded — `54000`, mis. ukuran baris indeks melebihi batas btree akibat
     nilai caller-supplied yang terlalu panjang) — properti input, bukan
     kesehatan database. `Idempotency-Key` dibatasi di middleware (1 sampai 255
     karakter ASCII yang terlihat, terdokumentasi di kontrak sebagai komponen
     bersama `components.parameters.IdempotencyKey`, ADR-0129); pengecualian ini adalah pertahanan berlapis
     untuk nilai tanpa batas lainnya.
   - `Bun.SQL.PostgresError` dengan SQLSTATE kelas `22` (data exception —
     `22P02` invalid_text_representation, `22003` numeric_value_out_of_range,
     dst.) — generalisasi dari kelas `23` di atas, sama-sama "input caller
     yang salah bentuk", bukan kegagalan infra (mis. string bukan-UUID yang
     dibandingkan ke kolom `uuid`). Setiap identifier caller-supplied wajib
     divalidasi `assertUuid()` sebelum menyentuh SQL; pengecualian ini
     menutup celah struktural, bukan menunggu endpoint tertentu
     mereproduksinya.

     Error class lain (koneksi terputus, timeout, syntax error, izin
     ditolak, dst.) tetap dihitung sebagai kegagalan seperti biasa.

Endpoint yang direklasifikasi dari default `"interactive"` (target rencana,
belum ada implementasinya di AWCMS):

- `background_sync`: endpoint sync push/pull/status, object dispatch,
  conflict resolution (pola sama seperti base `awcms-mini`).
- `reporting`: endpoint laporan keuangan/inventori dan audit log.

Sudah dibangun sejak Issue #2323: webhook Meta
(`POST /api/v1/whatsapp/webhooks/meta/{token}`) berjalan di `background_sync`.
Satu webhook penuh makan beberapa detik dan Meta mengulang yang ditolak,
sedangkan orang menunggu layarnya.

Semua endpoint lain diharapkan tetap default `"interactive"`.

Catatan tipe: signature `withTenant<T>` generik, tetapi pada praktiknya
setiap call site nyata memakai `T = Response` (setiap endpoint yang ada
langsung mengembalikan hasil `withTenant` dari handler-nya). Karena itu
`fail(...)` di dalam `withTenant` di-cast ke `T` — aman secara praktik
meskipun signature generik tidak menegakkannya secara statis.

## 5. Health endpoint

`GET /api/v1/database/pool/health` (tanpa auth, mengikuti presedan
`/api/v1/health` yang juga publik) melaporkan:

```json
{
  "success": true,
  "data": {
    "status": "healthy",
    "databaseReachable": true,
    "circuitBreakerState": "closed",
    "workClasses": [
      {
        "workClass": "critical_transaction",
        "active": 0,
        "max": 10,
        "queued": 0,
        "maxQueueDepth": 40
      },
      {
        "workClass": "interactive",
        "active": 0,
        "max": 8,
        "queued": 0,
        "maxQueueDepth": 32
      },
      {
        "workClass": "reporting",
        "active": 0,
        "max": 4,
        "queued": 0,
        "maxQueueDepth": 16
      },
      {
        "workClass": "background_sync",
        "active": 0,
        "max": 4,
        "queued": 0,
        "maxQueueDepth": 16
      },
      {
        "workClass": "maintenance",
        "active": 0,
        "max": 1,
        "queued": 0,
        "maxQueueDepth": 4
      }
    ],
    "capacity": {
      "processClass": "app",
      "poolMax": 20,
      "approvedConnections": 100,
      "reservedAdminHeadroom": 5
    },
    "generatedAt": "2026-07-14T00:00:00.000Z"
  },
  "meta": {}
}
```

`status` dihitung: `unhealthy` jika DB tidak terjangkau atau breaker `open`;
`degraded` jika breaker `half_open` atau ada work class yang penuh
(`active >= max`) dengan antrean tidak kosong; selain itu `healthy`. Endpoint
ini hanya melaporkan agregat (jumlah/boolean), **tidak pernah** data tenant
atau isi query — cek DB dilakukan lewat satu `SELECT 1` langsung memakai
`getDatabaseClient()` (bukan `withTenant`, karena endpoint ini bukan
tenant-scoped), dibungkus try/catch agar outage DB tidak membuat health
check-nya sendiri crash.

`maxQueueDepth` dan blok `capacity` hanya melaporkan angka KONFIGURASI
proses ini sendiri (bukan agregat lintas-instance — satu proses tidak
mengetahui instance lain) — untuk validasi lintas-instance sebelum
scale-out, lihat
[`database-capacity-runbook.md`](database-capacity-runbook.md) (`bun run database:capacity:check`
menjalankan validasi itu sesuai permintaan).

## 6. Domain event `database.pool.saturated`

Didokumentasikan di berkas AsyncAPI kategori "DB Connectivity". **Belum ada
dispatcher pub/sub nyata** untuk domain event apa pun di repo ini —
produsen konkret event ini adalah baris log terstruktur
`database.pool.saturated` yang ditulis oleh `withTenant` lewat
`src/lib/logging/logger.ts`, sama seperti seluruh event AsyncAPI lain yang
baru berupa kontrak terdokumentasi pada tahap fondasi ini.

## 7. PgBouncer (transaction mode) — contoh konfigurasi

Contoh konfigurasi PgBouncer tersimpan satu tempat (canonical) di
[`../../deploy/pgbouncer/pgbouncer.ini.example`](../../deploy/pgbouncer/pgbouncer.ini.example)
— bagian ini hanya kutipan singkat, jangan duplikasi isi lengkapnya di sini
agar tidak ada dua salinan yang bisa berbeda seiring waktu:

```ini
; pgbouncer.ini.example (kutipan — lihat berkas lengkap di link di atas)
[databases]
awcms = host=127.0.0.1 port=5432 dbname=awcms

[pgbouncer]
pool_mode = transaction
default_pool_size = 20 ; selaras dengan DATABASE_POOL_MAX aplikasi ini
```

PgBouncer bersifat **opsional** — topologi LAN-first default (satu server
app + PostgreSQL, lihat `docker-compose.yml` root dan
[`deployment-profiles.md`](deployment-profiles.md)) tidak membutuhkannya;
service `pgbouncer` di compose digerbangi lewat Docker Compose `profiles`
sehingga hanya aktif bila diminta eksplisit.

Contoh Compose dengan image ber-pin (hanya PgBouncer, tanpa PostgreSQL) ada di
[`../../deploy/pgbouncer/docker-compose.yml`](../../deploy/pgbouncer/docker-compose.yml).
Aplikasi bergabung ke jaringannya dan `DATABASE_URL` role WEB menunjuk ke
PgBouncer. `WORKER_DATABASE_URL` TIDAK boleh: job terjadwal (`runJob`) memegang
advisory lock tingkat sesi dan menolak berjalan lewat PgBouncer (lihat butir
`State sesi` di bawah). `SETUP_DATABASE_URL` adalah koneksi bootstrap sekali
pakai dan sebaiknya juga tetap langsung.

### Batas transaksi role utama (`sql/190`)

`statement_timeout` mengakhiri satu STATEMENT. Ia tidak mengatakan apa pun
tentang transaksi yang sudah menjalankan statement cepat lalu diam — menunggu
I/O eksternal di dalam transaksi, atau ditinggalkan setelah klien putus —
sambil menahan slot pool, kunci baris yang sudah diambilnya, dan slot
work-class-nya.

Sejak `sql/190` (Issue #1975) kedua role utama punya batasnya sendiri, diterapkan
server saat sebuah sesi LOGIN sebagai role itu:

_Kolom:_ Role — `idle_in_transaction_session_timeout` — `transaction_timeout` — `statement_timeout` (lantai)

- **`awcms_app`:** 30 detik — 120 detik — 60 detik
- **`awcms_worker`:** 30 detik — 600 detik — 300 detik

Ini jaring pengaman terhadap transaksi yang tidak akan pernah selesai, sengaja
jauh di atas transaksi wajar mana pun: jaring pengaman yang memutus pekerjaan
sehat adalah gangguan baru, bukan perbaikan. Latensi tetap dikendalikan
per-statement oleh `DATABASE_STATEMENT_TIMEOUT_MS` (15 detik), yang dikirim klien
sebagai parameter startup dan karena itu menang atas lantai role di atas.

`transaction_timeout` memerlukan PostgreSQL 17 atau lebih baru. Ketiga role job
khusus punya batas yang lebih ketat (`sql/428`, `sql/437`, `sql/479`: idle 15
detik, 30 detik per transaksi), karena setiap transaksi yang mereka buka adalah
klaim atau langkah penutup yang singkat.

`bun run security:readiness` memin keenam nilai itu dan melaporkan override
per-database atas salah satunya, yang akan menang atas nilai role-wide yang
sudah ditinjau. Check-nya bertingkat `warning`, jadi database yang belum
menerapkan `sql/190` tidak memblokir rilis.

### Apa yang diubah `DATABASE_PGBOUNCER=true`, dan kenapa aman bagi RLS

Diverifikasi pada 12 November 2026 terhadap PgBouncer 1.25 dengan `pool_mode =
transaction`, PostgreSQL 18.6 dan Bun 1.4.4, dan sekali lagi pada 24 Desember 2026
terhadap PgBouncer 1.26.1, PostgreSQL 18.7 dan Bun 1.4.5, lewat `getDatabaseClient()` dan
`withTenantOrThrow` produksi (`bun run database:pgbouncer:verify` mengulanginya):

_Kolom:_ Perihal — Perilaku

- **Prepared statement:** `prepare: false` diset otomatis. Bun lalu mengirim statement tak bernama yang bisa dirutekan PgBouncer per transaction; query berparameter (`` sql`... ${value}` ``) berjalan. Prepared statement bernama tidak dipakai, jadi `max_prepared_statements` PgBouncer tetap `0`.
- **`SET LOCAL app.current_tenant_id` (GUC tenant untuk RLS):** Aman. `withTenant` menjalankan `sql.begin(...)`, sehingga `BEGIN`, `SET LOCAL`, semua query dan `COMMIT` tetap di SATU koneksi backend (PgBouncer menahan satu server selama transaction) dan `SET LOCAL` kembali saat `COMMIT`/`ROLLBACK`. 200 transaction berselang-seling untuk dua tenant di 5 koneksi backend melihat 0 baris asing dan 0 nilai GUC asing; di luar transaction GUC adalah default fail-closed role dan tidak ada baris yang terlihat.
- **`statement_timeout`:** **Berubah.** Tanpa PgBouncer ia adalah parameter startup koneksi. PgBouncer menolaknya (`unsupported startup parameter: statement_timeout`) dan pool tidak pernah terbuka, sehingga di bawah `DATABASE_PGBOUNCER=true` ia tidak dikirim saat connect dan `withTenant` menjalankan `SET LOCAL statement_timeout` di setiap transaction (nilai `DATABASE_STATEMENT_TIMEOUT_MS`, default 15 detik). Query di luar `withTenant` tidak punya timeout dari app; sejak `sql/190` default role sudah dikirimkan (60 detik untuk `awcms_app`, 300 detik untuk `awcms_worker`) sebagai LANTAI bagi sesi yang tidak menyetel sendiri, bukan sebagai anggaran per-statement — naikkan atau turunkan per deployment dengan `ALTER ROLE awcms_app SET statement_timeout = ...` bila 60 detik tidak pas. Jangan menyebut `statement_timeout` di `ignore_startup_parameters` atau `track_extra_parameters`: yang pertama menghilangkan timeout diam-diam, dan keduanya menyembunyikan PgBouncer dari pemeriksaan job di butir berikutnya.
- **State sesi:** Tidak tersedia di transaction mode. Kode aplikasi tidak boleh memakai `SET` biasa, advisory lock tingkat sesi, langganan `LISTEN`/`NOTIFY`, atau cursor `WITH HOLD` pada profil ini. `withTenant` kompatibel. Lock job runner TIDAK berscope transaction: `runJob`/`acquireAdvisoryLock` (`src/lib/jobs/advisory-lock.ts`) memegang `pg_try_advisory_lock` TINGKAT SESI pada satu koneksi tercadang selama seluruh run, yang benar hanya pada koneksi langsung ke PostgreSQL. Di balik transaction pooling lock bisa bocor di satu backend sementara unlock jatuh ke backend lain (run ganda, atau semua run berikutnya terlewati), tanpa suara. Sejak Issue #1973 `runJob` karena itu **gagal tertutup (fail closed)**: ia menolak berjalan (status `failed`, diklasifikasi `not_retryable`, exit code 1, tanpa pekerjaan database) bila koneksi worker lewat pooler, dan `bun run config:validate` gagal untuk konfigurasi yang sama. **Worker wajib memakai `WORKER_DATABASE_URL` yang menunjuk langsung ke PostgreSQL; role web boleh tetap memakai PgBouncer.** Deteksi: bila `WORKER_DATABASE_URL` terisi, worker dianggap lewat pooler hanya jika URL itu menunjuk ke port 6432 atau host `pgbouncer*` (flag `DATABASE_PGBOUNCER` yang berlaku seluruh proses menggambarkan role web dan diabaikan); bila tidak terisi, worker jatuh balik ke `DATABASE_URL` dan dianggap lewat pooler bila `DATABASE_PGBOUNCER=true` atau URL itu tampak seperti PgBouncer. PgBouncer di alamat lain ditemukan dengan bertanya kepadanya: di bawah `DATABASE_PGBOUNCER=true`, job yang mengambil lock lebih dulu membuka satu koneksi tambahan yang mengirim `statement_timeout` saat connect, lalu menutupnya lagi. PostgreSQL menerimanya, PgBouncer menolaknya (juga di session mode), dan job lalu ditolak dengan cara yang sama. `config:validate` tidak membuka koneksi sehingga tidak melihat kasus itu; `bun run database:pgbouncer:verify` memeriksa bahwa PgBouncer Anda menolaknya. Aturan dan alasan: `src/lib/database/worker-pooler-guard.ts`. Job role-app: tiga job terjadwal (`hr-commission:intents:post`, `omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`) sengaja memakai klien app, bukan klien worker (ADR-0147/0160/0148; role worker tidak punya grant mereka dan dua di antaranya berjalan dengan connection string worker ditahan), sehingga lock job diambil pada koneksi app. `client.ts` menandai pool app sebagai pooled di bawah `DATABASE_PGBOUNCER=true`, sehingga pada topologi itu job-job ini membuka `getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)` (Issue #2102): dengan `DATABASE_PGBOUNCER=true` dan **`APP_DIRECT_DATABASE_URL`** yang tidak kosong (URL PostgreSQL LANGSUNG untuk login `awcms_app` yang sama, bukan PgBouncer) mereka memakai pool langsung terpisah, yang tidak ditandai pooled dan tetap melewati pemeriksaan endpoint (URL di port 6432 atau host `pgbouncer*` ditolak); tanpa `DATABASE_PGBOUNCER=true` mereka memakai klien app biasa dan variabel itu diabaikan; **bila flag aktif dan variabel hilang atau kosong mereka ditolak, gagal tertutup, `not_retryable`, dan `bun run config:validate` gagal** dengan pesan yang menyebut nama variabel dan ketiga job, tanpa pernah memuat URL. `APP_DIRECT_DATABASE_URL` adalah kredensial: `ops/run-job.sh` menyalinnya dari container web hanya ke ketiga job ini (`CENTRAL_JOB_SCOPED` di `scripts/jobs-env-allowlist.ts`, dihasilkan ke `ops/awcms-jobs.env-scoped`), tidak ada job lain yang menerimanya, dan nilainya tidak pernah dicatat di log. Dampak upgrade: deployment `DATABASE_PGBOUNCER=true` yang sudah mengisi `WORKER_DATABASE_URL` kini wajib juga mengisi `APP_DIRECT_DATABASE_URL`, kalau tidak ketiga job ini menolak berjalan (sudah begitu sejak #1973) dan `config:validate` gagal. Memindahkan lock mereka ke koneksi worker butuh URL worker yang sengaja ditahan dari job tersebut, dan role tidak diubah. Pemanggilan lock tingkat sesi yang tersisa adalah pengecualian beralasan: `acquireAdvisoryLock` sendiri (dijaga) dan `scripts/db-migrate.ts` (runner migrasi terhubung langsung sebagai role owner).
- **Deployment langsung (`DATABASE_PGBOUNCER` kosong/`false`):** Tidak berubah: prepared statement aktif, `statement_timeout` dikirim saat connect, tanpa statement tambahan per transaction.

Bila `database:pgbouncer:verify` berhenti dengan
`invalid input syntax for type uuid: ""`, PgBouncer masih memegang koneksi dari
sebelum migrasi yang memberi role itu nilai bawaannya. Restart PgBouncer, lalu
jalankan lagi.

Belum diverifikasi: suite integrasi penuh berbasis Postgres
(`bun test tests/integration/`) lewat PgBouncer. Harness-nya membuka koneksi
khusus sendiri ke database sementara, sehingga tidak bisa diarahkan ke
PgBouncer tanpa mengubah harness; bukti isolasi RLS di atas memakai jalur
klien produksi. Job CI yang menjalankan `database:pgbouncer:verify` terhadap
service container PgBouncer mungkin dikerjakan sebagai tindak lanjut.

## 8. Kapasitas deployment-aware

Bagian 1-7 di atas melindungi SATU proses. Kapasitas PostgreSQL/PgBouncer yang
disetujui berlaku untuk SELURUH armada instance. `src/lib/database/
capacity-config.ts` memuat modelnya (instance count per process class, pool
budget, kapasitas PgBouncer, budget koneksi disetujui, headroom admin) yang
dipakai field `capacity` milik `GET /api/v1/database/pool/health` dan
`recordGauge` (`db_pool_capacity_*`), dan `bun run database:capacity:check`
menjalankannya sesuai permintaan: instance x ukuran pool per proses ditambah
headroom cadangan terhadap `max_connections`, atau terhadap batas PgBouncer
bila `DATABASE_PGBOUNCER=true`. Ia gagal (exit 1) bila anggaran terlampaui pada
jumlah instance maksimum yang dikonfigurasi. Jalankan sebelum menambah
instance; belum ada skrip `production:preflight`, jadi ini langkah manual.
Detail lengkap: [`database-capacity-runbook.md`](database-capacity-runbook.md)
(rumus, contoh perhitungan, SOP incident saturasi/connection-storm).

## Gap yang belum ditutup

- Circuit breaker sulit dipicu secara live tanpa cara memaksa kegagalan
  koneksi database yang representatif; verifikasi utamanya adalah unit test
  (`tests/database-pooling.test.ts`), bukan skenario live.
- Saturasi work-class di level HTTP sulit diamati secara deterministik
  karena request cenderung selesai lebih cepat daripada observasi manual.
- Job worker dulu terdaftar di sini sebagai "belum runtime-gated lewat
  concurrency gate `work-class.ts`". Itu **salah, dan sudah salah sejak
  beberapa waktu**: mereka membuka transaksinya lewat `withTenantOrThrow`,
  yang mengambil slot work-class persis seperti sebuah request. Yang
  benar-benar hilang — tujuh skrip tidak meneruskan kelas apa pun, sehingga
  transaksinya mengantre sebagai `interactive` — adalah temuan D11, kini
  tertutup dan digerbangi. Lihat `database-capacity-runbook.md` §Job dan
  gerbang konkurensi.
- Belum ada endpoint domain ERP nyata yang memanfaatkan klasifikasi
work-class di atas — validasi ulang klasifikasi begitu modul finance/
inventory/payroll pertama diimplementasikan.
</content>

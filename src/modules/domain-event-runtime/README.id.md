🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:0e0ce3353a74dd1d19cbbda620aa9f1f7cfc390b93b1bf662d89bd31b2fd847e -->

# Domain Event Runtime

**Outbox** dan **dispatcher** event domain yang transaksional dan berversi.
Infrastruktur yang netral-provider, generik, dan multi-konsumen: satu event
yang diterbitkan dapat menyebar ke **banyak** konsumen terdaftar, dengan
pengurutan per-agregat/order-key yang eksplisit (tidak pernah urutan total
global), backoff eksponensial, penanganan dead-letter, dan replay yang aman
bagi operator.

Diport dari modul `domain-event-runtime` yang telah terbukti di awcms-mini dan
disesuaikan dengan konvensi awalan `awcms_` repo ini serta modul fondasi yang
tersedia.

## Apa yang disediakannya

- **Produser outbox** — `appendDomainEvent(tx, tenantId, input)` milik
  `application/append-domain-event.ts`: sebuah produser memanggil ini **di dalam
  transaksi bisnisnya sendiri** (patuh ADR-0006 — hanya tulis DB polos, tanpa
  I/O eksternal), sehingga baris event dan baris pengirimannya per-konsumen
  di-commit secara atomik bersama perubahan state sumbernya. Transaksi sumber
  yang di-rollback tidak menghasilkan event yang bisa dikirim, secara
  konstruksi.
- **Registry tipe event berversi** — `domain/event-type-registry.ts`:
  `appendDomainEvent` menolak mempersistenkan event yang
  `(eventType, eventVersion)`-nya tidak terdaftar di sini, sehingga menghentikan
  penyimpangan senyap dari kontrak AsyncAPI yang diterbitkan.
- **Registry konsumen yang dideklarasikan descriptor** (ADR-0134) —
  `infrastructure/consumer-registry.ts` MEMBANGUN registry dari
  `domainEventConsumers` milik setiap modul (`ModuleDescriptor`, lihat
  "Mendeklarasikan konsumen" di bawah); ia tidak meng-import konsumen apa
  pun, sehingga modul pemilik bergantung pada runtime dan tak pernah
  sebaliknya. Tetap kode sumber yang ditinjau, bukan state database, sehingga
  fan-out penuh untuk tipe event apa pun bisa diketahui dari kode sumber saja.
  Fan-out ditentukan pada waktu **publish**. Himpunan tak valid (nama ganda,
  langganan ke event yang tak diterbitkan modul mana pun) membuat build
  melempar dan menggagalkan `bun run domain-events:consumers:check`.
- **Dispatcher** — `application/dispatch-domain-events.ts`
  (`bun run domain-events:dispatch`, dibangun di atas runner worker bersama
  `src/lib/jobs/job-runner.ts`): mengklaim, mengeksekusi, dan menuntaskan
  pengiriman yang jatuh tempo per konsumen terdaftar, per tenant, dengan
  pengurutan head-of-line per `order_key`, backoff eksponensial, dan transisi
  dead-letter.
- **Konsumen idempoten** — `applyConsumerEffectOnce` milik
  `application/consumer-effect.ts` menjamin efek samping sebuah konsumen
  berjalan paling banyak sekali per `(consumer, event)` bahkan di bawah
  pengiriman ulang yang sah (at-least-once, tidak pernah exactly-once).
  Registry menerapkannya untuk Anda (ADR-0134): `handle` sebuah konsumen adalah
  efek sampingnya, dibungkus secara default.
- **Replay yang aman bagi operator** — `application/delivery-replay.ts`:
  digerbangi izin, wajib beralasan, dijaga `Idempotency-Key`, diaudit, dan
  menolak melakukan replay terhadap skema konsumen yang tidak kompatibel.
- **Pause/resume** — `application/consumer-state-directory.ts`: flag pause per
  `(tenant, consumer)`, diperiksa dispatcher sebelum mengklaim.
- **Port adapter broker opsional** — `infrastructure/broker-adapter-port.ts`:
  sebuah sambungan untuk pengiriman luar-proses di masa depan. Tidak ada broker
  eksternal yang dibutuhkan atau terdaftar secara bawaan; dispatch
  PostgreSQL/dalam-proses adalah satu-satunya jalur yang diimplementasikan,
  sehingga deployment offline/LAN tidak terpengaruh.

## Event dan konsumen referensi

Modul fondasi ini mengirimkan tepat **satu** tipe event referensi yang
mandiri, `awcms.domain-event-runtime.sample.recorded`, dan **dua** konsumen
representatif, untuk melatih seluruh mekanismenya dari ujung ke ujung:

1. `logging.sample_event_audit_projector` — konsumen lintas-modul dalam proses
   yang sama yang memproyeksikan event ke jejak audit modul `logging` lewat
   `recordAuditEvent`.
2. `domain_event_runtime.activity_rollup_projector` — proyeksi read-model
   mandiri yang memelihara tabel rollup per-tenant/hari/tipe-event
   `awcms_domain_event_activity_daily`.

Keduanya dideklarasikan di `module.ts` modul ini sendiri. Konsumen ketiga,
`reporting.event_activity_projector`, dideklarasikan oleh `reporting` (event
yang sama, proyeksi ke `awcms_reporting_projection_metrics`). Nama-nama itu
menjadi kunci baris delivery dan ledger efek, sehingga dikunci oleh
`bun run domain-events:consumers:check` dan tidak boleh diganti.

## Mendeklarasikan konsumen (ADR-0134)

Di modul yang MEMILIKI perilakunya, bukan di modul ini:

```ts
// src/modules/<pemilik>/module.ts
dependencies: ["domain_event_runtime", /* ... */],
events: { /* modul produsen mencantumkan event-nya di publishes */ },
domainEventConsumers: [
  {
    name: "<pemilik>.<peran>",           // unik global, tahan lama: jangan diganti
    description: "...",
    eventTypes: ["awcms.<ns>.<aggregate>.<action>"], // harus ada di events.publishes salah satu modul
    eventVersions: ["1.0"],
    // idempotency default "runtime_effect_once": `handle` ADALAH efek sampingnya
    handle: async (tx, event, ctx) => {
      const { apply } = await import("./application/my-projection"); // lazy: jaga descriptor tetap ringan import
      await apply(tx, ctx.tenantId, event);
    }
  }
]
```

- Tipe event juga harus ada di `domain/event-type-registry.ts` (dan channel
  AsyncAPI) sebelum ada yang dapat menerbitkannya; katalog itu masih daftar
  tulisan tangan di modul ini (tindak lanjut ADR-0134).
- **Jangan memanggil `applyConsumerEffectOnce` di dalam `handle`.** Registry
  sudah mengklaim marker `(tenant, nama, event)`; klaim kedua mendapati marker
  terambil dan diam-diam melewati efek Anda. Gate menolak pemanggilan itu di
  mana pun lain di `src/`.
- Konsumen yang memiliki idempotensinya sendiri (upsert kunci alami, tabel
  inbox sendiri) menyatakan `idempotency: "self_managed"` dengan
  `idempotencyRationale` tak kosong. Diterbitkan sekali bukan berarti
  ditangani sekali: jelaskan mengapa pengiriman ulang tak dapat menggandakan
  efek.
- Setiap konsumen yang dideklarasikan berjalan, apa pun `status` modulnya dan
  apa pun saklar modul tenant (ADR-0134 §4): mengecualikan salah satunya akan
  menelantarkan delivery tertunda dan menjatuhkan event.
- Tes yang membutuhkan konsumen yang sengaja gagal memakai
  `registerDomainEventConsumerForTests` / `resetDomainEventConsumersForTests`.

## Permukaan HTTP (`/api/v1/domain-events`)

| Metode & path                   | Izin                | Catatan                                                 |
| ------------------------------- | ------------------- | ------------------------------------------------------- |
| `GET /events`                   | `events.read`       | Daftar terbatas, hanya proyeksi payload yang diredaksi. |
| `GET /events/{id}`              | `events.read`       | Hanya proyeksi payload yang diredaksi.                  |
| `GET /deliveries`               | `deliveries.read`   | `status=dead_letter` adalah tampilan DLQ.               |
| `GET /deliveries/{id}`          | `deliveries.read`   | Inspeksi DLQ satu-rekaman dengan event yang di-join.    |
| `POST /deliveries/{id}/replay`  | `deliveries.replay` | Wajib beralasan, `Idempotency-Key`, diaudit.            |
| `GET /consumers`                | `consumers.read`    | Registry + status pause + jumlah backlog.               |
| `POST /consumers/{name}/pause`  | `consumers.manage`  | Wajib beralasan, diaudit (idempoten secara alami).      |
| `POST /consumers/{name}/resume` | `consumers.manage`  | Diaudit (idempoten secara alami).                       |

Seluruh endpoint ber-cakupan tenant, dijaga ABAC default-deny
(`authorizeInTransaction`), dan berjalan di dalam `withTenant` sehingga RLS
menegakkan isolasi tenant di lapisan basis data.

### Permukaan baca outbox bersifat tenant-wide (Isu #1820 L6, ADR-0183 bagian 5)

Tujuh rute adalah permukaan operator seluruh-tenant: `GET /events`,
`GET /events/{id}`, `GET /deliveries`, `GET /deliveries/{id}`, replay,
`POST /consumers/{name}/pause` dan `POST /consumers/{name}/resume`. Lima yang
pertama menjawab dengan event atau delivery yang membawa id agregat (lead,
pipeline, stage, pemilik) dari setiap modul dan brand, dan sebagian besar tipe
event tidak menyebut pipeline, sehingga tidak dapat dikurung baris demi baris;
pause dan resume bekerja untuk semua brand dan jawaban pause membawa hitungan
semua brand.

Setelah pemeriksaan izin rute itu sendiri, pemanggil yang **terkurung
business-scope** (assignment non-tenant yang aktif, yang belum dimulai, atau key
yang dipegang hanya lewat scoped grant) ditolak `403 SCOPE_CONFINED` dan satu
baris decision-log ditulis (`application/confined-caller-guard.ts`,
`authorizeOutboxReader`); pemegang tenant-wide tidak berubah, dan redaksi serta
proyeksi payload tidak disentuh. Jawabannya diputuskan sebelum apa pun yang
disebut pemanggil dibaca, dan setiap pemeriksaan input rute ini (status,
pencarian, limit, cursor, alasan, id) berjalan sesudahnya, sehingga id yang tak
ada, id yang ada, filter, cursor rusak, status asal-asalan dan limit salah
menjawab status, isi, dan header yang sama. Pemanggil tanpa key tetap mendengar
`ACCESS_DENIED`. Log penolakan terkurung berisi baris allow untuk key itu lalu
satu baris deny dengan alasan scope (`business_scope_unresolved`, resource type
`domain_event`). Orang terkurung yang harus memeriksa outbox diberi grant
tenant-wide atas key itu. `GET /consumers` tidak dijaga (hanya hitungan,
sengaja).

Halaman admin menanyakan hal yang sama untuk panel event dan delivery serta
tombol pause dan resume, dan menampilkan pemberitahuan singkat, bukan halaman
kosong, saat panel ditahan (panel consumer hanya memuat hitungan tanpa event,
sehingga tidak berubah). `CRM_LEADS_SCOPE_ENFORCED=false` adalah satu-satunya
saklar rollback fail-open (keputusan pemilik 3 ADR-0183).

## Admin UI (`/admin/domain-events`)

`src/pages/admin/domain-events.astro` (ADR-0051) — konsol operator untuk tabel
di atas: registry konsumen dengan status pause dan jumlah backlog
(pause/resume), daftar pengiriman yang disaring menurut status/konsumen/tipe
event dengan replay pada baris yang ter-dead-letter, serta outbox itu sendiri
dengan inspektur payload. Kelima izin digerakkan dari satu halaman ini. Bacaan
melewati fungsi aplikasi milik modul ini sendiri di dalam satu
`withTenantOrThrow`; setiap mutasi mem-POST ke endpoint di atas.

Pemisahan idempotensi pada tabel itu direproduksi persis oleh layarnya, dan
`tests/admin-domain-events-page-contract.test.ts` memakukannya: `replay`
mengirim `Idempotency-Key` karena tiap panggilan melakukan pekerjaan baru,
sedangkan `pause` dan `resume` tidak mengirimnya karena keduanya idempoten
secara alami. Mengirim kunci ke `pause` akan menyiratkan kontrak replay yang
tidak dimiliki endpoint itu; menghilangkannya pada `replay` akan menghasilkan
tombol yang selalu gagal.

## Model data (migrasi `009`)

Tabel ber-cakupan tenant, terisolasi tenant oleh RLS:

- `awcms_domain_events` — outbox yang hanya-tambah.
- `awcms_domain_event_deliveries` — state retry/DLQ per-(event, konsumen).
- `awcms_domain_event_consumer_effects` — penanda idempotensi generik
  per-konsumen.
- `awcms_domain_event_consumer_state` — flag pause per-(tenant, konsumen).
- `awcms_domain_event_replays` — jejak audit replay yang hanya-tambah; baris diarsipkan lalu dihapus setelah 180 hari (`sql/1590`, Issue #1397).
- `awcms_domain_event_activity_daily` — rollup read-model referensi.

Migrasi yang sama juga memperkenalkan penyimpanan generik
`awcms_idempotency_keys`, karena endpoint replay modul ini adalah mutasi
berisiko-tinggi pertama di repo ini yang membutuhkan pembungkus
`Idempotency-Key` standar.

### Retensi `awcms_domain_events` dan delivery-nya (Issue #468, #1694)

Outbox bersifat append-only bagi peran request (`sql/409`); job retensi adalah
satu-satunya pengecualian sempit. Dua job, berurutan, keduanya harian dan di luar
jam sibuk:

1. `bun run domain-events:deliveries:purge` (03:25) menghapus baris delivery
   terselesaikan (`delivered`/`skipped`) 120 hari setelah selesai, tidak pernah
   yang `dead_letter` dan tidak pernah yang dirujuk replay. Jendelanya tidak
   dapat diset di bawah 90 hari (`DELIVERY_MIN_RETENTION_DAYS`).
2. `bun run domain-events:events:purge` (03:50, deskriptor
   `domain_event_runtime.events`, delegated) menghapus event bila **tidak ada
   baris delivery yang merujuknya** dan ia **tercatat lebih dari 120 hari lalu**.

Keputusan pemilik 10 Desember 2026. Event _terselesaikan_ bila semua delivery-nya
`delivered` atau `skipped`, tidak ada yang `dead_letter` atau pending, dan tidak
ada replay yang merujuk. Event dihapus 90 hari setelah delivery terakhirnya
selesai dan hanya sesudah delivery-nya sendiri terhapus, jadi praktisnya sekitar
120 hari setelah selesai. Aturannya tidak butuh daftar status: delivery pending,
dead-letter dan yang direplay tidak pernah dipurge, sehingga event-nya selalu
punya baris delivery dan bertahan. Klausul "90 hari setelah selesai" dijamin oleh
batas minimum 90 hari pada purge delivery; lantai 120 hari pada `recorded_at`
menutup event yang tidak pernah punya baris delivery. Fan-out tidak ditunda
(`appendDomainEvent` menulis event dan delivery-nya dalam satu transaksi), jadi
event tanpa baris delivery sudah final, bukan "belum di-fan-out".

- **Lantai di database (`sql/993`).** Hanya `awcms_worker` yang punya DELETE,
  dibatasi per baris oleh kebijakan RESTRICTIVE dan trigger `BEFORE DELETE`
  (keduanya: umur lebih dari 120 hari dan tanpa baris delivery). `awcms_app`
  tetap tidak bisa UPDATE, DELETE, atau TRUNCATE. `security:readiness` mengunci
  grant, kebijakan, dan trigger. Worker tidak bisa keluar dari lantai itu, bahkan
  dengan SQL mentah.
- **Tenant.** Job mencakup SEMUA tenant yang punya baris, termasuk yang
  ditangguhkan atau nonaktif (tanpa filter `status = 'active'`; purge delivery
  juga tidak memfilter lagi), dan melewati tenant yang berada di bawah legal hold
  atas `domain_event_runtime.events`. Tenant yang gagal dihitung, tenant lain
  tetap berjalan, dan kode keluar tidak nol. `--dry-run` hanya menghitung.
- **Payload.** `payload` ditahan: isi data pribadinya belum diketahui, sehingga
  tidak ada klaim bebas-PII dan tidak ada anonimisasi per kolom. Kebijakan baris
  berlaku untuk seluruh baris.
- **Replikasi (ADR-0077).** `SYNC_REPLICABLE_EVENT_TYPES` kosong hari ini. Bila
  tidak kosong, event bertipe terdaftar ditahan selama ada node sinkron aktif
  milik tenant yang belum menariknya (`last_pull_sequence < event_sequence`); node
  yang berhenti menarik menahan event itu sampai operator menandainya `inactive`.
  Sengaja **tidak ada batas** berapa lama node yang macet boleh menahan event
  selama daftar itu kosong (hari ini tidak ada yang tertahan). **Batas harus
  diputuskan sebelum tipe event apa pun masuk ke `SYNC_REPLICABLE_EVENT_TYPES`**;
  node yang diaktifkan kembali setelah event-nya dipurge butuh sinkron penuh.
- **Yang membaca outbox setelah jendela itu.** Rebuild event-activity milik
  reporting dan rebuild percakapan omnichannel (jendela 365 hari) membaca tabel
  ini langsung: rebuild hanya melihat event yang masih ada (sekitar 120 hari),
  sehingga tidak bisa membuat ulang riwayat yang lebih tua. Tidak ada yang
  menyimpan kursor ke tabel ini.
- **Foreign key baru ke `awcms_domain_events`** harus ditambahkan ke daftar
  `NOT EXISTS` milik purge; tes integrasi membaca katalog dan gagal bila tidak.

### Retensi `awcms_idempotency_keys` (Issue #1034)

Baris-barisnya adalah cache replay, bukan catatan, dan sejak ADR-0145 setiap
baris memuat `actor_key` pseudonim (`user:<tenant_user_id>`) serta
`response_body` tersimpan yang dapat menggemakan data pribadi. Karena itu baris
dipurge:

- Deskriptor `domain_event_runtime.idempotency_keys` (hard delete menurut
  `created_at`), dijalankan engine generik di balik
  `bun run data-lifecycle:archive-purge` (harian, sudah ada di crontab).
  `sql/276` memberi `awcms_worker` `SELECT, DELETE` pada tabel ini.
- **Default 30 hari**, dapat diatur per tenant antara 7 dan 90. Batas bawahnya
  jauh di atas guard deploy-straddle 24 jam untuk baris `legacy:unscoped`
  (ADR-0145), dan 30 hari adalah jendela retry terpanjang yang masih masuk akal.
  Run pertama setelah upgrade menghapus tumpukan lama dalam batch terbatas;
  pratinjau dengan `bun run data-lifecycle:archive-purge --dry-run`.
- Data subjek: tabel diklasifikasi `unreachableBySubject`
  (`exportable: false`, `retain_under_obligation`). `actor_key` adalah nilai
  teks berawalan yang tak dapat dicocokkan planner berbasis kesetaraan uuid, dan
  menghapus satu baris akan membiarkan retry menjalankan mutasi dua kali, jadi
  paparannya dibatasi oleh jendela retensi. Data pribadi yang digemakan sebuah
  respons diekspor dan dihapus dari tabelnya sendiri. `actor_key` dan
  `response_body` tidak pernah diekspor.

## Operasi dispatcher

`bun run domain-events:dispatch` — klaim/eksekusi/tuntaskan pengiriman yang
jatuh tempo untuk setiap tenant aktif dan setiap konsumen terdaftar **kecuali**
yang dideklarasikan `requiresEmailRing: true`. Jadwal yang disarankan: setiap
30–60 detik lewat cron/systemd timer. Operasi murni PostgreSQL/dalam-proses
(tanpa egress jaringan eksternal); aman pada deployment offline/LAN. Mendukung
`--dry-run` (pratinjau backlog hanya-baca) dan `--json-output=<path>`. Ia tidak
memegang cincin hash penerima surel dan memasang source cincin yang melempar
galat, sehingga konsumen yang menjangkau cincin tanpa tanda gagal, di-retry, dan
masuk dead-letter secara terlihat. Ia menerbitkan gauge backlog dan pending-tertua
SEMUA konsumen, sehingga konsumen bertanda yang jobnya tak dijadwalkan tampak
macet.

`bun run domain-events:dispatch-email` (Issue #1869, ADR-0179 bagian 2) —
loop yang sama atas konsumen yang dideklarasikan `requiresEmailRing: true` dan
tidak lebih; saat ini `hr_workforce.attendance_correction_settler`, yang
handler-nya mengantrekan surel hasil untuk pemohon. Ia satu-satunya dispatcher
yang lingkungannya memegang `EMAIL_RECIPIENT_HASH_KEYS` (job-scoped), memasang
sumber cincin, dan menolak start bila `EMAIL_ENABLED=true` tanpa cincin yang
dapat dipakai (pekerjaan tetap pending). Jadwalkan dengan irama yang sama dengan
`domain-events:dispatch`: deployment yang hanya menjadwalkan yang pertama tidak
pernah menjalankan konsumen bertanda (pengirimannya tetap pending, tidak ada yang
hilang). Kedua job menguras himpunan konsumen yang saling lepas, sehingga tak
pernah berebut baris, flag jeda, atau kunci urutan (semuanya per tenant dan nama
konsumen), dan masing-masing punya advisory lock sendiri. Penanda ditahan pada
kode oleh `bun run domain-events:consumers:check`: konsumen yang handler-nya
secara statis menjangkau hash penerima berkunci wajib membawanya, dan konsumen
bertanda yang tak dapat menjangkaunya ditolak. Konsumen yang dijeda dari konsol
terjeda untuk job mana pun yang menjalankannya.

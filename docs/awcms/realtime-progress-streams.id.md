🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](realtime-progress-streams.md)

<!-- i18n-source-hash: sha256:7d802acd3abf2bcd7adfd9c1425b11209f314ad2cf59de1fb82738e4a03907fa -->

# Stream progres real-time — operasional

Issue [#1171](https://github.com/ahliweb/awcms/issues/1171), diputuskan oleh
[ADR-0154](../adr/0154-realtime-progress-is-sse-first-on-the-existing-bun-process-reading-durable-state-websocket-not-admitted.id.md).

## Yang ada

- **Transport:** Server-Sent Events dari proses Bun yang sudah ada
  (`bun ./dist/standalone-entry.mjs`). Tanpa listener kedua, tanpa port kedua,
  tanpa WebSocket, tanpa Socket.IO, tanpa proses Node.
- **Lima topik yang diadmisi.** `whatsapp.sender.progress` yang pertama; `inbox.status.progress`, `push.delivery.progress`, `telegram.delivery.progress` dan `email.delivery.progress` menyusul. ADR-0178: status pengiriman per pesan adalah satu topik per kanal, masing-masing proyeksi outbox kanal itu sendiri.
- **Topik `whatsapp.sender.progress`:** — progres pengiriman
  satu pengirim WhatsApp milik tenant, diproyeksikan dari
  `awcms_whatsapp_messages`.
  - Stream: `GET /api/v1/whatsapp/senders/{id}/progress/stream`
  - Snapshot dan fallback polling: `GET /api/v1/whatsapp/senders/{id}/progress`
  - Permission: `whatsapp_delivery.progress.read` (di-seed `sql/360`)
  - Layar: panel progres di `/admin/channel-accounts/{id}` untuk pengirim
    WhatsApp.
- **Topik `push.delivery.progress`:** progres pengiriman push tenant,
  diproyeksikan dari `awcms_push_messages` (Issue #1597, ADR-0178). Hitungan per
  status atas pesan yang dibuat dalam tujuh hari terakhir, tiap hitungan dibatasi
  1000 (`countCap`; sama dengan batas berarti "setidaknya"); per pesan yang
  berubah hanya id, status dan waktunya. Tidak pernah subscription, endpoint
  atau token (mentah, tersamar atau hash), penerima, judul, isi, target path,
  nama atau id provider, maupun teks galat.
  - Stream: `GET /api/v1/push/progress/stream` (berbeda dari stream ringkasan
    ADR-0075 `GET /api/v1/push/stream`, yang tetap di bawah `diagnostics.read`)
  - Snapshot dan fallback polling: `GET /api/v1/push/progress`
  - Izin: `push_delivery.progress.read` (di-seed `sql/495`, yang juga menambah
    indeks keyset dan jendela hitung serta dua trigger wake-hint pada
    `awcms_push_messages`)
  - Satu resource per tenant, tanpa id di path; pesan push tidak punya business
    scope, jadi tidak ada filter baris dan setiap pemegang izin melihat seluruh
    antrean tenant (seperti `diagnostics.read` yang sudah ada) dan tidak ada
    milik tenant lain. Wake-hint menyala hanya pada INSERT dan perubahan STATUS;
    pembaruan lease atau pembukuan lain tidak memberi tahu siapa pun.
  - Belum ada layar admin yang memakainya.
- **Topik `inbox.status.progress`:** hitungan kerja langsung inbox omnichannel
  (terbuka, tertunda, menunggu balasan, belum ditugaskan, SLA terlampaui),
  diproyeksikan dari `awcms_inbox_conversations`. Ia adalah **petunjuk**: per
  percakapan yang berubah hanya id, status, dan waktunya; halaman mengambil ulang
  daftar lewat pembacaan REST yang terotorisasi. Tidak ada referensi sumber,
  penerima tugas, tag, isi, atau identitas pelanggan yang dialirkan. Hanya kerja
  AKTIF yang dihitung (terbuka atau tertunda), sehingga biaya satu tick mengikuti
  kerja yang sedang berjalan, bukan isi jendela retensi.
  - Stream: `GET /api/v1/omnichannel-inbox/progress/stream`
  - Snapshot dan fallback polling: `GET /api/v1/omnichannel-inbox/progress`
  - Permission: `omnichannel_inbox.status.read` (di-seed `sql/413`, yang juga
    menambah indeks keyset dan kerja-aktif pada `awcms_inbox_conversations`)
  - Visibilitasnya sama dengan daftar percakapan: pemanggil yang terbatas scope
    hanya melihat business scope yang ia liputi dan tidak pernah percakapan
    seluruh-tenant. ID percakapan dalam frame dibatasi lagi pada yang juga bisa
    ia daftar (`omnichannel_inbox.conversations.read`); pemegang `status.read`
    tanpa itu hanya mendapat hitungan. Keputusan per-scope pada satu tick tidak
    menulis baris decision-log (satu baris per tick, bukan 1 + N). Mati (`OMNICHANNEL_INBOX_ENABLED` tidak diset) menjawab `404`.
    Tidak ada parameter path; resource-nya selalu tampilan pemanggil atas inbox
    tenantnya sendiri.
  - Belum ada layar admin yang memakainya: layar inbox dirender di server dan
    belum melakukan polling.
- **Belum dibangun:** topik kampanye (tidak ada entitas kampanye) dan status
  per-pesan untuk email dan Telegram (ADR-0178). Masing-masing ditambahkan ke
  `src/modules/_shared/realtime-topics.ts` dalam perubahan yang membangun baris
  sumbernya. WebSocket tetap di luar ADR-0154 (ADR berikutnya yang
  mengadmisinya).
- **Topik `telegram.delivery.progress`:** progres pengiriman Telegram tenant,
  diproyeksikan dari `awcms_telegram_messages` (Issue #1597, ADR-0178: satu
  topik per kanal). Hitungan per status atas pesan yang dibuat dalam tujuh hari
  terakhir, masing-masing dibatasi 10.000 (nilai sama dengan batas berarti
  "setidaknya"; biaya satu tick dibatasi oleh batas itu, bukan oleh antrean); per pesan yang berubah hanya id, status dan waktunya. Tidak pernah
  chat id (mentah, ciphertext, hash atau mask), binding, penerima, kunci atau
  variabel template, isi, id pesan provider, kode kegagalan maupun teks galat.
  - Stream: `GET /api/v1/telegram/progress/stream`
  - Snapshot dan fallback polling: `GET /api/v1/telegram/progress`
  - Izin: `telegram_delivery.progress.read` (di-seed `sql/520`, yang juga
    menambah indeks keyset dan jendela hitung serta dua trigger wake-hint pada
    `awcms_telegram_messages`)
  - Satu resource per tenant, tanpa id di path. Pesan Telegram tidak punya
    business scope (tanpa kolom kantor, cabang atau scope; ia dialamatkan ke
    pengguna tenant lewat binding), jadi tidak ada filter baris: setiap pemegang
    izin melihat seluruh antrean tenant, seperti `messages.read` yang sudah ada,
    dan tidak ada milik tenant lain. Wake-hint menyala hanya pada INSERT dan
    perubahan STATUS.
  - Belum ada layar admin yang memakainya.
- **Topik `email.delivery.progress`:** progres pengiriman email tenant,
  diproyeksikan dari `awcms_email_messages` (Issue #1597, ADR-0178: satu topik
  per kanal). Hitungan per status atas pesan yang dibuat dalam tujuh hari
  terakhir, masing-masing dibatasi 10.000 (nilai sama dengan batas berarti
  "setidaknya"; biaya satu tick dibatasi oleh batas itu, bukan oleh antrean); per
  pesan yang berubah hanya id, status dan waktunya. Tidak pernah alamat penerima
  (mentah, ter-mask atau hash), subjek, kunci atau variabel template, pengirim,
  business scope, nama atau id pesan provider, kategori, correlation id maupun
  teks galat.
  - Stream: `GET /api/v1/email/progress/stream`
  - Snapshot dan fallback polling: `GET /api/v1/email/progress`
  - Izin: `email.progress.read` (di-seed `sql/590`, yang juga menambah indeks
    keyset dan jendela hitung serta dua trigger wake-hint pada
    `awcms_email_messages`), terpisah dari `email.message.read`
  - Satu resource per tenant, tanpa id di path. Pesan boleh membawa business
    scope (`sql/346`), tetapi `email.message.read` tidak membatasi baris
    dengannya dan topik ini menampilkan lebih sedikit (hitungan, id, status,
    waktu), jadi tidak ada filter baris: pemegang izin melihat seluruh antrean
    tenant sebagai hitungan, dan tidak ada milik tenant lain. Membatasi baris
    ke business scope pemanggil, seperti `whatsapp.sender.progress`, adalah
    keputusan terbuka (README modul). Wake-hint menyala hanya pada INSERT dan
    perubahan STATUS.
  - Belum ada layar admin yang memakainya.
- **Petunjuk bangun lintas-instance (dibangun, `sql/418`):** lihat
  [Bangun lintas-instance](#bangun-lintas-instance) di bawah. Ia hanya
  mempersingkat tunggu sebelum tick berikutnya; bukan sumber kebenaran.

Stream adalah **proyeksi baris yang sudah di-commit**. Ia tidak pernah mengirim,
mengantrekan, atau mengubah status. Ia bukan tanda terima pengiriman dan bukan
push yang tahan lama: tab yang ditutup atau berjalan di latar belakang tidak
menerima apa pun (pakai Web Push untuk itu, ADR-0074).

## Perilaku yang dapat diandalkan operator

| Sifat                          | Nilai / aturan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Re-otorisasi                   | Setiap 5 dtk (tick). Permission yang dicabut saat stream berjalan, atau sesi yang kedaluwarsa, mengakhiri stream dengan `authorization-revoked` pada tick berikutnya, dan menulis baris audit `realtime_stream.revoked` (severity `warning`). Pada topik yang visibilitasnya berupa himpunan baris (`inbox.status.progress`), perubahan business scope tidak mengakhiri stream dan berlaku pada tick berikutnya: berganti ke scope lain mempersempit frame ke scope itu, tetapi mencabut scope TERAKHIR mengakhiri pembatasan, sehingga peran tenant-wide lalu melihat seluruh tenant (aturan daftar percakapan). Untuk memutus akses, cabut permission atau peran, yang mengakhiri stream. |
| Origin                         | `Origin` yang ada dan bukan origin request itu sendiri atau origin `APP_URL` ditolak dengan `403 ORIGIN_REFUSED` sebelum pekerjaan apa pun. Berlaku juga untuk `push/stream`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Tak terlihat = tidak ditemukan | Id pengirim yang tidak dikenal, salah bentuk, lintas tenant, atau tersembunyi dijawab `404` dan tidak membuka stream.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Cursor dan resume              | Setiap event data membawa `id: <cursor>` (posisi keyset `(updated_at, id)` yang dihitung PostgreSQL). `EventSource` mengirimnya kembali sebagai `Last-Event-ID`. Cursor yang salah bentuk, asing, atau sudah dipurge, atau lebih dari 50 perubahan sekaligus, menghasilkan `snapshot-required` dan klien membaca ulang snapshot.                                                                                                                                                                                                                                                                                                                                                            |
| Umur                           | 10 menit, lalu `stream-expired`; browser menyambung ulang dengan cursornya tanpa kehilangan apa pun.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Heartbeat                      | Komentar `: hb` setelah 15 dtk tanpa frame.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Database menolak               | Stream berakhir dengan `stream-error`; klien mundur dengan jitter. Tidak ada loop retry per koneksi.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Batas                          | Per aktor, per tenant, dan per instance; di atas batas jawabannya `429 STREAM_CAPACITY_REACHED` dengan `Retry-After: 30`, tidak pernah stream yang diantrekan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Konsumen lambat                | Klien yang byte belum-terkirimnya tetap di atas ambang selama masa tenggang dikirimi `slow-consumer` dan koneksinya diputus. Selama tertinggal, tidak ada frame ditulis dan tidak ada pembacaan dilakukan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Batas daftar perubahan

`updated_at = now()` adalah waktu mulai transaksi penulis. Transaksi yang mulai
sebelum sebuah tick dan commit sesudahnya tidak dilaporkan di daftar perubahan
stream itu. **Penghitung dihitung ulang dari tabel di setiap tick dan selalu
benar**; daftar perubahan adalah petunjuk, dan snapshot adalah otoritas untuk
satu pesan.

### Baris yang dilihat pemanggil terkurung (audit keamanan M-1)

Melihat sebuah pengirim bukan berarti melihat setiap baris lewatnya. Pengirim
seluruh tenant membawa pesan setiap brand; pemanggil yang terkurung business
scope hanya melihat lewatnya pesan yang business scope-nya sendiri ia pegang
(diputuskan setiap tick lewat chokepoint, termasuk scope turunan). Jumlah,
daftar perubahan, daftar terbaru, dan cursor frame pertama semuanya difilter;
pesan tanpa scope tidak terlihat oleh pemanggil terkurung, dan `Last-Event-ID`
yang menunjuk baris yang tak boleh ia lihat mendapat `snapshot-required`.
Pemanggil tak terkurung melihat semua baris.

### Konteks request (audit L-2)

Selain `Origin` asing, request dengan `Sec-Fetch-Site: cross-site` atau
`Sec-Fetch-Mode: navigate` ditolak dengan `403 ORIGIN_REFUSED` sebelum pekerjaan
apa pun, di kedua route stream (termasuk `push/stream`). Header yang tidak ada
diizinkan.

### Batas biaya (audit M-2)

- Slot koneksi diambil tepat setelah keputusan otorisasi dan sebelum query topik
  apa pun: `429` hanya membayar satu rantai guard.
- Tick berjalan di work class sendiri, `realtime_stream` (3 bersamaan, antrean
  dibatasi `DATABASE_WORK_CLASS_QUEUE_MULTIPLIER`), sehingga stream terbuka tidak
  pernah mengambil slot request interaktif. Antrean penuh mengakhiri stream
  dengan `stream-error` dan klien mundur dengan jitter.
- Jumlah mencakup pesan yang **dibuat dalam 7 hari terakhir** (`countWindowDays`
  di snapshot), dilayani `awcms_whatsapp_messages_sender_window_idx`. Setiap
  pembacaan satu statement;
  `tests/integration/whatsapp-sender-progress-query-budget.integration.test.ts`
  menjaga anggarannya dan memeriksa statement nyata tidak pernah memindai tabel.

## Deploy

`sql/360` membangun dua indeks di `awcms_whatsapp_messages` **tanpa
`CONCURRENTLY`**: runner migrasi membungkus tiap berkas dalam transaksi, tempat
`CREATE INDEX CONCURRENTLY` mustahil (batasan yang sama dicatat `sql/143`).
`CREATE INDEX` biasa memegang lock SHARE, sehingga enqueue dan finalisasi
dispatcher **menunggu** sampai kedua build selesai. Untuk antrean besar,
jalankan migrasi di jendela sepi, atau hentikan `whatsapp:dispatch` selama
berlangsung. Kedua indeks parsial (`sender_account_id IS NOT NULL`); deployment
yang tidak pernah merutekan lewat pengirim bernama membangunnya atas nol baris.

`sql/413` membangun dua indeks di `awcms_inbox_conversations`, juga **tanpa
`CONCURRENTLY`** dan dengan kunci SHARE yang sama. Tabel itu berisi satu baris
per percakapan pelanggan dalam jendela retensi (ribuan, bukan jutaan), sehingga
tunggunya singkat; deployment dengan inbox mati membangunnya di atas nol baris.

## Konfigurasi

Semua opsional. Tidak di-set atau tidak valid kembali ke default;
`bun run config:validate` menolak nilai yang salah bentuk.

| Variabel                                    | Default      | Arti                                                                             |
| ------------------------------------------- | ------------ | -------------------------------------------------------------------------------- |
| `REALTIME_SSE_MAX_CONNECTIONS_PER_ACTOR`    | `4`          | Stream terbuka yang boleh dipegang satu orang di satu instance.                  |
| `REALTIME_SSE_MAX_CONNECTIONS_PER_TENANT`   | `100`        | Stream terbuka yang boleh dipegang satu tenant di satu instance.                 |
| `REALTIME_SSE_MAX_CONNECTIONS_PER_INSTANCE` | `500`        | Stream terbuka di satu instance, semua tenant.                                   |
| `REALTIME_SSE_SLOW_CONSUMER_BYTES`          | `262144`     | Byte belum-terkirim di atas mana klien dianggap tertinggal.                      |
| `REALTIME_SSE_SLOW_CONSUMER_GRACE_MS`       | `15000`      | Berapa lama klien boleh tertinggal sebelum dikeluarkan.                          |
| `REALTIME_WAKE_HINT_ENABLED`                | `false`      | `true` menjalankan petunjuk bangun LISTEN/NOTIFY (juga butuh saklar database).   |
| `REALTIME_LISTEN_DATABASE_URL`              | tidak di-set | String koneksi langsung opsional untuk listener (PgBouncer). Rahasia; hanya web. |

**Setiap batas berlaku per instance.** Dengan N replika, sebuah tenant dapat
memegang hingga N kali batas tenant. Batas ini membatasi memori dan beban
database per proses; ia bukan pernyataan tentang seluruh deployment.

Setiap stream terbuka memakan satu rantai guard dan tiga pembacaan berindeks
setiap 5 dtk. Pada default per instance (500) itu sekitar 100 transaksi pendek
per detik di work class `interactive`; atur `DATABASE_POOL_MAX` dan batas
instance bersama-sama (`docs/awcms/database-capacity-runbook.md`).

## Reverse proxy

- Buffering respons **mati** untuk `/api/v1/**/stream` (route sudah mengirim
  `X-Accel-Buffering: no` dan `Cache-Control: no-transform`).
- Idle / read timeout **di atas 15 dtk** (heartbeat). 60 dtk atau lebih nyaman.
  Diukur pada Bun 1.4.4: server `node:http` yang dipakai standalone entry tidak
  menutup stream yang diam selama 25 dtk, jadi heartbeat untuk proxy, bukan
  untuk Bun.
- HTTP/1.1 dan HTTP/2 sama-sama jalan; tidak ada upgrade.
- Jangan di-cache: responsnya `private, no-store`.

## Pengukuran konsumen lambat

`writeResponse` milik `@astrojs/node` menguras stream route secara agresif dan
mengabaikan backpressure socket, sehingga `desiredSize` stream web tidak pernah
bergerak. Diukur pada Bun 1.4.4 dengan klien yang berhenti membaca: kernel
menyerap sekitar 1 MB, lalu `ServerResponse.writableLength` tumbuh tanpa batas.
Karena itu standalone entry menjalankan setiap request di dalam scope
`AsyncLocalStorage` yang membawa probe atas respons
(`src/lib/server/response-pressure.ts`) dan stream membacanya. Di `astro dev`
tidak ada probe: buffer **tidak terukur**, dan hanya ukuran frame, tick, serta
umur koneksi yang membatasinya.

## Bangun lintas-instance

**Mati secara default, di kedua sisi.** Nyalakan hanya setelah mengukur di
lingkungan target (lihat "Biaya terukur" dan "Menyalakannya").

Sebuah stream membaca ulang PostgreSQL pada tick-nya sendiri, jadi ia sudah
benar di instance berapa pun. Yang tidak bisa diketahui sebuah replika adalah
bahwa **instance lain** (atau job worker) baru saja meng-commit perubahan.
`sql/418` memungkinkan penulis memberi tahu, tanpa layanan baru (tanpa Redis,
tanpa broker):

- Trigger baris pada `awcms_whatsapp_messages` (INSERT dan perubahan **status**;
  pembaruan pembukuan seperti perpanjangan lease tidak memberi tahu) dan
  `awcms_inbox_conversations` (INSERT dan perubahan kolom yang dibaca counter)
  memanggil `pg_notify('awcms_realtime', '{"t":"<id tenant>","k":"<topik>"}')`.
  Muatannya **hanya id tenant dan nama topik**: tanpa id baris, tanpa field
  baris, tanpa data pribadi, sekitar 90 byte terhadap batas 8000 byte
  PostgreSQL. Notifikasi dikirim **saat commit** (stream yang dibangunkan
  membaca data yang sudah terlihat; tulisan yang di-rollback tidak memberi tahu
  siapa pun). Muatan identik dalam **satu** transaksi menyatu menjadi satu;
  **lintas transaksi tidak**.
- Tiap proses memegang **satu** koneksi `LISTEN` (bukan satu per klien), dimulai
  saat stream pertama dibuka, sebagai role aplikasi (atau
  `REALTIME_LISTEN_DATABASE_URL`). Ia tidak diambil dari pool permintaan dan
  **menolak login SUPERUSER atau BYPASSRLS selamanya** (log keras,
  `realtime_wake_listener_events_total{state="refused"}`; stream tetap polling).
  Satu backend ber-pool kedua membawa ping liveness di bawah.
- Sebuah petunjuk hanya membangunkan stream **tenant dan topik yang sama** di
  instance itu; stream yang dibangunkan menjalankan tick biasanya (transaksi
  baru, otorisasi, visibilitas resource, baca dari cursor-nya). Petunjuk tidak
  memberi izin apa pun; filter tenant dan otorisasi tetap di server, bukan di
  muatan.
- **Bukan kawanan.** Membangunkan N stream dalam satu putaran meminta N transaksi
  sekaligus ke kelas kerja `realtime_stream` (3 slot, antrean 12), dan penolakan
  dulu mengakhiri stream (terukur: 485 dari 500 ditolak). Maka hub melepas tiap
  stream setelah jeda acaknya sendiri dalam jendela 20 ms per stream tambahan,
  dibatasi 2 s (`wakeAll` setelah reconnect menyebar ke **semua** stream proses),
  dan tick yang diminta petunjuk lalu ditolak database (antrean penuh, pool,
  breaker) **turun ke timer** alih-alih mengakhiri stream. Penolakan pada tick
  timer sendiri tetap mengakhirinya, seperti sebelumnya.
- **Durabilitas tidak pernah bergantung padanya.** Bila koneksi putus, listener
  menutup klien, tersambung ulang dengan backoff eksponensial berjitter (500 ms
  sampai 30 s) dan, setelah kembali, membangunkan semua stream: masing-masing
  membaca dari cursor yang sudah dipegangnya (semantik `Last-Event-ID`), jadi
  petunjuk yang terkirim saat putus hanya menambah latensi, bukan kehilangan
  data. Petunjuk yang hilang, dipalsukan atau ganda hanya berbiaya latensi atau
  satu pembacaan berlebih.
- **Liveness.** Soket setengah terbuka tidak mengirim event close. Tiap 15 s
  proses mem-NOTIFY dirinya sendiri di `awcms_realtime_ping` dan mengharapkan
  notifikasi terus tiba; setelah 3 interval sunyi ia membangun ulang koneksi
  (`realtime_wake_listener_events_total{state="down"}`, detail log `liveness`),
  sehingga `realtime_wake_listener_up` tidak melaporkan soket mati sebagai
  hidup. Ping yang sama mencuplik `pg_notification_queue_usage()`.
- **Tidak dicoba** bila `REALTIME_WAKE_HINT_ENABLED` bukan `true`, atau di bawah
  `DATABASE_PGBOUNCER=true` kecuali `REALTIME_LISTEN_DATABASE_URL` menunjuk
  koneksi **langsung** (tanpa pool) (`LISTEN` sesi tidak bertahan pada pooling
  transaksi). Stream lalu polling; tidak ada hal lain yang berubah.

### Ia TIDAK mengurangi beban; ia menaikkannya, dengan plafon

Tanpa petunjuk sebuah stream ber-tick tiap `tickIntervalMs` (5 s untuk route
yang dikirim: 0,2 tick/s). Dengan petunjuk, tiap commit yang memberi tahu dapat
membangunkannya, dan bangun dibatasi satu per tenant dan topik per 250 ms, jadi
**stream milik tenant sibuk dapat ber-tick sampai 4 kali per detik** (20 kali
laju polling), tiap tick adalah transaksi tenant dengan keputusan otorisasi dan
pembacaan topik. Batas koneksi (default 100 stream per tenant per instance, 500
per instance) membatasinya: paling banyak sekitar 100 x 4 = 400 tick/s per tenant
sibuk per instance, tersebar di kelas `realtime_stream`. Memperpanjang tick
polling saat petunjuk sehat akan memangkas beban saat sepi, tetapi butuh
pengukuran sendiri dan belum dilakukan. Sesuaikan ukuran pool sebelum menyalakan
petunjuk untuk tenant sibuk.

### Biaya terukur (satu mesin bersama; indikatif, ulangi di mesinmu)

Tinjauan independen pada PostgreSQL 18.7, pgbench, 16 klien: transaksi yang
meng-commit NOTIFY berjalan sekitar **2.000 sampai 3.000 commit/s** melawan
**5.400 sampai 13.000** tanpa NOTIFY, dan biayanya dibayar walau tanpa listener
(commit antre pada kunci antrean notifikasi). Pada laju tetap 1.500 tx/s,
latensi rata-rata sekitar 202 ms dengan NOTIFY melawan 4 sampai 37 ms tanpa.
Angka ini dari satu mesin bersama dan merupakan plafon yang **wajib diukur ulang
di lingkungan target**, bukan janji. Karena itu trigger **mati secara default**,
dan biaya sisi penulis saat petunjuk mati terukur setingkat noise (beberapa
persen) karena klausa `WHEN` trigger dievaluasi sebelum fungsi dimasuki; trigger
level statement dengan transition table dicoba dan sekitar 39% lebih mahal walau
mati (PostgreSQL menangkap transition table terlepas dari `WHEN`).

### Menyalakannya

1. Ukur jalur tulis database target dengan dan tanpa
   `awcms.realtime_wake = 'on'` pada laju tulis yang diharapkan.
2. `ALTER DATABASE <db> SET awcms.realtime_wake = 'on';` (hanya sesi baru;
   `ALTER ROLE <role> SET ...` untuk satu role penulis; `RESET` mematikannya,
   tanpa deploy dan tanpa restart).
3. Set `REALTIME_WAKE_HINT_ENABLED=true` pada instance web (dan, di balik
   PgBouncer, `REALTIME_LISTEN_DATABASE_URL`).

Kedua sisi harus menyala; salah satu mati membuat stream polling.

### Catatan operasi

Metrik petunjuk: `realtime_wake_hints_total{result}` (`delivered`,
`no_subscriber`, `malformed`), `realtime_wake_listener_up` (gauge),
`realtime_wake_queue_usage` (gauge, 0 sampai 1, alarm pada 0,1) dan
`realtime_wake_listener_events_total{state}` (`connecting`, `down`, `refused`).

- **Antrean NOTIFY penuh MENGGAGALKAN COMMIT PENULIS.** PostgreSQL berhenti
  menerima commit yang memberi tahu saat antrean (8 GB) penuh, yang terjadi
  ketika sebuah listener berhenti mengonsumsi. `realtime_wake_queue_usage`
  mencuplik `pg_notification_queue_usage()` pada tiap ping dan proses mencatat
  `realtime.wake.notify_queue_high` (paling banyak sekali semenit) pada 0,1.
  Pasang alarm pada gauge, cari sesi listener yang macet (`pg_stat_activity`),
  dan matikan GUC bila penulis mulai gagal.
- **Jangan beri role non-aplikasi (BI, pelaporan) login ke database ini.**
  Siapa pun yang dapat `LISTEN` pada `awcms_realtime` melihat id tenant dan nama
  topik tiap commit yang memberi tahu; petunjuk tidak berisi data baris, tetapi
  id tenant adalah pengenal.
- Kanal dapat ditulis role mana pun yang bisa menjalankan `pg_notify`, jadi
  muatan diparse ketat dan yang dipalsukan hanya berbiaya satu pembacaan
  berlebih.

Uji: `tests/realtime-wake-hub.test.ts` (parse, isolasi, throttle, sebaran) dan
`tests/integration/realtime-wake-hint.integration.test.ts` (dua koneksi
listener sebagai dua instance, balapan bergabung, isolasi tenant, isi muatan,
rollback, mati-default dan saklar database, tanpa notifikasi untuk perpanjangan
lease, 100 stream dengan satu petunjuk dan `wakeAll`, kawanan yang dilepas dalam
satu napas, penolakan login istimewa, kill-dan-sambung-ulang, deteksi setengah
terbuka).

## Metrik

Hanya agregat tenant; `topic` adalah konstanta yang didefinisikan kode dan
tidak pernah id resource.

| Metrik                             | Tipe      | Label            |
| ---------------------------------- | --------- | ---------------- |
| `realtime_stream_open`             | gauge     | —                |
| `realtime_stream_opened_total`     | counter   | `topic`          |
| `realtime_stream_refused_total`    | counter   | `topic`,`reason` |
| `realtime_stream_closed_total`     | counter   | `topic`,`reason` |
| `realtime_stream_frames_total`     | counter   | `topic`,`kind`   |
| `realtime_stream_tick_duration_ms` | histogram | `topic`          |
| `realtime_stream_frame_lag_ms`     | histogram | `topic`          |

Alasan penolakan: `origin`, `auth_denied`, `not_found`, `capped_actor`,
`capped_tenant`, `capped_instance`, `unavailable`. Alasan penutupan: `revoked`,
`expired`, `slow_consumer`, `error`, `client`.

## Runbook

- **Banyak penolakan `capped_*`:** periksa apakah satu orang membuka banyak tab
  (`capped_actor`) atau sebuah tenant memang sibuk (`capped_tenant`). Naikkan
  batas hanya bersama ukuran pool. Halaman tetap bekerja lewat snapshot.
- **Banyak penutupan `slow_consumer`:** biasanya proxy yang mem-buffer respons.
  Pastikan buffering mati untuk path stream.
- **Banyak penutupan `error`:** database menolak (`DATABASE_BUSY` / circuit
  breaker). Perlakukan sebagai masalah kapasitas database, bukan masalah stream.
- **Permission dicabut tetapi pengguna masih melihat progres:** stream berakhir
  dalam satu tick (5 dtk). Halaman yang tetap terbuka menampilkan "Akses
  berakhir". Bila tidak, periksa `awcms_audit_events` untuk
  `realtime_stream.revoked`.
- **Pembaruan hanya tiba pada tick, tidak seketika:** petunjuk MATI secara
  default (lihat "Menyalakannya"); bila sudah dinyalakan, periksa
  `realtime_wake_listener_up` (0 berarti listener mati atau ditolak; cari
  `realtime.wake.listener` di log) dan `realtime_wake_queue_usage`. Stream
  benar di kedua keadaan.
- **Tenant lama tidak mendapat permission:** seperti setiap seed permission,
  `sql/360` dan `sql/413` hanya memperluas katalog global; jalankan
  `bun run identity-access:permissions:backfill`.

## Menambah topik

1. Implementasikan `ProgressTopic` (`src/modules/_shared/progress-sse-route.ts`)
   di modul pemilik baris, dengan aturan visibilitas yang sama seperti pembacaan
   REST-nya — pada BARIS, bukan hanya pada resource. Memo atau cache otorisasi
   apa pun yang ia (atau helper-nya) simpan wajib berkunci `context.request`,
   yang merupakan objek baru setiap tick; berkunci cara lain, pencabutan tidak
   pernah berlaku.
2. Tambahkan topik ke `src/modules/_shared/realtime-topics.ts`, permission-nya ke
   descriptor modul, dan migrasi seed.
3. Tambahkan route snapshot dan route stream yang dibangun dengan
   `defineProgressSseRoute`, keduanya di OpenAPI.
4. `tests/realtime-topics-registry.test.ts` memeriksa wiring-nya; tulis tes
   integrasi DB yang diwajibkan ADR (dua tenant, dua scope, pencabutan, cursor,
   batas).

WebSocket tetap di luar sampai sebuah ADR mengadmisi use case dua arah sesuai
ADR-0154 bagian 4.

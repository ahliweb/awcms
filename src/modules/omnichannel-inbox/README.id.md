🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:4b3e325bcb44c51d1e478e7a26bf95b7afc3cdd0053ab1df9ca28db1a6243997 -->

# `omnichannel_inbox`

Antrean kerja staf per tenant di atas envelope inbound terverifikasi (Issue
#1164, [ADR-0160](../../../docs/adr/0160-omnichannel-inbox-is-a-rebuildable-body-free-staff-work-projection-over-verified-envelopes.id.md),
**Diterima** 2026-11-11; menyempurnakan ADR-0150 §1 hanya untuk state kerja
staf).

Dikirim **`active` dan mati** (`OMNICHANNEL_INBOX_ENABLED`): layar menyatakan inbox dimatikan, setiap rute
menjawab `404`, konsumen proyektor tidak melakukan apa pun dan `bun run
omnichannel-inbox:sla` inert.

## Apa ini

- **Proyeksi.** Konsumen `omnichannel_inbox.conversation_projector`
  berlangganan `awcms.telegram_engagement.interaction.received` dan
  `awcms.website_engagement.submission.received` / `withdrawn`. Ia menyimpan
  satu baris percakapan per (jenis sumber, referensi opak): id kontak ber-scope
  akun atau id submission, akun kanal dan business scope-nya (brand), waktu
  inbound pertama/terakhir, dan state pelanggan. **Tanpa isi pesan, tanpa
  referensi konten, tanpa alamat pengirim, tanpa id eksternal, tanpa nama,
  tanpa media.** `awcms.telegram_engagement.consent.changed` juga
  diproyeksikan, tetapi **tidak di-subscribe** (lihat di bawah).
- **Tipe aggregate website.** Event kiriman membawa
  `website_engagement.submission`
  (`_shared/ports/website-submission-port.ts`). Sebelum `sql/1550` inbox
  membaca ejaan lain, sehingga penarikan dari website tidak menutup
  percakapannya dan pengirimannya masuk dead letter. Migrasi menyelesaikan
  percakapan yang tersimpan. Operator tidak perlu melakukan apa pun lagi. Untuk
  membersihkan dead letter lama, putar ulang satu per satu
  (`POST /api/v1/domain-events/deliveries/{id}/replay`); pemutaran ulang tidak
  mengubah percakapan.
- **Berjalan sebagai `awcms_worker`.** Dispatcher (`bun run
domain-events:dispatch`) menjalankan konsumen di `WORKER_DATABASE_URL`.
  `sql/382` memberi role itu INSERT/UPDATE tingkat kolom tepat pada kolom yang
  ditulis proyektor, INSERT append-only pada riwayat aktivitas, dan baca atas
  ketentuan kebijakan SLA. Ia tidak dapat membaca atau menulis penanggung jawab. Cap
  waktu respons hanya dapat digesernya ke nilai yang disebut event balasan
  tersimpan dari sumber milik modul lain (`sql/1360`), tidak pernah pada
  percakapan `telegram` atau `website`. Trigger di `sql/384` juga mempersempit NILAINYA,
  sehingga kredensial worker yang bocor hanya dapat menulis apa yang ditulis
  proyektor: business scope wajib sama dengan scope akun kanal; status hanya
  berpindah ke `open` (membuka kembali pekerjaan aktif yang sudah selesai) atau
  ke `closed` bersama penarikan; penantian hanya dikosongkan bila tidak ada yang
  terutang; pelanggaran hanya dapat dihapus, tidak pernah dicap; dan riwayat
  satu-satunya yang boleh ditambahkannya adalah baris pembukaan kembali. Untuk
  setiap role, state pelanggan wajib menunjuk event nyata dan berlaku yang
  menetapkannya, dan percakapan yang ditarik tertutup dan tidak berutang apa
  pun (sebuah CHECK).
- **Idempoten berdasarkan nilai.** Inbound pertama/terakhir adalah
  LEAST/GREATEST; inbound dihitung belum dijawab hanya bila diterima setelah
  `answered_through`; perubahan state pelanggan hanya diterapkan dengan
  `event_sequence` yang lebih baru; `withdrawn` terminal (`sql/384`). Pengiriman
  ganda, replay, dan rebuild berujung pada baris yang sama. Event state
  pelanggan yang tiba sebelum percakapan ada diterapkan saat percakapan dibuat
  (dibaca ulang dari log, terbaru lebih dulu).
- **Sapuan state pelanggan.** Dispatcher bot pelanggan menerbitkan
  `consent.changed` di bawah role-nya sendiri, yang oleh `sql/374` dilarang
  menulis baris delivery, sehingga tidak ada konsumen yang boleh berlangganan
  (`tests/domain-event-delivery-forbidden-subscriptions.test.ts` menguncinya
  untuk setiap modul). Job SLA menerapkan perubahan consent dan penarikan
  situs web 48 jam terakhir yang belum diterapkan proyeksi. Ia hanya membaca
  event yang dapat mengubah state (consent support, penarikan, dari agregat
  percakapan itu sendiri), sehingga banjir consent marketing tidak dapat
  memenuhi batch-nya dan menyembunyikan opt-out. Untuk penarikan ini
  adalah jaring pengaman di belakang konsumen: penarikan yang delivery-nya
  dead-letter tetap diterapkan.
- **Rebuild.** `POST /projection/rebuild` memutar ulang keempat jenis event di
  dalam jendela (maksimal 365 hari) per batch 2000. State kerja staf tidak
  pernah direset. Hanya pemanggil yang bertindak tenant-wide yang boleh
  menjalankannya.
- **State kerja staf.** Status (`open`, `pending`, `resolved`, `closed`; inbound
  BARU yang belum dijawab membuka kembali percakapan yang sudah selesai),
  penugasan dengan riwayat append-only, tag (≤ 20, katalog per tenant), respons,
  SLA. Menghapus tag katalog melepasnya di mana-mana, mencatat `tag_removed`,
  dan menaikkan versi setiap percakapan yang terdampak.
- **SLA.** Per tenant atau per business scope: zona IANA, jendela per hari,
  hari libur, anggaran first/next response dalam menit kerja. Jam mulai pada
  waktu terima server atas inbound pertama yang belum dijawab. Inbox tidak
  mengirim apa pun, jadi respons dicatat staf (`POST …/responses`) setelah
  membalas lewat rute kanal itu sendiri.
- **Job SLA** (`omnichannel-inbox:sla`, tiap 5 menit, `awcms_app`, satu
  transaksi per tenant, tenant yang gagal tidak menghentikan yang lain): sapuan
  state pelanggan; lalu pemeriksaan ulang paling banyak 500 pasangan
  (penanggung jawab, scope), yang paling lama tidak diperiksa lebih dulu,
  sehingga setiap pasangan tercapai dalam beberapa putaran; penanggung jawab
  yang kehilangan kelayakan dilepas (`assignee_revoked` dengan alasan); lalu
  pelanggaran ditandai sekali dan **hanya penanggung jawab** diberi tahu lewat
  port `workflow_notification` yang ada (template
  `omnichannel_inbox.sla_breached`, variabel hanya `breachedCount`; template
  yang tidak ada adalah no-op senyap).
- **Ringkasan harian pelanggaran yang belum ditugaskan** (K19.12, job yang
  sama, transaksi tersendiri per tenant): percakapan yang tak dipegang siapa
  pun melanggar tanpa suara, sehingga sekali per tenant per hari UTC (putaran
  pertama pada atau setelah 01.00 UTC) pemegang `conversations.assign` tenant-
  wide diberi tahu, lewat port yang sama (template
  `omnichannel_inbox.sla_unassigned_daily`, variabel hanya
  `unassignedBreachedCount`), berapa percakapan open/pending yang melanggar dan
  belum ditugaskan **dalam scope yang mereka jangkau** (pemegang tak terkurung:
  semuanya, termasuk yang tenant-wide; pemegang terkurung, yang kurungannya
  sudah berlaku: hanya scope dan leluhurnya, diputuskan oleh aturan
  `assigneeEligibility` yang sama dengan penugasan). Hitungan nol tidak
  dikirimi apa pun. Satu baris per (tenant, hari) di
  `awcms_inbox_sla_summaries` (`sql/474`, hanya hitungan) adalah kunci
  idempotensi, ditulis dalam transaksi yang sama dengan baris outbox di bawah
  advisory lock: putaran gagal diulang, putaran bersamaan tidak mengirim apa
  pun. Template yang tidak ada tidak mengantre apa pun (opt-in tenant); harinya
  tetap dicatat. Diaudit sebagai `sla_summary.produced` (hitungan dan bendera
  `truncated`). Dibatasi: 500 grup scope dan 200 penerima per hari. Baris lebih
  tua dari 90 hari dipangkas job itu sendiri. Layar operator sudah dibangun
  (lihat Layar di bawah); catatan internal K19.13 dibangun sebagai kode tertutup
  (lihat "Catatan internal" di bawah).

## Akses

Permission default-deny (di-seed `sql/383`): `conversations.read`,
`conversations.update`, `conversations.assign` (berisiko tinggi,
`Idempotency-Key`), `tags.configure`, `sla_policies.read`,
`sla_policies.configure`, `projection.configure` (berisiko tinggi).

- **Tenant-wide** berarti: tidak terkurung scope **dan** memegang permission
  rute lewat grant tenant-wide (ADR-0080 membiarkan kunci grant ber-scope tetap
  tingkat tenant di chokepoint, jadi kunci saja tidak cukup). Pemanggil seperti
  itu melihat semua percakapan dan boleh mengonfigurasi tag, kebijakan SLA
  default tenant, dan rebuild.
- **Selain itu** hanya melihat business scope yang ia cakup, lewat aturan
  `channel_accounts`, dan **tidak pernah percakapan tenant-wide** (setiap
  submission situs web tenant-wide). Pemanggil terkurung scope adalah yang
  punya penugasan non-tenant aktif yang belum berakhir, **termasuk yang belum
  mulai** (#1270). Pemanggil tanpa keduanya tidak melihat apa pun. Daftar
  kebijakan SLA menampilkan default tenant ditambah kebijakan scope-nya.
- **Penanggung jawab.** Pengguna aktif yang memegang `conversations.update`
  lewat grant tenant-wide dan, bila terkurung, punya penugasan aktif yang sudah
  mulai pada scope percakapan atau leluhurnya. Penolakan adalah satu `422
ASSIGNEE_NOT_ELIGIBLE` tanpa alasan, sehingga rute ini bukan orakel atas akun
  rekan kerja.
- Setiap penulisan dijaga `expectedVersion`; penulis bersamaan mendapat satu
  sukses dan satu `409`.

## Retensi

Percakapan di-purge `data_lifecycle` berdasarkan `last_inbound_at` setelah
`defaultRetentionDays` deskriptor (365). Purge **tidak punya override per
tenant** hari ini, dan jendela rebuild dibatasi pada angka yang sama
(`MAX_REBUILD_WINDOW_DAYS`, diikat ke deskriptor oleh
`tests/omnichannel-inbox-domain.test.ts`), sehingga rebuild tidak dapat
menghidupkan kembali percakapan yang sudah di-purge.

## Catatan internal (Issue #1668, K19.13)

Catatan internal adalah **penanda berkode tertutup**: kodenya, siapa yang
menambahkan, dan kapan. Tidak ada kolom teks, label, JSON, atau lampiran di
tabel maupun API, sehingga tidak perlu keputusan retensi teks bebas (keputusan
pemilik 2026-12-06: daftar kode adalah **daftar tetap platform di kode**, tidak
pernah dibuat tenant).

- **Kode** (`NOTE_CODES`): `needs_follow_up`, `waiting_on_customer`,
  `waiting_on_internal_team`, `escalated_to_supervisor`, `callback_requested`,
  `identity_check_needed`, `duplicate_conversation`, `suspected_spam`,
  `handed_to_other_team`, `resolved_outside_inbox`. Tiap kode punya label
  Inggris dan Indonesia (`noteCodeLabel`).
- **Ditegakkan di database.** `sql/600` menyimpan daftar itu dalam CHECK
  (`awcms_inbox_notes_code_check`) dan bentuk `^[a-z][a-z0-9_]{2,63}$` dalam
  CHECK kedua yang independen, sehingga bug atau penulis lain tidak bisa
  menyimpan hal lain. Tes membaca balik CHECK itu dan menyamakannya dengan
  `NOTE_CODES`. Menambah kode adalah **satu PR**: satu entri di `NOTE_CODES`,
  satu label, dan satu migrasi kecil yang mengganti CHECK daftar dengan
  `NOT VALID` lalu `VALIDATE` (resepnya di header `sql/600`). Alternatifnya,
  CHECK bentuk saja dengan daftar hanya di kode, membuat kode baru gratis tetapi
  membiarkan database menerima kode tak dikenal; tabel rujukan menambah tabel
  global dan entri kesiapannya untuk sepuluh baris.
- **Endpoint.** `GET /conversations/{id}/notes` (`notes.read`, terbaru dulu,
  paling banyak 100) dan `POST /conversations/{id}/notes` (`notes.create`,
  orang yang masuk, isi persis `{ code }`). Keduanya menerapkan visibilitas
  percakapan (business scope): tak dikenal, milik tenant lain, dan tak terlihat
  adalah satu `404`, dan pengurungan yang belum mulai tetap mengurung. `sql/601`
  menyemai dua izin itu; terpisah dari `conversations.*`.
- **Hanya-tambah, berbatas.** Role runtime tidak punya UPDATE atau DELETE pada
  tabel; catatan ikut percakapannya (`ON DELETE CASCADE`, purge retensi) dan
  punya deskriptor `data_lifecycle` terdelegasi serta cap `subjectData` (kolom
  penulis). Paling banyak 100 catatan per percakapan, dihitung di bawah kunci
  baris percakapan (`409 NOTE_LIMIT_REACHED`). Percakapan pelanggan yang menarik
  diri tidak menerima catatan (`409 CUSTOMER_UNREACHABLE`, gagal-tertutup).
- **Tanpa efek di tempat lain.** Menambah catatan tidak menggeser `version`
  percakapan, tidak menulis baris riwayat, tidak mengirim apa pun, dan tidak
  menerbitkan event domain. Event audit `omnichannel_inbox.conversation.note_added`
  hanya menyebut percakapan dan id catatan (kodenya tetap di tabel).
- **Tanpa `Idempotency-Key`.** Seperti perubahan tag, ini penanda berkode
  tertutup yang berbatas dan hanya-tambah, bukan aksi berisiko tinggi; ulangan
  paling banyak menambah satu penanda, tidak pernah melewati batas. Dicatat di
  sini agar menjadi keputusan, bukan kelalaian.
- **Layar.** `/admin/omnichannel-inbox/{id}` mendapat bagian "Catatan internal":
  `<select>` kode platform (tanpa input teks), daftar dengan "Anda" atau
  "staf lain" dan waktunya. Daftar butuh `notes.read`, formulir `notes.create`.

## Keputusan terbuka (dicatat, gagal-tertutup sementara)

- Q2: apakah visibilitas juga butuh penugasan akun kanal? Hari ini tidak.
- Q3: pelanggaran yang belum ditugaskan tidak memberi tahu siapa pun.
- Q4: diputuskan 2026-12-06: catatan internal ada sebagai kode tertutup dari
  daftar tetap platform, tidak pernah teks bebas (lihat "Catatan internal").
- Kebijakan ABAC deny milik penanggung jawab tidak dapat dievaluasi untuknya;
  chokepoint menerapkannya pada setiap permintaannya.
- Yang masih dapat dilakukan kredensial `awcms_worker` yang bocor di inbox:
  memulai penantian dan waktu jatuh tempo pada percakapan aktif, membuka kembali
  pekerjaan aktif yang sudah selesai, dan menaikkan `version`. Masing-masing
  persis yang dilakukan envelope inbound sungguhan, dan membedakan tulisan palsu
  dari yang asli butuh event-nya sendiri, yang tidak dapat dilihat grant maupun
  trigger baris tanpa menjalankan ulang proyektor di SQL. Diterima sebagai
  sisa risiko; kredensial worker adalah rahasia operator.
- Apa yang boleh ditulis role `awcms_worker` dibatasi (`sql/1520`, `sql/1540`):
  - Event balasan, persetujuan, atau penghapusan dari sumber milik modul lain
    hanya untuk baris (kunci sumber, modul penerbit, tipe event) di
    `awcms_inbox_worker_reply_sources`. Tabel itu hanya ditulis migration dan
    masih kosong. Pendaftaran mencakup event yang tersimpan, bukan siapa yang
    menyimpannya: daftarkan hanya yang memang dicatat job worker sumber itu.
  - Tidak ada event persetujuan Telegram. Event penarikan website hanya untuk
    kiriman yang tersimpan sebagai ditarik.
  - Event baru mendapat `id`, `event_sequence`, dan `recorded_at` dari
    database.
  - Role itu hanya menghapus percakapan yang pesan masuk terakhirnya lebih tua
    dari 30 hari, dan tidak dapat memundurkan waktu itu. Masa retensi
    terkonfigurasi yang lebih panjang dan legal hold ditegakkan job purge, bukan
    database.
  - Batas ini memerlukan login worker terpisah. Deployment yang berjalan dengan
    login pemilik tabel tidak dibatasi.

## Layar (Issue #1164, UP-14)

Halaman Astro server-rendered di `/admin/omnichannel-inbox`, dua entri sidebar
(antrean, `omnichannel_inbox.conversations.read`; halaman pengaturan,
`omnichannel_inbox.sla_policies.read`), seluruhnya membaca lewat fungsi milik
rute sendiri (`visibilityFor`, `listConversations`, `getConversation`,
`listSlaPolicies`), sehingga pembatasan lingkup bisnis dan isolasi tenant adalah
milik API, bukan salinan. Tidak menampilkan isi pesan, nama, alamat, atau id
Telegram: staf disebut "Anda" atau "staf lain".

- `/admin/omnichannel-inbox` — antrean (halaman data ADR-0149): filter status,
  penerima tugas (saya / belum ditugaskan), terlambat, sumber, dan label
  didorong ke SQL; pencarian dan urutan atas baris yang dimuat (maksimal 200,
  dengan pemberitahuan bila lebih banyak dan tanpa total yang tak bisa
  dipertanggungjawabkan).
  Panel **jumlah pekerjaan** (terbuka, tertunda, menunggu balasan, belum
  ditugaskan, terlambat) tampil bagi pemegang `status.read`: dirender di server,
  lalu mengikuti SSE `progress/stream` (ADR-0154) dan mundur ke tombol muat ulang
  serta polling terbatas, sehingga tetap bekerja saat hint lintas-instance
  mati (stream berdetak sendiri). Hanya jumlah, dibatasi lingkup seperti
  daftar; "ditugaskan ke saya" bukan hitungan stream (bersifat per-pelaku),
  pakai filter penerima tugas.
- `/admin/omnichannel-inbox/{id}` — status, label, tenggat, dan riwayat
  append-only; ubah status, atur label, catat respons (`conversations.update`),
  tugaskan ke saya / batalkan penugasan (`conversations.assign`,
  `Idempotency-Key`). Setiap tulis membawa `expectedVersion`. **"Tugaskan ke
  orang lain"** memuat calon penerima tugas sesuai permintaan dari
  `GET .../conversations/{id}/eligible-assignees` (Isu #1486, lihat bagian
  pemilih di bawah): satu halaman sekali muat, hanya orang yang lolos aturan
  penugasan, tidak pernah kotak id pengguna bebas. Pilihan dikirim lewat
  endpoint penugasan yang sama dengan "tugaskan ke saya", yang memeriksa ulang
  kelayakan saat menulis. Kontrol dinonaktifkan untuk pelanggan yang menolak
  atau menarik diri.
- `/admin/omnichannel-inbox/settings` — kebijakan SLA (daftar; buat bawaan
  tenant, pensiunkan), katalog label (buat, hapus), dan bangun ulang proyeksi.
  Kebijakan baru memilih cakupannya: bawaan seluruh tenant (tidak ditawarkan
  kepada pemanggil yang dibatasi lingkup) atau lingkup bisnis yang dibawa salah
  satu akun kanal tenant, dipersempit bagi pemanggil terbatas ke lingkup yang
  mereka jangkau. Endpoint tetap mengotorisasi ulang lingkup yang diterimanya.

## Keputusan terbuka

- Q2/Q3 ADR-0160 tetap terbuka dan gagal-tertutup; layar tidak menambah
  keputusan. Q4 sudah diputuskan (catatan kode tertutup, lihat "Catatan
  internal").
- Inbox commerce di hilir (utas milik embedder) **tidak** diproyeksikan ke inbox
  ini. Perlu-tidaknya adalah keputusan manusia; tidak ada yang membacanya di sini.
- Sengaja belum dibangun (dilacak di #1667 dan isu lanjutan yang disebutnya):
  tampilan utas split-pane, catatan internal teks bebas dan balasan cepat (inbox
  tidak menyimpan teks, ADR-0160 bagian 1; kotak balasan pun tidak ada, jawaban
  keluar lewat rute milik kanal kedatangan lalu dicatat di sini), dan toolbar
  aksi massal (tidak ada API massal).

## Bangun realtime (sql/418)

Stream `inbox.status.progress` (ADR-0154) dibangunkan lintas instance oleh trigger baris pada `awcms_inbox_conversations` yang memberi tahu `{id tenant, topik}` saat commit (PostgreSQL LISTEN/NOTIFY, tanpa layanan baru). Ia dikirim MATI (GUC database `awcms.realtime_wake` plus `REALTIME_WAKE_HINT_ENABLED`; commit ber-NOTIFY mengurangi throughput, terukur). Ia hanya mempersingkat tunggu sebelum tick berikutnya: stream tetap mengotorisasi ulang dan membaca dari cursor-nya, jadi petunjuk yang hilang hanya berbiaya latensi, bukan kebenaran. Lihat `docs/awcms/realtime-progress-streams.id.md`.

## Anggaran query-plan bacaan realtime (Isu #1595)

Bacaan `inbox.status.progress` berjalan sekali per tick per stream, sehingga biayanya dikalikan jumlah stream terbuka. `tests/integration/omnichannel-inbox-status-plan-budget.integration.test.ts` menjalankan fungsi ASLI yang diekspor (diikat seperti yang diikat stream, sebagai role runtime dalam konteks tenant) atas `INBOX_PLAN_ROWS` percakapan (bawaan 50.000, tiga tenant 60/20/20, sekitar 3% aktif) dan mengukur apa yang disentuh tiap bacaan lewat penghitung statistik lokal-transaksi (tuple indeks, tuple heap, blok buffer tabel dan semua indeksnya), tidak pernah dengan `enable_seqscan = off`. Anggaran tertulis, untuk tenant pemanggil dengan `A` baris aktif (open/pending):

| Bacaan                               | Tuple indeks | Tuple heap           | Blok        | Terukur (A = 910) |
| ------------------------------------ | ------------ | -------------------- | ----------- | ----------------- |
| hitungan (tanpa batas dan ber-scope) | <= 2A        | <= A/10 (index-only) | <= A/8 + 30 | 910 / 0 / 24      |
| head, snapshot terbaru               | <= 300       | <= 300               | <= 60       | 2-5 / 0 / 7-16    |
| perubahan sejak cursor (limit 50)    | <= 400       | <= 400               | <= 80       | 52-128 / 0 / 9-17 |
| cursor masih sah                     | <= 10        | <= 10                | <= 30       | 1 / 0 / 6-15      |

Biaya hitungan mengikuti pekerjaan aktif (`awcms_inbox_conversations_active_work_idx`), bukan jendela retensi; bacaan perubahan mengikuti halamannya (`awcms_inbox_conversations_progress_idx`). Dua kontrol men-drop tiap indeks dan menegaskan anggaran lalu terlampaui (tanpa indeks parsial, bacaan hitungan memindai seluruh tabel: 50.000 tuple heap), sehingga anggaran tidak hampa. Turunkan `INBOX_PLAN_ROWS` agar lokal lebih cepat; anggaran dinyatakan relatif terhadap `A`, tetapi kontrol dan batas 300/400 mengandaikan setidaknya beberapa ribu baris.

## Event turunan untuk penghentian tindak lanjut CRM (Issue #1485 O2, ADR-0187)

Consumer proyektor memancarkan SATU event tanpa isi pesan, `awcms.omnichannel_inbox.conversation.contact_replied` (versi 1.0), saat ia menerapkan inbound terverifikasi untuk pertama kalinya, agar `crm_follow_up` dapat menghentikan cadence staf dari lead yang tertaut ke kontak itu. Inbox tidak membaca tabel `crm_*` dan tidak mengenal lead: event itu hanya menghabiskan satu baris outbox bila tak ada yang mengonsumsi (ADR-0013: modul System memancarkan, modul domain mengonsumsi). Payload: hanya id, `sourceKind`, `channelAccountId`, `contactRef` (referensi opak yang sudah dibawa event sumber), `sourceEventId` (event amplop inbound asalnya; consumer mengurutkan menurut `event_sequence` event ITU) dan `inboundAt`; tidak pernah isi pesan, nama, id Telegram, atau nilai kontak. Tidak pernah saat rebuild atau replay; tidak pernah untuk respons staf, gema outbound, atau notifikasi.

**Status: dipancarkan (irisan S2).** SATU-satunya titik panggilnya adalah consumer proyektor di `module.ts`, tepat setelah `projectEvent` (`application/contact-replied-emitter.ts`). Rebuild (`rebuildProjection`) memanggil `projectEvent` langsung dan sapuan SLA hanya menerapkan status pelanggan, sehingga keduanya tidak pernah sampai ke sana dan memutar ulang riwayat tidak memancarkan apa pun; ledger efek (`runtime_effect_once`) menjadikan delivery yang dikirim ulang atau di-replay operator sebagai no-op. Emitter membaca amplop dengan pembaca milik proyeksi sendiri, sehingga hanya inbound terverifikasi yang dihitung: pembaruan keanggotaan, perubahan consent, penarikan submission website, respons staf, gema outbound, dan notifikasi tidak pernah menghasilkannya. **Submission website juga tidak dipancarkan**: kontrak payload mewajibkan `channelAccountId` (tautan mengikat lead, AKUN, dan kontak, ADR-0148 bagian 6) dan sebuah submission tidak menyebut akun; ia satu pesan dan lead yang dibuatnya dibuat OLEH pesan itu. Aggregate event adalah percakapan, `causationId`-nya adalah event inbound, dan ia di-append di transaksi consumer sendiri sebagai `awcms_worker` (haknya ada sejak `sql/022`, diverifikasi tes sebagai role itu): append yang gagal membatalkan proyeksi dan delivery dicoba ulang, sehingga tidak ada percakapan tanpa event-nya. Dengan inbox dimatikan, atau modulnya mati untuk tenant, consumer kembali sebelum memproyeksikan dan tidak ada yang dipancarkan. Bila deployment tidak punya consumer event itu, biayanya satu baris outbox, dibatasi retensi log event.

## Sumber milik modul lain (Issue #2322, ADR-0206 `Usulan`)

Modul aplikasi dapat menampilkan antrean kerjanya sendiri di inbox. `application/source-event-projector.ts` memproyeksikan event-nya menjadi baris percakapan tanpa isi; aturannya ada di ADR-0206, "Irisan 2".

Modul aplikasi mendeklarasikan sumber di `module.ts` miliknya (`inboxConversationSources`: `sourceKey`, `label`, `description`, opsional `channelProviders`), mencantumkan `domain_event_runtime` di `dependencies` dan event yang dikirimnya di `events.publishes`, lalu menambahkannya dengan `buildInboxSourceEvent` (`_shared/inbox-source-contract.ts`) dalam transaksi perubahannya sendiri, diserialkan per kontak untuk keempat tipe; pembacaannya hanya lewat `readInboxSourceEvent`:

| Event (versi 1.0)                         | Payload selain `contractVersion`, `privacyClass`, `sourceKey`              |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| `awcms.inbox_source.interaction.received` | `conversationRef`, `contactRef`, `receivedAt`, opsional `channelAccountId` |
| `awcms.inbox_source.reply.recorded`       | `conversationRef`, `repliedAt`                                             |
| `awcms.inbox_source.consent.changed`      | `contactRef`, `action` (`opt_in`, `opt_out`), `occurredAt`                 |
| `awcms.inbox_source.contact.erased`       | `contactRef`, `erasedAt`                                                   |

Payload-nya tertutup: outbox menolak field lain. Waktu ditulis persis seperti keluaran `Date.toISOString()`. Referensinya UUID versi 4 atau 7 yang dibuat acak oleh modul sumber, tidak pernah dibentuk dari nomor, nama, atau id penyedia. `sql/1232` menerima sumber seperti itu di `source_kind` dan menyimpan kontaknya di `contact_ref`; `sql/1360` memberi proyektor `contact_ref` dan cap respons, yang dipindahkan trigger penjaganya hanya dengan event balasan nyata. `sql/1371` menyimpan modul yang mendeklarasikan sumbernya di `source_module`: sapuan status pelanggan di job SLA hanya menerapkan event dari modul itu.

- **Balasan dari job worker.** Sumber yang mencatat balasan sebagai `awcms_worker` mendaftarkan `sourceKey` dan kunci modulnya di `awcms_inbox_worker_reply_sources` lewat migration miliknya (`sql/1520`); tanpa baris itu insert ditolak. Sumber yang mencatatnya di jalur permintaan tidak memerlukan baris.
- **Akun kanal.** Interaksi boleh menyebutnya hanya dari penyedia yang tercantum di `channelProviders` sumber; selain itu ia tidak diproyeksikan. Tanpa akun, percakapan bersifat seluruh tenant.
- **Balasan.** Ia memindahkan cap respons dan mengakhiri masa tunggu yang dimulai pada atau sebelum balasan itu. Ia tidak menulis entri riwayat.
- **Consent dan penghapusan** menjangkau semua percakapan kontak itu dan diterapkan walaupun modul sumber mati; interaksi dan balasan tidak.
- **`contact_replied`** diterbitkan untuk percakapan netral yang punya akun, menyebut `contact_ref`.

## Tindak lanjut

- Event outbound "balasan diantrekan" dari modul kanal untuk menggantikan
  pencatatan respons manual, dan inbound WhatsApp setelah tersedia. (Pemilih
  lingkup bisnis untuk kebijakan SLA hadir bersama #1580, pemilih orang
  bersama #1486, dan topik realtime `inbox.status.progress` bersama #1171.)
- Bila `data_lifecycle` kelak punya override retensi per tenant, jendela
  rebuild wajib mengikutinya.

## Pemilih calon penerima tugas (Isu #1486)

`GET /api/v1/omnichannel-inbox/conversations/{id}/eligible-assignees`
mendaftar staf yang dapat ditugaskan percakapan itu, untuk pemilih "tugaskan ke
orang lain" di `/admin/omnichannel-inbox/[id]`.

- Butuh `conversations.assign`, orang yang masuk, dan **dapat melihat
  percakapan**; tak dikenal, milik tenant lain, dan tak terlihat adalah satu
  `404`.
- Ini **bentuk himpunan dari `assigneeEligibility`**: orang aktif
  (`principal_kind = 'user'`) yang memegang `conversations.update` pada grant
  seluruh-tenant dan, bila terkurung lingkup (termasuk kurungan yang belum
  mulai), mencakup lingkup percakapan atau leluhurnya. Rekan yang tidak
  memenuhi syarat tidak muncul, sama seperti yang tidak ada: ini bukan direktori
  staf. Endpoint penugasan tetap memeriksa ulang saat menulis.
- Item hanya `{ tenantUserId, displayName }`, keyset menurut nama tampilan
  (`limit` 1-50, bawaan 25, `cursor` buram). Percakapan pelanggan yang menarik
  diri menghasilkan daftar kosong.
- Kuerinya ada di `identity-access`
  (`application/eligible-staff-directory.ts`, `listEligibleStaff`) dan
  berparameter kunci izin dan lingkup, sehingga pemilih modul lain (editor
  aturan `crm_follow_up`, #1484/#1486) memakainya di balik rute, guard, dan
  aturan visibilitas **miliknya sendiri**, bukan milik rute ini.

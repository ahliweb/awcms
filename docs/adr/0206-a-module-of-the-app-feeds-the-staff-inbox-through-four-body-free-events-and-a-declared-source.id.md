🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0206-a-module-of-the-app-feeds-the-staff-inbox-through-four-body-free-events-and-a-declared-source.md)

<!-- i18n-source-hash: sha256:0c1cb9d116d2b8e5145b5644a1b5bdae1d6775197ca9838f854e9b9355879e2d -->

# ADR-0206 — Modul aplikasi mengisi inbox staf lewat empat event tanpa isi dan sebuah sumber yang dideklarasikan

- **Status:** Diterima
- **Tanggal:** 2026-12-29
- **Pengambil keputusan:** pemilik repositori, 1 Januari 2027 (dialog pilihan di sesi kerja; dicatat pada Issue #2322). Diterima apa adanya.
- **Terkait:** Issue #2322; [ADR-0160](0160-omnichannel-inbox-is-a-rebuildable-body-free-staff-work-projection-over-verified-envelopes.id.md) dan [ADR-0187](0187-crm-follow-up-stops-automatically-when-a-linked-contact-replies-through-a-port-crm-follow-up-provides-fed-by-an-event-the-inbox-projection-emits.id.md), yang disempurnakan di sini; [ADR-0150](0150-inbound-omnichannel-events-enter-as-verified-redacted-envelopes-with-no-generic-interactions-store.id.md) N6; [ADR-0164](0164-descriptor-declared-email-categories-whatsapp-templates-and-a-data-driven-worker-category-allow-list.id.md).

## Konteks

`omnichannel_inbox` memproyeksikan dua kanal, `telegram` dan `website`. Batas
itu tertulis di CHECK basis data (`sql/382`), di `SOURCE_KINDS`, dan di daftar
event yang dibaca proyektor. ADR-0150 mengakui "modul milik deployment" sebagai
otoritas percakapan, tetapi modul seperti itu tidak bisa menampilkan antrean
kerjanya di inbox tanpa menyunting inbox. Dua hal ikut terjadi: inbox tidak
tahu bahwa staf sudah menjawab lewat modul lain, dan satu kontak tidak bisa
punya dua percakapan, karena referensi percakapan juga menjadi referensi
kontak.

## Keputusan

1. **Sumber dideklarasikan di kode.** Modul menambah
   `ModuleDescriptor.inboxConversationSources` (`sourceKey`, `label`,
   `description`; kontrak modul 4.34.0). Kunci berupa 3 sampai 40 karakter
   snake case huruf kecil, unik di seluruh registry tersusun, dan tidak pernah
   `telegram` atau `website`. `bun run extension-points:check` menolak
   deklarasi yang melanggarnya, atau modul yang tidak bergantung pada
   `domain_event_runtime` atau tidak mencantumkan event interaksi yang
   diterbitkannya.
2. **Empat event netral, dimiliki inbox sebagai kontrak.**
   `awcms.inbox_source.interaction.received`, `.reply.recorded`,
   `.consent.changed`, dan `.contact.erased`, versi 1.0
   (`_shared/inbox-source-contract.ts`, AsyncAPI). Modul sumber yang
   menerbitkannya; inbox tidak menambahkan satu pun, dan mencantumkannya di
   `events.publishes` hanya karena registry event mewajibkan sebuah modul
   menyebut setiap tipe.
3. **Payload tertutup, dan outbox menegakkannya.** Id, kata dari daftar
   tertutup, dan waktu; field di luar kontrak ditolak oleh penyusun event dan
   sekali lagi saat event ditambahkan. Penolakan menyebut field kontrak, tidak
   pernah nilai.
4. **Kontak dipisah dari percakapan.** Interaksi membawa `conversationRef` dan
   `contactRef`. Consent dan penghapusan menyebut kontak, sehingga menjangkau
   semua percakapan kontak itu. Kedua referensi adalah UUID yang dibuat acak
   oleh modul sumber (versi 4 atau 7, diperiksa); hash atau UUID berbasis nama dari nomor, nama pengguna,
   atau id penyedia adalah pengenal itu dalam bentuk lain dan tidak boleh.
5. **Basis data memeriksa bentuk, kode memeriksa pendaftaran.** `sql/1232`
   membolehkan `source_kind` memuat kunci apa pun yang bentuknya benar dan
   menambah `contact_ref` (wajib untuk sumber netral, NULL untuk dua kanal
   bawaan, dan tidak bisa diubah). Percakapan bawaan mempertahankan baris dan
   perilakunya.
6. **Pembaca mempercayai event hanya dari pemilik sumbernya.**
   `producerModule` pada amplop harus modul yang mendeklarasikan `sourceKey`
   (`readInboxSourceEvent`, satu-satunya pembaca yang diekspor, yang juga
   memeriksa bentuk). Sumber yang tidak dikenal atau milik modul lain tidak
   memproyeksikan apa pun.
7. **Satu urutan per kontak.** Penerbit menserialkan per kontak untuk keempat
   event sebelum menambahkannya, walaupun keempatnya memakai dua agregat.
   `event_sequence` diberikan saat INSERT dan terlihat saat COMMIT.
8. **Dua irisan.** Irisan 1 adalah yang di atas: kontrak dan skema. Irisan 2
   adalah proyeksi dan rebuild, di bawah.

## Irisan 2 — proyeksi

Diimplementasikan seperti berikut. Di tempat irisan 1 membiarkan sebuah butir
terbuka, aturan yang lebih sempit diambil; masing-masing termasuk yang diterima
atau diubah pemilik bersama ADR ini.

- **Aturan yang sama dengan kanal bawaan.** Idempoten berdasarkan nilai,
  sehingga pengiriman ulang, sapuan job SLA, dan rebuild bermuara pada baris
  yang sama, dan rebuild tidak menambahkan event. Inbox membaca ulang setiap
  event netral dari log dan mempercayainya hanya lewat `readInboxSourceEvent`, kecuali di sapuan SLA
  (butir berikut).
- **Sapuan SLA tidak membaca registry.** Job itu berjalan sebagai `awcms_app`,
  dan impor registry akan memberinya login worker juga. Karena itu
  proyektor menyimpan modul yang mendeklarasikan sumbernya di percakapan
  (`source_module`, `sql/1371`), dan sapuan menerapkan perubahan consent atau
  erasure hanya dari modul itu, setelah cek bentuk yang sama.
- **Balasan** memindahkan cap respons, mengakhiri masa tunggu yang dimulai pada
  atau sebelum balasan itu, dan memulai masa tunggu berikutnya dari pesan
  pertama yang diterima sesudahnya. Balasan bertanggal sebelum pesan pertama
  percakapan, atau lebih dari 5 menit melewati waktu pencatatannya sendiri,
  diabaikan. Ia tidak menulis entri riwayat.
- **Makna.** `opt_out` membuat percakapan kontak itu `opted_out`, `opt_in`
  mengembalikannya ke `active`, penghapusan menjadikannya `withdrawn` (final,
  juga bila perubahan consent yang lebih baru sudah diterapkan lebih dulu).
- **Riwayat saat menyisipkan.** Percakapan baru membaca perubahan consent dan
  penghapusan kontaknya (penghapusan lebih dulu) serta balasannya sendiri dari
  log.
- **Grant dan penjaga (`sql/1360`).** `awcms_worker` memperoleh `contact_ref`
  dan cap respons. Trigger penjaga memindahkan cap itu hanya ke nilai yang
  disebut event balasan nyata dari percakapan tersebut, dan trigger asal-usul
  status menerima event consent dan penghapusan milik kontaknya.
- **Akun kanal.** Sumber mendeklarasikan `channelProviders` (kontrak modul
  4.40.0). Interaksi yang menyebut akun dari penyedia lain, atau akun yang
  bukan milik tenant, tidak diproyeksikan. Tanpa deklarasi, sumber tidak
  menyebut akun apa pun.
- **Satu kontak per percakapan.** Interaksi yang menyebut kontak lain dari
  kontak percakapannya tidak diproyeksikan. Percakapan mempertahankan akun
  pertamanya.
- **Modul sumber yang dimatikan.** Interaksi dan balasannya tidak
  diproyeksikan selama ia mati untuk tenant; rebuild sesudahnya mengambilnya.
  Consent dan penghapusan selalu diterapkan. Baris yang sudah ada tetap.
- **Event turunan `contact_replied`** (ADR-0187) menyebut `contact_ref` dan
  kunci sumber, hanya untuk percakapan yang punya akun kanal. `crm_follow_up`
  mengikatnya ke interaksi netral lewat `readInboxSourceEvent`.
- **Layar dan API.** Filter dan label sumber memuat sumber yang dideklarasikan.
- **Mematikan sumber.** Menghapus deklarasi menghentikan proyeksi baru; baris
  yang sudah ada tetap terbaca sampai retensi menghapusnya.

## Alternatif

- **Satu tipe event per modul.** Inbox harus mempelajari setiap tipe, dan itu
  penyuntingan yang ingin dihilangkan.
- **Port yang dipanggil modul sumber di dalam transaksinya.** Ia mengikat
  penulisan sumber ke tabel dan grant inbox, dan proyeksi yang gagal akan
  membatalkan penulisan sumber. Rebuild memerlukan jalur kedua.
- **Tabel sumber terdaftar, atau domain dengan satu CHECK per modul.** Basis
  data lalu juga menolak kunci yang tidak terdaftar. Keduanya memerlukan
  migrasi untuk setiap sumber dan, untuk tabel, penulisan ke tabel inbox oleh
  modul lain. Penulis baris percakapan adalah proyektor, yang sudah memegang
  registry.
- **Melonggarkan CHECK menjadi daftar tetap.** Setiap sumber baru menyunting
  inbox.

## Konsekuensi

- Modul turunan menampilkan antrean kerjanya di inbox tanpa menyuntingnya.
  Event yang lebih tua dari jendela rebuild, atau sudah dihapus retensi event,
  tidak diputar ulang: penghapusan kontak yang sudah hilang dari log tidak lagi
  menutup percakapan yang dibuat sesudahnya, jadi penerbit tidak menerbitkan
  apa pun tentang kontak yang sudah dihapus.
- Kode apa pun dalam proses dapat menambahkan event dengan `producerModule` apa
  pun; pemeriksaan pemilik pada butir 6 menjaga dari kekeliruan, bukan dari
  kode bermusuhan dalam build yang sama.
- Percakapan tanpa akun kanal bersifat seluruh tenant, sehingga pemanggil yang
  dibatasi pada satu brand tidak melihatnya, sama seperti kiriman situs.
- **Rollback.** Menghapus deklarasi menghentikan sumbernya. Kolom dan grant
  `sql/1232` dan `sql/1360` dapat ditarik oleh migrasi maju setelah tidak ada
  baris netral.

## Amandemen — role worker dan event balasan (Issue #2561)

`awcms_worker` menambahkan `awcms.inbox_source.reply.recorded` hanya untuk
pasangan (kunci sumber, modul) yang terdaftar di
`awcms_inbox_worker_reply_sources` (`sql/1520`). Tabel itu hanya ditulis
migration dan masih kosong. Ini menambah satu langkah pada butir 1 bagi sumber
yang mencatat balasan dari job worker, dan hanya bagi sumber semacam itu.

Guard ini hanya mencakup event balasan. Sumber netral tidak boleh
dideklarasikan sebelum tipe event lain yang dapat ditambahkan role worker juga
dibatasi. Tanpa login worker terpisah, guard ini tidak berlaku.

## Amandemen — batas lain atas tulisan role worker

`sql/1540` menerapkan aturan pendaftaran yang sama pada event persetujuan dan
penghapusan netral: satu baris per (kunci sumber, tipe event) di
`awcms_inbox_worker_reply_sources`, dengan modul penerbit. Baris `sql/1520` tetap
berarti event balasan. Dengan ini syarat pada amandemen di atas, bahwa tipe
event lain dibatasi sebelum sumber netral dideklarasikan, terpenuhi untuk tipe
yang menentukan status pelanggan dan waktu respons. Role worker juga tidak
menambahkan event persetujuan Telegram, menambahkan event penarikan website
hanya untuk kiriman yang tersimpan sebagai ditarik, tidak mengatur `id`,
`event_sequence`, atau `recorded_at` event baru, dan hanya menghapus percakapan
yang sudah diam 30 hari.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0206-a-module-of-the-app-feeds-the-staff-inbox-through-four-body-free-events-and-a-declared-source.md)

<!-- i18n-source-hash: sha256:7b4d611f27b9aa7e2166fa765d4ab42db4f4d35ad02f91c19419896b68637c62 -->

# ADR-0206 — Modul aplikasi mengisi inbox staf lewat empat event tanpa isi dan sebuah sumber yang dideklarasikan

- **Status:** Usulan
- **Tanggal:** 2026-12-29
- **Pengambil keputusan:** belum diterima. Issue #2322 menetapkan tujuan dan cakupannya; mekanisme di bawah diusulkan untuk diterima pemilik.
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
8. **Dua irisan.** Irisan 1 adalah yang di atas: kontrak dan skema. Belum ada
   yang mengonsumsi event-nya, jadi menerbitkannya hanya mencatatnya dan tidak
   memproyeksikan apa pun. Irisan 2 adalah proyeksi dan rebuild.

## Yang harus diselesaikan irisan 2

- **Grant dan penjaga.** `awcms_worker` memperoleh `contact_ref`, dan, untuk
  balasan staf, cap respons yang hari ini tidak boleh ditulisnya (`sql/382`,
  `sql/384`: "dispatcher yang disusupi tidak bisa memalsukan respons"). Itu
  hanya boleh bila baris menyebut event balasan nyata dari percakapan
  tersebut, seperti status pelanggan menyebut event-nya. Trigger asal-usul
  status memerlukan aturan yang sama untuk consent dan penghapusan netral.
- **Riwayat kontak saat menyisipkan.** Ketika irisan 2 membuat percakapan, ia
  membaca perubahan consent dan penghapusan kontak itu dari log, bukan hanya
  milik percakapannya, sehingga percakapan baru dari kontak yang sudah dihapus
  atau opt out tidak mulai sebagai `active`.
- **Akun kanal mana yang boleh disebut sumber.** Hari ini akun apa pun milik
  tenant diterima. Akun menentukan cakupan brand baris itu dan apakah
  `contact_replied` diterbitkan untuknya, jadi irisan 2 harus menetapkan
  penyedia atau pemilik mana yang boleh disebut sebuah sumber.
- **Modul sumber yang dimatikan.** Apakah event dari modul yang dimatikan untuk
  tenant diproyeksikan, dan apa yang terjadi pada baris yang sudah ada.
- **Makna.** `opt_out` membuat percakapan kontak itu `opted_out`, penghapusan
  membuatnya `withdrawn` (final), balasan mengakhiri masa tunggu dan menjadi
  respons yang diukur SLA. Event yang tiba sebelum percakapannya dibaca ulang
  dari log, seperti pada Telegram.
- **Event turunan `contact_replied`** (ADR-0187) menyebut `contactRef`, yang
  untuk sumber netral adalah `contact_ref`, bukan referensi percakapan, dan
  tetap hanya diterbitkan untuk percakapan yang punya akun kanal.
- **Layar.** Filter dan label sumber memuat sumber yang dideklarasikan.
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

- Modul turunan bisa menerbitkan hari ini dan akan diproyeksikan setelah irisan
  2 mendarat. Event yang lebih tua dari jendela rebuild tidak diputar ulang.
- Kode apa pun dalam proses dapat menambahkan event dengan `producerModule` apa
  pun; pemeriksaan pemilik pada butir 6 menjaga dari kekeliruan, bukan dari
  kode bermusuhan dalam build yang sama.
- Percakapan tanpa akun kanal bersifat seluruh tenant, sehingga pemanggil yang
  dibatasi pada satu brand tidak melihatnya, sama seperti kiriman situs.
- **Rollback.** Sebelum irisan 2 tidak ada yang menulis baris netral; migrasi
  maju dapat memulihkan dua CHECK `sql/382`.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:e4647308c798bb293377927ac2c96b3e8376882974e69c0f96ba278ba5e170e8 -->

# comments

Komentar ber-cakupan tenant yang **mengutamakan moderasi** atas sumber daya
**yang sudah terbit dan publik**. Diakui oleh
[ADR-0041](../../../docs/adr/0041-comments-module-admission.md), diport dari
awcms-micro Issue #271 sebagai satu baris Gelombang-1 pada
[`docs/awcms/absorb-awcms-micro-roadmap.md`](../../../docs/awcms/absorb-awcms-micro-roadmap.md).

## Satu hal yang harus dipahami lebih dulu

Ini adalah **permukaan TULIS publik tanpa autentikasi**. Fakta tunggal itu
menggerakkan hampir setiap keputusan desain di sini, dan itulah sebabnya catatan
keamanan di bawah bukan sekadar formalitas. Bila Anda mengubah apa pun di modul
ini, pertanyaan yang harus terus diajukan adalah: _apa yang menghentikan orang
asing anonim memakai ini untuk menyimpan markup, mengenumerasi konten yang belum
terbit, atau membanjiri antrean?_

## Arah panah

`comments` bergantung pada **Core saja** (`tenant_admin`, `identity_access`). Ia
tidak pernah mengimpor modul konten.

Modul konten MENDEKLARASIKAN sumber daya mana miliknya yang boleh dikomentari,
lewat `ModuleDescriptor.commentableResources` — data murni: nama tabel dan kolom
yang sudah ditinjau plus `publicationFilter` yang deklaratif. `comments`
menemukannya melalui `listModules()`, sehingga tipe konten baru yang bisa
dikomentari adalah satu deklarasi di `module.ts` milik modul itu sendiri dan nol
perubahan di sini.

Ini berupa daftar deskriptor alih-alih capability `provides` karena banyak modul
konten diperkirakan ingin punya komentar, dan penyedia kedua akan memicu
`capability_provider_conflict`.

`src/lib/comments/commentable-resources.ts` adalah composition root — satu-satunya
tempat yang boleh memanggil `listModules()`. Semua yang berada di bawah `domain/`
dan `application/` menerima deskriptor sebagai parameter, dan itu pula yang
memungkinkan mesinnya digerakkan dari registry fixture di dalam pengujian.

## Tulang punggung keamanan

1. **Batas publikasi.** Sebuah komentar hanya pernah diterima terhadap, atau
   ditampilkan pada, sumber daya yang memenuhi `publicationFilter` modul
   pemiliknya. Sumber daya yang masih draf, privat, ter-soft-delete, atau
   terjadwal-tapi-belum-tayang tidak menerima maupun memaparkan komentar.
   Permukaan komentar **tidak pernah** menjadi sumber otorisasi bagi sumber daya
   di bawahnya.
2. **Tanpa stored XSS, secara konstruksi.** Badan komentar disimpan sebagai
   **teks polos mentah**, tidak pernah HTML. Pada waktu render setiap karakter
   di-escape lebih dulu, dan baru setelah itu URL http(s) telanjang di-autolink,
   dengan URL yang di-escape baik di `href` maupun teks yang terlihat plus
   `rel="nofollow ugc noopener noreferrer"`. Tidak ada allow-list sanitizer yang
   bisa dibuat keliru dan tidak ada jalur yang membuat komentar tersimpan sampai
   ke peramban sebagai markup.
3. **Tanpa oracle.** Respons submit publik seragam: sumber daya yang tak
   teresolusi, modul yang dinonaktifkan, blokir anti-penyalahgunaan, dan komentar
   yang diterima-tapi-menunggu semuanya mengembalikan `{"status":"received"}`.
   Operasi yang terikat penulis mengembalikan **404, bukan 403**, sehingga tak
   bisa memastikan komentar penulis lain memang ada.
4. **Anti-penyalahgunaan di sisi server.** Honeypot, batas bawah waktu-submit
   bertanda-tangan HMAC, batas panjang dan tautan, istilah terblokir per-tenant,
   sidik jari duplikat, dan batas laju per-IP. Semuanya fail closed: dengan batas
   bawah waktu yang terkonfigurasi, pengukuran yang hilang dihitung sebagai
   terlalu cepat, jadi membuang tokennya bukan cara melewatinya.
5. **PII diminimalkan.** Hanya bentuk TERMASKER email penulis yang disimpan,
   tidak pernah alamatnya, dan sejak ADR-0179 irisan 3 (Issue #1663) hash-nya pun
   tidak: tak ada yang pernah membaca `author_email_hash`, sehingga baris baru
   membiarkannya `NULL` (kolom masih akan dihapus pada langkah kontrak berikutnya, Issue #1663; sweep
   retensi dan penghapusan subjek tetap meng-NULL-kan nilai lama). Fingerprint
   duplikat tidak lagi memuat alamat yang diketik: kuncinya akun, atau hash IP
   komentator anonim. IP dan user-agent adalah hash ber-salt-tenant. Alamat
   langganan dienkripsi AES-256-GCM di bawah kuncinya sendiri; bila tidak ada
   kunci terkonfigurasi, tidak ada langganan yang dicatat. Kunci de-duplikasi langganan balasan adalah
   HMAC-SHA256 di bawah ring `COMMENTS_EMAIL_HASH_KEYS` (`keyId:hex`, purpose
   `comments.subscriber_email`, terikat tenant; kunci pertama menulis, semua kunci
   dicocokkan); tanpa ring yang dapat dipakai TIDAK ADA langganan yang dicatat dan
   tidak pernah ada yang disimpan di bawah hash tanpa kunci. Langganan yang
   ditulis sebelum perubahan (`sha256:...`) tetap dicocokkan dan ditulis ulang di
   bawah kunci aktif saat alamat yang sama berlangganan lagi (upgrade saat
   disentuh). `sql/2100` menghapus semua baris yang tersimpan sebelum
   konfirmasi ada, dan `comments:retention` menghapus langganan yang belum
   terkonfirmasi setelah tujuh hari, sehingga tidak ada job hash-ulang massal.
6. **Isolasi tenant.** Ketujuh tabel membawa RLS `ENABLE` **dan** `FORCE`.
   `ENABLE` saja bersifat inert selama aplikasi terkoneksi sebagai pemilik tabel.
   Selain RLS, database sendiri menolak baris yang menyebut thread atau komentar
   tenant lain: setiap referensi antartabel comments (`thread_id`, `parent_id`,
   `comment_id`) punya kembaran komposit
   `(tenant_id, col) -> parent (tenant_id, id)` (Issue #1640 fase 2,
   `sql/780`-`sql/782`), ditambahkan `NOT VALID` lalu divalidasi. Key satu
   kolom dipertahankan satu rilis dan dihapus oleh tindak lanjut.

## Langganan balasan: konfirmasi dan berhenti (Issue #2592)

Pengunjung meminta lewat `subscribeToReplies`, dan hanya bila pengaturan
`notifyOnReply` tenant aktif. **Pengirim notifikasi balasan belum ada.** Yang
ada adalah persetujuannya:

- **Surel konfirmasi.** Lewat antrean surel modul `email` dengan templat
  milik tenant `comments.reply_confirmation` (variabel `confirmUrl`,
  `unsubscribeUrl`, `siteName`). Templat bawaan ikut dalam
  `bun run email:templates:seed-defaults`; selama tenant belum punya templat
  aktif, tidak ada yang dikirim dan tidak ada yang disimpan.
- **Tautan.** `/comment-subscription?action=..&tenant=..#token=..` di bawah
  origin `APP_URL` yang dideklarasikan, tidak pernah dari header permintaan.
  Token ada di fragmen, sehingga tidak ada log server atau proxy yang
  menyimpannya. Membuka tautan tidak mengubah apa pun; tombolnya mengirim POST
  ke `/api/v1/comments/subscriptions/{confirm,unsubscribe}`.
- **Token.** 32 byte acak, disimpan hanya sebagai SHA-256. Token konfirmasi
  berlaku sekali dan 24 jam. Meminta lagi setelah kedaluwarsa mengirim surel
  baru; tautan berhenti berlangganan pada setiap surel lama tetap berfungsi.
- **Batas** (`application/confirmation-mail-budget.ts`). Per sumber 5 percobaan
  dalam satu jam. Per tenant 100 surel dalam satu jam, per deployment 500 dalam
  satu jam, per kotak surat (`+tag` diabaikan) 3 dalam 24 jam untuk semua
  tenant. Tiga yang terakhir dibebankan hanya saat surel akan diantrekan, dan
  dikembalikan bila ternyata tidak ada yang diantrekan atau transaksinya
  dibatalkan. Semuanya menolak bila gagal: saat Redis dikonfigurasi dan tidak
  terjangkau, tidak ada surel yang dikirim. Jawaban publik sama baik surel
  terkirim maupun tidak, dan ditahan pada kelipatan 500 ms. Setiap penolakan
  dihitung di `comments_confirmation_mail_refusals_total` (label `limit` dan
  `cause`).
- **Batasan yang diterima.** Orang dengan banyak alamat sumber dapat
  menghabiskan plafon tenant atau deployment dan menahan konfirmasi yang sah
  sampai satu jam; penghitung di atas memperlihatkannya. Tanpa Redis setiap
  instance menghitung sendiri. Ketiga anggaran surel dihitung saat transaksi
  masih terbuka.
- **Surel di antrean.** Baris surel di modul `email` memuat alamat dan kedua
  tautan dalam teks terang sampai pembersihan siklus hidup
  `email.email_messages` (bawaan 90 hari) menghapusnya, juga setelah terkirim.
  Langganan mencatat baris surel konfirmasi terakhirnya. Mengakhiri langganan,
  atau meminta lagi setelah tautan kedaluwarsa, membatalkan surel itu menurut
  id bila masih menunggu; tidak diperlukan kunci, dan surel utas atau tenant
  lain tetap. Surel yang sedang dikirim atau sudah terkirim tidak dapat
  dibatalkan: peristiwa audit pengakhiran menyebut `not_waiting`.
- **Aturan bagi pengirim.** Kirim hanya ke baris dengan `confirmed = true` dan
  `ended_at IS NULL`. Berhenti berlangganan menghapus alamat, dan dicatat di
  `awcms_executed_erasures` sehingga `erasures:replay` mengulangnya setelah
  pemulihan (ADR-0210). Baris yang berakhir tinggal sampai pembersihan siklus
  hidup tabel (365 hari) dan menahan surel konfirmasi baru untuk utas atau
  komentar yang sama.
- **Belum diputuskan untuk pengirim.** Hanya hash token berhenti berlangganan
  yang disimpan, sehingga pengirim tidak bisa membangun ulang tautan dari surel
  konfirmasi. Cara sebuah notifikasi membawa tautan berhentinya sendiri harus
  diputuskan bersama pengirimnya.

## Tata letak

| Path                                         | Apa yang tinggal di sana                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain/comment-sanitization.ts`             | Perender escape-lalu-autolink. Tulang punggung keamanan.                                                                                                        |
| `domain/comment-policy.ts`                   | Terima/tolak plus status awal, dari mode kebijakan dan jenis penulis.                                                                                           |
| `domain/comment-status.ts`                   | Mesin status moderasi dan transisi sahnya.                                                                                                                      |
| `domain/comment-thread.ts`                   | Pembangun pohon berkedalaman terbatas, batas keras 4.                                                                                                           |
| `domain/comment-settings.ts`                 | Bentuk, nilai bawaan, validasi. Batasnya mencerminkan CHECK di sql/066.                                                                                         |
| `domain/anti-abuse.ts`                       | Honeypot, batas bawah waktu, istilah terblokir, sidik jari duplikat.                                                                                            |
| `domain/timing-token.ts`                     | Token waktu-render bertanda-tangan HMAC.                                                                                                                        |
| `domain/subscriber-crypto.ts`                | AES-256-GCM untuk penerima notifikasi.                                                                                                                          |
| `domain/subscription-link.ts`                | Aturan tautan, token, dan alamat surel konfirmasi.                                                                                                              |
| `application/reply-subscription*.ts`         | Permintaan, konfirmasi, pengakhiran, dan replay langganan balasan.                                                                                              |
| `application/confirmation-mail-budget.ts`    | Batas surel konfirmasi, menolak bila gagal.                                                                                                                     |
| `domain/commentable-resource-registry.ts`    | Menggabungkan + memvalidasi deskriptor yang dikontribusikan.                                                                                                    |
| `application/commentable-resource-engine.ts` | Kueri publikasi terparameter; resolusi URL.                                                                                                                     |
| `application/comment-service.ts`             | Submit, list, sunting, laporkan, permintaan-hapus.                                                                                                              |
| `application/comment-moderation.ts`          | Antrean dan transisi milik moderator.                                                                                                                           |
| `application/comment-retention.ts`           | Sapuan anonimisasi, pembersihan langganan yang belum dikonfirmasi, dan retensi laporan penyalahgunaan (anonimkan 90 hari, hapus 395 hari setelah diselesaikan). |

## Operasi

- `bun run comments:resources:check` — gerbang registry, bagian dari
  `bun run check`. Murni, tanpa basis data. Ia berjalan SEBELUM SQL apa pun
  dibangun, dan itulah intinya: mesinnya menginterpolasi pengidentifikasi yang
  dideklarasikan deskriptor.
- `bun run comments:retention` — sapuan terjadwal. Menganonimkan identitas
  penulis pada komentar yang menua **di tempat** (tidak pernah menghapus:
  riwayat moderasi yang hanya-tambah wajib tetap menunjuk ke sebuah baris),
  menambahkan event moderasi `anonymize`, dan menghapus langganan balasan yang
  belum dikonfirmasi. Melewati tenant mana pun yang berada di bawah legal hold
  aktif pada `comments.comments`.
  Komentar penulis terdaftar yang pemrosesan datanya dibatasi (permintaan `requested` atau
  `applied`, ADR-0203, Isu #2463) tetap memuat isian penulisnya; komentar anonim, langganan,
  dan laporan tidak menyebut akun dan tidak ditahan, begitu juga komentar yang sudah ditandai
  `[erased]` oleh penghapusan atas permintaan orangnya.

## Retensi laporan penyalahgunaan (ditegakkan, Isu #1933)

`awcms_comments_reports` mengikuti kelas **telemetri** (keputusan pemilik
2026-12-09 dan 2026-12-10, Isu #1690 dan #1933, epik #1397). Kedua tahap
dihitung dari hari yang berbeda:

- **90 hari setelah laporan dibuat**, dalam **status apa pun** (laporan `open`
  termasuk), hash alamat pelapor diganti `anonymized:<uuid>` dan teks bebas
  `detail` dikosongkan (`NULL`). Alasan, status, dan komentar yang dilaporkan
  tetap sebagai bukti moderasi;
- **395 hari (13 bulan) setelah laporan diselesaikan** (`status` `reviewed` atau
  `dismissed`) barisnya dihapus. Laporan yang masih `open` **tidak pernah
  dihapus**, berapa pun umurnya.

`bun run comments:retention` menjalankan kedua lintasan (hapus dulu, agar laporan
yang sudah waktunya hilang tidak ditulis ulang), per tenant, dalam batch
terbatas, melewati tenant yang berada di bawah legal hold aktif pada
`comments.reports` (atau seluruh tenant). Kedua jendela adalah angka pemilik,
bukan pengaturan (`domain/report-retention-windows.ts`).

- **Jam-jamnya.** Anonimisasi dihitung dari `created_at`, yang tidak bisa
  ditulis worker. Penghapusan dihitung dari `resolved_at` (`sql/985`): basis data
  mencapnya saat `status` menjadi `reviewed` atau `dismissed` dan mengabaikan
  nilai yang diberikan pernyataan, sehingga tidak ada penulis yang bisa
  memundurkannya; membuka ulang menghapusnya, dan sebuah CHECK menjaga cap itu
  ada jika dan hanya jika laporan sudah selesai. Laporan yang sudah diselesaikan
  sebelum migrasi memulai jam penghapusannya pada migrasi (waktu keputusan
  aslinya tidak pernah dicatat), jadi dihapus lebih lambat dari aturan, tidak
  pernah lebih awal.
- **Menjalankan pertama setelah deploy.** Run `comments:retention` pertama
  setelah migrasi menganonimkan setiap laporan yang dibuat lebih dari 90 hari
  lalu, apa pun statusnya. Sesudahnya alamat yang sama dapat melaporkan komentar
  dan alasan yang sama lagi: penahanan duplikat per alamat hanya berlaku dalam 90
  hari.
- **Lintasan laporan yang gagal** pada satu tenant dicatat, membuat run keluar
  dengan kode non-nol, dan tidak menghentikan lintasan komentar maupun tenant
  lain.
- **Penggantinya bukan `NULL` atau konstanta.** `reporter_ip_hash` adalah `NOT
NULL` dan bagian dari indeks unik dedup, sehingga tiap baris teranonimkan
  mendapat `anonymized:<uuid>` sendiri (satu arah, dan tak mungkin disangka
  hash `sha256:` asli). Baris teranonimkan tak lagi mewakili pelapor, jadi tidak
  pernah menahan laporan baru; laporan yang masih dalam jendela tetap menahan
  duplikat dari alamat yang sama.
- **Basis data mengikat role yang menjalankannya.** `awcms_worker` membaca lima
  kolom, hanya menulis `reporter_ip_hash` dan `detail` (dan hanya dalam satu
  pernyataan yang menganonimkan satu laporan utuh yang dibuat 90 hari lalu,
  dengan bentuk `anonymized:<uuid>` yang persis), dan hanya boleh menghapus
  laporan yang sudah selesai 395 hari (kebijakan RESTRICTIVE pada daftar positif
  `reviewed`, `dismissed`).
  `security:readiness` mem-pin kebijakan dan kedua trigger secara persis dan
  memprobenya pada baris yang dimundurkan umurnya. Legal hold sendiri diperiksa
  aplikasi, bukan basis data.
- **Deskriptor** `comments.reports` bersifat `delegated` ke job ini, dan tabel
  keluar dari ledger warisan (`TABLES_PREDATING_THE_RULE`) dalam perubahan yang
  sama.

`reporter_email_hash` selalu `NULL` (tak ada penulis yang mengirim nilai lagi:
parameternya dihapus oleh ADR-0179 irisan 3) dan kolomnya masih akan dihapus pada langkah kontrak berikutnya (Issue #1663).

## Konfigurasi

Ketiga secret bersifat opsional dan semuanya menurun dengan aman, itulah sebabnya
`security:readiness` melaporkannya sebagai peringatan alih-alih temuan kritis —
lihat `.env.example` untuk teks lengkapnya.

- `COMMENTS_SUBSCRIBER_ENCRYPTION_KEY` — 32 byte base64. Tidak diset berarti
  tidak ada langganan balasan yang dicatat; tidak pernah ada alamat teks polos
  yang ditulis.
- `COMMENTS_EMAIL_HASH_KEYS` — ring pasangan `keyId:base64`, masing-masing tepat
  32 byte acak (`openssl rand -base64 32`; `k1:<base64>`), terpisah dari kunci
  lain mana pun. Tidak diset berarti tidak ada langganan balasan yang dicatat
  (gagal tertutup); bagian modul lain tak terpengaruh. Sebuah key id baru
  dipensiunkan bila tak ada baris `subscriber_email_hash` (dan tak ada backup
  tersimpan) yang masih membawanya.
- `COMMENTS_TIMING_SECRET` — tidak diset berarti kunci acak per-proses, sehingga
  token tidak bertahan melewati restart dan pengunjung diminta mengirim ulang.
- `COMMENTS_RETENTION_DAYS` — bawaan 365.

## Tindak lanjut, sengaja tidak ada dalam port ini

- **Dispatcher notifikasi balasan.** Event-nya sudah diterbitkan
  (`awcms.comments.reply.created`, `awcms.comments.comment.approved`); konsumen
  email yang meresolusikan penerima terenkripsi lalu mengirim belum ditulis.
  Komentar berfungsi penuh tanpanya. Ia wajib mengikuti aturan di atas.
- **Komponen formulir komentar publik.** API-nya sudah lengkap; basis ini belum
  punya pustaka `src/components/ui/` (satu baris roadmap Gelombang-0 yang masih
  terbuka), dan sebuah tema menyediakan formulirnya sendiri.
- **Turnstile pada formulir komentar.** `turnstileEnabled` ada di pengaturan dan
  dihormati oleh skemanya, tetapi panggilan verifikasinya belum dikaitkan ke
  jalur submit. Ia wajib berjalan DI LUAR transaksi basis data saat nanti
  dikaitkan (ADR-0006).

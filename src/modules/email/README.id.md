🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:d9cf84c46fce6fefb921ee91364c39625edc67d6b8679149b40500cf2b8ae3bb -->

# Email

Layanan email yang dapat dipakai ulang dan netral-provider, diport dari
awcms-mini (epic #492). Infrastruktur generik — analog dengan port
object-storage milik `sync_storage` — untuk reset kata sandi, pengumuman
sistem, dan notifikasi workflow; **bukan** fitur spesifik domain "kirim struk".
Mailketing adalah _satu_ adapter, bukan alasan modul ini menjadi spesifik
domain.

Skema, RLS, antrean pengiriman, dan izin ABAC tinggal di
`sql/014_awcms_email_schema.sql`. Modul ini bergantung pada `tenant_admin`,
`profile_identity`, dan `identity_access`.

## Kontrak provider — `domain/email-provider-contract.ts`

Port `EmailProvider` (`send`, `healthCheck`) beserta DTO
`EmailMessage`/`EmailAddress`/`EmailAttachmentRef` (referensi lampiran, tidak
pernah bita mentah) dan `EmailDeliveryResult` (`retryable` membedakan kegagalan
sementara yang layak dicoba ulang dari yang permanen). Langsung analog dengan
`ObjectUploader` milik `sync-storage` — satu antarmuka, adapter konkret
diresolusi di satu tepi tunggal (`infrastructure/email-provider-resolver.ts`),
tidak pernah diimpor berdasarkan nama di tempat lain.

Panggilan provider **tidak pernah** terjadi di dalam transaksi basis data
(ADR-0006, doc 16 §Transactional outbox). Pemanggil menulis satu baris
`awcms_email_messages` di dalam transaksi bisnisnya sendiri; sebuah dispatcher
terpisah (`application/email-dispatch.ts`, `bun run email:dispatch`)
mengklaim baris dalam transaksi pendek (`FOR UPDATE SKIP LOCKED`, memakai ulang
`next_attempt_at` sebagai lease klaim), memanggil `EmailProvider.send`
**di luar** transaksi apa pun, lalu memfinalisasi ke
`sent`/`retry_wait`/`failed`/`suppressed` dan mencatat satu baris
`awcms_email_delivery_attempts`.

Lease klaim itu **dibaca kembali**, bukan sekadar ditulis (Issue #143): baris
yang ditinggalkan dalam status `sending` oleh worker yang mati di tengah pass
diklaim ulang begitu lease-nya (`EMAIL_DISPATCH_LEASE_MINUTES`) kedaluwarsa —
aturan yang sama dengan `sync-storage/application/object-dispatch.ts`. Tanpa itu,
baris semacam itu jadi limbo permanen: setiap finalisasi digerbangi
`status = 'sending'` dan `cancelEmailMessage` menolak `sending`. Trade-off yang
diterima adalah satu kemungkinan pengiriman ganda ketika crash mendarat di
antara "provider menerima" dan FINALISASI; ledger percobaan bersifat idempoten
per `(message_id, attempt_no)`, jadi klaim ulang tidak pernah bisa menggugurkan
pass. Klaim ulang lease kedaluwarsa juga dihitung sebagai percobaan gagal
(Issue #1985): klaim menaikkan `retry_count`, dan baris yang diklaim ulang
dengan penghitung sudah mencapai `EMAIL_SEND_MAX_RETRIES` digagalkan dengan
`LEASE_EXPIRED_RETRY_CAP` tanpa dikirim, sehingga pesan yang terus mematikan
worker tidak membuat dispatcher crash-loop. Template dicari sekali per
`template_key` berbeda per pass, bukan sekali per pesan.

### Adapter

- `infrastructure/mailketing-provider.ts` — adapter sungguhan.
  `POST {baseUrl}/api/v1/send`, form-urlencoded
  `api_token`/`recipient`/`from_email`/`from_name`/`subject`/`content`,
  respons JSON `{status, response, message_id?}`. Autentikasi hanya berbasis
  token (`EMAIL_MAILKETING_ACCOUNT_ID` adalah label operator, tidak pernah
  dikirim ke provider). Satu kiriman = satu penerima — karena itu satu baris
  `awcms_email_messages` per penerima. Kegagalan HTTP/jaringan/timeout/5xx
  bersifat `retryable: true`; penolakan bisnis `status:"failed"` bersifat
  `retryable: false`. Timeout + circuit breaker per provider
  (`getProviderCircuitBreaker("email-mailketing")`). Koneksi dipatok ke alamat yang
  sudah divalidasi pelindung SSRF (bawaan pelindung sejak Issue #2048; `Host` dan
  pemeriksaan sertifikat TLS tetap memakai `api.mailketing.co.id`).
- `infrastructure/mailketing-v2-provider.ts` — adapter Mailketing REST API
  **v2** **opsional** (Issue #1159, ADR-0151 §1), dipilih hanya oleh
  `EMAIL_MAILKETING_API_VERSION=v2`. `POST /api/v2/send` berformat JSON; token
  dikirim di **satu header saja** (tidak pernah di URL, query, body, log, atau
  hasil): `X-Api-Token` secara bawaan, atau `Authorization: Bearer` bila
  `EMAIL_MAILKETING_V2_AUTH_SCHEME=bearer` (ADR-0151 Q12; nilai tak dikenal
  adalah galat konfigurasi yang ditunda dan tidak ada yang dikirim).
  **Keputusan terbuka:** bawaan bertumpu pada bukti live satu konsumen produksi
  (komentar isu #1159, 2026-11-14); `bearer` tidak punya bukti, dan bentuk
  kanonik vendor baru dipastikan oleh pemeriksaan tahap 2
  (`EMAIL_MAILKETING_V2_VERIFIED`). Egress lewat `ssrfSafeFetch` ke host **tetap**
  `https://api.mailketing.co.id` (`EMAIL_MAILKETING_API_BASE_URL` harus kosong
  atau persis origin itu), dengan `maxRedirects: 0`, timeout total, dan batas
  ukuran respons. Klasifikasi (murni, `domain/mailketing-v2-contract.ts`): 200
  `success:true` = **diterima/diantre provider, belum tentu terkirim**
  (disimpan sebagai `sent`, `message_id` disimpan sebagai
  `provider_message_id`, bukan kunci idempotensi); 200 `success:false` =
  penolakan (final); 404 / 422 final; **401** = final dan **perlu tindakan operator** (kredensial API ditolak, keputusan pemilik 16 Des 2026): tidak pernah di-retry, dispatcher juga mencatat `email.dispatch.credential_rejected`, menghitung `credentialRejected`, dan `email:dispatch` mencetak `credentialRejected=N` plus baris `CREDENTIAL REJECTED` lalu keluar non-nol; **403** = final, jawaban izin per item (pengirim belum terverifikasi), **tidak dihitung breaker**; **402** = ditahan di `queued`
  15 menit tanpa menghabiskan retry dan tanpa baris attempt, dan **dibatasi**:
  setelah pesan berumur lebih dari 1 jam ia gagal dengan
  `CREDIT_HOLD_BUDGET_EXCEEDED` alih-alih tiba terlambat; **429** = coba ulang
  tidak lebih cepat dari `Retry-After` (dijepit 1 dtk sampai 1 jam); 5xx /
  timeout / jaringan / penolakan kebijakan egress = dapat diulang. **200 tanpa
  `success` boolean** (atau non-JSON) bersifat **tidak pasti**: provider mungkin
  sudah menerimanya, sehingga final, tidak pernah diulang (tanpa salinan ganda),
  dan dihitung `uncertain`. Hasil hanya berisi teks tetap
  dan kode status, tidak pernah teks body provider atau penerima. Kunci breaker
  dibagi dengan v1 (`email-mailketing`) dan menghitung kegagalan tingkat layanan,
  200 cacat, penolakan egress, 401/402 **dan juga penolakan**
  (`success:false`, 404/422/4xx lain): 5 berturut-turut membukanya dan sukses
  apa pun mereset, sehingga satu penerima buruk tidak memicunya tetapi nama
  field yang salah tidak bisa diam-diam menandai seluruh antrean `failed`. Health probe
  `GET /api/v2/credits` (baca-saja, tidak pernah mengirim email). **Nama field
  body kirim v2 dan semua status provider berasal dari kontrak terdokumentasi
  (v2.0.2); belum diverifikasi terhadap API live.**
- `infrastructure/log-email-provider.ts` — `EMAIL_PROVIDER=log`. Menulis satu
  baris log terstruktur (penerima dimasking, memakai ulang
  `profile-identity/domain/identifier.ts`) alih-alih memanggil provider
  sungguhan; dipakai untuk pengembangan lokal tanpa kredensial dan untuk
  pengujian. Ini **berbeda** dari `EMAIL_ENABLED=false` (dalam kasus itu
  dispatcher sama sekali tidak pernah mengklaim baris).

## Manajemen template

`template_key` sekaligus berperan sebagai kategori untuk keperluan allowlist
(`domain/email-template-categories.ts`). Enam kategori base tetap
(`auth.password_reset`, `system.announcement`, `system.security_notice`,
`system.maintenance`, `workflow.task_assigned`, `workflow.decision_required`)
ditambah `derived.transactional` masing-masing membawa daftar variabel yang
diizinkan, dan (#1044) tiga kategori
`hr.attendance_correction_{applied,rejected,cancelled}` (`userName`,
`employeeName`, `correctionDate`; tak pernah alasan) yang dikirim `hr_workforce`
lewat capability `workflow_notification` yang kini disediakan modul ini
(`application/workflow-notification-port-adapter.ts`, subjek dirender dalam
locale default tenant). `comments.reply_confirmation` (`confirmUrl`,
`unsubscribeUrl`, `siteName`, #2592) adalah surel konfirmasi langganan balasan
komentar, diantrekan untuk alamat tanpa akun lewat capability
`direct_address_mail` (`application/direct-address-mail-adapter.ts`), yang juga
membatalkan surel yang masih menunggu untuk satu alamat. Sebuah
modul
mendeklarasikan kategori `derived.<name>`-nya sendiri di descriptor
(`emailTemplateCategories`, ADR-0164), di-resolve sesuai kebutuhan di setiap
proses termasuk `email:dispatch`; kategori yang tak dideklarasikan ditolak saat
pembuatan (fail-closed). Kategori yang boleh di-enqueue transaksi worker adalah
baris `awcms_email_worker_categories` (sql/410), bukan isi fungsi: modul
menanam barisnya sendiri di migrasinya. UPDATE worker pada
`awcms_email_messages` hanya per kolom (sql/415, Issue #1364): `status`,
`next_attempt_at`, `retry_count`, `last_error`, `sent_at`, `provider_name`,
`provider_message_id`. Worker tidak bisa menulis ulang penerima, subjek,
variabel, template, atau kategori baris antrean (dipin di `security:readiness`
sebagai `WORKER_COLUMN_GRANTS`).

- Kolom body bertipe `jsonb` per-locale (`{"en": "...", "id": "..."}`, doc 04
  §Konten multi-bahasa). Perenderan (`domain/email-template-render.ts`)
  meresolusi locale, menyaring variabel pemanggil melalui allowlist kategori
  (variabel yang tak terdaftar dibuang diam-diam, tidak pernah disubstitusi),
  lalu mensubstitusi token `{{key}}` — di-escape HTML hanya untuk `htmlBody`.
- Subjek dirender saat surel diantrekan dan disimpan di barisnya; isi dirender
  saat surel dikirim. Keduanya memakai bahasa baris itu (`locale`, `sql/1055`,
  Issue #2315). Baris tanpa bahasa, misalnya notifikasi workflow atau baris dari
  sebelum migrasi, memakai bahasa default tenant
  (`application/tenant-mail-locale.ts`). Endpoint pengumuman dan konfirmasi
  newsletter memakai `locale` dari permintaan, atau bahasa default tenant bila
  tidak ada; pratinjau pengumuman mengikuti aturan yang sama. Seluruh surel
  memakai satu bahasa: bahasa yang diminta hanya bila subjek dan setiap isi yang
  ditulis memilikinya, selain itu bahasa Inggris. Baris antrean menyimpan hasil
  itu, dan pratinjau template menampilkannya.
- Batas yang diketahui: `awcms_worker` tidak boleh menulis kolom bahasa, jadi
  surel yang diantrekan worker tidak punya nilainya. Judulnya memakai bahasa
  default tenant saat itu, dan isinya bahasa default saat dikirim. Keduanya
  berbeda hanya bila tenant mengganti bahasa default-nya, atau seseorang menambah
  atau menghapus bahasa template, selama surel menunggu.
- Validasi (`domain/email-template-validation.ts`) menegakkan format
  `templateKey` + kategori yang dikenal, adanya entri `en` pada setiap teks
  terlokalisasi, kode locale 2 huruf, dan menolak `htmlBodyTemplate` yang memuat
  `<script>`/`<iframe>`/penangan event inline/`javascript:` (pertahanan berlapis
  di atas escaping saat render).
- CRUD + soft-delete/restore + pratinjau:
  `POST/GET/PATCH/DELETE /api/v1/email/templates[/{id}]`,
  `POST /api/v1/email/templates/{id}/restore` (aksi khusus),
  `POST /api/v1/email/templates/{id}/preview` (merender dengan data sampel
  sintetis — tidak pernah alamat penerima sungguhan, tidak pernah menyentuh
  antrean).
- Salinan template bawaan (EN+ID) untuk kategori base tinggal di
  `domain/email-default-templates.ts`; `seedDefaultEmailTemplates`
  menyisipkannya untuk satu tenant (idempoten — tidak pernah menimpa kustomisasi
  tenant), dijalankan lewat
  `bun run email:templates:seed-defaults -- --tenant=<id> --actor=<tenantUserId>`.

## Alur kerja pengumuman / notifikasi

`POST /api/v1/email/announcements` (enqueue yang mampu massal) dan
`.../preview` (dry-run) —
`application/announcement-directory.ts` + `domain/announcement-validation.ts`.

- **Penargetan** — `{type:"users", userIds}` (eksplisit, diikat lewat
  `tx.array(ids,"uuid")`), `{type:"role", roleId}`, atau `{type:"tenant"}`.
  Setiap target hanya meresolusi identitas yang **aktif** dan selalu
  mengecualikan siapa pun yang ada di `awcms_email_suppression_list`.
- **ABAC dua tingkat** — `email.notification.create` dibutuhkan untuk setiap
  request; `target.type = "role"|"tenant"` (tak terbatas) **selain itu**
  membutuhkan `email.announcement.create`.
- **Idempotensi wajib** — `Idempotency-Key` selalu dituntut (memakai ulang
  `_shared/idempotency.ts`).
- **Pratinjau itu aman** — hanya mengembalikan `matchedCount` + satu sampel
  sintetis yang dirender; tidak pernah daftar/alamat penerima, tidak pernah
  menyentuh antrean.
- Satu baris `awcms_email_messages` per penerima yang berbagi satu
  `correlation_id`; subjek dirender per penerima saat enqueue. Audit adalah satu
  baris per request (`announcement_sent`) berisi hitungan saja, tidak pernah
  daftar penerima.
- **Terbatas + ter-batch** (Issue #153) — target `role`/`tenant` meresolusi
  paling banyak `ANNOUNCEMENT_MAX_RECIPIENTS` (5000) baris, terurut secara
  deterministik, dan di-enqueue dengan INSERT `unnest` multi-baris sebesar 500
  baris masing-masing alih-alih satu INSERT per penerima. Menyentuh batas atas
  mengembalikan `truncated: true` dari `enqueueAnnouncement` dan mencatat
  `email.announcement.recipients_truncated` pada level `warning` — menjangkau
  audiens yang lebih besar dari batas itu butuh job enqueue asinkron, yang belum
  ada.

## Pemberitahuan tentang penghapusan otomatis (Issue #2405)

`domain/email-erasure-notice.ts` memuat empat teks tetap, dalam bahasa Inggris dan
Indonesia: untuk profil yang dihapus kategori `system.erasure_notice_before` dan
`system.erasure_notice_after`, untuk akun yang tidak aktif
`system.account_erasure_notice_before` dan `system.account_erasure_notice_after`. Seperti
surel uji, semuanya bukan kategori templat: tenant tidak dapat mengubahnya. Surelnya keluar
dari pengirim milik deployment sebagai surel `security`, jadi berhenti berlangganan tidak
menghentikannya; pemblokiran oleh administrator, keluhan, atau hard bounce menghentikannya.

Tidak ada kode yang memasukkan surel seperti itu ke antrean. Fungsi
`awcms_record_profile_erasure_notice` (`sql/1190`),
`awcms_record_account_erasure_notice_before`, dan
`awcms_record_account_erasure_notice_after` (`sql/1192`), dipanggil `data_lifecycle`, yang
melakukannya, dan sebuah trigger menolak keempat kategori itu dari pihak lain, juga sebagai
perubahan pada surel yang sudah mengantre. Adapter
`application/erasure-notice-mail-adapter.ts` hanya menjawab apakah sebuah alamat boleh
dipakai, beserta hash berkuncinya. Surelnya tidak menyebut nama orangnya. Administrator
tidak dapat membatalkannya (`409 ERASURE_NOTICE_NOT_CANCELLABLE`), karena masa tunggu sebelum
penghapusan akan berjalan untuk orang yang tidak diberi tahu. Setelah orangnya dihapus,
`awcms_clear_erasure_notice_mail` atau
`awcms_clear_account_erasure_notice_mail` membatalkan pemberitahuan pertama yang masih menunggu (dan
pemberitahuan mana pun yang masih menunggu setelah 7 hari), kecuali yang sedang dipegang
dispatcher dengan lease yang masih berlaku. Setelah sebuah surel mencapai status akhir,
fungsi yang sama menimpa alamat dan variabelnya dengan `[erased]`; hash berkuncinya tetap
sampai antrean dibersihkan.

## Observabilitas & operasional

- **Diagnostik antrean** — `GET /api/v1/email/messages?status=...`
  (`email.message.read`), berpaginasi keyset, hanya `to_address_masked`.
- **Pembatalan** — `POST /api/v1/email/messages/{id}/cancel`
  (`email.message.cancel`); hanya `queued`/`retry_wait` yang bisa dibatalkan
  (mitigasi untuk pengiriman massal tak sengaja).
- **Daftar supresi** — `GET/POST /api/v1/email/suppressions`,
  `DELETE /api/v1/email/suppressions/{id}`
  (`email.suppression.{read,create,delete}`). Dispatcher memeriksa ulang supresi
  tepat sebelum mengirim, jadi penerima yang disupresi setelah enqueue tetap
  dikecualikan (langsung dipindah ke `suppressed`, tanpa percobaan pengiriman).
- **Retensi supresi: tidak ada, atas keputusan (Issue #1689, ADR-0179 jawaban 2).**
  `awcms_email_suppression_list` tidak punya batas waktu dan tidak punya purge
  berbasis umur: satu entri adalah catatan kepatuhan, dan menghapusnya karena
  umur akan melanjutkan pengiriman surel ke orang yang berhenti berlangganan,
  mengadu, atau hard-bounce. Ini penolakan beralasan yang dinyatakan modul ini
  (`exemptions.boundedByDesign`), bukan deskriptor `dataLifecycle`. Pertumbuhannya
  dibatasi populasi penerima tenant (satu baris per alamat lewat indeks unik,
  setiap penulis `ON CONFLICT DO NOTHING`), satu baris hanya keluar bila
  administrator menghapusnya (`email.suppression.delete`), dan penghapusan
  aktor menganonimkannya di tempat (`subjectData`).
  `tests/email-suppression-retention.test.ts` memerah bila muncul DELETE
  berbasis umur atau grant `DELETE` untuk worker.
- **Gangguan provider** — circuit breaker terbuka setelah 5 kegagalan
  beruntun; dispatcher berhenti mengklaim (`email.dispatch.breaker_open`) dan
  menguras otomatis begitu ia tertutup. Karena panggilan provider secara ketat
  berada di luar transaksi basis data apa pun, gangguan email tidak pernah
  memblokir penulisan yang tak berkaitan.
- **Log terstruktur** — setiap tahap siklus hidup adalah satu baris log JSON
  yang membawa `correlationId`/`tenantId`/`moduleKey`, tidak pernah penerima
  mentah: `email.message.queued`, `email.dispatch.claimed`,
  `email.dispatch.sent`, `email.dispatch.retry_scheduled`,
  `email.dispatch.failed`, `email.dispatch.suppressed`,
  `email.dispatch.breaker_open`, `email.message.cancelled`. Baris
  queued/sent/failed/suppressed/cancelled juga merupakan kanal AsyncAPI yang
  terdokumentasi (`asyncapi/awcms-domain-events.asyncapi.yaml`) — kontrak saja,
  logger terstruktur adalah produsennya (konvensi yang sama dengan
  `awcms.database.pool.saturated`; tidak ada bus pub/sub hidup di repo ini).

## Konfigurasi

| Var                                      | Wajib           | Bawaan  | Fungsi                              |
| ---------------------------------------- | --------------- | ------- | ----------------------------------- |
| `EMAIL_ENABLED`                          | –               | `false` | Mengaktifkan modul email            |
| `EMAIL_PROVIDER`                         | saat aktif      | –       | `"mailketing"` atau `"log"`         |
| `EMAIL_FROM_ADDRESS`                     | saat aktif      | –       | Alamat pengirim bawaan              |
| `EMAIL_FROM_NAME`                        | –               | `AWCMS` | Nama pengirim bawaan                |
| `EMAIL_SEND_TIMEOUT_MS`                  | –               | `10000` | Timeout kirim per percobaan         |
| `EMAIL_SEND_MAX_RETRIES`                 | –               | `5`     | Batas coba ulang sebelum `failed`   |
| `EMAIL_MAILKETING_ACCOUNT_ID`            | saat mailketing | –       | Label operator (tak pernah dikirim) |
| `EMAIL_MAILKETING_API_TOKEN`             | saat mailketing | –       | Token API Mailketing (rahasia)      |
| `EMAIL_MAILKETING_API_BASE_URL`          | saat mailketing | –       | URL basis API Mailketing            |
| `EMAIL_MAILKETING_API_VERSION`           | –               | `v1`    | `v1` (bawaan) atau `v2`             |
| `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE` | –               | kosong  | Peringatan usang v1 (opt-in)        |
| `EMAIL_MAILKETING_V2_VERIFIED`           | –               | kosong  | Flag pengakuan tahap 2              |
| `EMAIL_RECIPIENT_HASH_KEYS`              | produksi+email  | kosong  | Cincin hash penerima (rahasia)      |

**Cincin hash penerima (Issue #1663, ADR-0179).** `EMAIL_RECIPIENT_HASH_KEYS`
adalah cincin HMAC rahasia (pasangan `keyId:base64`, tepat 32 byte acak per
kunci, kunci pertama menulis, semua kunci membaca) yang mengunci hash penerima
pada keempat tabel `email`: outbox, daftar suppression, provider events, dan
daftar izin penerima uji. **Wajib di produksi bila `EMAIL_ENABLED=true`**
(`config:validate` gagal tanpanya; keputusan pemilik 2026-12-07); di luar produksi
kondisi yang sama adalah PERINGATAN `config:validate`, bukan kesalahan. Tanpa bawaan dan
tanpa fallback hash tak berkunci: tanpa cincin yang dapat dipakai, jalur enqueue,
penulisan suppression, dan callback provider menolak atau tidak mengantrekan
apa pun (rincian di bawah). `config:validate` juga menolak cincin yang malformed
atau berbagi kunci dengan rahasia APA PUN di aturan lingkungan (daftarnya
diturunkan dari aturan bertanda `secret: true`). Cincin ini dipegang role request
dan ketujuh job yang mengantrekan surel (`crm-follow-up:dispatch`,
`omnichannel-inbox:sla`, `channel-accounts:authorization-notice`,
`domain-events:dispatch-email`, `data-lifecycle:erasure-notices:queue`,
`data-lifecycle:account-erasure-notices:queue`,
`data-lifecycle:retained-profile-anonymization:run`), tidak pernah oleh
`email:dispatch` maupun `domain-events:dispatch` (konsumer yang mengantrekan
surel dideklarasikan `requiresEmailRing` dan berjalan di job `-email`, Issue
#1869) (`jobScoped` pada descriptor modul ini, `jobs:env-allowlist`).
Cadangkan bersama cincin lain: kunci yang hilang membuat baris hanya-hash,
terutama suppression, tak dapat dicocokkan. Rincian di bagian "Hash penerima
berkunci" di bawah.

**v2 produksi BELUM disetujui** sampai pemeriksaan live tahap 2 (nama field body
kirim, skema auth, bentuk `/credits`) selesai. Selama
`EMAIL_MAILKETING_V2_VERIFIED=true` belum disetel, `config:validate`,
`email:provider:health`, `email:dispatch` dan setiap putaran dispatch mencetak/
mencatat "Mailketing v2 contract UNVERIFIED". Flag itu hanya membungkam
peringatan; tidak mengubah perilaku.

**Pemberitahuan usang v1 (opt-in).** `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE=true`
membuat `config:validate`, `email:dispatch`, dan tiap putaran dispatch memperingatkan
"Mailketing v1 is DEPRECATED" selama `EMAIL_PROVIDER=mailketing` berjalan di v1
(kosong atau eksplisit). Hanya peringatan: v1 tetap default, tidak ada peralihan
diam-diam, tidak ada pesan terdampak. Senyap untuk v2, provider lain, dan versi
tak dikenal. Mengganti default ke v2 dan menghapus v1 tetap keputusan pemilik
(ADR-0151 tahap 3-4) setelah pemeriksaan live tahap 2.

### Token hilang, versi

tak dikenal, base URL buruk, atau token yang tak bisa jadi nilai header membuat
resolver mengembalikan provider yang pengirimannya _ditunda_ (`skipped`): claim
dibatalkan, baris tetap `queued` (ditahan 5 menit), tanpa baris attempt dan
tanpa menghabiskan retry. `email:dispatch` mencatat
`email.dispatch.misconfigured`, mencetak `misconfigured=N` plus baris
`CONFIGURATION ERROR` dan keluar non-nol; setelah konfigurasi diperbaiki antrean
terkuras. Ini juga mencakup kasus token-hilang v1 yang sudah ada.

`EMAIL_MAILKETING_API_VERSION` bersifat fail-closed: kosong = `v1`; nilai selain
persis `v1`/`v2` adalah kesalahan konfigurasi (resolver mengembalikan provider
yang menolak setiap pengiriman, `config:validate` melaporkannya) — tidak pernah
dibaca diam-diam sebagai `v1`. Dengan `v2`, `EMAIL_MAILKETING_API_BASE_URL`
harus kosong atau persis `https://api.mailketing.co.id`; v1 tetap memakai base
URL yang dapat dikonfigurasi.

### Rollout dan rollback Mailketing v2 (ops)

v1 tetap bawaan sampai pemilik membalikkannya (ADR-0151 tahap 0–3); perubahan
ini hanya menghadirkan tahap 1 (adapter ada, nonaktif secara bawaan).

1. Setel `EMAIL_MAILKETING_API_VERSION=v2` di lingkungan non-produksi dengan
   pengirim uji, jalankan `bun run config:validate`, `bun run email:provider:health`
   (`GET /credits` baca-saja), lalu kirim pesan uji sungguhan dan **verifikasi
   nama field request serta status terhadap API live** — belum dilakukan.
2. Pasang `ops/awcms-jobs.env-global` terbaru di samping `ops/run-job.sh`.
3. **Rollback:** hapus variabelnya (atau setel `v1`) lalu restart proses
   web/jobs. Tidak ada isi outbox yang spesifik versi, sehingga baris antrean
   berlanjut.
4. `email:dispatch` mencetak `uncertain=N`: pesan yang dikirim ulang setelah
   lease kedaluwarsa mungkin sudah diterima provider sebelum worker mati
   (kemungkinan duplikat, trade-off ADR-0151 yang terdokumentasi; tidak ada
   dedupe di sisi provider), plus 200 tanpa `success` boolean. Catatannya
   ditulis ke `last_error` untuk setiap hasil baris itu (sent, retried, failed,
   deferred); hanya baris yang benar-benar dikirim ke provider yang dihitung. Email OTP / reset password memakai antrean yang sama dan tidak
   berubah.
5. Rentetan 401/402 membuka breaker (5 berturut-turut) dan dispatcher
   berhenti meng-claim sampai menutup; perbaiki token, kredit, atau pengirim,
   lalu cek `bun run email:provider:health`.

Semua nilai di `.env.example` adalah placeholder, tidak pernah kredensial
sungguhan. Ketika `EMAIL_ENABLED=false` (bawaan) tak ada yang memblokir
aplikasi: pesan tetap duduk di outbox dan terkuras begitu modulnya diaktifkan
saat online — deployment offline/LAN berjalan penuh tanpa email.

## Akun Mailketing tenant dan pengirim terverifikasi (Issue #1160, ADR-0151 §2)

Setiap tenant (atau brand, sebagai business scope) dapat menghubungkan **N akun
Mailketing** dan mengirim dari **N alamat pengirim terverifikasi** per akun, di
**antrean tunggal yang sama** (`awcms_email_messages`, `email:dispatch`). Tidak
ada antrean kedua, tidak ada mailer per akun atau per kampanye, dan tidak ada
token di JSON pengaturan atau di browser.

- **Model (registry #1140).** Akun Mailketing adalah akun `channel_accounts`
  `mailketing`/`esp_account` (kontainer) yang token API-nya baris
  `channel_secrets` (terenkripsi amplop, dirujuk lewat id, tidak pernah
  dikembalikan). Setiap alamat pengirim adalah anak `mailketing`/`sender_identity`
  yang `external_id`-nya alamat itu; ia tidak menyimpan kredensial dan meminjam
  token induknya hanya selama induk `connected`. Kapabilitas (`dm` untuk email
  transaksional) diberikan dengan bukti lewat rute `channel_accounts` yang ada.
- **Terverifikasi berarti provider yang menyatakannya.**
  `bun run email:senders:verify` (sebagai role-nya sendiri `awcms_email_senders_verify`) memanggil
  `GET /api/v2/credits` dan `GET /api/v2/senders` yang hanya-baca per akun dan
  mencatat health: pengirim yang terdaftar terverifikasi menjadi `connected`;
  yang tidak terdaftar `degraded`/`SENDER_UNVERIFIED`; respons yang tak
  dikenali, atau entri yang saling bertentangan untuk satu alamat, `unknown`;
  401 mengeluarkan akun dari layanan; probe yang tak mempelajari apa pun tidak
  menulis apa pun (faktanya menjadi basi); hasil dibuang bila token akun diganti
  selama probe berjalan. **Job ini dijadwalkan per jam di crontab yang
  di-generate** (`0 * * * *`, ADR-0162), sebagai **job ber-role khusus**
  (ADR-0162 O1, keputusan pemilik K19.1, Isu #1479): ia terhubung HANYA lewat
  `EMAIL_SENDERS_VERIFY_DATABASE_URL` (tanpa fallback; runner menahan setiap
  login bersama dan job menolak mulai bila ada satu pun atau bila server tidak
  menyatakan ia role itu) sebagai `awcms_email_senders_verify` (`sql/460`), yang
  dari secret kanal hanya membaca `api_token` akun ESP Mailketing yang hidup dan
  hanya menulis nilai status dan health yang ditulis job ini, masing-masing
  dibatasi per baris dan per nilai; `security:readiness` mem-pin dan mengujinya.
  **Bukti DNS advisory** (`sql/461`, ADR-0151 Q9, K19.2): setelah vonis provider,
  job juga mencari record SPF, DMARC dan (dengan `EMAIL_SENDER_DKIM_SELECTORS`)
  DKIM domain tiap pengirim dari container jobs saja, lalu menyimpan kode
  tertutup dan tanggal cek di `awcms_email_sender_dns_evidence`. Ia bukan vonis:
  tidak pernah mengubah status pengirim, tidak pernah dibaca dispatcher, dan
  resolver yang tak bisa memastikan tidak menulis apa pun
  (`EMAIL_SENDER_DNS_EVIDENCE_ENABLED=false` mematikannya). Aktivasi ada di
  operator: `ALTER ROLE awcms_email_senders_verify LOGIN PASSWORD '<secret>'`,
  lalu atur `EMAIL_SENDERS_VERIFY_DATABASE_URL`. Ia tetap no-op kecuali `EMAIL_SENDER_ROUTING_ENABLED` bernilai `true`.
  Ia harus terus berjalan lebih sering dari
  `EMAIL_SENDER_HEALTH_MAX_AGE_MINUTES` (360): tanpa jalannya, setiap pengirim
  tenant menjadi basi setelah 360 menit, emailnya ditahan lalu GAGAL
  (`SENDER_HOLD_BUDGET_EXCEEDED`) satu jam setelah enqueue; tidak ada yang
  dialihkan ke pengirim deployment. Repo ini **tidak
  membuat atau memverifikasi domain di Mailketing**: API terdokumentasi tidak
  menyediakan panggilan itu. SPF/DKIM/DMARC diatur orang di DNS tenant dan di
  provider; hanya putusan provider yang dibaca.
- **Enqueue.** `POST /api/v1/email/announcements` menerima `senderAccountId` /
  `businessScope` opsional. Pengirim adalah yang eksplisit, jika tidak default
  prospektif scope itu (atau tenant-wide) (`PUT /api/v1/email/sender-policy`,
  `email.sender_policy.configure`, berisiko tinggi, idempoten, diaudit), jika
  tidak pengirim deployment. Setiap kali hasilnya pengirim TENANT (disebut, atau
  dipilih kebijakan, termasuk tenant-wide) atau business scope disebut, pemanggil
  butuh `email.senders.use` DAN aturan akses channel-account pada pengirim itu
  (assignment, scope); kebijakan menentukan brand mana yang berbicara, bukan
  mengizinkan setiap pengirim surel berbicara atas namanya. Pengirim tenant
  wajib milik akun Mailketing yang business scope-nya mencakup scope-nya
  (ditegakkan saat registrasi, setiap peminjaman token, dan oleh trigger).
  Pengirim terpilih, alamat terverifikasi dan nama tampilannya, versi kebijakan,
  dan business scope **di-snapshot tak-berubah** di setiap baris (`sql/346`,
  ditegakkan trigger untuk semua role). Pengirim yang tak bisa mengirim adalah
  `422 SENDER_UNAVAILABLE` (satu jawaban untuk tak dikenal, tenant lain, belum
  terverifikasi, dinonaktifkan, atau di luar scope), tidak pernah ditukar.
- **Email keamanan tetap di pengirim deployment** (ADR-0151 Q7): `auth.*` dan
  `system.security_notice` mendapat `purpose = 'security'`, dan database
  menolak pengirim tenant pada keduanya.
- **Dispatch.** Jalur deployment tidak berubah. Setiap pengirim tenant punya
  jalurnya sendiri: dinilai ulang setiap putaran untuk tenant baris; ditahan
  saat verifikasinya atau kredit akunnya basi, tak diketahui, atau di bawah
  `EMAIL_MAILKETING_CREDIT_FLOOR`; diklaim di bawah batas per jam
  (`EMAIL_SENDER_RATE_PER_HOUR`, advisory lock per pengirim); dikirim lewat
  provider v2 dengan token akun itu (didekripsi di memori, `sql/348` hanya
  membolehkan worker melihat token milik `esp_account` yang CONNECTED;
  `security:readiness` mem-pin policy itu persis dan mem-probe-nya) dan breaker
  akun itu sendiri (`email-mailketing:account:<id>`), DARI alamat snapshot
  baris. Penahanan dibatasi (`SENDER_HOLD_BUDGET_EXCEEDED` satu jam setelah
  enqueue, juga untuk baris yang menunggu tak diklaim karena routing dimatikan,
  breaker akun terbuka, atau batas per jam tercapai);
  pengirim yang dicabut, dinonaktifkan, atau milik tenant lain gagal dengan
  `SENDER_UNAVAILABLE`. **Tidak ada rotasi otomatis** antarpengirim atau
  antarakun.
- **Kompatibilitas mundur.** `EMAIL_SENDER_ROUTING_ENABLED` mati secara bawaan:
  jalur satu-akun via env (`EMAIL_MAILKETING_API_TOKEN`, `EMAIL_FROM_ADDRESS`)
  tetap bekerja persis sama, pengirim yang disebut ditolak
  (`409 SENDER_ROUTING_DISABLED`), dan baris pengirim tenant tidak pernah
  diklaim. Peralihan = menyalakan flag setelah akun dan pengirim terverifikasi;
  rollback = mematikannya (tak ada data yang disalin; baris tenant yang
  mengantre menunggu, dan gagal begitu berumur satu jam).
- **Bukan di sini:** purpose marketing dan gerbang persetujuannya (CHECK
  `purpose` hanya menerima `transactional`/`security`). Webhook: lihat bagian
  berikutnya (#1161).

Keputusan terbuka (pilihan fail-closed diambil, perlu konfirmasi maintainer):
bentuk respons live `/senders` dan `/credits` belum diverifikasi (parser hanya
menerima `verified: true` / `status: "verified"` eksplisit dan saldo numerik);
`email:senders:verify` berjalan di crontab sebagai role database-nya sendiri `awcms_email_senders_verify` (ADR-0162 O1, diputuskan pemilik 24 November 2026; job keluar non-nol bila login-nya tak ada, secret store tak tersedia atau tak ada yang bisa diperiksa); 401/403 saat kirim tidak langsung menurunkan status akun (worker tak bisa menulis
health; breaker per akun menghentikan jalur dan putaran verify berikutnya
mencatatnya); notifikasi workflow tidak memakai kebijakan default (hanya
pengumuman).

## Webhook Mailketing: karantina, presedensi suppression (Issue #1161)

ADR-0151 bagian 5, **mode `strict`**. Mati secara bawaan
(`EMAIL_WEBHOOK_ENABLED`).

**Bukti vendor (diverifikasi ulang 2026-11-11).** Dokumentasi resmi
(<https://api.mailketing.co.id/docs/webhook.html>,
<https://api.mailketing.co.id/docs/>, v2.0.2) menjelaskan callback `POST`
JSON, satu URL per jenis event yang diatur di dasbor Mailketing, dengan payload
`emailopen` (`email`, `date`, `message_id`), `emailclick` (`email`,
`link_clicked`, `date`, tanpa id), `bounce` (`email`, `reason`, `date`,
`message_id`), `newsubscriber` (`email`, nama, `list_id`, `mobile`, `date`),
`unsubscribe` (`email`, `date`, tanpa id) dan `delivered` khusus Business API
(`send_time`, `orig`, `rcpt`, `jobid`, `dsndiag`). Dokumentasi itu **tidak
menjelaskan autentikasi apa pun**: tanpa tanda tangan atau HMAC, tanpa header
rahasia, tanpa token, tanpa daftar IP sumber, tanpa mTLS, tanpa id event; dan
tanpa endpoint status pesan, unsubscribe, atau suppression untuk memverifikasi
ulang laporan. Jadi tidak ada yang bisa membedakan callback asli dari yang
dipalsukan, dan rancangan "verifikasi dengan menarik dari vendor" tidak punya
apa pun untuk ditarik.

Yang dibangun, fail-closed:

- **URL callback per akun Mailketing.** `POST /api/v1/email/webhook-callbacks`
  (`email.webhook.configure`, berisiko tinggi, idempoten, teraudit) menerbitkan
  atau merotasi
  `/api/v1/email/webhooks/mailketing/mkw1.<tenantId>.<callbackId>.<secret>`
  (secret 256-bit), ditampilkan sekali. Ia adalah webhook subscription
  `channel_accounts` (`verification_mode = 'unauthenticated'`); yang disimpan
  hanya SHA-256 yang terikat ke tenant dan id callback. Penerbitan mencabut URL
  sebelumnya; revoke (`.../{id}/revoke`), memutus atau menghapus akun langsung
  menghentikannya. URL itu **menemukan** akun, bukan mengautentikasi Mailketing
  (ADR-0150 N5).
- **Intake** (`application/mailketing-webhook-handler.ts`). 404 saat mati.
  Setiap permintaan dibebankan ke bucket per alamat untuk pembuktian yang GAGAL
  (30/menit) sebelum parsing atau kerja database apa pun, dan bebannya
  dikembalikan begitu permintaan terverifikasi: Mailketing memanggil URL semua
  tenant dari sedikit alamat bersama, jadi trafik sah tidak pernah memenuhi
  bucket bersama itu (satu tenant tidak bisa membuat tenant lain kena 429),
  sementara alamat yang terus gagal ditolak tanpa query. Lalu bentuk token dan
  batas 32 KiB; token diverifikasi dengan waktu konstan di dalam tenant yang
  disebutnya (tenant aktif, `email` aktif, callback hidup, akun `connected`),
  satu `401` untuk setiap kegagalan; lalu bucket per CALLBACK untuk trafik
  terverifikasi (`EMAIL_WEBHOOK_RATE_PER_MINUTE`). Penolakan dihitung dan
  diaudit agregat di tenant platform. Terdaftar di
  `SESSION_FREE_BODY_ENDPOINTS`.
- **Pengikatan.** Event disimpan hanya bila menyebut pesan `sent` yang dikirim
  tenant INI lewat sender identity milik akun INI: lewat provider message id
  yang kami simpan saat diterima DAN penerimanya (`bounce`, `emailopen`,
  `delivered`), atau, untuk `emailclick`/`unsubscribe` (payload tanpa id), lewat
  penerima yang dikirimi akun ini dalam 30 hari terakhir. Id milik tenant atau
  akun lain, atau penerima yang tidak cocok, dibuang. `newsubscriber` tidak
  pernah disimpan dan tidak pernah menciptakan subscriber atau persetujuan.
- **Batas banjir.** Cap waktu provider diurai ketat: bentuk tanpa zona yang
  didokumentasikan vendor `YYYY-MM-DD HH:MM:SS` (dibaca sebagai UTC, dengan
  toleransi masa depan 14 jam untuk nilai WIB/WITA/WIT) atau ISO-8601 dengan
  zona eksplisit; selain itu, tanggal lebih dari 30 hari lalu atau terlalu jauh
  di masa depan dibuang sebagai basi. Dedupe mengabaikan cap waktu itu, jadi
  URL yang sah tidak bisa mencetak baris dengan memvariasikannya: satu baris
  per (akun, jenis, pesan) untuk bounce, open, dan delivered, satu per (akun,
  jenis, penerima, hari UTC) untuk click dan unsubscribe, dan paling banyak
  SATU unsubscribe pending per penerima (indeks unik). Paling banyak
  `EMAIL_WEBHOOK_MAX_PENDING` (bawaan 5000) event pending per tenant: melewati
  itu, bounce dan unsubscribe berikutnya TIDAK dicatat (dihitung sebagai
  `quotaExceeded`, dicatat di log warning) sampai operator meninjau antrean.
  Itu fail-closed untuk mode ini: mode strict tidak bertindak apa pun dengan
  sendirinya, jadi tidak ada yang hilang, dan antrean yang sudah menunggu tidak
  tertimbun.
- **Karantina, bukan state.** Event masuk ke `awcms_email_provider_events`
  (`sql/379`), selalu `authenticity = 'unauthenticated'`, penerima sebagai hash
  dan mask, alasan bounce diringkas menjadi hard/soft/unknown dan kode RFC 3463,
  klik menjadi host tautan dan hash (tidak pernah disimpan, dirender sebagai
  tautan, atau diambil). Tidak ada status pesan, suppression, subscriber,
  persetujuan, atau pelanggan yang berubah. Imutabel kecuali satu kali review;
  `received_at` adalah jam database.
- **Review operator.** `GET /api/v1/email/provider-events` (`email.webhook.read`)
  menampilkan karantina; dengan `emailMessageId` ditambah proyeksi yang
  dilaporkan provider (`accepted` < `delivered` < `bounced`, maksimum atas
  event pesan itu, jadi hanya maju; tidak pernah ditulis ke pesan; tidak ada
  `complained` karena Mailketing tidak melaporkannya).
  `POST /api/v1/email/provider-events/{id}/review`
  (`email.provider_events.approve`, berisiko tinggi, idempoten, diaudit hanya
  dengan id; orang yang login dan akses operator atas akun event itu menurut
  aturan `channel_accounts`, selain itu 404 yang sama) mengonfirmasi bounce
  (hard; soft/unknown hanya setelah penerima soft-bounce pada
  `EMAIL_WEBHOOK_SOFT_BOUNCE_THRESHOLD`, bawaan 3, pesan BERBEDA dalam 30 hari:
  pengulangan tentang satu pesan dihitung sekali) atau
  unsubscribe ke daftar suppression dengan `source = 'provider_report'`, atau
  mengabaikannya. Satu suppression per penerima, jadi bounce dan unsubscribe
  untuk satu orang tidak saling berpacu.
- **Presedensi suppression (ADR-0151 bagian 4), saat enqueue DAN dispatch**
  (`domain/suppression-policy.ts`):

  | Entri                                          | transactional | security  |
  | ---------------------------------------------- | ------------- | --------- |
  | `operator` `manual` / `bounced` / `complained` | diblokir      | diblokir  |
  | `operator` `unsubscribed`                      | diblokir      | diizinkan |
  | `provider_report` (alasan apa pun)             | diblokir      | diizinkan |

  Opt-out marketing tidak pernah menghentikan reset kata sandi, undangan, atau
  pemberitahuan keamanan, dan laporan provider yang tidak terautentikasi juga
  tidak.

- **Email keamanan hanya dikirim oleh sistem.** Karena pengecualian itu ada,
  pesan `security` harus pesan yang diputuskan sistem untuk dikirim. Rute
  pengumuman (`POST /api/v1/email/announcements`, `.../preview`) tidak lagi
  menerima template auth/keamanan (`auth.*`, `system.security_notice`):
  `422 TEMPLATE_CATEGORY_RESERVED`. Sebagai pertahanan berlapis,
  `enqueueAnnouncement` dan `enqueueDirectAddressEmail` melempar
  `SecurityMailNotPermittedError` untuk kategori keamanan kecuali pemanggil
  menyerahkan `SECURITY_MAIL_GRANT` (`application/security-mail-grant.ts`), yang
  hanya dipegang port notifikasi auth internal (dipin oleh tes).
- **Retensi.** `email:queue:purge` menghapus event yang sudah direview dan
  informasional setelah 90 hari dan yang pending setelah 365 (dijaga legal
  hold, deskriptornya sendiri; `--dry-run` ikut menghitungnya). Tiga lapis
  menjaga sisanya: `awcms_app` tidak punya DELETE pada tabel itu; policy
  RESTRICTIVE menolak worker untuk apa pun yang lebih muda dari 30 hari, atau
  baris pending yang lebih muda dari 365; dan trigger BEFORE DELETE menolak
  baris yang sama untuk SETIAP role (owner, atau deployment satu-role yang tidak
  terikat policy). `security:readiness` mem-pin policy dan kedua trigger pada
  teks persisnya dan memprobe lantai itu sebagai `awcms_worker` pada baris
  bertanggal mundur dalam transaksi yang di-rollback. Tenant yang gagal tidak
  lagi menghentikan purge untuk tenant lain.

Keputusan terbuka (pilihan fail-closed diambil, perlu konfirmasi maintainer):

- **Q1 diputuskan, Q6 belum (pemilik, 24 Nov 2026, K19.3-K19.5, Issue #1478).**
  `restrictive-only` diadmisi dan dikirim sebagai `EMAIL_WEBHOOK_MODE=restrictive-only`
  (bawaan dan setiap nilai lain, termasuk `authenticated`: `strict`). Pada mode
  itu bounce yang terikat id pesan provider dan penerima (keras, atau lunak
  melewati `EMAIL_WEBHOOK_SOFT_BOUNCE_THRESHOLD` pada pesan BERBEDA) MENAMBAH
  suppression sendiri. **Keputusan pemilik, 1 Des 2026:** unsubscribe TIDAK
  (tanpa id); ia tetap `pending` seperti `strict` kecuali flag terpisah
  `EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE=true` (bawaan false; nilai lain = false)
  dinyalakan, yang memakai ulang pengikatan penerima-30-hari. Otomatis berarti: `source = 'provider_report'` (tidak pernah
  memblokir email keamanan), event `confirmed` dengan `reviewed_by IS NULL`
  (itulah penanda otomatis), audit `email_provider_event.auto_confirmed` pada
  `warning` hanya berisi id. Dapat dibalik (operator menghapus suppression),
  dibatasi per tenant `EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR` (bawaan 200;
  melewatinya, atau di bawah ambang bounce lunak, event tetap `pending`
  persis seperti `strict`), dan tidak pernah membuat persetujuan, subscriber,
  status pesan, atau pelanggan. Mode `authenticated` masih menunggu vendor (Q6:
  header bertanda tangan atau secret, daftar IP sumber, id event, API
  unsubscribe; permintaannya tindakan pemilik) lalu amendemen ADR satu baris.
- **`EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE` adalah risiko yang diterima operator
  (keputusan pemilik, 1 Des 2026).** Bila menyala, jalur unsubscribe terikat
  lewat penerima, bukan id pesan (payload tak membawanya), sehingga pemegang URL
  callback dapat men-suppress penerima MANA PUN yang dikirimi akun ini dalam 30
  hari terakhir, dan suppression `unsubscribed` memblokir email transaksional
  (email keamanan tetap terkirim). Batas per jam membatasi lonjakan, bukan
  penyalahgunaan. Biarkan mati kecuali trade-off itu diinginkan, rahasiakan URL
  callback, dan redaksi path `/api/v1/email/webhooks/mailketing/*` di log
  reverse-proxy dan akses (token ada di path).
- **Batasan yang diketahui: penghapusan suppression otomatis oleh operator
  tidak bertahan bila event baru datang.** Menghapus suppression membalikkannya,
  tetapi bounce/unsubscribe berikutnya untuk penerima yang sama (pesan baru, atau
  kunci dedupe hari berikutnya) diterapkan lagi pada `restrictive-only`; belum
  ada override "jangan pernah auto-suppress" per penerima.
- **Batas per jam bersifat keras.** Intake mengambil `pg_advisory_xact_lock`
  per tenant sebelum menghitung, sehingga permintaan paralel satu tenant
  berurutan dan tidak bisa bersama-sama melampaui batas pending atau per jam.
  Konfirmasi operator (`reviewed_by IS NOT NULL`) tidak pernah memakan kuota
  otomatis.
- **`unsubscribed` masih memblokir email transaksional.** Aturan 2 ADR-0151
  membolehkan unsubscribe hanya menghentikan `marketing`, tetapi purpose
  `marketing` belum ada, sehingga hari ini itulah satu-satunya cara seseorang
  menghentikan pengumuman tenant. Penyempitannya milik issue kampanye yang
  menambah `marketing` dan gerbang persetujuannya.
- **Opt-out newsletter masih tidak dipropagasi (K19.5 TIDAK diimplementasi di
  sini, dan belum bisa).** K19.5 mencabut persetujuan newsletter untuk brand itu
  saja, atas unsubscribe email MARKETING. Kedua prasyaratnya belum ada: CHECK
  `purpose` hanya mengadmisi `transactional`/`security` (tidak ada email
  marketing yang pernah dikirim, jadi tak ada unsubscribe yang bisa berupa itu),
  dan `awcms_newsletter_subscribers` berkunci `(tenant, email)` tanpa dimensi
  brand. Memasangnya sekarang berarti kode mati atau mencabut persetujuan atas
  pesan transaksional, yang dilarang K19.5. Itu milik issue kampanye yang
  menambah `marketing` dan scope brand pada persetujuan. Unsubscribe yang
  dikonfirmasi
  men-suppress alamat di `email`; ia tidak mengubah subscriber `newsletter`
  (ADR-0103 pemilik persetujuan) dan tidak ada yang dipanggil di Mailketing
  (API-nya tidak ada).
- **Pengirim deployment tidak mendapat callback.** Ia tidak punya akun untuk
  diikat, dan mengikat lewat id provider lintas tenant adalah hal yang ditolak
  di sini.
- **Unsubscribe yang dikonfirmasi berlaku untuk seluruh tenant.** Daftar
  suppression berkunci (tenant, penerima), jadi unsubscribe yang dilaporkan
  lewat akun Mailketing SATU brand, setelah dikonfirmasi operator, menghentikan
  email transaksional tenant itu ke orang tersebut dari SEMUA brand (tidak
  pernah email keamanan). Aman-gagal arahnya (hanya menghentikan email), tetapi
  lebih luas dari opt-out per brand; keputusan serupa untuk persetujuan
  marketing WhatsApp adalah #1231 M4. Cakupan per brand butuh perubahan kunci
  suppression dan sebuah keputusan.
- **Cap waktu provider tanpa zona diterima.** Audit meminta ISO-8601 dengan zona
  eksplisit; payload Mailketing yang didokumentasikan tidak membawanya
  (`2026-08-18 10:30:00`), jadi bentuk persis itu diterima sebagai UTC dengan
  toleransi masa depan yang lebar. Bentuk lain apa pun dibuang sebagai basi.
- URL callback webhook dan antrean tinjauan karantina masih belum punya layar
  (lihat bagian berikutnya). Tidak ada channel AsyncAPI yang ditambah: tidak ada
  yang menerbitkan domain event di sini.

## Layar admin: pengirim email (Issue #1162, ADR-0151 §2, §6, §7)

`/admin/email-senders` (entri navigasi dengan izin `email.senders.read`) adalah
tampilan operasional akun Mailketing dan identitas pengirim milik tenant. Layar
ini memakai ulang yang sudah ada, bukan konsol email kedua: template tetap di
`/admin/email-templates`, suppression di `/admin/email-suppression`, langganan
di `/admin/newsletter`, dan menghubungkan, mengganti kredensial, atau memutus
akun di `/admin/channel-accounts/{id}` (halaman ini hanya menautkan ke sana dan
tidak memegang kontrol destruktif sendiri).

Yang ditampilkan, per pemanggil dan per tenant:

- tiap akun Mailketing: koneksi (terhubung, kredensial ditolak, kredit habis,
  jawaban tidak dikenali, terputus, menunggu), kredit dan kapan terakhir
  diperiksa, jumlah pengirim, cakupan bisnis, dan label **API v2** (pengirim
  tenant selalu memakai v2);
- tiap identitas pengirim: verifikasi yang terakhir dilaporkan penyedia
  (terverifikasi, belum terverifikasi, pemeriksaan kedaluwarsa, belum pernah
  diperiksa, gagal), alasan tahan dari dispatcher sendiri, pemeriksaan terakhir,
  antrean (menunggu, dikirim, gagal sehari terakhir, menunggu terlama, batas per
  jam) dan apakah ia default mereknya; alamat disamarkan (`n•••@domain`);
- jalur pengirim deployment dan apakah ia default tingkat tenant, untuk
  pemanggil yang tidak dikurung ke cakupan bisnis;
- **peringatan migrasi** v1 ke v2 pada pengirim deployment: bukan Mailketing,
  masih v1, v2 belum diverifikasi (`EMAIL_MAILKETING_V2_VERIFIED` bukan `true`),
  versi tidak valid, v2 terverifikasi.

**Basi tidak sama dengan tidak diketahui.** Pemeriksaan yang lebih tua dari
`EMAIL_SENDER_HEALTH_MAX_AGE_MINUTES` terbaca "kedaluwarsa", pemeriksaan yang
tak pernah terjadi terbaca "belum pernah diperiksa", dan keduanya tidak pernah
ditampilkan sebagai terverifikasi. "Dapat mengirim sekarang" adalah
`evaluateEmailSenderHealth`, gerbang yang sama yang dipakai dispatcher untuk
menahan email (`domain/email-senders-view.ts`), sehingga halaman tidak bisa
berkata "siap" untuk pengirim yang akan ditahan antrean.

**Visibilitas adalah milik API, bukan salinan.** Akun berasal dari registri kanal
dengan aturannya sendiri (gerbang penugasan, cakupan bisnis diputuskan per baris
di chokepoint akses); jalur dan kebijakan melewati `filterVisibleEmailSenders`,
fungsi yang kini juga dipanggil `GET /api/v1/email/senders`. Orang dari tenant
lain, pemanggil yang dikurung ke merek lain, dan orang yang tidak ditugaskan
pada sebuah akun tidak melihat apa pun darinya. Akun yang login Mailketing-nya
tidak boleh dilihat pemanggil tidak menyumbang fakta kredit: pengirimnya
terbaca "kredit tidak diketahui" dan ditahan. Registri kanal yang tidak dapat
dimuat adalah "tidak tersedia", bukan daftar kosong.

**Satu-satunya kontrol adalah "Jadikan pengirim default"** (`PUT
/api/v1/email/sender-policy`, bergerbang izin, idempoten, diaudit pada
`warning`). Ditawarkan hanya bila endpoint itu akan menerimanya, dan selain itu
ditampilkan **nonaktif beserta alasannya** (tidak diizinkan, routing mati, belum
terhubung, belum siap, tidak ditugaskan sebagai operator, cakupan merek tidak
dipegang). Berlaku untuk pesan berikutnya saja.

**Ditampilkan sebagai belum tersedia, nonaktif dan dijelaskan:** pengelolaan
daftar/kampanye jarak jauh (Mailketing tidak punya API terdokumentasi untuk itu).
Mailketing hanya keluar; halaman menyatakan tidak ada kotak masuk. Kirim uji
(#1521) punya bagian sendiri di bawah.

Bukan di sini (tindak lanjut tercatat #1162): wizard hubungkan
(`channel_accounts` #1154) dan alur persetujuan untuk
pemutusan atau rotasi (endpoint-nya ada di `channel_accounts` dengan step-up dan
audit). Callback webhook, karantina, antrean pesan dan "pakai pengirim
deployment" ada di bawah.

Keputusan terbuka: alamat pengirim disamarkan di layar ini (API tidak pernah
mengembalikannya); apakah operator perlu melihatnya utuh adalah keputusan
produk. Layar memuat paling banyak 100 akun Mailketing dan menyatakan bila ada
lebih banyak.

Tindak lanjut visibilitas (audit #1303): pengirim yang login Mailketing-nya tidak
terlihat oleh pemanggil membaca satu alasan generik (`PARENT_UNAVAILABLE`) apa
pun status login itu; bila ada default tenant-wide yang menunjuk pengirim yang
tidak terlihat pemanggil, "adalah default" pada lajur deployment menjadi tidak
diketahui (`null`) dan halaman menyatakan default tidak ditampilkan, bukan
mengklaim pengirim deployment; fakta kesehatan hanya dimuat untuk akun yang
boleh dilihat pemanggil.

## Layar admin: webhook, antrean dan pengirim deployment (Issue #1162)

Tiga tambahan pada grup admin email, masing-masing dengan entri navigasi pada
perubahan yang sama, halaman nyata, serta izin milik endpoint yang ditegakkan dan
sudah di-seed (tanpa migrasi baru: `sql/014`, `sql/347` dan `sql/380` sudah
men-seed semua kunci).

**`/admin/email-webhooks`** (`email.webhook.read`; `.configure` dan
`email.provider_events.approve` menggerbangi kontrol):

- alamat callback tiap akun Mailketing (status, peristiwa terakhir, waktu
  terbit); **terbitkan atau putar** (`POST /email/webhook-callbacks`, dengan
  konfirmasi lebih dulu bila akun sudah punya alamat aktif) dan **cabut**
  (`POST .../{id}/revoke`). Alamat baru ditampilkan **sekali**, ditulis ke kolom
  baca-saja oleh skrip halaman dari satu-satunya respons yang membawanya; ia tidak
  pernah ada di HTML yang dikirim server, hanya hash-nya yang disimpan, dan
  alamat yang hilang dipulihkan dengan menerbitkan yang baru. Alamat memakai
  origin yang sedang dibuka operator, jadi di balik proxy yang menulis ulang host
  ia harus diperiksa sebelum ditempel ke dasbor vendor;
- **karantina** peristiwa yang dilaporkan penyedia, disaring menurut status
  tinjauan (bawaan `pending`), berpaging keyset dengan kursor buram (`?cursor=`,
  tanpa offset), tiap baris ditandai tidak terautentikasi, penerima disamarkan,
  klik hanya sebagai host tautannya. **Konfirmasi ke daftar supresi** dan
  **Abaikan** (`POST /email/provider-events/{id}/review`) hanya ditawarkan kepada
  pemegang `provider_events.approve`, hanya untuk bounce atau berhenti
  berlangganan berstatus `pending`, dan masing-masing meminta konfirmasi. Bounce
  lunak di bawah ambang ditolak endpoint dan halaman menyebut alasannya;
- visibilitas adalah milik API: per akun lewat `canUseAccount(..., "viewer")`,
  sehingga tenant lain, akun yang ditugaskan ke orang lain dan akun di luar
  cakupan bisnis pemanggil tidak menyumbang callback maupun peristiwa. Registri
  kanal yang tidak dapat dimuat adalah "tidak tersedia", bukan daftar kosong;
  yang dimatikan menyatakannya. Fungsi aplikasinya
  `application/email-webhooks-screen.ts`.

**`/admin/email-queue`** (`email.message.read`; `email.message.cancel`
menggerbangi kontrol): antrean email keluar, terbaru lebih dulu, opsional per
status, berpaging keyset (kursor buram, pergantian filter membuangnya). Penerima
adalah kolom tersamar; alamat mentah tidak pernah dipilih. **Batalkan pesan**
hanya ditawarkan untuk `queued` dan `retry_wait`, status yang masih dapat
dibatalkan endpoint; baris lain menyatakan "Tidak dapat dibatalkan sekarang".
Pembatalan idempoten menurut status (ulangan adalah `409 NOT_CANCELLABLE`),
sehingga tidak mengirim `Idempotency-Key`. "Terkirim" berarti diterima penyedia,
bukan sampai.

**`/admin/email-senders`** mendapat **Pakai pengirim deployment sebagai
default**: `PUT /email/sender-policy` tenant-wide eksplisit dengan
`defaultSenderAccountId: null`. Ditawarkan hanya kepada pemegang
`sender_policy.configure`, saat routing menyala dan sebuah pengirim tenant sedang
menjadi default (jadi tidak pernah no-op), bukan kepada pemanggil yang terkurung
merek, dan berlaku untuk pesan berikutnya saja. "Pakai pengirim deployment" per
merek tidak ditawarkan; endpoint mendukungnya, halaman tidak.

Keputusan terbuka: apakah operator boleh melihat alamat pengirim utuh. Alamat
tetap **disamarkan** di semua layar (fail-closed; API tidak pernah
mengembalikannya) sampai maintainer memutuskan. Kirim uji terbatas ada di bagian berikut.

## Kirim uji (Issue #1521, tindak lanjut #1162)

`POST /api/v1/email/senders/{accountId}/test-send` memasukkan SATU pesan tetap ke
antrean sebagai pengirim Mailketing milik tenant yang siap, dan **Kirim email
uji** di `/admin/email-senders` menjalankannya. Tujuannya agar operator dapat
membuktikan "pengirim ini bisa mengirim" tanpa menulis email, dan bentuknya
dibuat agar tidak bisa dipakai untuk hal lain:

- **Izin:** kunci BARU, `email.senders.test` (`sql/468`, dideklarasikan di
  `module.ts`, ditegakkan route; `test` adalah aksi berisiko tinggi). Bukan
  `email.senders.use`: boleh memilih pengirim pengumuman tidak berarti boleh
  menembakkan email uji. Tenant yang sudah ada perlu
  `bun run identity-access:permissions:backfill` sebelum perannya memegangnya.
- **Siapa yang boleh dikirimi:** alamat login pemanggil SENDIRI (`login_identifier`
  identitas aktifnya), atau alamat dalam daftar izin tenant
  (`awcms_email_test_recipients`, hash BERKUNCI dan bentuk tersamar, tidak pernah alamatnya,
  terbatas tenant di bawah FORCE RLS). Selain itu satu jawaban
  `422 RECIPIENT_NOT_ALLOWED`, yang tidak mengatakan apakah alamat itu milik orang
  lain, tidak dikenal, atau sekadar tidak terdaftar.
- **Pengirim mana:** identitas pengirim terhubung dan terverifikasi milik tenant INI
  yang dioperasikan pemanggil menurut aturan `channel_accounts`, lolos putusan
  (`resolveEmailSender`) dan gerbang kesegaran (`evaluateEmailSenderHealth`) yang
  sama dengan dispatcher. Id tak dikenal, id tenant lain, pengirim yang tak bisa
  dioperasikan dan yang belum siap adalah satu jawaban `422 SENDER_UNAVAILABLE`.
- **Caranya:** satu baris outbox biasa (`category = template_key =
system.test_send`, `purpose = transactional`, `sender_selection = explicit`)
  dengan isi milik kode (`domain/email-test-send.ts`), bukan templat tenant, tanpa
  variabel. Tidak ada panggilan provider di dalam request. `email:dispatch`
  mengirimnya kemudian, dengan pemeriksaan ulang suppression dan gerbang
  kesehatan pengirim seperti pesan lain, dan hasilnya tampak di
  `/admin/email-queue`. Suppression sengaja TIDAK diputuskan saat enqueue, agar
  endpoint bukan oracle daftar suppression: penerima yang ditekan tetap masuk
  antrean lalu ditandai `suppressed`.
- **Pengaman:** `confirm: true` di body (`400` bila tidak; dialog UI menyebut
  pengirim dan penerima tersamar, tetapi endpoint-lah kontrolnya),
  `Idempotency-Key` wajib (replay menjawab respons tersimpan dan tidak mengirim
  lagi; hash request memuat hash penerima, tidak pernah alamatnya), orang yang
  masuk (kredensial mesin ditolak), paling banyak 3 uji per pengirim dan 10 per
  tenant per jam yang dihitung dari antrean di bawah advisory lock per tenant
  (`429 RATE_LIMITED`; uji yang dibatalkan tetap dihitung), dan baris audit pada
  `warning` hanya berisi id dan kode. Penerima mentah ada di baris antrean
  (dispatcher memerlukannya) dan tidak di tempat lain; respons dan baris audit
  hanya membawa bentuk tersamar atau tidak ada.
- **Layar:** kontrol hidup hanya untuk pemanggil pemegang kunci, saat pengirim
  tenant menyala, dan untuk pengirim yang siap sekarang; selain itu nonaktif
  beserta alasannya.

Keputusan terbuka: (1) Sistem tidak punya bendera "alamat login terverifikasi"
terpisah, jadi "alamat login terverifikasi sendiri" berarti login identifier
aktif pemanggil bila berupa alamat email. (2) Baris subjek disimpan dalam locale
default tenant saat enqueue; isi dirender dalam locale yang sama saat dispatch.

### Mengelola daftar penerima uji (Issue #1627)

Daftar izin pada bagian di atas punya permukaan pengelolaan sendiri, sehingga
operator tidak lagi menambah baris lewat SQL:

- **Route:** `GET /api/v1/email/test-recipients` (daftar, tersamar),
  `POST /api/v1/email/test-recipients` (`{ recipient }`) dan
  `DELETE /api/v1/email/test-recipients/{id}`. Di `/admin/email-senders`, bagian
  "Daftar penerima uji" (hanya untuk pemegang kunci) menampilkan alamat tersamar
  dengan **Hapus** dan formulir **Tambah**.
- **Izin:** `email.test_recipients.manage` (`sql/490`, dideklarasikan di
  `module.ts`, ditegakkan ketiga route; `manage` adalah aksi berisiko tinggi).
  Bukan `email.senders.test`: yang boleh menembakkan email uji tidak otomatis
  menentukan siapa yang boleh menerimanya. Tenant baru menerimanya pada `owner`;
  tenant lama menjalankan `bun run identity-access:permissions:backfill`
  (dry-run secara bawaan, `--commit` untuk menulis) sebelum role-nya memegangnya.
- **Pengaman:** `Idempotency-Key` wajib pada kedua mutasi (hash permintaan
  membawa hash pencarian BERKUNCI alamat, tidak pernah alamatnya), orang yang sedang
  masuk (kredensial mesin ditolak), paling banyak 25 alamat per tenant
  (`409 LIST_FULL`, dihitung di bawah advisory lock per tenant), menambah alamat
  yang sudah terdaftar adalah no-op (`200 alreadyListed`), dan penghapusan adalah
  DELETE keras dengan id tak dikenal, milik tenant lain, dan malformed menjadi
  satu `404`. Tiap perubahan menulis baris audit `warning` dengan id dan alamat
  TERSAMAR saja.
- **Grant:** `awcms_app` mendapat tepat INSERT dan DELETE pada
  `awcms_email_test_recipients` (SELECT sudah dipegang); UPDATE tetap dicabut
  karena baris tidak pernah diedit. FORCE RLS dan kebijakan isolasi tenant tidak
  disentuh. `security:readiness` mengunci himpunan persisnya
  (`RETIRED_TENANT_TABLE_PRIVILEGES`) dan `checkEmailTestRecipientsGrants`
  membuktikannya lewat perilaku sebagai `awcms_app`.
- **Keputusan tercatat:** tanpa step-up. ADR-0151 meminta step-up untuk
  pengelolaan kredensial; daftar ini tidak memuat kredensial, setiap pengiriman
  tetap butuh `email.senders.test`, konfirmasi wajib, dan batas laju, dan
  mutasi email saudaranya (kebijakan pengirim, callback webhook) tidak
  memakainya. Perubahan
  berikutnya yang menginginkan lebih dapat mendeklarasikan
  `requiresMfaEnrolment: true` pada izin ini (ADR-0141) tanpa migrasi.

## Progres realtime (Issue #1597, ADR-0178)

`GET /api/v1/email/progress` (snapshot, fallback polling) dan `GET /api/v1/email/progress/stream` (SSE, diotorisasi ulang tiap tick) memproyeksikan `awcms_email_messages` sebagai topik `email.delivery.progress`, di bawah izin `email.progress.read` (`sql/590`, terpisah dari `email.message.read`). Satu frame membawa hitungan per status selama tujuh hari terakhir dan, per pesan yang berubah, hanya id, status dan waktunya: tidak pernah alamat penerima (mentah, ter-mask atau hash), subjek, kunci atau variabel template, pengirim, business scope, nama atau id pesan provider, kategori, correlation id maupun teks galat. Hitungan dibatasi per status 10.000 (`countCap`; nilai sama dengan batas berarti "setidaknya"), masing-masing dihitung atas rentang indeks ber-LIMIT pada `awcms_email_messages_progress_status_idx`, sehingga satu tick paling banyak membaca tujuh kali batas entri indeks sebesar apa pun antreannya (`tests/integration/email-progress-query-budget.integration.test.ts`). `sql/590` menambah dua indeks dan dua trigger wake-hint (hanya INSERT dan perubahan STATUS; mati kecuali `awcms.realtime_wake = 'on'`); baca catatan kunci-nya sebelum menjalankannya pada antrean yang sibuk. Belum ada layar admin yang memakainya (`screensPending` pada descriptor).

**Keputusan terbuka (alternatif fail-closed dicatat).** Pesan boleh membawa business scope (`sql/346`). Tidak ada filter baris: `email.message.read` pun tidak membatasi baris dengan scope, dan topik ini menampilkan lebih sedikit daripada daftar itu. Pemegang `email.progress.read` karena itu melihat seluruh antrean tenant sebagai hitungan, id dan status. Bila pemilik memutuskan pemanggil yang dibatasi scope hanya boleh melihat baris scope-nya sendiri, polanya adalah `whatsapp.sender.progress` (filter baris pada hitungan, perubahan, daftar terbaru dan cursor); itu juga harus berlaku pada `GET /api/v1/email/messages`.

## Hash penerima berkunci (Issue #1663, ADR-0179)

Empat tabel menyimpan HASH alamat penerima, dan dua di antaranya tidak menyimpan
apa pun selain itu. Sebelum #1663 hash itu `sha256(lowercase(trim(alamat)))`:
tanpa kunci, sehingga kamus alamat yang mungkin dapat memulihkan alamat dari salinan
database atau cadangan, dan baris hanya-hash tidak pernah bisa dimigrasikan
belakangan. Kini hash itu `keyedHash(alamat, { purpose: "email.recipient", tenantId },
kunci)` (`domain/email-recipient-hash.ts`, pembantu bersama ADR-0137 bagian 2-3):
`keyId:hex` di bawah `EMAIL_RECIPIENT_HASH_KEYS`, terikat pada tenant dan satu
purpose yang dipakai bersama semua tabel `email` agar tetap bisa di-join.

**Keadaan (irisan 2b, perubahan ini).** Keempat kolom berkunci:
`awcms_email_messages.to_address_hash`, `awcms_email_suppression_list.recipient_hash`,
`awcms_email_provider_events.recipient_hash` dan
`awcms_email_test_recipients.recipient_hash`. Mereka saling join dengan kesetaraan,
jadi dipindah bersama. `tests/email-recipient-hash-coverage.test.ts` melarang setiap
berkas email menyebut ejaan tak berkunci (daftar pending-nya kosong dan hanya bisa
menyusut). `sql/840` melebarkan CHECK pada kolom provider event, yang dulu mengunci
bentuk tak berkunci.

- **Tulis berkunci, baca semua bentuk.** Setiap penulis menulis di bawah kunci
  PERTAMA cincin. Pencarian mencocokkan satu kandidat per kunci cincin (selalu
  sebanyak ukuran cincin, sehingga waktu tidak menunjukkan kunci mana yang menulis
  baris) DITAMBAH nilai tak berkunci pra-#1663, yang tetap ada di daftar kandidat
  selama baris semacam itu mungkin ada (ADR tidak menetapkan tanggal untuk daftar
  suppression). Penyaring suppression saat enqueue, pengikatan pesan oleh webhook,
  dan hitungan soft-bounce semuanya memakai daftar itu.
- **Upgrade saat disentuh, tanpa backfill.** Baris hanya-hash tidak menyimpan bahan
  untuk di-hash, jadi tidak ada job massal. Setiap kali aplikasi melihat alamat
  mentah dan menemukan alamat itu dalam bentuk lain, ia menulis ulang baris di bawah
  kunci aktif: daftar suppression dengan `UPDATE` (id, alasan, sumber tetap) pada
  penambahan manual ulang dan pada provider event, daftar izin penerima uji dengan
  DELETE dan INSERT (role request tidak punya UPDATE di sana, `sql/490`), kini untuk
  bentuk non-aktif APA PUN, bukan hanya yang tak berkunci (audit F-5 #1775), sehingga
  kunci lama bisa dipensiunkan secepat baris-barisnya tersentuh. Provider event tidak
  dapat diubah (`sql/379`) dan kedaluwarsa lewat retensi modul. Pesan antrean tidak
  pernah ditulis ulang: sifatnya sementara.
- **Batalkan-saat-suppress (ADR-0179 bagian 4.4).** `email:dispatch` tidak memegang
  cincin dan memeriksa ulang pesan antrean dengan membandingkan hash yang dibawa
  pesan dengan hash yang dibawa suppression. Kesetaraan itu hanya bukti "alamat yang
  sama" selama alamat punya satu bentuk, sehingga transaksi yang menambah atau
  meng-upgrade suppression juga menandai `suppressed` setiap pesan antrean alamat itu
  di bawah bentuk APA PUN yang diblokir suppression, menurut aturan purpose dispatcher
  sendiri (`suppressionBlocksPurpose`: entri `unsubscribed` atau laporan provider
  membiarkan surel `security` yang mengantre; entri operator manual, bounced, atau
  complained menghentikannya). Setiap enqueue juga memeriksa setiap bentuk, dan
  kesetaraan dispatcher tetap sebagai lapis cadangan. Satu celah tersisa dan dicatat:
  suppression yang ditulis rilis LAMA saat rolling deploy membawa bentuk tak berkunci
  dan tidak terlihat oleh kesetaraan dispatcher baru; kosongkan antrean (atau deploy
  sekali jalan) saat merotasi. Urutannya ada di
  [`email-recipient-hash-rotation-runbook.md`](../../../docs/awcms/email-recipient-hash-rotation-runbook.md).
- **Gagal tertutup, dan wujudnya.** Tanpa cincin yang dapat dipakai: penulisan
  suppression `503 KEY_RING_UNAVAILABLE`; `POST /email/announcements` dan
  pratinjaunya 503 yang sama; callback provider 503 (provider mencoba lagi); review
  event 503 bila harus menurunkan alamat. Jalur auth, workflow, dan newsletter tidak
  pernah membocorkannya: mereka mencatat `email.recipient_ring.unavailable` dan tidak
  mengantrekan apa pun (seperti tenant tanpa template aktif). Pengiriman uji ditolak
  dengan `RECIPIENT_NOT_ALLOWED` yang seragam, **termasuk login pemanggil sendiri**
  (baris antrean memerlukan hash berkunci; dulu ia dikecualikan karena tidak ada yang
  di-hash). ADR-0179 bagian 4.5 membolehkan surel `security` tetap menyimpan nilai tak
  berkunci tanpa cincin; pemilik MENCABUT pengecualian itu (keputusan 2026-12-07,
  bagian 4.5 dipersempit): surel `security` gagal tertutup seperti purpose lain dan
  tidak pernah ada hash tak berkunci baru yang ditulis. `config:validate` gagal di
  produksi dan MEMPERINGATKAN di tempat lain bila `EMAIL_ENABLED=true` tanpa cincin.
- **Mengonfirmasi event yang alamatnya sudah hilang.** Review menurunkan alamat dari
  pesan yang diikat event (diterima hanya bila salah satu bentuknya sama dengan hash
  tersimpan event) atau, bila tidak ada, dari hash event sendiri bila berkunci di
  bawah kunci AKTIF (yang pertama di cincin; audit M-1 #1828). Hash kunci lama hanyalah
  satu dari beberapa bentuk alamat: setelah rotasi (`k2,k1`), suppression yang ditulis
  di bawah `k1` saja akan membiarkan surel yang diantrekan di bawah `k2` terkirim ke
  alamat ter-suppress. Event yang dicatat sebelum irisan ini dengan hash tak berkunci,
  atau di bawah kunci lama, yang pesannya sudah dibersihkan tidak punya keduanya:
  menegaskannya akan menulis hash tak berkunci (atau parsial) BARU, sehingga ia `409
ADDRESS_UNAVAILABLE` dan operator menambahkan alamat itu manual (`POST
/email/suppressions`), yang mengunci-nya di bawah kunci aktif dan membatalkan setiap
  bentuk antrean.
- **Siapa memegang cincin.** Cincin dibaca di SATU berkas
  (`domain/email-recipient-ring-env.ts`) yang hanya diimpor composition root; kode
  hashing me-resolve-nya dari sumber yang dipasang root
  (`domain/email-recipient-ring-source.ts`, bentuk sumber extension-point ADR-0164).
  Root-nya `src/middleware.ts` dan job yang mengantrekan surel. Ini disengaja: impor
  malas adapter workflow oleh `hr_workforce` menaruh kode enqueue di closure impor
  setiap skrip yang memuat registri modul, sehingga berkas yang sekadar MENYEBUT
  variabel itu akan membuat tujuh puluhan job tampak sebagai pemegang (dan
  memberi mereka cincin). `email:dispatch` tidak memasang sumber dan mengimpor
  `application/suppression-index.ts`, yang tidak mengimpor apa pun dari cincin
  (sejak Issue #2062 ia mengimpor satu modul bebas-kunci, `domain/hash-list-param.ts`,
  untuk bentuk yang diambil daftar hash dalam kueri; berkas itu tidak mengimpor
  apa pun, dan uji cincin memeriksanya). Job
  yang mengantrekan tanpa memasang sumber gagal tertutup dengan baris log, tidak
  pernah dengan hash tak berkunci; `tests/email-recipient-ring-source.test.ts`
  menahan kedua arah ke kode, dan juga bahwa `src/middleware.ts` MEMANGGIL pemasangan
  itu (preload tes memasang cincin acak, sehingga panggilan yang terlupa akan tetap
  hijau). Ketiga job pengantre menjalankan PREFLIGHT lebih dulu
  (`emailRecipientRingPreflightRefusal`, audit M-2 #1828): dengan `EMAIL_ENABLED=true`
  tanpa cincin yang dapat dipakai, ia mencatat satu baris
  (`email.recipient_ring.preflight_failed`, tanpa rahasia) dan keluar nonzero, karena
  port workflow menjawab "queued: 0" dan pemanggilnya akan membacanya sebagai
  "selesai" lalu menghabiskan pekerjaan yang hanya menunggu cincin
  (`tests/email-recipient-ring-preflight.test.ts`).
- **Pengiriman uji ke alamat ter-suppress** menjawab `202` dengan status SEBENARNYA
  baris itu, `suppressed`, bukan `queued` (audit L-3 #1828): penjaga mencatat pesan
  sebagai suppressed dan tidak ada yang akan dikirim.
- **Rotasi.** Tambahkan `k2` di depan cincin dan deploy: baris baru memakai `k2`,
  pencarian mencocokkan semua. Baris tanpa nilai mentah tidak dapat di-key ulang,
  sehingga key id dipensiunkan hanya ketika `security:readiness` ("Email recipient
  hashes are all under a key id in the ring") tidak menunjukkan baris padanya, di
  database maupun cadangan yang masih disimpan (ADR-0137 bagian 2). Pemeriksaan itu
  GAGAL bila ada baris pada key id yang tidak ada di cincin (suppression yang diam-diam
  berhenti menyuppress), bila sebuah id dipakai ulang untuk bahan berbeda (probe bahan
  atas outbox, satu-satunya tabel yang masih punya alamat), bila ada baris berkunci
  tanpa cincin, dan di produksi dengan email aktif tanpa cincin; ia LULUS dengan
  hitungan legacy dan non-aktif dalam buktinya. Daftar izin penerima uji dan provider
  events bersifat sementara dan hilang karena dipakai atau karena retensi; daftar
  suppression tanpa batas waktu (keputusan pemilik 2).
- **Idempotensi (audit F-4 #1775).** Hash permintaan `POST /email/test-recipients`
  dan pengiriman uji membawa alamat TERNORMALISASI, bukan hash penerima: yang
  tersimpan adalah HMAC di bawah `IDEMPOTENCY_HMAC_SECRET`, dan hash berkunci di sana
  berubah pada setiap rotasi sehingga pemutaran ulang kunci lama menjawab 409.

### Keputusan terbuka irisan ini

- **Surel security tanpa cincin: DIPUTUSKAN (pemilik, 2026-12-07).** ADR-0179 bagian
  4.5 dulu membolehkan surel `security` tetap terkirim, menyimpan nilai tak berkunci,
  bila cincin tak dapat dipakai. Pemilik mencabut pengecualian itu: surel `security`
  tetap gagal tertutup (tidak diantrekan, dicatat, tidak pernah dibocorkan) dan
  `config:validate` memperingatkan di luar produksi, gagal di produksi. Biayanya,
  reset sandi atau undangan tidak diantrekan pada deployment yang cincinnya hilang,
  diterima.
- **Batas waktu bertanggal untuk tabel sementara: SELESAI (pemilik, 2026-12-09, Issue
  #1829, `sql/735`).** Provider events sudah hilang lewat retensi modul; daftar izin
  penerima uji kini hilang 180 hari setelah `created_at` lewat `email:queue:purge`
  (`awcms_worker`, hanya SELECT dan DELETE; juga dalam `--dry-run`-nya), dengan lantai
  DATABASE 30 hari: policy RESTRICTIVE `FOR DELETE TO awcms_worker` dan trigger BEFORE
  DELETE berkunci worker (`pg_has_role(current_user, 'awcms_worker', 'USAGE')`, jadi anggota role itu ikut terikat, superuser dikecualikan) menolak baris yang lebih muda, dan trigger BEFORE INSERT
  menjepit `created_at` di masa depan ke jam database, sehingga tak satu pun role dapat
  menggeser jam yang menjadi landasan lantai (worker tak punya INSERT maupun UPDATE;
  role request tak punya UPDATE). Role request tetap menghapus baris dengan usia berapa
  pun lewat `DELETE /email/test-recipients/{id}`. Administrator menambahkan kembali
  alamat yang masih dibutuhkan setelah 180 hari. Policy dan kedua badan trigger di-pin
  persis oleh `security:readiness`, yang cek tersendirinya ("Email test-recipient
  allowlist retention") juga memprobe role worker sungguhan dalam transaksi yang
  di-rollback (INSERT, UPDATE dan TRUNCATE ditolak, anggota role itu terikat pada lantai). Matriks grant worker/setup-nya juga menolak TRUNCATE, TRIGGER dan REFERENCES sebagai kelebihan, dan `email:queue:purge` mencatat `email.queue_purge.not_worker_role` bila berjalan sebagai role lain. `awcms_email_test_recipients` karenanya bukan lagi pengecualian
  bounded-by-design dari gerbang cakupan lifecycle: ia punya descriptor `dataLifecycle`
  (`email.test_recipients`, legal hold berlaku).
- **Dedupe provider event lintas rotasi (audit L-2 #1828, diperbaiki di #1829).** KUNCI
  dedupe event click atau unsubscribe memuat hash aktif, sehingga rotasi dalam satu
  hari UTC dulu membiarkan satu duplikat masuk. Intake kini mencari (akun, tipe, hari)
  yang sama di SETIAP bentuk hash penerima sebelum menyisipkan dan menghitung temuan
  sebagai `duplicate`, jadi tak ada baris kedua dan tak ada kuota pending ekstra.
- **Surel antrean di bentuk lama (residu M-1, #1829).** Mengonfirmasi event berkunci
  AKTIF yang pesannya sudah dipurge kini memindai surel antrean tenant (paling banyak
  `EVENT_QUEUE_SCAN_LIMIT` = 5000 baris; lebih dari itu `409 ADDRESS_UNAVAILABLE`) dan
  menambah setiap bentuk yang dibawa alamat antrean yang bentuk aktifnya sama dengan
  event, sehingga penjaga cancel menjangkau baris `k1` dan legacy.
- **Audit penjaga (#1829).** `suppression_created`,
  `email_provider_event.confirmed` dan `.auto_confirmed` membawa `cancelledMessages`;
  penambahan yang mendapati alamat sudah terdaftar tetapi tetap membatalkan surel
  antrean mencatat `suppression_queue_cancelled`. Angkanya tak pernah muncul di body
  respons.
- **Satu penulis, lintas repo (L-4, #1829).** `tests/email-recipient-table-writers.test.ts`
  mendaftar satu-satunya berkas di `src/` dan `scripts/` yang boleh `INSERT` outbox,
  ledger event provider, atau `INSERT/UPDATE` daftar suppression; berkas terdaftar yang
  berhenti menulis juga gagal.
- **Daftar rahasia asing cincin lain (F-3, #1829).** Cincin `crm_leads`,
  `website_engagement`, dan identifier-protection kini menurunkan "tidak boleh berbagi
  material kunci dengan" dari setiap aturan `secret: true`, seperti cincin surel.
- **Residu yang diterima (L-1): DITERIMA pemilik (2026-12-09, Issue #1829).** Hash
  request idempotency memuat alamat ternormalisasi di bawah `IDEMPOTENCY_HMAC_SECRET`
  yang dibawa setiap job; ia hanya memberi keanggotaan biner, dan hanya selama retensi
  baris idempotency. Dicatat di ADR-0179 dan di runbook bagian 5. Tanpa perubahan kode.
- **Rahasia yang tak terlihat daftar rahasia-asing (#1829).** `PUSH_VAPID_PRIVATE_KEY`,
  `PUSH_FCM_CREDENTIALS_BASE64`, `WHATSAPP_FONNTE_TOKEN` dan `WHATSAPP_META_ACCESS_TOKEN`
  kini `secret: true`, sehingga setiap cincin diperiksa terhadapnya. Perbandingan juga
  membaca rahasia asing sebagai HEX dan sebagai byte UTF-8 mentah
  (`foreignKeyMaterialOf`), bukan hanya base64: rahasia hex yang memuat byte sebuah
  cincin, atau token yang dipakai ulang sebagai kunci cincin, kini ditolak.

## Retensi dan pembatasan pemrosesan (Issue #2463, ADR-0203)

`email:queue:purge` menahan pesan yang sudah selesai dan percobaan kirim milik orang yang
pemrosesannya dibatasi, atau diminta dibatasi, sampai permintaannya berakhir. Baris menyebut
alamat dan tidak menyebut orang, jadi purge mencocokkan `to_address`, tanpa spasi tepi dan
dalam huruf kecil, dengan identitas login dan identifier email profil tersebut. Surel ke
alamat yang tidak lagi dimiliki orangnya tidak ditemukan. Surel ke alamat bersama disimpan
lebih lama. Event provider dan penerima uji kirim tetap dihapus menurut umur. Dry run
memakai syarat yang sama.

## Perilaku saat nonaktif / offline-LAN

`EMAIL_ENABLED=false` tidak boleh menghentikan aplikasi atau jalur bisnis apa
pun. `dispatchEmailQueue` langsung kembali tanpa mengklaim baris apa pun — bukan
"coba lalu gagal", ia memang tidak mencoba. Pesan yang mengantre diproses pada
jalannya berikutnya begitu modulnya diaktifkan.

## Subset yang diport / pembuangan disengaja vs awcms-mini

- Alur reset kata sandi (`/api/v1/auth/password/*`) tinggal di
  `identity_access` di mini dan **bukan** bagian dari port modul email ini —
  kontrak outbox tersedia baginya untuk meng-enqueue ketika alur itu diport.
- `GET /api/v1/reports/email-health` dan gerbang konfigurasi provider
  `security:readiness` **dibuang** di sini — modul `reporting` dan skrip
  `security:readiness` belum ada di repo ini. Data setaranya tersedia lewat
  `GET /api/v1/email/messages?status=...`.
- Uji integrasi terhadap PostgreSQL hidup bukan bagian dari suite pengujian repo
  ini; uji yang diport adalah uji unit domain-murni.

## Skill terkait

`awcms-integration` (outbox/coba ulang/circuit breaker), `awcms-sensitive-data`
(normalisasi/hash/masking), `awcms-idempotency`, `awcms-abac-guard`,
`awcms-audit-log`.

## Runtime Bun email / status UI terencana

`bun run email:dispatch` sudah berupa worker antrean Bun melalui API provider di luar transaksi DB. Kampanye/Mailketing multi-akun dan status real-time mendatang wajib memakai Bun; WebSocket/SSE hanya untuk tampilan progres, bukan mengirim email. [Standar runtime](../../../docs/awcms/bun-delivery-realtime-runtime.id.md).

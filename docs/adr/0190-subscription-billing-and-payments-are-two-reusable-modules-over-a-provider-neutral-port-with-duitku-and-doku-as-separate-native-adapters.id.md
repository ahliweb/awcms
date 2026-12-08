🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0190-subscription-billing-and-payments-are-two-reusable-modules-over-a-provider-neutral-port-with-duitku-and-doku-as-separate-native-adapters.md)

<!-- i18n-source-hash: sha256:87dd936e64bd9573351a4654b51789142b88ab0caf0ed6d075b9691e0d72a8b1 -->

# ADR-0190 — Subscription billing dan pembayaran adalah dua modul yang dapat dipakai ulang di atas port netral-penyedia, dengan Duitku dan DOKU sebagai adapter native yang terpisah

- **Status:** Diusulkan
- **Tinjauan:** menunggu pemilik. Perubahan ini hanya dokumen: tanpa kode, migrasi, OpenAPI, AsyncAPI, permission, atau entri registry modul. Ini adalah dokumen admisi yang dibutuhkan gerbang 9 alur lintas-portofolio sebelum apa pun dibangun; **ia tidak mengklaim bahwa kapabilitas billing atau pembayaran sudah ada**, dan ia bukan persetujuan gerbang 9.
- **Tanggal:** 2026-12-09
- **Pengambil keputusan:** ahliweb (pemilik), menunggu. Pertanyaan terbuka ada di "Keputusan pemilik".
- **Terkait:** Issue [#1857](https://github.com/ahliweb/awcms/issues/1857) (admisi ini; irisan 1), isu batas konsumen di repo OMES (`ahliweb/omes#432`), [ADR-0006](0006-offline-first-sync-outbox.id.md) (penyedia dipanggil di luar transaksi DB, lewat outbox), [ADR-0013](0013-extension-layers-and-boundary-model.id.md), [ADR-0053](0053-platform-scoped-permissions.id.md), [ADR-0055](0055-development-confined-to-awcms-and-awcms-astro.id.md), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.id.md), [ADR-0070](0070-peran-keluarga-awcms-astro-memikul-publik-dan-admin-user.id.md), [ADR-0073](0073-suspension-is-a-service-state-not-a-login-state.id.md), [ADR-0074](0074-push-delivery-is-a-second-outbox.id.md) (outbox milik domain), [ADR-0084](0084-an-entitlement-refuses-it-never-grants.id.md) (entitlement menolak, tidak memberi; tangga subscription), [ADR-0127](0127-generic-jurisdiction-neutral-tax-calculation-module.id.md) (snapshot pajak), [ADR-0128](0128-generic-procurement-supplier-receiving-transfer-module-admission.id.md) (state machine dokumen sebagai trigger database; approval lunak), [ADR-0134](0134-descriptor-declared-domain-event-consumers.id.md), [ADR-0137](0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md) (enkripsi field, hashing berkunci), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) (rahasia per akun, token callback), [ADR-0169](0169-integration-hub-admission-is-unimplemented-and-the-provider-boundary-already-lives-in-domain-owned-ports-and-outboxes.id.md) (tanpa integration hub; port dan outbox milik domain), dan kontrak outcome penyedia ([`docs/awcms/provider-outcome-contract.id.md`](../awcms/provider-outcome-contract.id.md), Issue #1410; #1411 dan #1412 sudah ditutup).

## Konteks

Operator yang menjual layanan hosting ke tenant, dan tenant yang menjual ke pelanggannya sendiri, sama-sama butuh: katalog, harga yang berubah tanpa menulis ulang sejarah, invoice, periode langganan, cara dibayar di Indonesia (hosted checkout, virtual account, e-wallet, QR), dan cara mengetahui kemudian apa yang sebenarnya terjadi. Keluarga ini belum punya satu pun saat runtime. Diverifikasi pada `origin/main` (`9feb25453`):

- **Status langganan ada; uangnya tidak.** `awcms_tenant_subscriptions` (`sql/109`) memuat `trialing -> active -> past_due -> grace -> suspended -> cancelled`. `subscription-lifecycle-job` menurunkannya menurut tanggal dan tidak pernah menaikkan, karena "memulihkan layanan adalah peristiwa pembayaran, bukan peristiwa jam" (ADR-0084). Tidak ada yang mencatat peristiwa pembayaran itu. `awcms_plans` dan `awcms_entitlements` bersifat global; `requiresEntitlement` dideklarasikan satu modul (`tenant_domain`) dan hanya-menolak oleh gerbang (`access:entitlement:deny-only:check`).
- **Tidak ada modul bukti pembayaran, commerce, finance, atau ledger.** Tidak ada modul `commerce` dan tidak ada tabel bukti pembayaran di `src/` atau `sql/` (dicari). Satu-satunya port posting adalah `InventoryLedgerPort`. Tidak ada buku besar, bagan akun, atau jurnal. Isu menyebut "commerce payment proof" dan "posting ports"; **untuk yang pertama tidak ada yang dapat dipakai ulang**, dan untuk yang kedua hanya ada stok.
- **Tidak ada penomoran dokumen.** `document_infrastructure` (ADR-0017) berstatus `Accepted` tetapi belum diimplementasikan; tidak ada layanan counter tanpa celah atau per-seri.
- **Yang ada dan cocok:** `tax` (profil aturan berversi, quote tanpa status, snapshot final yang immutable), pola outbox per domain (email, WhatsApp, push, sosial: ADR-0006, ADR-0074), runtime domain event dan consumer yang dideklarasikan descriptor (ADR-0134), `workflow_approval`, helper idempotency (`src/modules/_shared/idempotency.ts`, `Idempotency-Key`), descriptor `data_lifecycle`, ring enkripsi field dan hashing berkunci bersama (`src/lib/security/field-encryption.ts`, ADR-0137), `SecretStorePort` per akun dan token callback webhook opak (`channel_accounts`, `src/modules/_shared/channel-webhook-token.ts`), pola rute webhook publik (`/api/v1/whatsapp/webhooks/meta/{token}`: mati berarti 404, dua bucket rate limit sebelum pekerjaan database, body mentah dibatasi, verifikasi waktu-konstan, satu 401 seragam, dedupe receipt atomik), daftar bebas-sesi turunan (`x-awcms-session-free` di fragmen OpenAPI modul, di-generate menjadi `SESSION_FREE_BODY_ENDPOINTS`) dan taksonomi outcome murni (`src/lib/integration/provider-outcome.ts`, yang belum dipanggil adapter live mana pun).
- **`awcms-mini` dan `awcms-micro` adalah arsip** (ADR-0055). Tidak ada yang di-port di sini; semuanya dibangun di sini dengan admisi ini.

Payment gateway adalah tempat klasik ledger kedua, jalur otorisasi kedua, dan redirect yang dipercaya menyusup. ADR ini ada untuk menetapkan batas **sebelum** skema ditulis.

## Keputusan

### 1. Dua modul, satu port

- **`payments`** (modul domain, kategori ERP/integrasi) memiliki **port pembayaran** netral-penyedia, akun merchant (per tenant, per penyedia, per lingkungan), payment attempt, **inbox** event penyedia, **outbox** untuk panggilan penyedia, record settlement dan refund, dan **rekonsiliasi**. Ia tidak tahu apa pun tentang invoice atau langganan: sebuah payable adalah `(payableKind, payableId, amountMinor, currency)` opak yang diberikan konsumen lewat port.
- **`billing`** (modul domain) memiliki **katalog** layanan, **versi harga**, **billing profile**, **invoice** dan **credit note**, **langganan/periode**, dan **usage/metering**. Ia bergantung pada `payments` lewat port dan pada `tax` untuk snapshot.
- Kontrak netral berada di `src/modules/_shared/ports/` (tanpa impor modul), seperti `CrmFollowUpStopPort` (ADR-0187). `payments` **menyediakan**-nya; `billing` **mengonsumsi**-nya. Booking atau modul commerce kelak dapat mengonsumsi port yang sama tanpa menyentuh billing. Direkomendasikan; alternatifnya (satu modul) ada di "Opsi yang ditolak" dan menjadi Keputusan pemilik 1.
- Keduanya dikirim `experimental` dan **mati** (flag), tanpa lalu lintas penyedia live sampai ada gerbang sandbox yang disetujui terpisah.

### 2. AWCMS otoritatif; OMES dan Astro adalah klien

AWCMS memegang setiap status di bawah. OMES hanya menyediakan bukti host dan job bertipe, dan tidak menjalankan penerima atau ledger sendiri. `awcms-astro` mengonsumsi BFF/API terbatas untuk checkout dan halaman pelanggan dan tidak pernah memegang rahasia penyedia, tanda tangan, atau vonis. Redirect kembali ke halaman merchant **tidak pernah** menjadi bukti pembayaran (bagian 6).

### 3. Matriks reuse

Baris menyatakan siapa pemilik apa; "reuse" berarti tidak dibuat salinan kedua.

| Perihal                                           | Pemilik / mekanisme                                                                                 | Keputusan                                                                                                                                                                                                                                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tangga status langganan, plan, entitlement        | `identity_access` (ADR-0084)                                                                        | Reuse. Billing tidak pernah menulis `awcms_tenant_subscriptions` langsung (Q2). Pembayaran terkonfirmasi meminta `identity_access` lewat port untuk menaikkan langganan; job lifecycle tetap hanya menurunkan.                                                                           |
| Entitlement                                       | chokepoint `identity_access`                                                                        | Reuse. Hanya-menolak: status belum bayar boleh menolak, tak ada yang di sini boleh memberi. Tak ada jalur permission baru.                                                                                                                                                               |
| Otorisasi                                         | `authorizeInTransaction` (ADR-0063)                                                                 | Reuse. Setiap handler; permission baru di-seed migrasi; ABAC default-deny; tanpa jalan pintas `.all`.                                                                                                                                                                                    |
| Pajak dan snapshot harga                          | `tax` (finalise menjadi snapshot immutable)                                                         | Reuse. Baris invoice menyimpan id snapshot plus salinan nominal; aturan boleh berubah kemudian. Ekspor Coretax/e-Faktur di luar scope.                                                                                                                                                   |
| Penomoran invoice                                 | belum ada (`document_infrastructure`, ADR-0017, belum diimplementasikan)                            | **Celah.** Counter lokal modul per-(tenant, seri, periode) di bawah row lock saat finalise, di balik seam `InvoiceNumberAllocator` agar ADR-0017 dapat menggantikannya (Q3).                                                                                                             |
| Buku besar / posting                              | belum ada (hanya `InventoryLedgerPort`)                                                             | **Celah, tidak diisi.** Billing menyimpan **sub-ledger fakta** pembayaran/piutang (append-only) dan membuka port posting kelak; ia tidak menjadi buku besar akuntansi (tanpa bagan akun di sini).                                                                                        |
| Immutability dokumen final                        | pola procurement (ADR-0128): state machine sebagai trigger database                                 | Reuse pola. Invoice final, credit note, dan pembayaran settled immutable; koreksi adalah credit note atau baris reversal baru.                                                                                                                                                           |
| Panggilan penyedia                                | outbox milik `payments` (ADR-0006, ADR-0074, ADR-0169)                                              | Reuse pola; outbox `payments` **baru**, tidak pernah panggilan di dalam transaksi DB, tidak pernah outbox domain-event generik (pelajaran visibilitas ADR-0077 berlaku untuk cursor).                                                                                                    |
| Domain event                                      | runtime domain event, AsyncAPI                                                                      | Reuse. Event kanonik `awcms.payments.*` / `awcms.billing.*` dipancarkan **hanya setelah** autentikasi dan pengikatan. Payload hanya id, nominal, dan kode.                                                                                                                               |
| Idempotency                                       | helper `Idempotency-Key`                                                                            | Reuse. Wajib pada setiap mutasi uang (buat payable/attempt, refund, credit note, pembayaran manual, void) dengan hash request kanonik.                                                                                                                                                   |
| Audit dan redaksi                                 | audit log + `redaction.ts`                                                                          | Reuse. Aksi high-risk diaudit pada `warning`; tanpa data pembayar, payload mentah penyedia, tanda tangan, atau rahasia di baris mana pun.                                                                                                                                                |
| Rahasia                                           | ring `field-encryption.ts`; pola `SecretStorePort`                                                  | Reuse ring dan pola referensi opak. Kredensial merchant disimpan terenkripsi, diikat sebagai AAD ke tenant/baris/purpose, di-resolve hanya di dalam panggilan dispatcher/verifier. Apakah store diperluas atau dibuat saudaranya **perlu diverifikasi** (enum purpose-nya khusus kanal). |
| Ingress webhook                                   | pola rute webhook whatsapp; token callback opak                                                     | Reuse pola; satu rute per penyedia; token di path me-resolve tenant dan akun, tidak pernah payload. Dideklarasikan `x-awcms-session-free` di fragmen modul agar daftar ter-generate tetap satu-satunya daftar.                                                                           |
| Rate limit, batas body                            | `checkSharedRateLimit`, `refundSharedRateLimit`, `resolveClientIp`, `request-body-limit`            | Reuse. Bucket per-alamat pra-verifikasi yang tidak berkunci nilai pilihan penyerang; bucket per-(tenant, alamat); body mentah dibatasi.                                                                                                                                                  |
| Approval refund / pembayaran manual / credit note | `workflow_approval`                                                                                 | Reuse, lunak dan fail-closed seperti ADR-0128: ambang terkonfigurasi tanpa workflow terjangkau menolak.                                                                                                                                                                                  |
| Retensi, DSAR, lifecycle                          | descriptor `data_lifecycle`, `subjectData`                                                          | Reuse; descriptor di migrasi yang sama dengan tiap tabel.                                                                                                                                                                                                                                |
| Kosakata kegagalan                                | taksonomi `provider-outcome` (#1410)                                                                | Reuse; bagian 8.                                                                                                                                                                                                                                                                         |
| Layar admin, navigasi                             | Astro `/admin/*` di repo ini ([ADR-0051](0051-admin-screens-consolidated-in-awcms.id.md), ADR-0070) | Layar admin SISTEM di sini. Checkout dan portal pelanggan boleh berada di `awcms-astro` terhadap API terbatas (ADR-0070).                                                                                                                                                                |

### 4. Model data usulan (tanpa SQL)

Semua tenant-scoped, RLS `FORCE`, FK tenant komposit, `timestamptz`, uang sebagai bilangan bulat satuan minor. Tanpa float, tanpa `numeric` untuk uang.

`billing`:

- **service_item** (entri katalog: kode, jenis recurring/sekali/metered, status; soft delete hanya selama belum direferensikan).
- **price_version** (append-only: item, mata uang, `unit_amount_minor`, interval, jendela berlaku setengah-terbuka dan tak tumpang-tindih lewat exclusion constraint, kategori pajak). Harga tidak pernah diedit; perubahan adalah versi baru.
- **billing_profile** (pelanggan: nama legal, alamat, id pajak diklasifikasikan `sensitive` dan dimasking seperti ADR-0128, tautan opsional ke `profile_identity`).
- **subscription** dan **subscription_period** (satu baris per periode dengan versi harga dan snapshot pajak yang dipakai; tautan ke `awcms_tenant_subscriptions` hanya referensi untuk kasus operator-menjual-ke-tenant).
- **invoice** dan **invoice_line** (status `draft -> open -> paid | void`; finalisasi mengalokasikan nomor dan membekukan baris; `paid` diturunkan dari alokasi settled, tidak pernah diset handler; `uncollectible` sengaja tidak ada di v1) dan **credit_note** (kompensasi, merujuk invoice, nomor sendiri).
- **usage_event** (metering append-only dengan kunci idempotency sumber; diagregasi menjadi baris saat tutup periode).

`payments`:

- **merchant_account** (tenant, penyedia, lingkungan `sandbox|live`, referensi rahasia, flag kapabilitas: hosted checkout, status inquiry, refund, recurring; kapabilitas default **mati** dan dinyalakan per akun setelah validasi).
- **payable** (referensi opak dari konsumen: jenis, id, nominal, mata uang; unik per tenant menurut kunci konsumen).
- **payment_attempt** (payable, akun, referensi order penyedia, nominal, mata uang, kedaluwarsa yang diminta, kedaluwarsa yang dilaporkan penyedia; status menurut bagian 7; referensi penyedia disimpan, tidak pernah instrumen pembayar).
- **provider_event_inbox** (tenant, akun, penyedia, hash body mentah persis, id event/request penyedia, hasil verifikasi, waktu terima; unik pada kunci dedupe; body disimpan hanya selama rekonsiliasi membutuhkannya, diredaksi, retensi lewat descriptor).
- **payment_outbox** (panggilan create-checkout, status-inquiry, refund: lease klaim, jumlah percobaan, jenis outcome).
- **settlement** (apa yang dinyatakan penyedia telah di-settle, terpisah dari status pembayaran) dan **refund** (permintaan, referensi approval, outcome).
- **reconciliation_item** (attempt belum terselesaikan, pembayaran terlambat, pembayaran ganda, selisih nominal, event yatim; pemilik dan resolusi; riwayat append-only).
- **allocation** (pembayaran ke invoice, append-only; satu-satunya yang dapat membuat invoice `paid`).

### 5. Cakupan PCI dan data sensitif

Hanya hosted checkout. AWCMS **tidak pernah menerima, menyimpan, atau mencatat PAN, CVV, masa berlaku, token kartu, kredensial bank, atau PIN dompet**. Pelanggan memasukkan data instrumen di halaman penyedia. Payload yang tak terduga memuat field semacam itu ditolak dan field-nya dibuang sebelum disimpan; log dan baris audit hanya membawa referensi penyedia dan identifier termasking. Payload penyedia tidak pernah masuk konteks AI atau log. Rahasia merchant berupa referensi plus ciphertext terenkripsi; ring kunci yang hilang gagal tertutup tanpa fallback plaintext. Postur PCI DSS yang diharapkan (kelas SAQ A untuk alur hosted yang sepenuhnya dialihkan) adalah **asumsi yang harus dikonfirmasi dengan acquirer dan nasihat kepatuhan pemilik**, bukan klaim di sini. UU PDP berlaku untuk nama, e-mail, dan telepon pembayar: itu data subjek data, diklasifikasikan, retensinya lewat descriptor, dan tercakup registry DSAR.

### 6. Kepercayaan webhook: autentikasi, lalu ikat, lalu kanonisasi

Untuk tiap penyedia, **verifier native adalah kode terpisah** (tanpa "HMAC generik" bersama):

1. Mati berarti 404. Dua bucket rate limit sebelum pekerjaan database. Body mentah dibaca sebagai byte dan dibatasi.
2. Resolve tenant dan akun merchant dari token path opak (hash dibandingkan waktu-konstan), tidak pernah dari payload.
3. Verifikasi tanda tangan native penyedia atas body mentah persis; setiap penolakan adalah satu 401 seragam, dihitung di bucket denial. Jendela timestamp diterapkan bila penyedia memberi timestamp (nilai jendela adalah desain kita sendiri; toleransi kedua penyedia tidak terdokumentasi, lihat hal tak terverifikasi).
4. Baru sekarang parse dan **ikat**: identitas merchant/client di payload harus sama dengan akun, referensi order penyedia harus me-resolve ke attempt milik tenant itu, nominal dan mata uang harus sama dengan attempt, dan lingkungan harus cocok. Ketidakcocokan apa pun menjadi `reconciliation_item`, bukan perubahan status.
5. **Dedupe durable** di transaksi yang sama di bawah advisory lock pada (tenant, akun, kunci dedupe) sehingga pengiriman identik bersamaan menghasilkan satu efek; pengulangan dijawab 2xx tanpa efek kedua.
6. Event `payments` kanonik dipancarkan dari baris inbox, hanya maju, dan alokasi invoice mengambil row lock invoice dan memeriksa nominal **sisa** (aman konkurensi: dua pembayaran untuk satu invoice tidak dapat sama-sama menandainya lunas).
7. Balas 2xx cepat; pekerjaan lambat berjalan setelah commit.

Redirect, URL kembali, dan callback sisi klien hanya memicu **status inquiry** lewat outbox; tidak pernah menandai sesuatu lunas.

### 7. Status yang terpisah

Empat kolom status independen, masing-masing dengan transisi yang ditegakkan database: **billing** (invoice: `draft/open/paid/void`), **payment attempt** (`created -> pending -> paid_authoritative | expired | cancelled | failed_confirmed`, plus `unknown`), **settlement** (`not_settled -> settled -> refunded/partially_refunded`), dan **entitlement** (milik `identity_access`, hanya-menolak). Penyedia menyatakan attempt lunas; settlement adalah fakta kemudian yang terpisah; invoice menjadi lunas hanya lewat alokasi. Status layanan naik **hanya** pada alokasi terkonfirmasi dan turun **hanya** oleh tangga bertanggal yang ada. **Tanpa suspensi destruktif otomatis**: belum bayar tidak pernah menghapus data dan tidak pernah membatalkan tanpa manusia.

### 8. Kegagalan, ketidakpastian, dan rekonsiliasi

- Panggilan penyedia diklasifikasi dengan `classifyProviderCall` dan dirutekan dengan `decideRouting` (jenis `financial`). `accepted` dan `unknown` **tidak pernah diulang ke penyedia lain secara otomatis**, dan untuk operasi finansial tidak diulang sama sekali sampai rekonsiliasi atau manusia berwenang menyelesaikannya. **Tidak ada failover lintas penyedia.**
- Attempt yang belum terselesaikan (`pending` atau `unknown`) **memblokir attempt pengganti** untuk payable yang sama kecuali penyedia secara otoritatif melaporkan kedaluwarsa atau pembatalan, atau resolusi yang disetujui menutupnya.
- Job status-inquiry (digerakkan outbox, dengan jeda tunggu terdokumentasi penyedia sebelum inquiry) dan sapuan rekonsiliasi berkala membandingkan attempt, baris inbox, dan jawaban penyedia. **Pembayaran terlambat** (setelah kedaluwarsa atau setelah invoice lunas atau void) dan **pembayaran ganda** membuat `reconciliation_item`; keduanya **tidak pernah memberi dua kali** dan tidak pernah auto-refund. Resolusi (terapkan ke invoice lain, refund, hapus-buku) adalah aksi berizin, diaudit, dan digerbangi approval.
- Sapuan menyaring di SQL hanya baris yang akan diproses dan mengurutkan agar setiap baris akhirnya terjangkau; kegagalan satu tenant atau satu akun tidak menghentikan yang lain.
- Runbook outage (`docs/awcms/provider-outage-runbook.id.md`) mendapat bagian billing pada slice implementasi yang menambah adapter pertama.

### 9. Uang dan snapshot

IDR adalah mata uang v1, `amount_minor` bertipe `bigint`, mata uang eksplisit di setiap baris, dan eksponen disimpan agar mata uang berdesimal tidak salah senyap. Batas penyedia diterapkan sebagai cek sebelum memanggil (dokumentasi DOKU menyatakan IDR tanpa desimal dan batas 12 digit pada `order.amount`). Harga dan pajak adalah **snapshot berversi** yang disimpan pada periode dan baris invoice; perubahan harga atau aturan kemudian tidak pernah mengubah invoice yang sudah terbit. Mode pembulatan datang dari snapshot `tax`, bukan dari billing.

### 10. Adapter penyedia dan apa yang terverifikasi

Port mengekspos: buat hosted checkout, inquiry status, verifikasi dan parse notifikasi, serta refund dan recurring yang digerbangi kapabilitas. Selebihnya internal adapter.

**DOKU Checkout Non-SNAP** (dibaca dari halaman resmi pada 2026-12-09):

- Create: `POST /checkout/v1/payment` (host sandbox `api-sandbox.doku.com`, produksi `api.doku.com`) dengan header `Client-Id`, `Request-Id` (unik, maks 128 karakter), `Request-Timestamp` (ISO 8601 UTC), dan `Signature`; field body mencakup `order.amount` (IDR, tanpa desimal, maks 12), `order.invoice_number` (maks 64, maks 30 bila kartu kredit aktif) dan opsional `payment.payment_due_date` dalam menit (bawaan 60). Respons sukses membawa `response.payment.url` dan `expired_date` (`yyyyMMddHHmmss`, UTC+7).
- Tanda tangan (Non-SNAP, bentuk header request): Digest adalah base64 dari SHA-256 body JSON (hanya POST); string yang ditandatangani adalah baris `Client-Id`, `Request-Id`, `Request-Timestamp`, `Request-Target` (path endpoint), dan `Digest`, masing-masing `Nama:nilai`, digabung dengan newline tanpa newline di akhir; tanda tangan adalah HMAC-SHA256, base64, di bawah secret key Back Office, dikirim sebagai `HMACSHA256=<nilai>`. Untuk notifikasi, resep yang sama berlaku dengan `Request-Target` sama dengan path URL notifikasi **kita**.
- Status: `GET /orders/v1/status/{order.invoice_number atau Request-Id}`, tanpa Digest, panggil sedikitnya 60 detik setelah pembayaran. Nilai `transaction.status` yang terdokumentasi: `PENDING`, `SUCCESS` (final), `FAILED` (tidak final), `EXPIRED` (final), `REFUNDED` (final), `TIMEOUT`, `REDIRECT`, plus `PARTIAL_REFUNDED` dan `VOIDED` khusus kartu.
- Notifikasi: duplikat mungkin terjadi sehingga pemrosesan harus idempoten; konfirmasi dengan 2xx; untuk Checkout, `FAILED` diabaikan; parse tidak ketat.

**Duitku POP.** Dua halaman dokumentasi Duitku yang disebut di isu **tidak dapat dibaca** dari lingkungan ini (HTTP 403 pada fetch otomatis untuk kedua varian bahasa dan referensi API). **Tidak ada klaim tentang endpoint, field, rumus, atau status Duitku di sini.** Isu menyatakan POP memakai HMAC-SHA256 "V2" menurut dokumentasi terkini; itu dicatat sebagai **klaim isu, tidak diverifikasi ADR ini**. Slice adapter Duitku diblokir sampai manusia atau fetch yang dapat membaca halaman mengonfirmasi butir di "Klaim penyedia yang belum terverifikasi".

### 11. Rollout, slice, tes, audit

Dipecah menjadi tiket atomik hanya **setelah** gerbang 9 (scope isu): skema dan permission (per modul); status billing; inti payments (attempt, inbox, outbox, rekonsiliasi); adapter DOKU; adapter Duitku; layar admin dan portal; E2E sandbox; serah-terima deployment. Masing-masing PR sendiri dan rentang migrasi ditetapkan orchestrator. `awcms-security-auditor` meninjau inti payments dan tiap adapter. Irisan 2 isu ini adalah paket desain (PRD, ERD dan kamus data dengan klasifikasi dan retensi, matriks RBAC/ABAC/RLS, state machine, OpenAPI/AsyncAPI usulan, model ancaman dan DPIA, UX, matriks tes, runbook).

Tes mutasi, masing-masing harus memerah bila kontrolnya dirusak: terima tanda tangan atas body yang diserialisasi ulang alih-alih byte mentah; resolve tenant dari payload; terima ketidakcocokan nominal, mata uang, order, atau lingkungan sebagai perubahan status; buang lock dedupe (dua pengiriman identik bersamaan sama-sama berlaku); tandai invoice lunas dari redirect; biarkan dua pembayaran sama-sama beralokasi ke satu invoice; izinkan attempt pengganti saat ada yang `unknown`; failover ke penyedia lain pada `accepted`; biarkan pembayaran terlambat atau ganda memberi dua kali; biarkan entitlement memberi; catat atau simpan field kartu, tanda tangan, atau rahasia; edit invoice final atau pembayaran settled; biarkan refund berjalan tanpa approval-nya. Tes terikat role login sebagai role worker sungguhan, bukan superuser.

## Opsi yang ditolak

- **A. Satu modul billing yang juga memiliki gateway.** Mengikat katalog dan invoice ke kode penyedia, dan jenis payable kedua (booking, commerce) harus mengimpor billing. Tetap sebagai cadangan bila pemilik memilih lebih sedikit modul (Keputusan pemilik 1).
- **B. Buku besar akuntansi umum di dalam billing.** Keluarga tak punya bagan akun dan `awcms-mini`/`awcms-micro` adalah arsip; ledger kedua persis yang dilarang isu. Billing menyimpan fakta dan memposting kelak lewat port.
- **C. Integration hub atau abstraksi gateway generik bersama lintas domain.** ADR-0169 menolak hub; batas penyedia tetap di port dan outbox milik domain.
- **D. Mempercayai redirect atau callback klien sebagai sukses.** Dapat dipalsukan; hanya notifikasi terverifikasi atau status inquiry yang memutuskan.
- **E. Failover otomatis ke penyedia lain saat timeout atau accepted.** Tagihan ganda; kontrak outcome melarangnya.
- **F. Entitlement yang memberi akses saat dibayar.** ADR-0084: entitlement menolak, tidak pernah memberi.
- **G. Menyimpan data kartu atau menjalankan form capture kartu langsung.** Menaruh AWCMS di cakupan PCI terberat tanpa manfaat.
- **H. SDK penyedia atau sidecar berbasis Node.js atau npm.** Melanggar Bun-only ([ADR-0002](0002-bun-only-runtime.id.md), AGENTS.md). Kedua penyedia hanyalah HTTPS biasa plus HMAC dan SHA-256, yang disediakan Bun secara native (kompatibilitas `node:crypto` sudah dipakai di `channel-webhook-token.ts`); tiap adapter adalah modul kecil berisi `fetch`, penandatanganan kanonik, dan parsing. Bila penyedia mensyaratkan sesuatu yang tak dapat dilakukan Bun, itu adalah pengecualian yang disetujui maintainer secara tertulis dan dicatat sebelum kode apa pun, bukan bawaan.
- **I. Uang float atau `numeric`.** Drift pembulatan dan kehilangan senyap; hanya bilangan bulat satuan minor.
- **J. "Verifier HMAC generik" bersama.** Menyembunyikan perbedaan penyedia (tata letak string, base64 vs hex, digest, pengikatan path); tiap penyedia memegang verifier dan vektor tesnya sendiri.

## Konsekuensi

- Positif: satu tempat untuk kebenaran pembayaran, dapat dipakai ulang domain kelak; tak ada jalur otorisasi kedua; outage dan ketidakpastian penyedia ditangani taksonomi yang sudah ada; invoice immutable dan dapat direproduksi; pola rahasia dan webhook sudah terbukti di repo ini.
- Biaya: dua modul dan sekitar delapan tabel per modul, outbox baru, dua verifier, alur rekonsiliasi dengan aksi manusia, pengkabelan approval, descriptor dan entri DSAR, serta layar.
- Negatif: tak ada layanan ledger atau penomoran untuk disandari, sehingga slice awal membawa counter lokal modul dan sub-ledger fakta; Duitku tak dapat mulai sebelum dokumentasinya dikonfirmasi; perilaku live tak dapat dibuktikan dengan mock.

## Risiko

- **Dokumentasi penyedia berubah atau halaman tak terbaca** (Duitku hari ini). Mitigasi: daftar tak-terverifikasi di bawah, tes vektor dari contoh terbitan penyedia, adapter diblokir sampai terkonfirmasi.
- **Replay dan selisih jam.** Mitigasi: kunci dedupe plus jendela timestamp kita sendiri; toleransi adalah hal tak diketahui untuk dikonfirmasi.
- **Alokasi bersamaan dan pengiriman ganda.** Mitigasi: advisory lock pada kunci dedupe, row lock invoice, dan tes mutasi.
- **Backlog rekonsiliasi menjadi produk sebenarnya.** Mitigasi: daftar terbatas, metrik umur memakai ulang runbook outage, pemilik eksplisit per item.
- **Scope merayap ke akuntansi, e-Faktur, atau Coretax.** Mitigasi: di luar scope di sini; port posting satu-satunya seam.
- **Kebingungan operator antara plan platform dan penjualan tenant** (Keputusan pemilik 2).

## Klaim penyedia yang belum terverifikasi (harus dikonfirmasi sebelum slice adapter)

Tidak diverifikasi, karena halaman tak dapat dibaca atau tidak menyatakannya:

1. **Duitku (seluruhnya):** path endpoint per lingkungan, rumus tanda tangan request dan apakah "HMAC-SHA256 V2" berlaku untuk panggilan create, callback, atau keduanya; daftar field callback dan rumus tanda tangannya; endpoint cek status dan kode status; kendali kedaluwarsa pembayaran; ketersediaan refund dan recurring beserta prasyaratnya.
2. **DOKU, tidak dinyatakan di halaman yang dibaca:** **kebijakan retry** notifikasi; **daftar IP sumber** notifikasi (halaman menyatakan tidak disebut); toleransi selisih `Request-Timestamp`; apakah body JSON harus di-hash byte-demi-byte seperti terkirim (halaman tak menyebut serialisasinya); encoding karakter body yang di-digest; **API refund** dan tanda tangannya (hanya status refund yang muncul di halaman status); debit recurring/tokenised; apakah `override_notification_url` boleh membawa token path per akun (desain bergantung padanya; bila tidak, kembali ke satu URL notifikasi per akun merchant yang diset di Back Office); rate limit.
3. **DOKU, ambiguitas:** tabel status menyebut `FAILED` tidak final sementara `PARTIAL_REFUNDED` dan `VOIDED` muncul di contoh tetapi tidak di tabel pemetaan; pemetaan ke status kita adalah pilihan desain untuk dikonfirmasi ke penyedia.
4. **Cakupan PCI:** kelas SAQ dan kewajiban acquirer (asumsi).
5. **Batas per kanal** (plafon nominal, metode yang didukung) dan paritas sandbox dengan produksi.

## Keputusan pemilik (terbuka)

1. **Pemisahan modul.** (a) **(Disarankan)** `payments` plus `billing`, dihubungkan port netral. Konsekuensi: satu modul dan port lagi, tetapi payments dapat dipakai ulang dan billing bebas penyedia. (b) Satu modul `billing` termasuk gateway. Konsekuensi: artefak lebih sedikit, tetapi jenis payable berikutnya harus mengimpor billing. (c) Tunda billing, bangun hanya `payments`. Konsekuensi: belum ada katalog atau invoice; jalur tercepat ke adapter terverifikasi.
2. **Siapa penjual, dan bagaimana pembayaran menaikkan langganan.** (a) **(Disarankan)** Penjual selalu tenant (tenant platform menjual plan ke tenant); `billing` hanya **meminta** `identity_access` lewat port menaikkan `awcms_tenant_subscriptions` setelah alokasi terkonfirmasi, dan tidak pernah menulisnya. (b) Billing menulis tabel subscription langsung. Konsekuensi: lebih sederhana, tetapi penulis kedua melanggar aturan penulis-tunggal ADR-0084. (c) Billing plan platform di luar v1; hanya tenant-ke-pelanggan.
3. **Penomoran invoice.** (a) **(Disarankan)** Counter lokal modul di balik `InvoiceNumberAllocator`, diganti saat ADR-0017 diimplementasikan. (b) Implementasikan penomoran `document_infrastructure` lebih dulu. Konsekuensi: rumah yang tepat, tetapi modul baru sebelum slice billing mana pun. (c) Hanya identifier unik tanpa jaminan tanpa-celah. Konsekuensi: paling sederhana, dan mungkin tak memenuhi harapan penagihan lokal; butuh nasihat akuntansi pemilik.
4. **Urutan penyedia dan adapter pertama.** (a) **(Disarankan)** DOKU lebih dulu (dokumentasi terbaca dan konsisten), Duitku setelah dokumentasinya dikonfirmasi. (b) Duitku lebih dulu, setelah manusia mengonfirmasi halamannya. (c) Keduanya paralel di balik port yang sama. Konsekuensi: lebih cepat, tetapi kerja Duitku dimulai di atas fakta tak terverifikasi.
5. **Penyimpanan akun merchant.** (a) **(Disarankan)** tabel `merchant_account` khusus di `payments`, memakai ulang ring enkripsi dan pola referensi rahasia. (b) Modelkan sebagai `channel_accounts` berjenis pembayaran baru. Konsekuensi: lebih banyak reuse, tetapi mengikat semantik kanal pesan (ADR-0148) ke uang.
6. **Refund dan pembayaran manual di v1.** (a) **(Disarankan)** Refund dan pembayaran manual ada di skema tetapi mati, di balik flag kapabilitas per akun dan approval. (b) Sepenuhnya di luar v1. (c) Hidup bawaan setelah adapter penyedia lulus sandbox. Konsekuensi: tercepat, dan paling berisiko.
7. **Gerbang 9 dan Accepted.** Menerima ADR ini tidak menyetujui pembangunan; gerbang 9 dan persetujuan merchant live tetap tindakan pemilik yang terpisah.

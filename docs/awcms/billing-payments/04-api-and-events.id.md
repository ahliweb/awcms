🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](04-api-and-events.md)

<!-- i18n-source-hash: sha256:11fb71ebac571dab7299d9bd7ca5880d441806389a6d5d96271cc4458bd13ab6 -->

# 04. Sketsa kontrak API dan event

Langkah alur 8. **Sketsa sebagai dokumentasi, bukan kontrak.** Ini bukan berkas
OpenAPI atau AsyncAPI dan tidak dibaca gerbang mana pun; alasannya ada di README.
Saat sebuah irisan diimplementasikan, operasinya pindah ke
`openapi/modules/<module>.openapi.yaml` dan berkas AsyncAPI live beserta skema,
contoh dan gerbang kontrak (`api:spec:check`, `api:contract:lint`,
`api:docs:check`, `api:consumer-contract:check`). Pola:
[`../05_openapi_asyncapi_detail.md`](../05_openapi_asyncapi_detail.md),
[`../api-contribution-guide.md`](../api-contribution-guide.md). Indeks:
[README](README.id.md).

## 1. Konvensi

- Namespace: `/api/v1/billing/*` dan `/api/v1/payments/*`. Respons memakai
  envelope repo (`{ success, data, meta }` atau `{ success:false, error }`).
- Uang dalam JSON: `{ "amountMinor": "150000", "currency": "IDR" }`, nominal
  berupa **string** digit integer (tidak pernah float JSON; aman untuk `bigint`).
- Setiap handler mengotorisasi di dalam transaksi; route tenant-scoped mengikuti
  `api:tenant-route:check`; body dibatasi (`api:body-limit:check`).
- Header wajib pada mutasi uang: `Idempotency-Key`. Mutasi dari browser juga
  membawa perlindungan CSRF yang sudah dipakai sesi admin.
- Paginasi terbatas; endpoint daftar memfilter di SQL.
- Kode galat (usulan, selain set bersama repo): `PAYMENTS_DISABLED` (404 pada
  route publik saat off), `INVOICE_NOT_OPEN` (409), `ATTEMPT_UNRESOLVED` (409,
  ada attempt pending atau unknown), `MERCHANT_CAPABILITY_OFF` (409),
  `AMOUNT_OUT_OF_LIMITS` (422), `IDEMPOTENCY_KEY_REUSED` (409),
  `PAY_LINK_INVALID` (404, seragam), `PROVIDER_ERROR` (502, teks kita sendiri,
  tidak pernah teks provider).

## 2. Inventaris endpoint

`IK` berarti `Idempotency-Key` wajib. `Perm` adalah permission di berkas 03
bagian 7. "Publik" berarti tanpa sesi; kontrolnya dinyatakan di catatan.

### billing (admin, sesi)

| Metode dan path                                                     | Tujuan                                   | Perm                      | IK   |
| ------------------------------------------------------------------- | ---------------------------------------- | ------------------------- | ---- |
| `GET/POST /api/v1/billing/service-items`                            | daftar, buat item katalog                | `billing.catalog.*`       | POST |
| `GET/PATCH /api/v1/billing/service-items/{id}`                      | baca, sunting, pensiunkan                | `billing.catalog.*`       |      |
| `POST /api/v1/billing/service-items/{id}/price-versions`            | tambah versi harga                       | `billing.catalog.manage`  | ya   |
| `GET/POST /api/v1/billing/profiles`                                 | daftar (termasking), buat                | `billing.profiles.*`      | POST |
| `GET/PATCH /api/v1/billing/profiles/{id}`                           | baca (termasking), sunting               | `billing.profiles.*`      |      |
| `POST /api/v1/billing/profiles/{id}/reveal-tax-id`                  | ungkap dengan alasan (diaudit)           | `billing.profiles.reveal` | ya   |
| `GET/POST /api/v1/billing/invoices`                                 | daftar, buat draf                        | `billing.invoices.*`      | POST |
| `GET/PATCH /api/v1/billing/invoices/{id}`                           | baca; sunting saat draf                  | `billing.invoices.*`      |      |
| `POST /api/v1/billing/invoices/{id}/finalise`                       | alokasi nomor, bekukan, buka             | `billing.invoices.manage` | ya   |
| `POST /api/v1/billing/invoices/{id}/void`                           | void dengan alasan                       | `billing.invoices.manage` | ya   |
| `POST /api/v1/billing/invoices/{id}/pay-links`                      | buat pay link (token ditampilkan sekali) | `billing.invoices.manage` | ya   |
| `DELETE /api/v1/billing/pay-links/{id}`                             | cabut                                    | `billing.invoices.manage` |      |
| `GET/POST /api/v1/billing/subscriptions` dan `.../{id}/open-period` | langganan dan periode                    | `billing.subscriptions.*` | POST |

### payments (admin, sesi)

| Metode dan path                                             | Tujuan                                 | Perm                              | IK   |
| ----------------------------------------------------------- | -------------------------------------- | --------------------------------- | ---- |
| `GET/POST /api/v1/payments/accounts`                        | daftar (termasking), buat akun         | `payments.accounts.*`             | POST |
| `PATCH /api/v1/payments/accounts/{id}`                      | sunting label, saklar kapabilitas      | `payments.accounts.manage`        | ya   |
| `POST /api/v1/payments/accounts/{id}/rotate-credentials`    | tulis kredensial baru (hanya-tulis)    | `payments.accounts.manage`        | ya   |
| `POST /api/v1/payments/accounts/{id}/test`                  | status inquiry pada referensi sintetis | `payments.accounts.manage`        | ya   |
| `GET /api/v1/payments/attempts`, `GET .../{id}`             | daftar, baca attempt                   | `payments.attempts.read`          |      |
| `POST /api/v1/payments/attempts`                            | memulai attempt untuk payable terbuka  | `payments.attempts.create`        | ya   |
| `POST /api/v1/payments/attempts/{id}/inquire`               | antrekan status inquiry (outbox)       | `payments.attempts.read`          | ya   |
| `GET /api/v1/payments/reconciliation-items`, `GET .../{id}` | antrean triase                         | `payments.reconciliation.read`    |      |
| `POST /api/v1/payments/reconciliation-items/{id}/resolve`   | selesaikan dengan alasan               | `payments.reconciliation.resolve` | ya   |

Endpoint refund dan pembayaran manual **bukan bagian irisan ini** (flag
kapabilitasnya mati); saat mendarat, mereka datang dengan kabel persetujuan dan
tes penolakan terikat-role.

### pembayar dan provider (publik, tanpa sesi)

| Metode dan path                               | Tujuan                                                 | Kontrol                                                                          |
| --------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `GET /api/v1/billing/pay/{token}`             | tampilan invoice minimal untuk pembayar                | lookup hash token, constant-time, 404 seragam; bucket rate per alamat            |
| `POST /api/v1/billing/pay/{token}/attempt`    | mulai atau lanjutkan attempt, mengembalikan URL hosted | sama; `Idempotency-Key` opsional karena server menurunkan kunci deterministik    |
| `GET /api/v1/billing/pay/{token}/status`      | polling state; boleh mengantrekan inquiry              | sama; tidak pernah mengembalikan teks provider; tidak bisa menandai apa pun paid |
| `POST /api/v1/payments/webhooks/doku/{token}` | penerima notifikasi DOKU                               | bagian 3; flag off berarti 404                                                   |

Ketiga route pembayar dan webhook **dideklarasikan `x-awcms-session-free`** di
fragmen modulnya agar daftar yang dibangkitkan tetap satu-satunya daftar
(`api:session-free:check`), masing-masing dengan satu kalimat yang menyebut siapa
pemanggilnya dan kredensial mana yang dibandingkan.

## 3. Penerima webhook (DOKU)

Urutan kerja, dari ADR-0190 bagian 6 dan pola WhatsApp yang ada:

1. Flag off: `404`. Dua bucket rate-limit **sebelum pekerjaan database apa pun**:
   bucket per alamat untuk request tak terverifikasi (tidak dikunci oleh nilai
   pilihan penyerang) dan bucket per-(tenant, alamat) yang dikembalikan untuk
   pengiriman baru yang terverifikasi.
2. Baca **body mentah sebagai byte** di bawah batas keras. Tidak pernah
   diserialisasi ulang.
3. Resolve tenant dan akun merchant dari **token path opaque** (hash, banding
   constant-time). Tidak pernah dari payload.
4. Bangun string untuk ditandatangani DOKU dari header yang diterima dan **path
   notifikasi kita sendiri sebagaimana diminta**, hitung digest dari byte mentah,
   hitung HMAC dengan secret akun, banding constant-time. Penolakan apa pun
   adalah **satu 401 seragam**, dihitung di bucket penolakan.
5. Terapkan jendela `Request-Timestamp` kita sendiri (nilai desain, OQ-D3).
6. Parse tidak ketat. **Ikat**: client id sama dengan milik akun; referensi order
   provider ter-resolve ke attempt tenant dan akun ini; lingkungan cocok; nominal
   dan currency sama dengan milik attempt. Ketidakcocokan menjadi item
   rekonsiliasi, bukan perubahan state.
7. Dalam satu transaksi di bawah advisory lock: sisipkan baris inbox (dedupe
   unik), terapkan transisi attempt, sisipkan alokasi bila berlaku, emit event
   kanonik. Pengulangan dijawab 2xx tanpa efek kedua.
8. Untuk Checkout, status `FAILED` diakui dan diabaikan.
9. Jawab 2xx cepat; pekerjaan lambat (e-mail, pengingat, panggilan port langganan)
   terjadi setelah commit lewat outbox.

Bila OQ-D5 terjawab "tidak ada token path per akun", penerima adalah satu URL
per akun merchant yang dikonfigurasi di Back Office dan tenant di-resolve oleh
**header Client-Id yang terverifikasi setelah pemeriksaan signature terhadap
kandidat secret akun itu**; varian tersebut membutuhkan review keamanannya
sendiri sebelum dipakai.

## 4. Fakta adapter DOKU dan sumbernya

Dibaca dari halaman resmi pada 2026-12-09 (ADR-0190) dan, untuk halaman
notifikasi, lagi pada 2026-12-16. **Dikutip, tidak dijalankan: tidak ada
panggilan live atau sandbox yang dilakukan.** Apa pun yang tidak ada di halaman
adalah pertanyaan terbuka di README.

| Fakta                                                                                                                                                                                                                                                                                                                                 | Sumber                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Create: `POST /checkout/v1/payment`; host sandbox `api-sandbox.doku.com`, produksi `api.doku.com`; header `Client-Id`, `Request-Id` (unik, maks 128), `Request-Timestamp` (ISO 8601 UTC), `Signature`.                                                                                                                                | https://developers.doku.com/accept-payments/doku-checkout/integration-guide/backend-integration                            |
| Body: `order.amount` (IDR, tanpa desimal, maks 12), `order.invoice_number` (maks 64, maks 30 dengan kartu), opsional `payment.payment_due_date` dalam menit (default 60). Respons: `response.payment.url`, `expired_date` (`yyyyMMddHHmmss`, UTC+7).                                                                                  | sama                                                                                                                       |
| Signature (Non-SNAP): Digest = base64(SHA-256(JSON body)) untuk POST; string yang ditandatangani = baris `Client-Id`, `Request-Id`, `Request-Timestamp`, `Request-Target`, `Digest` sebagai `Nama:nilai` digabung newline, tanpa newline akhir; HMAC-SHA256, base64, dengan secret Back Office; dikirim sebagai `HMACSHA256=<nilai>`. | https://developers.doku.com/get-started-with-doku-api/signature-component/non-snap/signature-component-from-request-header |
| Notifikasi: resep sama dengan `Request-Target` sama dengan path notifikasi kita; duplikat mungkin terjadi, buat pemrosesan idempoten; akui dengan 2xx; abaikan `FAILED` untuk Checkout; parse longgar.                                                                                                                                | https://developers.doku.com/get-started-with-doku-api/notification/best-practice                                           |
| Status: `GET /orders/v1/status/{nomor invoice atau Request-Id}`, tanpa Digest, panggil minimal 60 detik setelah pembayaran; status didaftar di berkas 03 bagian 5.                                                                                                                                                                    | https://developers.doku.com/get-started-with-doku-api/check-status-api/non-snap                                            |

Konsekuensi desain: host keluar dipilih dari **peta tetap di dalam kode menurut
lingkungan** (tanpa host dari tenant, bagian SSRF berkas 05); `Request-Id`
untuk create adalah identitas idempotensi attempt kita; batas nominal diperiksa
sebelum memanggil. **Bun menyediakan HMAC dan SHA-256 secara native**; tanpa SDK
Node atau sidecar (opsi H yang ditolak ADR-0190).

**Duitku:** tidak ada endpoint, field, rumus, atau status yang dinyatakan di sini
(OQ-K1, OQ-K2). Bentuk port cukup netral sehingga adapter adalah modul native
terpisah di kemudian hari dengan verifier dan vektor ujinya sendiri; tidak ada
yang dibagi dengan verifier DOKU.

## 5. Event (sketsa AsyncAPI)

Nama mengikuti `awcms.<area>.<entity>.<verb>` (empat segmen huruf kecil). Payload
membawa **hanya id, nominal dan kode**: tanpa data pembayar, tanpa body mentah
provider, tanpa signature, tanpa secret. Event di-emit **hanya setelah
autentikasi dan pengikatan**, dari baris inbox atau transaksi yang
menyebabkannya, maju-saja, dengan `DomainEventEnvelope` bersama tanpa perubahan.

| Event                                     | Di-emit saat                                | Payload (tertutup)                                                          |
| ----------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| `awcms.payments.attempt.created`          | attempt disimpan                            | attemptId, payableKind, payableId, accountId, amountMinor, currency         |
| `awcms.payments.attempt.confirmed`        | fakta lunas terautentikasi tercatat         | attemptId, payableId, amountMinor, currency, source `notification\|inquiry` |
| `awcms.payments.attempt.expired`          | kedaluwarsa otoritatif                      | attemptId, payableId                                                        |
| `awcms.payments.attempt.unknown_recorded` | outcome unknown setelah panggilan finansial | attemptId, payableId, reasonCode                                            |
| `awcms.payments.allocation.recorded`      | alokasi disisipkan                          | allocationId, attemptId, payableId, amountMinor                             |
| `awcms.payments.reconciliation.opened`    | item dibuka                                 | itemId, type, attemptId?, payableId?                                        |
| `awcms.payments.reconciliation.resolved`  | manusia menyelesaikan item                  | itemId, resolution                                                          |
| `awcms.billing.invoice.issued`            | difinalisasi                                | invoiceId, number, amountMinor, currency, dueDate                           |
| `awcms.billing.invoice.paid`              | paid diturunkan                             | invoiceId, amountMinor, currency                                            |
| `awcms.billing.invoice.voided`            | di-void                                     | invoiceId, reasonCode                                                       |
| `awcms.billing.period.opened`             | periode langganan membuka invoice-nya       | subscriptionId, periodId, invoiceId                                         |

Konsumen (dideklarasikan deskriptor, ADR-0134): billing mengonsumsi
`awcms.payments.allocation.recorded` untuk menurunkan `paid`; modul e-mail
mengonsumsi `invoice.issued` dan pemicu pengingat lewat outbox-nya sendiri;
`identity_access` diminta lewat **port** (bukan event) menaikkan langganan
setelah `invoice.paid`. Setiap konsumen idempoten pada id event.

Event refund bukan bagian irisan ini.

## 6. Catatan konsumen dan lintas repo

- **`awcms-astro`** hanya mengonsumsi route pembayar (dan kelak portal) lewat BFF
  terbatas; ia tidak memegang secret provider, signature, atau vonis. Route ini
  masuk snapshot kontrak konsumen (`api:consumer-contract:check`) saat dibangun.
- **OMES** (`ahliweb/omes#432`) hanya menyuplai bukti host dan job bertipe; ia
  tidak menjalankan penerima dan tidak punya buku besar. Apakah OMES memicu sweep
  rekonsiliasi sebagai job bertipe adalah keputusan issue batas konsumen, tidak
  dibuat di sini.
- **Tanpa buku besar kedua dan tanpa otorisasi terduplikasi**: payments tidak
  mengenal invoice; billing tidak pernah menulis tabel langganan; entitlement
  hanya menolak.
- **Kompatibilitas mundur:** modul baru, path baru, tanpa perubahan kontrak yang
  ada. Daftar `SESSION_FREE_BODY_ENDPOINTS` yang dibangkitkan bertambah empat
  entri pada saat implementasi.

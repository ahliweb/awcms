🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:5b3526968996c4fadb7f7980fe3abc15071f6cfde440beb095bf12a2fff49359 -->

# Billing dan pembayaran — paket desain untuk irisan pertama (DOKU lebih dulu)

> **Status: SEBUAH DESAIN, bukan deskripsi kode.** Per dokumen ini tidak ada
> modul `billing` atau `payments`, tabel `awcms_*` billing atau pembayaran,
> migrasi, permission, endpoint, entri OpenAPI atau AsyncAPI, maupun adapter
> provider di repo ini. Sumber kebenaran tentang apa yang ada tetap
> `src/modules/index.ts`, `sql/`, `openapi/`, `asyncapi/` dan `bun run check`;
> bila folder ini berbeda dari kode, **kodelah yang benar**.
>
> **Accepted bukan izin membangun.** [ADR-0190](../../adr/0190-subscription-billing-and-payments-are-two-reusable-modules-over-a-provider-neutral-port-with-duitku-and-doku-as-separate-native-adapters.md)
> berstatus Accepted (pemilik, 2026-12-09). **Gerbang 9** (cross-spec review /
> Definition of Ready) dan **persetujuan merchant live** (kredensial produksi
> DOKU, Duitku setelah dokumentasinya dikonfirmasi) adalah **tindakan pemilik
> yang terpisah**; tidak ada isi paket ini yang melakukan, mengklaim, atau
> menyiratkannya. Paket ini adalah masukan langkah 2–8 untuk gerbang 9; ia bukan
> gerbangnya.

Issue: [#1857](https://github.com/ahliweb/awcms/issues/1857) (irisan 2, paket
desain). Issue batas konsumen di repo OMES: `ahliweb/omes#432`. Alur:
[`../alur-pengembangan.md`](../alur-pengembangan.md) (v2, ADR-0156: UX
divalidasi di langkah 4, sebelum model data).

## Cakupan paket ini

**Hanya irisan pertama**: inti pembayaran netral-penyedia ditambah adapter
**DOKU Checkout (Non-SNAP)**, dan permukaan billing terkecil yang memberi inti
itu seorang pembayar (katalog, versi harga, profil penagihan, invoice, periode
langganan yang ditagih sebagai invoice). Duitku, refund, pembayaran manual,
credit note, usage metering, dan auto-charge berulang **ada dalam desain skema
bila ADR menyebutnya, tetapi OFF atau ditunda** (lihat tiap berkas). Tidak ada
yang melebarkan ADR-0190; bila paket ini butuh keputusan yang tidak ada di ADR,
ia ditulis sebagai pertanyaan terbuka, bukan sebagai keputusan.

## Peta dokumen

| Berkas                                                    | Langkah alur | Isi                                                                                                                                          |
| --------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [01-prd.md](01-prd.id.md)                                 | 2            | Masalah, pengguna, tujuan dan non-tujuan, kebutuhan ber-ID, kriteria penerimaan, batas irisan, asumsi yang belum menjadi bukti.              |
| [02-ux-flows.md](02-ux-flows.id.md)                       | 4            | Alur admin dan pembayar, daftar layar, setiap state layar, inventaris data per layar, aksesibilitas, **status validasi (belum divalidasi)**. |
| [03-erd-data-dictionary.md](03-erd-data-dictionary.id.md) | 5, 6, 7      | Tabel, klasifikasi, RLS, immutability, kunci idempotensi, outbox, state machine, matriks permission dan ABAC, deskriptor retensi.            |
| [04-api-and-events.md](04-api-and-events.id.md)           | 8            | Inventaris endpoint, header, kode galat, penerima webhook, daftar event AsyncAPI. **Sketsa sebagai dokumentasi**, bukan `openapi/`.          |
| [05-threat-model.md](05-threat-model.id.md)               | 3            | Aset, batas kepercayaan, ancaman beserta kontrol dan tes yang harus merah, rahasia, SSRF, replay, manipulasi nominal.                        |
| [06-dpia-draft.md](06-dpia-draft.id.md)                   | 3            | Draf penilaian dampak privasi mengikuti templat per fitur; jawaban hukum dan yang masih dikerjakan operator.                                 |

Terkait, tidak diduplikasi: keputusan dan opsi yang ditolak ada di ADR-0190;
kosakata kegagalan adalah [`../provider-outcome-contract.md`](../provider-outcome-contract.md);
prosedur gangguan adalah [`../provider-outage-runbook.md`](../provider-outage-runbook.md)
(mendapat bagian billing pada irisan adapter pertama); model ancaman dan analisis
privasi seluruh repo adalah [`../20_threat_model_security_architecture.md`](../20_threat_model_security_architecture.md)
dan [`../privacy-analysis.md`](../privacy-analysis.md).

## Mengapa API dan event tidak ada di `openapi/` atau `asyncapi/`

`bun run api:spec:check` membandingkan setiap path OpenAPI dengan route nyata,
dan `asyncapi/provisional/` adalah berkas bergerbang yang **melarang** nominal
dan status pembayaran di payload event (`asyncapi:provisional:check`). Event
billing membawa nominal secara desain (ADR-0190 bagian 3), sehingga tidak boleh
di berkas provisional, dan path tanpa route akan memerahkan gerbang spec. Sketsa
kontrak karena itu berupa dokumentasi (berkas 04) dan pindah ke
`openapi/modules/billing.openapi.yaml`, `openapi/modules/payments.openapi.yaml`
dan berkas AsyncAPI live **di PR implementasi tiap irisan**, seperti setiap modul
lain mendarat.

## Mengapa DOKU lebih dulu

Keputusan pemilik 4 ADR-0190: DOKU dulu; Duitku hanya setelah manusia
mengonfirmasi dokumentasinya. Agen yang menulis ADR-0190 dan agen yang menulis
paket ini sama-sama menerima HTTP 403 dari host dokumentasi Duitku, sehingga
**tidak ada fakta Duitku di paket ini yang ditulis sebagai fakta**.

## Daftar pertanyaan terbuka (butuh konfirmasi manusia)

Setiap fakta vendor atau hukum yang tidak bisa diverifikasi paket ini dari repo
atau dokumentasi publik resmi dicatat di sini sekali dan dirujuk lewat ID dari
berkas lain. **Tidak satu pun diasumsikan benar.** Baris hukumnya (OQ-L1 sampai OQ-L3,
OQ-BP1) mengikuti pembacaan proyek atas hukum, dan itu bukan nasihat hukum; pasal dan
kutipannya ada di [`legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md). Halaman DOKU dibaca ulang
pada 2026-12-16 bila disebut; halaman Duitku tidak bisa dibaca.

### DOKU

| ID     | Pertanyaan                                                                                                                                                                     | Yang diketahui                                                                                                   | Memblokir                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| OQ-D1  | **Kebijakan retry** notifikasi (jumlah, interval, jendela).                                                                                                                    | Tidak dinyatakan di halaman best-practice (dibaca ulang 2026-12-16).                                             | Interval sweep inquiry            |
| OQ-D2  | **Daftar IP sumber** notifikasi untuk allowlist opsional.                                                                                                                      | Tidak dinyatakan di halaman yang sama. Desain tidak bergantung padanya (signature adalah kontrolnya).            | Tidak ada (hanya pengerasan)      |
| OQ-D3  | **Toleransi** `Request-Timestamp` dan apakah DOKU mengharapkan jendela replay.                                                                                                 | Tidak dinyatakan. Jendela kita adalah nilai desain kita sendiri.                                                 | Default jendela replay            |
| OQ-D4  | Apakah body yang di-digest harus **byte persis yang dikirim** dan dalam encoding apa.                                                                                          | Tidak dinyatakan; halaman menyebut "SHA256 dari JSON body". Desain memverifikasi atas byte mentah yang diterima. | Vektor uji verifier               |
| OQ-D5  | Apakah `override_notification_url` boleh memuat **token path** per akun.                                                                                                       | Tidak diketahui. Bila tidak, jatuh ke satu URL notifikasi per akun merchant di Back Office.                      | Desain URL webhook (berkas 04)    |
| OQ-D6  | **API refund** dan signature-nya.                                                                                                                                              | Hanya status refund yang muncul di halaman status. Refund tetap OFF.                                             | Irisan refund                     |
| OQ-D7  | Ketersediaan debit berulang atau tokenised.                                                                                                                                    | Tidak diketahui. Auto-charge berulang di luar irisan pertama.                                                    | Irisan recurring                  |
| OQ-D8  | Apakah **nomor invoice** (`order.invoice_number`) boleh dipakai ulang setelah kedaluwarsa atau gagal, dan cakupan keunikannya.                                                 | Tidak diketahui. Desain memakai referensi order opaque baru per attempt.                                         | Pembuatan attempt                 |
| OQ-D9  | Batas laju dan batas nominal per kanal; paritas sandbox dengan produksi.                                                                                                       | Tidak diketahui selain IDR tanpa desimal, batas 12 digit pada `order.amount`.                                    | Tabel batas                       |
| OQ-D10 | Pemetaan status: `FAILED` "tidak final" di halaman status, `PARTIAL_REFUNDED` dan `VOIDED` muncul di contoh tetapi tidak di tabel pemetaan, semantik `TIMEOUT` dan `REDIRECT`. | Pemetaan di berkas 03 bagian 5 adalah **pilihan desain kita**, untuk dikonfirmasi dengan provider.               | Pemetaan state                    |
| OQ-D11 | Apakah status inquiry sebelum 60 detik setelah pembayaran ditolak atau hanya tidak andal.                                                                                      | Halaman menyebut panggil minimal 60 detik setelah pembayaran. Desain menunggu.                                   | Penjadwalan inquiry               |
| OQ-D12 | **Daftar field notifikasi** (apakah membawa nama, e-mail, telepon pembayar?) dan **field pelanggan** minimum yang DOKU minta atau terima saat create.                          | Tidak ditangkap dari halaman. Desain tidak mengirim dan tidak menyimpan satu pun secara default.                 | Inventaris data DPIA, body create |

### Duitku (seluruhnya belum terverifikasi)

| ID    | Pertanyaan                                                                                                                        | Yang diketahui                                                                                             |
| ----- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| OQ-K1 | Path endpoint per lingkungan, rumus signature request, dan apakah "HMAC-SHA256 V2" berlaku untuk create, callback, atau keduanya. | Hanya klaim issue bahwa POP memakai HMAC-SHA256 V2 "menurut dokumentasi terkini". Belum terverifikasi.     |
| OQ-K2 | Field dan signature callback; endpoint dan kode cek status; kontrol kedaluwarsa; prasyarat refund dan recurring.                  | Tidak ada. HTTP 403 pada fetch otomatis (ADR-0190, 2026-12-09; `docs.duitku.com/pop/id/` lagi 2026-12-16). |

Irisan adapter Duitku tetap terblokir sampai manusia mengonfirmasi OQ-K1 dan
OQ-K2 dari halaman yang disebut di issue (`docs.duitku.com/pop/id/`,
`docs.duitku.com/api/id/`).

### Desain platform dan hukum

| ID     | Pertanyaan                                                                                                                                                                                                                         | Butuh                                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| OQ-P1  | Identitas pembayar: **pay link** publik dengan token tak tertebak (berkas 02) versus portal terautentikasi hanya di `awcms-astro`. Rekomendasi: pay link untuk irisan pertama.                                                     | Pemilik, validasi UX                 |
| OQ-P2  | Di mana pemeriksaan "sisa nominal" berada: row lock alokasi payments pada payable, lalu billing menurunkan `paid` di bawah row lock invoice (berkas 03 bagian 6).                                                                  | Cross-spec review                    |
| OQ-P3  | Apakah `SecretStorePort` yang ada diperluas atau toko saudara ditambahkan untuk kredensial merchant (ADR-0190 bagian 3 sudah menandainya "perlu diverifikasi").                                                                    | Review keamanan                      |
| OQ-P4  | Angka rate limit untuk webhook dan endpoint pay link (nilai desain di berkas 04 adalah titik awal, belum diukur).                                                                                                                  | Baseline kapasitas                   |
| OQ-L1  | Retensi. **Dijawab:** baris keuangan 10 tahun sejak akhir tahun buku. Data pelanggan, pesanan, dan keluhan sekurangnya 5 tahun bila penerapannya penyelenggara perdagangan elektronik (PP 80/2019 Pasal 25(1)).                    | Tidak ada                            |
| OQ-L2  | Dasar dan peran. **Dijawab:** kontrak dan kewajiban hukum, tanpa persetujuan untuk invoice, tanda terima, atau pengingat. Tenant adalah pengendali; operator prosesornya (berkas 06 bagian 6). **Terbuka:** peran dan lokasi DOKU. | Operator: kontrak DOKU; nama petugas |
| OQ-L3  | Kelas cakupan PCI DSS (ADR-0190 bagian 5 menyatakan kelas SAQ A sebagai **asumsi**).                                                                                                                                               | Acquirer, kepatuhan                  |
| OQ-BP1 | Pastikan uang mengalir dari pelanggan ke akun merchant milik tenant dan **tidak pernah lewat operator**. Menyelenggarakan pembayaran butuh izin (PP 80/2019 Pasal 60(4)); aturan Bank Indonesia tidak dibaca.                      | Pemilik                              |

## Yang BELUM dikerjakan dan tidak boleh diklaim

- Tidak ada uji usabilitas untuk UX di berkas 02: **tidak ada temuan `UXT-*`**,
  yang menjadi penghalang gerbang 9 di bawah alur v2 sampai manusia menjalankan
  satu putaran atau pemilik mencatat pengecualian yang diterima.
- Tidak ada mock yang dibangkitkan dari kontrak (tooling ADR-0167 belum dibangun).
- Paket ini tidak melakukan panggilan DOKU atau Duitku apa pun, live maupun
  sandbox. Fakta DOKU di bawah berasal dari halaman resmi yang disebut di
  berkas 04 dan ADR; mereka dikutip, tidak dijalankan.
- Gerbang 9, onboarding merchant dengan DOKU, kredensial produksi, dan semua
  trafik live adalah tindakan pemilik.

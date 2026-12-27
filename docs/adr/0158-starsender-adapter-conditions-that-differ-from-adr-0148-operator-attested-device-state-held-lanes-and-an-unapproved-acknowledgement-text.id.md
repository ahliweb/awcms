🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0158-starsender-adapter-conditions-that-differ-from-adr-0148-operator-attested-device-state-held-lanes-and-an-unapproved-acknowledgement-text.md)

<!-- i18n-source-hash: sha256:045cc82d4e0c2b3ff560d64e755e9c6db80460ca3bc401bd27391f005d2c8d97 -->

# ADR-0158 — Adapter StarSender: kondisi yang berbeda dari ADR-0148 (status perangkat diatestasi operator, lane ditahan, hasil tak diketahui, teks pernyataan belum disetujui)

- **Status:** Diterima sebagai syarat (22 November 2026): Q1 sampai Q3 dijawab di bawah; Q4 diputuskan pemilik pada 27 Desember 2026, lihat amandemen terakhir. Adapter tetap OFF kecuali sebuah deployment menyalakannya.
- **Tanggal:** 2026-11-03
- **Pengambil keputusan:** ahliweb (pemilik). **Q1 sampai Q3 diputuskan 22 November 2026 lewat delegasi ke orchestrator (lihat Keputusan); Q4 belum diputuskan.** ADR ini mencatat apa yang harus dilakukan implementasi Issue #1142 secara berbeda dari, atau melampaui, isi [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) yang berstatus Diterima, agar pemilik dapat menerima, mengubah, atau menolak tiap butir. Agen tidak dapat mengubah keputusan pemilik di dalam pull request, sehingga ADR-0148 **tidak diubah**.
- **Memperluas (bila diterima):** [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) bagian 4 (semantik multi-pengirim, "`success` penyedia adalah diterima, tidak pernah terkirim"), bagian 7 (aturan penyedia tidak resmi), dan invarian I9 (masuk terverifikasi atau ditunda).
- **Diamandemen:** 2026-12-27 oleh [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md), lihat amandemen di akhir.
- **Terkait:** Issue #1142 (adapter), PR #1241, [ADR-0133](0133-generic-delivery-capability-whatsapp-promotion.id.md) (satu antrean, at-least-once), [ADR-0141](0141-permissions-may-require-an-enrolled-mfa-factor.id.md) (aturan step-up bersyarat), `docs/awcms/starsender-adapter-runbook.id.md`.

## Aman di-merge sebelum ini diterima

Kode yang bergantung pada ADR ini **mati secara bawaan dan gagal-tertutup**: `WHATSAPP_STARSENDER_ENABLED` tidak disetel secara bawaan, dan teks pernyataan yang dikirim membawa `approval: null`, sehingga **tidak ada pernyataan yang dapat dicatat, tidak ada perangkat StarSender yang dapat `connected`, dan tidak ada yang dapat dikirim** sampai pemilik menyetujui teksnya lewat perubahan yang ditinjau. Meng-merge pull request karenanya tidak mengubah perilaku deployment mana pun. Menerima ADR ini (atau mengubahnya) yang membuat adapter dapat dipakai; persetujuan teks adalah langkah manusia terpisah yang tidak dapat dilakukan ADR ini.

## Konteks

ADR-0148 menerima StarSender sebagai satu-satunya pengecualian tercatat atas "hanya antarmuka resmi" (I6) dan menetapkan syarat (bagian 4, bagian 7, I9, dan komentar Issue #1142 "Design gate lifted"): adapter mati secara bawaan, butuh pernyataan risiko per operator yang disimpan dengan penyedia, pengguna, waktu, dan versi teks serta dapat dicabut, perangkat baru boleh `connected` sesudahnya, `success` adalah "diterima" bukan "terkirim", tidak ada fallback atau rotasi, dan penyerapan status dan kontak butuh jalur terverifikasi atau mode status gagal-tertutup. Ia juga berkata "bawaan di produk turunan diaktifkan hanya setelah gerbang itu, **status perangkat terverifikasi**, dan persetujuan penerima", dan (bagian 4) bahwa pengirim yang "dinonaktifkan, dicabut, **terputus**, belum disetujui, atau milik tenant lain" membuat baris yang diklaim `failed` terminal.

Mengimplementasikannya terhadap dokumentasi publik StarSender (satu halaman, dibaca 3 November 2026) menemui fakta yang tidak diputuskan ADR:

- StarSender **tidak mendokumentasikan panggilan status perangkat tanpa efek samping**. Satu-satunya endpoint yang terbukti adalah pengiriman, yang mengirim pesan ke seseorang.
- StarSender mendokumentasikan webhook **tanpa autentikasi permintaan** (tanpa tanda tangan, header rahasia, atau tantangan).
- StarSender **tidak mendokumentasikan kunci idempotensi** dan tidak ada respons galat.
- Perangkat dapat terlepas pasangan oleh vendor atau ponsel kapan saja, yaitu kondisi sementara yang dapat diperbaiki tenant, bukan akhir akun.

## Apa yang berbeda dari ADR-0148, dan apa yang diusulkan

_Kolom:_ # — ADR-0148 berkata — ADR ini mengusulkan

- **1**
  - ADR-0148 berkata: Bawaan produk turunan hanya setelah "status perangkat **terverifikasi**". Kesehatan `channel_accounts` **dilaporkan konektor, tidak pernah ditegaskan seseorang**.
  - ADR ini mengusulkan: Perangkat StarSender `connected` hanya lewat `POST /accounts/{id}/attest-device`: **diatestasi operator, bukan diverifikasi**, dicatat sebagai kesehatan `OPERATOR_ATTESTED`. Ini **pengecualian tercatat** atas "kesehatan dilaporkan, tidak pernah ditegaskan seseorang", khusus penyedia ini, karena tidak ada yang dapat diverifikasi konektor. Ia butuh pernyataan aktif PENGATESTASI SENDIRI atas teks terkini, step-up bersyarat, dan kredensial tersimpan. Bila StarSender membuktikan panggilan status, konektor menggantikannya dan pengecualian berakhir.
- **2**
  - ADR-0148 berkata: Masuk/status: "webhook terverifikasi **atau** mode status gagal-tertutup"; Issue #1142 menambah "adendum ADR memutuskan mekanisme kompensasi apa pun".
  - ADR ini mengusulkan: **Mode status gagal-tertutup dipilih**: tidak ada rute webhook StarSender, tidak ada skema tanda tangan karangan, tidak ada status atau kontak yang diserap; pesan `sent` (diterima) dan tetap demikian. **Tidak ada mekanisme kompensasi yang diusulkan** (endpoint polling, bila StarSender mendokumentasikannya, butuh keputusan dan bukti sendiri).
- **3**
  - ADR-0148 berkata: Pengirim yang "terputus" membuat baris yang diklaim `failed` terminal (bagian 4).
  - ADR ini mengusulkan: Putusnya perangkat **yang dilaporkan penyedia** (`device_disconnected`) **menahan lane perangkat itu** (satu panggilan, tidak lebih) dan mencoba ulang dengan backoff dibatasi `WHATSAPP_SEND_MAX_RETRIES`, lalu terminal. Pengirim **control-plane** `revoked`, `disabled`, tanpa pernyataan, atau flag mati tetap terminal, persis seperti kata ADR-0148. Bedanya pada penyebab: ponsel yang perlu dipasang ulang adalah urusan tenant, dan menggagalkan semua pesan antre sekaligus membuang pesan yang ingin dikirim tenant. Tidak pernah ada yang dialihkan.
- **4**
  - ADR-0148 berkata: Pernyataan "disimpan" per operator (bagian 4, 7). Paket menamai `whatsapp_delivery.risk.acknowledge`.
  - ADR ini mengusulkan: Dimiliki `channel_accounts` (`awcms_channel_provider_risk_acknowledgements`, `sql/340`) karena ia menjaga `connected`, status control-plane; izinnya `channel_accounts.risk_acknowledgements.create` (`AccessAction` adalah kosakata tertutup), dengan `.read` dan `.revoke` berisiko tinggi. Catatan menyimpan SHA-256 dari kata-kata persis yang ditampilkan, hanya-tambah selain stempel pencabutan, tidak pernah dihapus, dengan waktu dicap database. Perangkat terikat pada pernyataan tempat ia diatestasi, dan mencabut pernyataan ITU mendegradasinya.
- **5**
  - ADR-0148 berkata: Antrean at-least-once (ADR-0133); klasifikasi percobaan ulang urusan adapter.
  - ADR ini mengusulkan: **Timeout, reset, atau 5xx APA PUN adalah hasil tak diketahui dan TIDAK dicoba ulang** (`outcome_unknown`), karena StarSender tidak mendokumentasikan kunci idempotensi dan percobaan ulang bisa mengirim pesan dua kali. Hanya kegagalan DNS, HTTP 429, batas laju yang dilaporkan, dan perangkat terputus yang dicoba ulang. Ini lebih ketat daripada adapter lain.
- **6**
  - ADR-0148 berkata: Key perangkat adalah kredensial di `channel_secrets` (bagian 5).
  - ADR ini mengusulkan: Mengganti key perangkat memindahkan perangkat penyedia tidak resmi kembali ke `pending` (`CREDENTIAL_REPLACED`) dalam transaksi yang sama dan butuh atestasi baru: status teratestasi adalah klaim tentang pemasangan key ITU.
- **7**
  - ADR-0148 berkata: Kondisi (4) issue: teks pernyataan harus disetujui pemilik bisnis (langkah manusia).
  - ADR ini mengusulkan: Tidak berubah dan **tidak dilakukan**: teks dikirim sebagai draf dengan `approval: null` dan endpoint menjawab `409 RISK_TEXT_NOT_APPROVED`. `textVersion` baru membatalkan semua pernyataan sebelumnya.
- **8**
  - ADR-0148 berkata: `ChannelAccountPort` adalah `1.0.0` (Issue #1141).
  - ADR ini mengusulkan: `1.1.0`, aditif: dua alasan penolakan terminal, `RISK_ACKNOWLEDGEMENT_REQUIRED` dan `PROVIDER_ADAPTER_DISABLED` (ditanyakan sebelum secret apa pun dibaca). Tidak ada tanda tangan yang berubah.

## Keputusan (diusulkan)

Menerima butir 1 sampai 8 sebagai kondisi di mana adapter StarSender boleh dipakai, sebagaimana diimplementasikan di PR #1241, dengan sisa berikut dicatat, bukan disembunyikan:

- Kontrak kawat **belum diverifikasi terhadap API live** (hanya badan sukses yang terdokumentasi); daftar verifikasinya `docs/awcms/starsender-adapter-runbook.id.md` bagian 6 dan harus dijalankan dengan perangkat uji sebelum pemakaian produksi apa pun.
- Status perangkat adalah **klaim operator**; perangkat terputus ditemukan lewat pengiriman gagal, bukan probe, dan worker tidak punya hak tulis, sehingga ia tidak menandai akun `degraded` sendiri.
- Pernyataan tersimpan membuktikan seseorang menerima sebuah versi teks, bukan bahwa ia memahaminya; apakah pernyataan milik pengguna yang dinonaktifkan atau dihapus masih dihitung belum diputuskan (catatan bertahan setelah penghapusan orangnya, dengan sengaja) dan aturan yang bersih belum ditemukan.
- Persetujuan pemasaran masih dikunci per tenant dan penerima, bukan business scope (keputusan terbuka M4 Issue #1231, tidak disentuh).

## Pertanyaan untuk pemilik

1. Apakah status perangkat **tercatat dan diatestasi operator** dapat diterima untuk StarSender sebagai pengganti "status perangkat terverifikasi" (butir 1), mengingat tidak ada verifikasi? Bila tidak, alternatifnya tidak ada perangkat StarSender yang dapat `connected`.
2. Apakah **menahan lane dan mencoba ulang** putusnya perangkat yang dilaporkan penyedia dapat diterima, alih-alih menggagalkan semua pesan antre secara terminal (butir 3)?
3. Apakah **tidak mencoba ulang 5xx atau timeout** adalah pertukaran yang tepat antara kemungkinan pesan hilang dan kemungkinan duplikat (butir 5)?
4. Setujui (atau tulis ulang) **teks pernyataan** dan isi `approval`-nya lewat perubahan yang ditinjau (butir 7). Pemilik bisnis atau penasihat hukum yang melakukannya, bukan agen.

## Alternatif yang ditolak

- **Mengedit ADR-0148 dalam pull request implementasi.** Itu mengubah keputusan pemilik yang Diterima tanpa pemilik. ADR ini ada untuk mencegahnya.
- **Hanya status perangkat "terverifikasi".** Mustahil tanpa panggilan status; adapter tidak pernah dapat diaktifkan.
- **Webhook yang dilindungi kerahasiaan URL.** Dilarang I9: penelepon tak terautentikasi dapat mengubah status pelanggan.
- **Mencoba ulang 5xx seperti adapter lain.** Gateway yang gagal mungkin sudah meneruskan pesan; tanpa kunci idempotensi itu bisa mengirim dua kali ke seseorang.
- **Menggagalkan semua pesan antre saat perangkat terputus.** Membuang pesan untuk kondisi yang diperbaiki tenant dalam hitungan menit; penahanan lane membatasi biayanya dengan anggaran percobaan ulang.

## Konsekuensi

- **Positif:** setiap titik di mana implementasi melampaui ADR-0148 terlihat, dapat dipertanggungjawabkan, dan dapat dibalik oleh pemilik; kode aman di-merge karena mati dan gagal-tertutup.
- **Negatif:** adapter tidak dapat dipakai sampai pemilik memutuskan; bila pemilik menolak butir 1, kode yang mengatestasi perangkat harus dihapus dan adapter menjadi tidak dapat dipakai.
- **Netral:** tidak ada perubahan perilaku untuk deployment mana pun sampai flag disetel, teks disetujui, dan operator menyatakan serta mengatestasi.

## Keputusan (22 November 2026, K4)

Keputusan didelegasikan pemilik kepada orchestrator ("pilihkan yang terbaik sesuai rekomendasi dan praktek profesional, prioritas skalabilitas, performa dan security"). Diterima sebagai syarat:

- **Q1: ya.** Atestasi operator atas status perangkat diterima sebagai pengecualian tercatat dari "kesehatan dilaporkan, tidak pernah dinyatakan seseorang"; berakhir begitu ada status call.
- **Q2: ya.** Putusnya perangkat yang dilaporkan penyedia menahan lane, dengan anggaran retry terbatas.
- **Q3: ya.** Tanpa retry untuk 5xx atau timeout: hasilnya `unknown` dan pesan tidak pernah dikirim ulang secara buta.
- **Q4: TIDAK diputuskan agen.** Teks pengakuan memikul akuntabilitas hukum (UU PDP). Agen menyiapkan draf; pemilik atau penasihat hukum yang menyetujui. Tetap terbuka dan teks dikirim dengan `approval: null`.

Adapter tetap OFF. Penggunaan produksi hanya setelah Q4 disetujui dan checklist di `docs/awcms/starsender-adapter-runbook.md` bagian 6 dijalankan dengan perangkat uji. Konektor resmi Meta Cloud API (#1143) didahulukan atas gateway tak resmi ini.

## Amandemen 2026-12-27 — Q4 hanya butuh pemilik, dan teksnya mendapat satu baris (ADR-0201)

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27 (ADR-0201).
- Ini pembacaan proyek sendiri atas hukum, bukan nasihat hukum: [`legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md).

- Tidak ada hukum yang dibaca meminta ahli hukum menyetujui teks pernyataannya. **Q4 tetap terbuka untuk pemilik saja.** Adapter tetap mati dan teksnya tetap `approval: null`.
- Pemilik memutuskan menambah satu baris tentang data pribadi: "Nomor penerima dan isi pesan dikirim ke StarSender. Anda menyatakan punya dasar hukum, penerima sudah diberi tahu, dan Anda menyetujui StarSender sebagai prosesor." Bagian terakhir mengikuti UU PDP Pasal 51(5).
- Diputuskan, belum dibangun (#1142): baris itu dan `textVersion` baru butuh perubahan kode. Pemilik menyetujui teksnya setelah itu.

## Amandemen 2026-12-27, kedua — Q4 disetujui

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27, sekitar 13.30 WIB ("setujui dengan baris itu"), dan dalam dialog kedua sekitar 14.50 WIB (pernyataan itu ditambahkan, komentar di Issue #1142).
- **Disetujui:** lima baris draf dan dua baris lagi, diletakkan sebelum baris terakhir, sebagai `textVersion` `starsender-2026-12-1`:
  1. "Isi pesan beserta data pribadi di dalamnya, termasuk nomor tujuan, melewati dan dapat disimpan oleh StarSender."
  2. "Anda menyatakan memiliki dasar hukum untuk itu, penerima sudah diberi tahu, dan Anda menyetujui StarSender sebagai prosesor data."

  Baris bahasa Indonesia itu yang dibaca pemilik; baris bahasa Inggris menerjemahkannya. Kode mencatat persetujuan sebagai peran, bukan nama (syarat 4).

- **Ini menggantikan redaksi baris pada amandemen di atas** dan mempertahankan isinya: dasar hukum, pemberitahuan ke penerima, dan persetujuan atas StarSender sebagai prosesor (UU PDP Pasal 51(5)) dinyatakan oleh orang yang membuat pernyataan. Catatannya membuktikan pernyataan itu diberikan, bukan bahwa isinya benar.
- **Kalimat di atas bahwa teks dikirim dengan `approval: null`**, atau bahwa tidak ada yang bisa dinyatakan, menggambarkan waktu sebelum catatan ini.
- **Adapter tetap mati.** Tanpa `WHATSAPP_STARSENDER_ENABLED`, pernyataan ditolak (`503 PROVIDER_ADAPTER_DISABLED`), jadi persetujuan ini tidak mengubah pengiriman, perangkat, atau catatan apa pun di deployment seperti itu. Route baca kini melaporkan teksnya sebagai disetujui.
- Pemakaian produksi tetap butuh checklist di `docs/awcms/starsender-adapter-runbook.md` bagian 6.

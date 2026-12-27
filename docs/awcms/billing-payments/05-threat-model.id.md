🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](05-threat-model.md)

<!-- i18n-source-hash: sha256:ac66eb3c266a3607e24651bfb2837891f0e3377d08cb57feeeaf3b4b4ad3f692 -->

# 05. Model ancaman — billing dan pembayaran (irisan pertama)

Langkah alur 3 (dan lintasan kedua di gerbang 9). Melengkapi, tidak menggantikan,
[`../20_threat_model_security_architecture.md`](../20_threat_model_security_architecture.md)
dan peta kontrol [`../standar-performa-dan-keamanan.md`](../standar-performa-dan-keamanan.md).
Ia menjawab "siapa penyerangnya"; [berkas 06](06-dpia-draft.id.md) menjawab
"data siapa yang ada di sini". Indeks: [README](README.id.md). Review keamanan
oleh `awcms-security-auditor` atas inti payments dan tiap adapter wajib sebelum
merge (ADR-0190 bagian 11); dokumen ini adalah masukannya, bukan hasilnya.

**Pernyataan hukumnya adalah pembacaan proyek atas hukum, bukan nasihat hukum:** [`legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md).

## 1. Aset

| Aset                                             | Mengapa penting                                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------- |
| Kredensial merchant (Client ID, Secret DOKU)     | Memalsukan request bertanda tangan, membaca atau membuat order atas nama tenant. |
| Kebenaran pembayaran (attempt, alokasi, invoice) | Penipuan: layanan gratis, kredit ganda, buku salah.                              |
| Token webhook dan token pay link                 | Pintu masuk yang melewati sesi.                                                  |
| Data pribadi pembayar dan pelanggan, NPWP        | UU PDP; sensitif; pencurian identitas.                                           |
| Urutan nomor invoice dan dokumen final           | Bukti; celah atau suntingan adalah temuan audit.                                 |
| Ketersediaan penerima dan dispatcher             | Penerima terblokir menunda kebenaran; yang dibanjiri memakan biaya.              |

## 2. Batas kepercayaan

1. Internet ke route webhook dan pay link (**tak terautentikasi**).
2. Browser ke API admin (sesi, CSRF, ABAC).
3. AWCMS ke DOKU (keluar, host tetap, HTTPS).
4. Halaman hosted DOKU ke browser pembayar (di luar kendali kita; kita tidak
   pernah melihat data instrumen).
5. Tenant ke tenant (RLS FORCE).
6. Role aplikasi ke role worker (dispatcher, sweeper; grant minimum).
7. `billing` ke `payments` hanya lewat port netral; `billing` ke
   `identity_access` hanya lewat port.

Di luar cakupan: kompromi DOKU sendiri, host, atau superuser database (dicakup
model seluruh repo).

## 3. Ancaman, kontrol dan buktinya

ID `T` dirujuk tes dan tiket. "Tes merah" adalah tes mutasi atau negatif yang
harus gagal bila kontrol dilepas (bagian 4 mendaftarnya sekali).

| ID   | Ancaman (STRIDE)                                                                                                                                        | Kontrol                                                                                                                                                                                                                                                                                                                                                     | Tes merah |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| T-01 | **Webhook palsu** (spoofing): penyerang mengirim "SUCCESS" untuk invoice orang.                                                                         | Signature native DOKU atas byte mentah persis dengan secret akun, banding constant-time, 401 seragam; token me-resolve tenant dan akun.                                                                                                                                                                                                                     | M1, M2    |
| T-02 | **Signature atas body yang diserialisasi ulang** (tampering): parser menormalkan JSON dan verifier menandatangani sesuatu yang tidak dikirim penyerang. | Verifikasi atas byte mentah yang dibaca sekali; parse hanya sesudahnya.                                                                                                                                                                                                                                                                                     | M1        |
| T-03 | **Replay** notifikasi asli (repudiation, tampering).                                                                                                    | Kunci dedupe tahan lama di bawah advisory lock; jendela `Request-Timestamp` kita sendiri (nilainya milik kita, OQ-D3); pengulangan dijawab 2xx tanpa efek kedua. Replay `SUCCESS` karena itu tidak mengubah apa pun.                                                                                                                                        | M4        |
| T-04 | **Manipulasi nominal** saat checkout: pembayar atau klien mengubah nominal.                                                                             | Nominal hanya berasal dari invoice beku di sisi server, tidak pernah dari request; attempt menyimpannya; nominal notifikasi harus sama.                                                                                                                                                                                                                     | M3        |
| T-05 | **Nominal atau currency tidak cocok** pada notifikasi asli yang bertanda tangan.                                                                        | Langkah pengikatan: ketidakcocokan menjadi item rekonsiliasi, **tanpa perubahan state**.                                                                                                                                                                                                                                                                    | M3        |
| T-06 | **Kebingungan tenant**: payload menyebut tenant atau merchant lain.                                                                                     | Tenant hanya dari token path opaque; client id di payload harus sama dengan milik akun; lingkungan harus cocok; FK tenant komposit dan RLS FORCE sebagai tembok terakhir.                                                                                                                                                                                   | M2, R1    |
| T-07 | **Redirect dipercaya sebagai sukses** (spoofing): penyerang membuka URL kembali.                                                                        | Kembali hanya memicu inquiry; teks sukses hanya setelah fakta terautentikasi.                                                                                                                                                                                                                                                                               | M5        |
| T-08 | **Pembayaran ganda memberi hak dua kali** (konkurensi): dua notifikasi atau yang terlambat.                                                             | Alokasi di bawah row lock payable dengan pemeriksaan sisa nominal; yang terlambat dan ganda masuk rekonsiliasi; tidak pernah auto-refund.                                                                                                                                                                                                                   | M6, M9    |
| T-09 | **Attempt pengganti saat satu unknown** (tagihan ganda).                                                                                                | Attempt belum selesai memblokir pengganti kecuali kedaluwarsa atau pembatalan otoritatif atau resolusi yang disetujui.                                                                                                                                                                                                                                      | M7        |
| T-10 | **Failover lintas provider pada `accepted` atau `unknown`** (tagihan ganda).                                                                            | `decideRouting` dengan kind `financial`; failover default mati; hanya satu provider di irisan ini.                                                                                                                                                                                                                                                          | M8        |
| T-11 | **SSRF**: penyerang mengarahkan server kita ke host internal atau sembarang.                                                                            | Host keluar berasal dari peta tetap di dalam kode menurut lingkungan; tidak ada host atau URL dari tenant, pembayar, atau provider yang di-fetch; redirect tidak diikuti; URL kembali dan notifikasi adalah **nilai tersimpan yang divalidasi terhadap domain terverifikasi tenant**, tidak pernah di-fetch kita. Field payload yang mirip URL adalah data. | N1        |
| T-12 | **Open redirect / penyalahgunaan URL kembali** pada halaman bayar.                                                                                      | URL kembali dibangun di sisi server dari domain terverifikasi tenant dan id attempt; tanpa parameter `next`.                                                                                                                                                                                                                                                | N2        |
| T-13 | **Kebocoran secret** lewat log, galat, baris audit, konteks AI, backup.                                                                                 | Kredensial dienkripsi dengan ring bersama, AAD = tenant, baris, tujuan; API hanya-tulis; key ring field-encryption hilang berarti **fail closed**; kunci `redaction.ts` diperluas di irisan yang sama; teks galat provider tidak pernah dikembalikan atau dilog; tanpa secret di path (token adalah nilai lookup, di-hash saat disimpan).                   | M10       |
| T-14 | **Pemakaian ulang secret antara sandbox dan live** atau antar tenant.                                                                                   | Akun merchant terpisah per lingkungan; unique constraint; live butuh flag pemilik; token webhook per akun.                                                                                                                                                                                                                                                  | N3        |
| T-15 | **Data kartu atau dompet sampai ke kita** (perluasan cakupan PCI).                                                                                      | Hanya hosted checkout; field payload yang cocok dengan kunci mirip PAN dibuang sebelum penyimpanan dan dihitung; skema tak punya kolom seperti itu.                                                                                                                                                                                                         | M10       |
| T-16 | **Enumerasi atau pencurian pay link.**                                                                                                                  | Token acak 256-bit, hash saat disimpan, kedaluwarsa, pencabutan, 404 seragam, rate limit per alamat, token tidak pernah dilog (konfigurasikan proxy untuk tidak mencatat path); tautan hanya memberi "lihat invoice minimal" dan "mulai attempt".                                                                                                           | N4        |
| T-17 | **Banjir webhook / DoS.**                                                                                                                               | Off berarti 404; dua bucket sebelum pekerjaan database apa pun; body dibatasi; bucket per alamat hanya menghitung request tak terverifikasi.                                                                                                                                                                                                                | N5        |
| T-18 | **Entitlement sebagai pemberi hak** (elevasi).                                                                                                          | Entitlement deny-only (`access:entitlement:deny-only:check`); billing meminta `identity_access` lewat port menaikkan langganan dan tidak pernah menulis tabelnya.                                                                                                                                                                                           | M11       |
| T-19 | **Penyuntingan invoice final atau pembayaran settled** (tampering, repudiation).                                                                        | Dibekukan trigger; koreksi adalah credit note baru atau baris reversal; audit.                                                                                                                                                                                                                                                                              | M12       |
| T-20 | **Penyalahgunaan orang dalam**: satu orang membuat, mem-void, dan menyelesaikan.                                                                        | Entri registri pemisahan tugas; resolusi rekonsiliasi dan ungkap NPWP butuh alasan dan diaudit di `warning`; refund dan pembayaran manual OFF dan berpintu persetujuan.                                                                                                                                                                                     | M13       |
| T-21 | **CSRF** pada mutasi admin.                                                                                                                             | Perlindungan CSRF admin yang ada; `Idempotency-Key` wajib; cookie sesi same-origin.                                                                                                                                                                                                                                                                         | R2        |
| T-22 | **Mass assignment** (klien menyetel state, nomor, tenant, `paid`).                                                                                      | Skema request tertutup (`additionalProperties: false`); server menurunkan state, nomor dan tenant.                                                                                                                                                                                                                                                          | R3        |
| T-23 | **Injeksi log atau audit dan PII di telemetri.**                                                                                                        | Logging terstruktur dengan redaksi; hanya identifier termasking; tanpa body mentah; tanpa NPWP di baris mana pun selain kolom terenkripsinya.                                                                                                                                                                                                               | M10       |
| T-24 | **Replay panggilan create kita sendiri** setelah timeout (order ganda).                                                                                 | `Request-Id` adalah identitas idempotensi attempt; outcome `unknown` direkonsiliasi, tidak diulang membabi buta; attempt belum selesai memblokir pengganti.                                                                                                                                                                                                 | M7        |
| T-25 | **Selisih jam** membuat notifikasi valid ditolak atau replay diterima.                                                                                  | Jendela cukup lebar sebagai penahan kecepatan replay, bukan dedupe (dedupe adalah kontrolnya); jam database bila aturan bergantung waktu; signature valid di luar jendela dilog untuk operator, tidak dibuang diam-diam.                                                                                                                                    | N6        |
| T-26 | **Gangguan provider / notifikasi tertunda** membuat invoice macet.                                                                                      | Sweep status inquiry dengan tunggu minimum 60 detik; item belum selesai terlihat di antrean rekonsiliasi; runbook gangguan mendapat bagian billing.                                                                                                                                                                                                         | N7        |
| T-27 | **Role worker kelebihan hak.**                                                                                                                          | Grant kolom minimum; tes terikat-role; dispatcher tidak bisa membaca tenant lain tanpa menyetel konteks dari baris yang diklaim.                                                                                                                                                                                                                            | R1        |

## 4. Tes mutasi dan negatif (masing-masing harus merah bila kontrolnya dirusak)

Dari ADR-0190 bagian 11, diberi nomor di sini agar tiket dapat mengutipnya.

| ID  | Mutasi (rusak kontrol, tes harus gagal)                                                         |
| --- | ----------------------------------------------------------------------------------------------- |
| M1  | Menerima signature yang dihitung atas body yang diserialisasi ulang, bukan byte mentah.         |
| M2  | Me-resolve tenant atau akun dari payload, bukan dari token path.                                |
| M3  | Menerima ketidakcocokan nominal, currency, order, atau lingkungan sebagai perubahan state.      |
| M4  | Membuang lock dedupe: dua pengiriman identik konkuren sama-sama berlaku.                        |
| M5  | Menandai invoice paid dari redirect atau callback klien.                                        |
| M6  | Membiarkan dua pembayaran sama-sama teralokasi ke satu invoice.                                 |
| M7  | Mengizinkan attempt pengganti saat satu `unknown` atau `pending`.                               |
| M8  | Failover ke provider lain pada `accepted` atau `unknown`.                                       |
| M9  | Membiarkan pembayaran terlambat atau ganda memberi hak dua kali.                                |
| M10 | Mencatat atau menyimpan field kartu, signature, atau secret; mengembalikan teks galat provider. |
| M11 | Membiarkan entitlement memberi hak.                                                             |
| M12 | Menyunting invoice final atau pembayaran settled.                                               |
| M13 | Membiarkan refund atau pembayaran manual berjalan tanpa persetujuan atau dengan flag mati.      |

Tes negatif dan terikat-role (bukan mutasi): **N1** request keluar ke host di
luar allowlist mustahil secara konstruksi; **N2** halaman bayar tidak menerima
parameter redirect; **N3** akun live tidak bisa dibuat tanpa flag pemilik, dan
token sandbox tidak pernah me-resolve akun live; **N4** token tak dikenal,
kedaluwarsa dan dicabut mengembalikan respons sama dalam waktu sebanding; **N5**
bucket per alamat menjawab 429 sebelum query apa pun berjalan; **N6** signature
valid di luar jendela ditolak dan dilog tanpa secret; **N7** `pending` yang
macet diambil sweep. **R1** isolasi lintas tenant sebagai role worker nyata;
**R2** mutasi tanpa perlindungan CSRF ditolak; **R3** field body tak dikenal ditolak.

Tes signature memakai **vektor yang diturunkan dari prosedur terpublikasi DOKU**
dengan Client-Id dan secret sintetis, dihitung independen di dalam tes, tidak
pernah kredensial nyata. Apakah DOKU menerbitkan contoh hitung untuk dipatok
tidak terverifikasi; bila tidak ada, vektor uji dibangkitkan dari resep yang
terdokumentasi dan putaran sandbox (langkah manusia) mengonfirmasinya.

## 5. Rahasia dan konfigurasi

- Rahasia: kredensial merchant hanya di ciphertext
  `awcms_payments_merchant_accounts`; env memegang key ring dan flag, tidak
  pernah secret merchant. Flag usulan: `PAYMENTS_ENABLED`, `BILLING_ENABLED`
  (off secara default; ditambahkan ke referensi env dan
  `config:env:coverage:check` di PR implementasi, bukan sekarang).
- Resolve secret hanya terjadi di dalam panggilan dispatcher atau verifier dan
  plaintext hidup selama panggilan itu; tidak pernah di-cache antar request.
- Rotasi: tulis kredensial baru, pertahankan yang lama valid sampai DOKU Back
  Office diubah (langkah manusia), lalu pensiunkan; keduanya diaudit.
- Memperluas `SecretStorePort` atau menambah toko saudara: OQ-P3.
- Jangan log path `/api/v1/payments/webhooks/` dan `/api/v1/billing/pay/` di
  reverse proxy (token ada di path), seperti runbook WhatsApp sudah menyatakannya
  untuk webhook-nya.

## 6. Risiko residual (diterima hanya oleh orang bernama)

- Kebijakan retry, IP sumber dan toleransi timestamp DOKU tidak diketahui (OQ-D1
  sampai OQ-D3); desain tidak bergantung padanya tetapi interval sweep adalah
  tebakan sampai OQ-D1 terjawab.
- Pay link adalah bearer token: siapa pun yang memegangnya dapat memulai attempt
  untuk invoice itu (tidak membaca lebih, tidak menandai apa pun paid). Diterima
  hanya bila validasi UX mengonfirmasinya (OQ-P1).
- Kelas cakupan PCI adalah asumsi (OQ-L3): hanya acquirer yang dapat memastikannya.
- Bahwa uang tidak pernah lewat operator adalah aturan desain yang masih dipastikan pemilik
  (OQ-BP1).
- Admin tenant dengan `payments.accounts.manage` dapat mengarahkan akunnya ke
  merchant-nya sendiri; itu disengaja (merchant adalah milik tenant) dan uang
  mengalir ke mereka, bukan ke operator.
- Perilaku live tidak bisa dibuktikan oleh mock; E2E sandbox dan persetujuan
  live adalah langkah manusia.

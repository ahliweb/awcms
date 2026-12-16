🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](06-dpia-draft.md)

<!-- i18n-source-hash: sha256:689bcc52a0a78ff0d7c2aeefdff8cd4cb46afd6cb84ae523d6cfcde850dc9f60 -->

# 06. Draf DPIA — billing dan pembayaran (irisan pertama)

> **Status: DRAF, belum ditandatangani.** Mengikuti
> [`../templates/privacy-analysis-template.md`](../templates/privacy-analysis-template.md)
> dan [`../privacy-analysis.md`](../privacy-analysis.md) seluruh repo. Ia menjawab
> apa yang dikumpulkan **desain** dan di mana repo menegakkan batas. Ia **tidak**
> menjawab pertanyaan hukum yang hanya bisa dijawab operator dan penasihat hukum
> (bagian 6), dan bukan nasihat hukum. Tidak ada di sini yang disetujui
> pengendali, DPO, atau penasihat hukum.

- **Issue:** `#1857` · **Tanggal:** 2026-12-16 · **Penulis:** agen rekayasa
- **Kelas perubahan:** modul baru (alur penuh 1 sampai 12, ADR-0190).
- Indeks: [README](README.id.md). Kontrol teknis: [berkas 05](05-threat-model.id.md).

## 1. Data pribadi dan keuangan apa yang baru?

| Data                                                             | Tabel (usulan, berkas 03)       | Dari siapa                | Dilihat siapa                                            |
| ---------------------------------------------------------------- | ------------------------------- | ------------------------- | -------------------------------------------------------- |
| Nama legal dan alamat pelanggan                                  | `awcms_billing_profiles`        | staf penagihan tenant     | operator billing; termasking di daftar                   |
| E-mail dan telepon kontak                                        | `awcms_billing_profiles`        | staf tenant atau pembayar | operator billing; penyedia e-mail untuk pengiriman       |
| **NPWP atau NIK**                                                | `awcms_billing_profiles`        | staf tenant               | peninjau keuangan hanya lewat ungkap yang diaudit        |
| Baris invoice, nominal, tanggal                                  | invoice dan baris               | diturunkan                | peran billing dan keuangan                               |
| Fakta payment attempt: referensi provider, nominal, state, waktu | attempt, alokasi, settlement    | provider lewat kita       | peran billing dan keuangan                               |
| Metadata notifikasi provider: hash, id request, vonis            | inbox                           | DOKU                      | sistem dan peninjau keuangan (tanpa body mentah di API)  |
| **Kredensial merchant** (bukan data pribadi; rahasia)            | akun merchant                   | admin gateway tenant      | tidak seorang pun (hanya-tulis); verifier saat panggilan |
| Token pay link (hash)                                            | pay links                       | dibangkitkan              | sistem                                                   |
| Alamat IP pembayar atau pemanggil                                | hanya bucket rate-limit dan log | jaringan                  | rate limiter; **tidak disimpan di baris bisnis**         |

**Tidak dikumpulkan, secara desain:** nomor kartu, CVV, masa berlaku, token
kartu, kredensial bank, PIN dompet, identifier instrumen pembayar. Pelanggan
memasukkannya di halaman hosted DOKU. Payload yang tak terduga membawa field
semacam itu dibuang sebelum penyimpanan (berkas 05, T-15). Apakah **nama dan
e-mail pembayar sebagaimana diketik di halaman DOKU** sampai ke kita dalam
notifikasi **tidak terverifikasi** (daftar field notifikasi tidak ditangkap);
bila sampai, mereka dibuang kecuali ada tujuan terdokumentasi. Perlu konfirmasi
(OQ-D12).

## 2. Tujuan dan keperluan

| Tujuan                                            | Data yang dibutuhkan                  | Bukan tujuan                            |
| ------------------------------------------------- | ------------------------------------- | --------------------------------------- |
| Menerbitkan dan menyimpan invoice (catatan hukum) | profil, baris, nominal                | pemasaran, profiling, penjualan ulang   |
| Menagih pembayaran lewat provider hosted          | nominal, referensi kita, label tenant | menyimpan instrumen                     |
| Tanda terima dan pengingat pembayaran             | e-mail                                | newsletter (model persetujuan terpisah) |
| Rekonsiliasi dan audit                            | referensi, nominal, state             | analitik atas pembayar                  |
| Data faktur pajak (kelak, di luar cakupan)        | NPWP                                  | tidak diaktifkan di irisan ini          |

Minimisasi data: halaman pembayar hanya menampilkan penjual, nomor invoice, baris
dan total; nama profil ditampilkan termasking. NPWP opsional kecuali penjual
membutuhkannya di invoice (konfigurasi penjual, bukan syarat platform).

## 3. Berapa lama, dan apa yang menghapusnya?

Setiap tabel baru punya deskriptor `dataLifecycle` di migrasi yang sama,
dijaga `data-lifecycle:table-coverage:check`. Draf ini **tidak menyalin angka
retensi** (mereka basi; lihat `privacy-analysis.md` bagian 1). Kelas retensi dan
pertanyaan hukum yang terbuka ada di [berkas 03](03-erd-data-dictionary.id.md)
bagian 4 dan OQ-L1.

- Invoice, baris, attempt, alokasi dan item rekonsiliasi adalah catatan keuangan:
  disimpan selama periode pencatatan hukum, **tidak dapat dihapus atas permintaan
  subjek data** selama periode itu berjalan. Produk harus menyatakannya, bukan
  berpura-pura sebaliknya.
- Field pribadi profil penagihan: disimpan selama hubungan ada lalu selama minimum
  hukum; registri subject-data mendapat entri agar ekspor mencakupnya; penghapusan
  profil **memseudonimkan** field profil sementara invoice mempertahankan data
  identitas yang diwajibkan hukum (himpunan pastinya OQ-L1).
- Body mentah inbox (bila disimpan sama sekali): periode terpendek yang dibutuhkan
  rekonsiliasi, diredaksi; hash dan id lebih lama.
- Legal hold dihormati: purge manual sumber daya yang ditahan ditolak.
- "Selamanya" bukan kelas retensi di sini; baris tanpa kelas yang diputuskan
  memblokir migrasi lewat gerbang.

## 4. Siapa yang bisa melihatnya?

- Tenant-scoped, RLS `FORCE`, ABAC default-deny, permission di berkas 03 bagian 7. **Tidak ada permission platform-scoped** dan tidak ada baca lintas tenant di
  irisan ini.
- Keluar dari sistem: (a) **DOKU** menerima nominal, referensi order kita dan
  data order tingkat-tampilan yang **kita pilih kirim**; desain tidak mengirim
  **data pribadi pembayar di luar yang dipaksakan halaman hosted DOKU kepada
  kita** (field pelanggan minimum yang DOKU butuhkan, bila ada, adalah OQ-D12 dan
  harus didaftar sebelum implementasi); (b) **penyedia e-mail** menerima e-mail
  pembayar dan pesan untuk tanda terima dan pengingat, lewat modul e-mail yang ada
  dan daftar supresinya.
- Fitur AI: tidak ada. Payload provider dan data pribadi tidak pernah masuk
  konteks AI.
- Pay link yang menghadap pelanggan tidak menampilkan lebih dari yang sudah
  diketahui pembayar.

## 5. Redaksi dan log

Nama kunci baru harus tercakup `REDACTION_KEYS`
(`src/modules/_shared/redaction.ts`); nama baru yang tidak cocok pola apa pun
tidak diredaksi, sehingga PR implementasi harus menambahkan sedikitnya: client id
dan secret key, signature dan digest, NPWP, token pay link, token webhook, e-mail
dan telepon pada baris billing, referensi order provider hanya sebagai ekor
termasking. Baris audit membawa id dan nilai termasking. Aksi audit
`billing.profiles.reveal` mencatat alasan, bukan nilainya. Reverse proxy tidak
boleh mencatat path webhook dan pay link (token ada di dalamnya).

## 6. Hak subjek data, dan yang hanya bisa dijawab operator

Repo belum punya alur per-subjek (`privacy-analysis.md` bagian 4). Untuk modul
ini: ekspor mencakup field profil penagihan dan invoice yang menyebut orangnya;
koreksi dimungkinkan pada draf atau lewat dokumen baru, tidak pernah dengan
menyunting invoice final; penghapusan bersifat parsial karena alasan di bagian 3.

**Hanya operator, pengendali dan penasihat hukum yang dapat menjawab** (didaftar
agar tak seorang pun mengira templat sudah menjawabnya), OQ-L2:

- **dasar hukum** untuk tiap tujuan dan apakah persetujuan dibutuhkan untuk
  e-mail tanda terima (pelaksanaan kontrak adalah dasar yang mungkin; tidak
  diputuskan di sini);
- **peran** tenant (pengendali data pelanggannya), operator (prosesor atau
  pengendali untuk penagihan platform ke tenant) dan DOKU (pengendali atau
  prosesor sendiri untuk pembayaran itu), dan **perjanjian pemrosesan** yang
  mengikutinya;
- **transfer lintas negara**: di mana DOKU, penyedia e-mail dan hosting
  memproses data;
- penunjukan **DPO** dan jalur **pemberitahuan pelanggaran** (tenggat UU PDP);
- **periode retensi** untuk catatan pajak dan dagang (OQ-L1);
- apakah NPWP boleh disimpan sama sekali untuk penjual tertentu, dan atas dasar apa.

## 7. Daftar risiko

| Risiko                                             | Kemungkinan (draf) | Dampak | Mitigasi                                                                                                   | Residual |
| -------------------------------------------------- | ------------------ | ------ | ---------------------------------------------------------------------------------------------------------- | -------- |
| NPWP bocor lewat daftar, log, atau ekspor          | rendah             | tinggi | terenkripsi, keyed hash, termasking, ungkap diaudit, kunci redaksi, ekspor mengecualikannya secara default | rendah   |
| Data pelanggan terpapar lintas tenant              | rendah             | tinggi | RLS FORCE, FK komposit, tes terikat-role                                                                   | rendah   |
| Pay link diteruskan ke pihak ketiga                | sedang             | rendah | tautan hanya menampilkan data minimal; kedaluwarsa; pencabutan                                             | rendah   |
| Retensi berlebih catatan keuangan                  | sedang             | sedang | deskriptor per tabel; kelas ditentukan penasihat hukum (OQ-L1)                                             | terbuka  |
| Retensi kurang (menghapus yang diwajibkan hukum)   | rendah             | tinggi | baris keuangan tidak dapat dihapus atas permintaan; legal hold dihormati                                   | rendah   |
| Provider (DOKU) memegang data lebih dari dugaan    | tidak diketahui    | sedang | kirim yang minimum; ketentuan pemrosesan dengan DOKU (operator); daftar field OQ-D12                       | terbuka  |
| E-mail tanda terima atau pengingat ke alamat salah | sedang             | rendah | kirim hanya ke e-mail profil; tanpa data pembayar di pesan di luar ringkasan invoice                       | rendah   |

Nilai "kemungkinan" adalah penilaian draf tanpa bukti, untuk ditinjau ulang pada
lintasan kedua langkah 3 di gerbang 9.

## 8. Persetujuan

Bagian ini tetap kosong sampai manusia mengisinya: nama pengendali atau DPO,
tanggal tinjauan penasihat hukum, keputusan (disetujui, disetujui dengan syarat,
ditolak), syarat. **Persetujuan yang kosong adalah keadaan yang benar untuk draf
ini.** Bila deployment operator kelak membutuhkan addendum per-deployment gaya
gerbang payroll (`dpia-addenda/`), itu keputusan pemilik terpisah dan tidak
dibuat di sini.

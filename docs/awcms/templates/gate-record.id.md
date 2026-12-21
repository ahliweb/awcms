🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](gate-record.md)

<!-- i18n-source-hash: sha256:939f751f8c0379095eff3332fdb36667983fcee230cfbde0aba4a7befe237561 -->

# Berita acara gerbang (gerbang 9 dan 15 alur pengembangan)

> Berita acara satu kali pelaksanaan gerbang. **Hanya struktur:** baris di bawah
> adalah bentuk catatannya dan tidak membawa keputusan produk. Gerbang yang
> dijalankan tanpa berita acara dianggap tidak terjadi, karena kelak tidak ada
> yang bisa memastikan apa yang diperiksa, terhadap artefak yang mana, atau siapa
> yang menerima apa.

- **Langkah alur:** 9 dan 15 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi
  alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- **Cara pakai:** salin isi ini sebagai satu komentar pada issue gerbang (label
  `gerbang:9` atau `gerbang:15`, satu issue per slice atau rilis), isi semua
  baris, lalu sematkan (pin) komentarnya. Bukti rilis lain (catatan latihan
  rollback, hasil latihan restore, SBOM, keluaran CI) diposting sebagai komentar
  biasa pada issue yang sama dan ditautkan dari berita acara.
- **Bila labelnya belum ada** (`gerbang:9` atau `gerbang:15`), buat issue tanpa
  label dan tulis `[gerbang:9]` atau `[gerbang:15]` di judul.
- **Jangan menulis rahasia, alamat IP, atau data pribadi** di berita acara atau
  bukti. Angka kebijakan berasal dari [ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md) (RTO sementara); angka yang belum ditetapkan siapa pun (level ASVS, tenggat hukum) ditulis "belum ditetapkan pemilik", tidak dikarang.

## Berita acara gerbang

| Isian                                          | Nilai                                                                                                                                                                             |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gerbang                                        | 9 atau 15                                                                                                                                                                         |
| Slice (gerbang 9) atau rilis (gerbang 15)      | nama, nomor issue atau tag                                                                                                                                                        |
| Versi atau SHA artefak yang ditinjau           | SHA commit atau versi dokumen; **berita acara hanya berlaku untuk nilai ini**                                                                                                     |
| Pemeriksa                                      | akun manusia; bila agent mengisi checklist, tulis juga agent dan modelnya                                                                                                         |
| Penulis spesifikasi atau rilis                 | akun manusia yang bertanggung jawab atas artefak                                                                                                                                  |
| Jenis pemeriksaan                              | `terpisah` (pemeriksa berbeda dari penulis) atau `self-review` (pemilik tunggal)                                                                                                  |
| Pemutus                                        | akun manusia. Agent tidak pernah menjadi pemutus tunggal gerbang 9, dan tidak memutuskan gerbang 15 atau rilis produksi (ADR-0196)                                                |
| Tanggal pemeriksaan                            | YYYY-MM-DD (zona waktu: ...)                                                                                                                                                      |
| Tanggal dan sesi perubahan artefak terakhir    | YYYY-MM-DD, sesi: ... (untuk menguji aturan `self-review`)                                                                                                                        |
| Langkah 13 (ADR-0083) dan 14 (turunan dari 13) | `N/A`, menyebut [ADR-0083](../../adr/0083-this-template-deploys-to-one-environment.id.md); repo ini tidak punya staging dan UAT, dan berita acara tidak pernah mengklaim keduanya |

## Hasil per butir checklist

Satu baris per butir checklist yang berlaku (gerbang 9: Definition of Ready;
gerbang 15: tabel bukti di alur §15 dan [`../production-readiness.md`](../production-readiness.md)).
Hasil: `lolos`, `gagal`, atau `N/A`. `N/A` **wajib** disertai alasan; `lolos`
**wajib** menunjuk bukti (tautan, atau perintah dan hasilnya).

| Butir | Hasil               | Bukti atau alasan N/A |
| ----- | ------------------- | --------------------- |
| ...   | lolos / gagal / N/A | ...                   |

## Temuan diterima sadar

Temuan yang tidak diperbaiki tetapi diterima, masing-masing dengan pemilik
bernama dan tenggat. Tulis `tidak ada` bila tidak ada. Tenggat risiko yang diterima paling lama 90 hari sejak penerimaan, dan penerimanya akun manusia ([ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)).

| Temuan | Pemilik | Tenggat                          |
| ------ | ------- | -------------------------------- |
| ...    | akun    | YYYY-MM-DD (paling lama 90 hari) |

## Bukti terlampir

Tautan ke komentar atau berkas lain pada issue gerbang yang sama (catatan latihan
rollback, hasil latihan restore, SBOM, keluaran CI). Tanpa rahasia atau data
pribadi.

## Keputusan

- Keputusan: `Go` atau `No-Go` (gerbang 9: `lolos` atau `tidak lolos`).
- Alasan, satu sampai tiga kalimat:
- Bila tidak lolos: langkah spesifikasi yang dikerjakan lagi. Gerbang
  **diulang dengan berita acara baru**; artefak yang berubah tidak pernah
  dianggap sudah ditinjau.

## Aturan yang diikuti berita acara

1. **Terikat ke artefak.** Berita acara hanya berlaku untuk SHA atau versi yang
   tertulis di dalamnya. Perubahan sesudahnya mengulang gerbang dengan berita
   acara baru.
2. **Pemeriksa bukan penulis.** Bila repo punya lebih dari satu orang, pemeriksa
   adalah akun manusia yang berbeda dari penulis. Pemilik tunggal menandai
   berita acara `self-review` dan **tidak** menyetujuinya di sesi yang sama
   dengan penulisan artefak. **Sesi** adalah satu percakapan agent beserta setiap sub-agent yang dimulainya; persetujuan adalah tindakan manusia pemilik sendiri di GitHub pada sesi yang berbeda, dan untuk gerbang 15 tidak lebih awal dari hari kalender berikutnya setelah commit terakhir SHA artefak (jalur darurat dikecualikan dari jeda itu) ([ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)).
3. **Agent mengisi, pemilik memutuskan.** Agent boleh mengisi checklist dan
   mengumpulkan bukti, tetapi tidak menjadi pemutus tunggal gerbang 9, dan tidak
   memutuskan gerbang 15 atau rilis produksi; ia tidak menyetujui PR-nya sendiri.
   `awcms` adalah Area Approval Tinggi (ADR-0196), sehingga **keputusan manusia
   wajib dan tercatat** di berita acara: pemeriksa dengan akun berbeda dari
   penulis, atau `self-review` pemilik tunggal. Instruksi eksplisit pemilik di sesi yang dicatat di PR atau issue menurut EKS-19
   adalah keputusan manusia untuk merge atau deploy; agent tidak merge atas
   inisiatif sendiri. Ini berlaku sampai ada ADR pengganti.
4. **Lokasi.** Komentar tersemat pada issue gerbang, seperti di atas.
5. **Retensi.** Paling sedikit 24 bulan sejak rilis ([ADR-0197](../../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)); nilai operasional, bukan klaim hukum.

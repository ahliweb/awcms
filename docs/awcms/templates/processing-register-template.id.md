🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](processing-register-template.md)

<!-- i18n-source-hash: sha256:647288ec8f061f4a4f3c4d230578fb6ef2163b57f3b94d61e2bd1830fcd866ea -->

# Templat register pemrosesan data pribadi (langkah 3 alur pengembangan)

> **Struktur saja.** Templat ini tidak memutuskan apa pun yang hanya dapat
> diputuskan operator. Setiap sel tentang dasar hukum, DPO, dan penerima adalah
> **"ditetapkan operator"** sampai operator mengisinya; ia tidak diisi engineer
> atas nama operator. Kolomnya mengikuti daftar PP 33/2026 Pasal 74(2),
> berlaku mulai 16 Januari 2027. Ini pembacaan proyek atas hukum, bukan nasihat hukum:
> [`../legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md), bagian 5.4.

- **Langkah alur:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- Ia melengkapi [`../privacy-analysis.md`](../privacy-analysis.id.md) (data siapa yang ada di sini) dan
  [`privacy-analysis-template.md`](privacy-analysis-template.id.md) (per fitur); ia **tidak** menyalin retensi
  per tabel, yang hidup di descriptor bergerbang ([`../data-lifecycle.md`](../data-lifecycle.id.md)).
- **Jangan menaruh data pribadi nyata di register.** Catat **kategori**, bukan isinya.

## Kepala

| Isian                                                     | Nilai                                                   |
| --------------------------------------------------------- | ------------------------------------------------------- |
| Aplikasi dan repo                                         | nama dan repositori                                     |
| Pemilik register (peran)                                  | sebuah peran, bukan nama orang                          |
| Pengendali, pengendali bersama, prosesor: nama dan kontak | ditetapkan operator                                     |
| Petugas pelindungan data (PPDP): kontak                   | ditetapkan operator; alamat peran, bukan alamat pribadi |
| Terakhir ditinjau (tanggal ISO)                           | tanggal; jeda peninjauan belum ditetapkan pemilik       |

## Register

| No. | Kegiatan pemrosesan | Tujuan | Kategori data | Subjek data | Dasar hukum         | Penerima            | Lokasi simpan (tabel) | Retensi                              | Tautan DPIA / analisis                   |
| --- | ------------------- | ------ | ------------- | ----------- | ------------------- | ------------------- | --------------------- | ------------------------------------ | ---------------------------------------- |
| 1   | …                   | …      | …             | …           | ditetapkan operator | ditetapkan operator | nama tabel            | tautan ke descriptor `dataLifecycle` | tautan, atau "tidak perlu" dan alasannya |

Nomor baris yang sama memuat sisa daftarnya:

| No. | Sumber data, dan ke mana dikirim | Siapa lagi yang dapat mengaksesnya | Bagaimana hak dilayani | Aliran data                         | Langkah pengamanan   | Transfer ke luar negeri             |
| --- | -------------------------------- | ---------------------------------- | ---------------------- | ----------------------------------- | -------------------- | ----------------------------------- |
| 1   | …                                | operator, sub-prosesor             | tautan ke runbook hak  | tautan ke diagram atau teks singkat | tautan ke kontrolnya | tidak ada, atau negara dan dasarnya |

## Aturan

1. Kegiatan pemrosesan baru, atau tujuan yang berubah, sebaiknya menambah atau memperbarui baris **sebelum gerbang 9 ditinjau** (praktik yang dianjurkan, bukan cacat blocking baru).
2. Baris yang memuat data pribadi sensitif menautkan analisis privasinya.
3. Mencatat tanggal peninjauan itu wajib; jeda antar peninjauan belum ditetapkan pemilik.
4. Setiap pemusnahan data meninggalkan berita acara (PP 33/2026 Pasal 86(2)(f), mulai 16
   Januari 2027): satu per putaran purge, dengan hitungan dan aturan yang dipakai, tanpa
   data pribadi. **Diputuskan, belum dibangun** untuk job purge.
5. Prosesor menyimpan daftarnya sendiri yang lebih pendek: nama dan kontak, lingkup, transfer, dan pengamanan (Pasal 74(5)).
6. Baris dengan retensi yang berbeda dari descriptor bergerbang adalah cacat di salah satunya; perbaiki sumbernya, bukan salinannya.

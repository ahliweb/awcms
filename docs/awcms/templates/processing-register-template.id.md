🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](processing-register-template.md)

<!-- i18n-source-hash: sha256:a23524500a463b84c1a1e3a8610c6f791c893ea3f57760c0a07ace810373112f -->

# Templat register pemrosesan data pribadi (langkah 3 alur pengembangan)

> **Struktur saja.** Templat ini tidak memutuskan apa pun yang hanya dapat
> diputuskan operator. Setiap sel tentang dasar hukum, DPO, dan penerima adalah
> **"ditetapkan operator"** sampai operator mengisinya; ia tidak diisi engineer
> atas nama operator. Ia tidak mengutip pasal undang-undang dan tidak menulis
> tenggat hukum: keduanya diverifikasi ke penasihat hukum.

- **Langkah alur:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- Ia melengkapi [`../privacy-analysis.md`](../privacy-analysis.id.md) (data siapa yang ada di sini) dan
  [`privacy-analysis-template.md`](privacy-analysis-template.id.md) (per fitur); ia **tidak** menyalin retensi
  per tabel, yang hidup di descriptor bergerbang ([`../data-lifecycle.md`](../data-lifecycle.id.md)).
- **Jangan menaruh data pribadi nyata di register.** Catat **kategori**, bukan isinya.

## Kepala

| Isian                           | Nilai                                             |
| ------------------------------- | ------------------------------------------------- |
| Aplikasi dan repo               | nama dan repositori                               |
| Pemilik register (peran)        | sebuah peran, bukan nama orang                    |
| Pejabat perlindungan data       | ditetapkan operator                               |
| Terakhir ditinjau (tanggal ISO) | tanggal; jeda peninjauan belum ditetapkan pemilik |

## Register

| ID      | Kegiatan pemrosesan | Tujuan | Kategori data | Subjek data | Dasar hukum         | Penerima            | Lokasi simpan (tabel) | Retensi                              | Tautan DPIA / analisis                   |
| ------- | ------------------- | ------ | ------------- | ----------- | ------------------- | ------------------- | --------------------- | ------------------------------------ | ---------------------------------------- |
| PRC-001 | …                   | …      | …             | …           | ditetapkan operator | ditetapkan operator | nama tabel            | tautan ke descriptor `dataLifecycle` | tautan, atau "tidak perlu" dan alasannya |

## Aturan

1. Kegiatan pemrosesan baru, atau tujuan yang berubah, menambah atau memperbarui baris **sebelum gerbang 9 lolos**.
2. Baris yang memuat data pribadi sensitif menautkan analisis privasinya.
3. Mencatat tanggal peninjauan itu wajib; jeda antar peninjauan belum ditetapkan pemilik.
4. Baris dengan retensi yang berbeda dari descriptor bergerbang adalah cacat di salah satunya; perbaiki sumbernya, bukan salinannya.

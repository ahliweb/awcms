🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](requirement-template.md)

<!-- i18n-source-hash: sha256:991654e84795c3ef449d7c0dde2d3d77744bd05ec371d7db80179c83605c7651 -->

# Templat kebutuhan (langkah 2 alur pengembangan)

> Salin satu blok per kebutuhan ke PRD atau issue. **Struktur saja:** contohnya
> hanya ilustrasi bentuk dan tidak membawa keputusan produk. Satu kebutuhan adalah satu
> kalimat tunggal.

- **Langkah alur:** 2 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- Jangan menulis rahasia atau data pribadi di dalam kebutuhan.

## Blok kebutuhan

| Isian                       | Nilai                                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------- |
| Judul                       | nama singkat                                                                                              |
| Pernyataan                  | satu kalimat: "Sistem HARUS …" (atau pola EARS, di bawah)                                                 |
| Persona atau job to be done | persona atau job asalnya, dengan buktinya (wawancara, observasi, tiket) atau "asumsi"                     |
| Prioritas (MoSCoW)          | Must, Should, Could, atau Won't                                                                           |
| Cara keberhasilan diukur    | metrik dan sumbernya; target yang belum terukur ditulis "belum ditetapkan pemilik"                        |
| Turunan                     | layar, tabel, permission, operasi kontrak, ancaman, dan tes yang terlacak ke sini (tautan, bukan salinan) |

## Skenario penerimaan (Given/When/Then)

Minimal satu skenario per kebutuhan. Tiap skenario menjadi satu tes.

- Given KEADAAN AWAL, When PEMICU, Then HASIL YANG DAPAT DIAMATI.
- Given KEADAAN LAIN, When PEMICU, Then HASIL YANG DAPAT DIAMATI (jalur negatif atau batas, misalnya
  pengguna tanpa permission, atau rekaman milik tenant lain).

## Pola EARS (opsional)

EARS (Easy Approach to Requirements Syntax) adalah bentuk kalimat opsional dengan kata kunci. Kata kuncinya tetap berbahasa Inggris.

| Pola               | Bentuk                                                    |
| ------------------ | --------------------------------------------------------- |
| Ubiquitous         | Sistem HARUS <tanggapan>                                  |
| State-driven       | While <prakondisi>, sistem HARUS <tanggapan>              |
| Event-driven       | When <pemicu>, sistem HARUS <tanggapan>                   |
| Optional feature   | Where <fitur> disertakan, sistem HARUS <tanggapan>        |
| Unwanted behaviour | If <pemicu tak diinginkan>, then sistem HARUS <tanggapan> |

## Checklist kualitas

- [ ] **Tunggal:** satu kalimat, satu kebutuhan (tanpa "dan" yang menyembunyikan kebutuhan kedua).
- [ ] **Tak ambigu:** tidak ada kata tak terukur ("cepat", "mudah") tanpa ambang; ambang yang belum ada ditulis "belum ditetapkan pemilik".
- [ ] **Dapat diuji:** minimal satu skenario yang hasilnya dapat diamati, termasuk satu yang harus **ditolak** bila akses terlibat.
- [ ] **Dapat dilacak:** menyebut persona atau job asalnya dan akan punya turunan.
- [ ] **Tanpa solusi tertanam:** menyatakan apa, bukan bagaimana.

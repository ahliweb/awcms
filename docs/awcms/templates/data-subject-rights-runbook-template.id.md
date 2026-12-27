🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](data-subject-rights-runbook-template.md)

<!-- i18n-source-hash: sha256:e57fc28981619d7ea5a5ff1f7c7fc5a42268e04578d6050a4b7885d9ad75faad -->

# Templat runbook hak subjek data (langkah 3 alur pengembangan)

> **Struktur, dengan satu batas menurut hukum.** Perbaikan, akses, penghentian setelah
> persetujuan ditarik, dan pembatasan **dilakukan** dalam 3 x 24 jam. Batas yang sama untuk
> permintaan lain adalah aturan proyek. Ini pembacaan proyek atas hukum, bukan nasihat hukum:
> [`../legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md), bagian 5.4.
> Sistem mengekspor dan menghapus **per tenant user**
> ([`../privacy-analysis.md`](../privacy-analysis.id.md) bagian 4). Permintaan yang tidak
> dapat dilayaninya, misalnya tentang orang yang hanya disebut di dalam teks, ditangani oleh
> langkah 5 di bawah.

- **Langkah alur:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- **Jangan menyalin data pribadi pemohon ke issue atau komentar.** Catat ID permintaan dan hasilnya saja.

## Kepala

| Isian                    | Nilai                                                                                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Aplikasi dan repo        | nama dan repositori                                                                                                                                                                                                                                   |
| Pemilik prosedur (peran) | sebuah peran, bukan nama orang                                                                                                                                                                                                                        |
| Saluran penerimaan       | ditetapkan operator                                                                                                                                                                                                                                   |
| Tenggat respons          | 3 x 24 jam kalender sejak diterima. Untuk koreksi, akses, penarikan, dan pembatasan **tindakannya** selesai dalam waktu itu (UU 27/2022 Pasal 30, 32, 40, 41). Untuk yang lain jawabannya: aturan proyek. Operator boleh menetapkan yang lebih pendek |
| Hak yang ditangani       | akses, koreksi, penghapusan, penarikan persetujuan, pembatasan, keberatan, portabilitas bila berlaku                                                                                                                                                  |

## Langkah, urutan ini

1. **Terima.** Catat ID permintaan, jenis hak, dan tanggal terima (ISO), tanpa data pribadi di issue.
2. **Verifikasi identitas.** Pastikan pemohon adalah subjek data atau kuasanya dengan cara yang tidak mengumpulkan data lebih dari perlu.
3. **Cari.** Telusuri data pemohon lewat [register pemrosesan](processing-register-template.id.md) (row number) dan setiap lokasi simpan yang dicantumkannya, termasuk cadangan dan log. Pakai registri per-subjek-data yang dimiliki repo (`subject-data:coverage:check`, `subject-data:registry:check`) sebagai titik awal, bukan sebagai bukti kelengkapan.
4. **Bertindak dan menjawab dalam 3 x 24 jam.** Untuk koreksi, akses, penarikan, dan
   pembatasan, jawaban saja tidak cukup: perubahan, akses, atau penghentiannya selesai
   dalam waktu itu. Penuhi, tolak sebagian, atau tolak dengan alasan tertulis, lewat
   saluran terverifikasi. Data yang wajib disimpan menurut hukum atau sedang ditahan tidak
   dihapus; sampaikan itu, beserta alasan dan sampai kapan. Setelah penghapusan, sampaikan
   bahwa cadangan terenkripsi masih menyimpan datanya sampai kedaluwarsa.
5. **Catat.** Hasil, tanggal selesai, pelaksana (peran), dan temuan perbaikan sistem, tertaut ke issue lewat ID. Permintaan yang tidak dapat dilayani sistem sebaiknya dibuat issue dan dilaporkan ke pemilik, dan perubahan berikutnya yang menyentuh data itu sebaiknya mempertimbangkan menutup celahnya (praktik yang dianjurkan, bukan cacat blocking baru).

## Bukti yang disimpan

ID permintaan, tanggal, hasil, dan peran yang menanganinya. Berapa lama catatan ini disimpan **belum ditetapkan pemilik**; tidak ada teks yang dibaca yang menetapkan masanya.

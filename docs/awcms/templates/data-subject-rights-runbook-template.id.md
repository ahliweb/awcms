🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](data-subject-rights-runbook-template.md)

<!-- i18n-source-hash: sha256:f29df80d58c14f78a2337878ed00805e9966b0d3e35721d772b8ff7f63302445 -->

# Templat runbook hak subjek data (langkah 3 alur pengembangan)

> **Struktur, dengan satu batas menurut hukum.** Setiap permintaan dijawab dalam 3 x 24 jam.
> Ini pembacaan proyek atas hukum, bukan nasihat hukum:
> [`../legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md), bagian 5.4.
> Sistem mengekspor dan menghapus **per tenant user**
> ([`../privacy-analysis.md`](../privacy-analysis.id.md) bagian 4). Permintaan yang tidak
> dapat dilayaninya, misalnya tentang orang yang hanya disebut di dalam teks, ditangani oleh
> langkah 5 di bawah.

- **Langkah alur:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- **Jangan menyalin data pribadi pemohon ke issue atau komentar.** Catat ID permintaan dan hasilnya saja.

## Kepala

| Isian                    | Nilai                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Aplikasi dan repo        | nama dan repositori                                                                                                    |
| Pemilik prosedur (peran) | sebuah peran, bukan nama orang                                                                                         |
| Saluran penerimaan       | ditetapkan operator                                                                                                    |
| Tenggat respons          | 3 x 24 jam sejak diterima, jam kalender (UU 27/2022 Pasal 30, 32, 40, 41); operator boleh menetapkan yang lebih pendek |
| Hak yang ditangani       | akses, koreksi, penghapusan, penarikan persetujuan, pembatasan, keberatan, portabilitas bila berlaku                   |

## Langkah, urutan ini

1. **Terima.** Catat ID permintaan, jenis hak, dan tanggal terima (ISO), tanpa data pribadi di issue.
2. **Verifikasi identitas.** Pastikan pemohon adalah subjek data atau kuasanya dengan cara yang tidak mengumpulkan data lebih dari perlu.
3. **Cari.** Telusuri data pemohon lewat [register pemrosesan](processing-register-template.id.md) (row number) dan setiap lokasi simpan yang dicantumkannya, termasuk cadangan dan log. Pakai registri per-subjek-data yang dimiliki repo (`subject-data:coverage:check`, `subject-data:registry:check`) sebagai titik awal, bukan sebagai bukti kelengkapan.
4. **Respon dalam 3 x 24 jam.** Penuhi, tolak sebagian, atau tolak dengan alasan tertulis, lewat saluran terverifikasi. Data yang wajib disimpan menurut hukum atau sedang ditahan tidak dihapus; sampaikan itu, beserta alasan dan sampai kapan. Setelah penghapusan, sampaikan bahwa cadangan terenkripsi masih menyimpan datanya sampai kedaluwarsa.
5. **Catat.** Hasil, tanggal selesai, pelaksana (peran), dan temuan perbaikan sistem, tertaut ke issue lewat ID. Permintaan yang tidak dapat dilayani sistem sebaiknya dibuat issue dan dilaporkan ke pemilik, dan perubahan berikutnya yang menyentuh data itu sebaiknya mempertimbangkan menutup celahnya (praktik yang dianjurkan, bukan cacat blocking baru).

## Bukti yang disimpan

ID permintaan, tanggal, hasil, dan peran yang menanganinya. Berapa lama catatan ini disimpan **belum ditetapkan pemilik**; tidak ada teks yang dibaca yang menetapkan masanya.

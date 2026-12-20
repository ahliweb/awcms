🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](data-subject-rights-runbook-template.md)

<!-- i18n-source-hash: sha256:28e373ab91b9bb76005a499709fe8cad71dffa3d2d003cde38e3496a9bab87b3 -->

# Templat runbook hak subjek data (langkah 3 alur pengembangan)

> **Struktur saja.** Ia tidak menyebut tenggat respons dan tidak mengutip pasal
> undang-undang: keduanya diverifikasi ke penasihat hukum dan **"ditetapkan
> operator"**. Ia juga tidak menjanjikan kemampuan yang tidak dimiliki repo ini:
> hari ini [`../privacy-analysis.md`](../privacy-analysis.id.md) §4 mencatat bahwa
> **belum ada alur ekspor atau penghapusan per-subjek-data**, sehingga permintaan
> yang tidak dapat dilayani sistem ditangani oleh langkah 5 di bawah.

- **Langkah alur:** 3 ([`../alur-pengembangan.md`](../alur-pengembangan.id.md)); versi alur v2.1.0
  ([ADR-0195](../../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)).
- **Jangan menyalin data pribadi pemohon ke issue atau komentar.** Catat ID permintaan dan hasilnya saja.

## Kepala

| Isian                    | Nilai                                                                         |
| ------------------------ | ----------------------------------------------------------------------------- |
| Aplikasi dan repo        | nama dan repositori                                                           |
| Pemilik prosedur (peran) | sebuah peran, bukan nama orang                                                |
| Saluran penerimaan       | ditetapkan operator                                                           |
| Tenggat respons          | ditetapkan operator (verifikasi hukum)                                        |
| Hak yang ditangani       | akses, koreksi, penghapusan, penarikan persetujuan, portabilitas bila berlaku |

## Langkah, urutan ini

1. **Terima.** Catat ID permintaan, jenis hak, dan tanggal terima (ISO), tanpa data pribadi di issue.
2. **Verifikasi identitas.** Pastikan pemohon adalah subjek data atau kuasanya dengan cara yang tidak mengumpulkan data lebih dari perlu.
3. **Cari.** Telusuri data pemohon lewat [register pemrosesan](processing-register-template.id.md) (row number) dan setiap lokasi simpan yang dicantumkannya, termasuk cadangan dan log. Pakai registri per-subjek-data yang dimiliki repo (`subject-data:coverage:check`, `subject-data:registry:check`) sebagai titik awal, bukan sebagai bukti kelengkapan.
4. **Respon.** Penuhi, tolak sebagian, atau tolak dengan alasan tertulis, lewat saluran terverifikasi.
5. **Catat.** Hasil, tanggal selesai, pelaksana (peran), dan temuan perbaikan sistem, tertaut ke issue lewat ID. Permintaan yang tidak dapat dilayani sistem sebaiknya dibuat issue dan dilaporkan ke pemilik, dan perubahan berikutnya yang menyentuh data itu sebaiknya mempertimbangkan menutup celahnya (praktik yang dianjurkan, bukan cacat blocking baru).

## Bukti yang disimpan

ID permintaan, tanggal, hasil, dan peran yang menanganinya. Berapa lama catatan ini disimpan **belum ditetapkan pemilik**.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:0a4da38a2d199974e4737f65db530e9e0ee5c0fef36f5cd5acb4d93522e5e572 -->

# Pajak

Modul `tax` (ADR-0127): desain, API, dan tabelnya diuraikan di
[`docs/awcms/tax-calculation.id.md`](../../../docs/awcms/tax-calculation.id.md).
Berkas ini memuat hal tentang retensi yang perlu diketahui operator.

## Retensi snapshot pajak (Issue #1447)

- Snapshot disimpan paling sedikit 4018 hari: 10 tahun dihitung dari akhir tahun
  buku, menurut keputusan pemilik 27 Desember 2026 (bacaan proyek atas
  undang-undang, bukan nasihat hukum).
- Purge generik mengambil baris yang `created_at` dan `tax_date`-nya sama-sama
  lebih tua dari 4020 hari.
- Database (`sql/1130`) menolak penghapusan kecuali `created_at` dan `tax_date`
  keduanya lebih tua dari 4018 hari.

**Batas yang diketahui.** Arsip berhenti pada baris tertua yang belum boleh
pergi, jadi snapshot yang bertanggal jauh ke depan juga menahan setiap snapshot
tenant itu yang ditulis sesudahnya, sampai tanggal pajaknya sendiri cukup tua.
Tidak ada yang hilang dan run tidak gagal, jadi tidak ada run yang
melaporkannya: snapshot yang `tax_date`-nya bertahun-tahun sesudah
`created_at` harus dicari. Baris itu hanya disimpan lebih lama.
Dengan jendela tanggal bawaan (satu hari ke depan) penantiannya satu hari. Yang
lebih lama membutuhkan tanggal yang diset dengan `tax.snapshots.backdate` atau
`TAX_TAXDATE_FORWARD_DAYS` yang lebih lebar.

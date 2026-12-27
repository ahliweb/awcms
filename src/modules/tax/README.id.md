🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:3a07f219c56a6324a9e0109cc58374d955beddcb215009b9d73925b2035fbad2 -->

# Pajak

Modul `tax` (ADR-0127): desain, API, dan tabelnya diuraikan di
[`docs/awcms/tax-calculation.id.md`](../../../docs/awcms/tax-calculation.id.md).
Berkas ini memuat hal tentang retensi yang perlu diketahui operator.

## Retensi snapshot pajak (Issue #1447)

- Snapshot disimpan paling sedikit 4018 hari: 10 tahun dihitung dari akhir tahun
  buku, menurut keputusan pemilik 27 Desember 2026 (bacaan proyek atas
  undang-undang, bukan nasihat hukum).
- Purge generik mengambil baris yang lebih tua dari 4020 hari menurut
  `created_at`.
- Database (`sql/1130`) menolak penghapusan kecuali `created_at` dan `tax_date`
  keduanya lebih tua dari 4018 hari.

**Batas yang diketahui (tindak lanjut di bawah #1447).** Purge tidak menyaring
menurut `tax_date`. Snapshot yang bertanggal jauh di depan hari penulisannya
terpilih begitu `created_at`-nya cukup tua, database menolaknya, dan seluruh
batch tenant itu dibatalkan pada setiap run. Run tercatat gagal, jadi terlihat,
dan tidak ada yang terhapus. Dengan jendela tanggal bawaan (satu hari ke depan)
hal ini tidak bisa terjadi; dibutuhkan tanggal yang diset dengan
`tax.snapshots.backdate` atau `TAX_TAXDATE_FORWARD_DAYS` yang lebih lebar, dan
baris seperti itu paling cepat bisa menghambat pada 2037.

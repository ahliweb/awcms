🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0211-content-list-row-actions-may-be-icons-with-a-tooltip.md)

<!-- i18n-source-hash: sha256:dd6340098320317791ff96f4cff6ed4557d3c55f30e0c0fc7c4b09ce7d2d13fb -->

# ADR-0211 — Aksi baris daftar konten boleh berupa ikon yang selalu terlihat dengan tooltip

- **Status:** Diusulkan
- **Tanggal:** 2027-01-02
- **Pengambil keputusan:** pemilik repositori (menunggu). Catatan ini menjadi Diterima hanya oleh keputusan itu, yang harus dicatat sebelum perubahan yang membawanya di-merge. Pada 2027-01-02, lewat dialog pilihan yang dicatat di issue #2208, pemilik memutuskan #2208 dikerjakan sebelum #2207. Keputusan itu mengurutkan pekerjaan dan tidak menerima catatan ini.
- **Terkait:** Issue #2208; [ADR-0198](0198-adopt-the-family-editor-and-row-action-standards-as-target-standards-with-the-current-gap-recorded.id.md), [ADR-0120](0120-the-admin-redesign-splits-one-hue-into-three-roles.id.md), [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.id.md), [`14_ui_ux_design_system.id.md`](../awcms/14_ui_ux_design_system.id.md) aturan 8.

## Konteks

ADR-0198 mengadopsi standar aksi baris dari standar lintas-portofolio internal
hanya sebagai target. Aturan UX 8 ("satu kata kerja sekunder, sisanya di bawah
More") bertentangan dengannya, dan ADR-0198 mewajibkan ADR yang mengubah aturan
8 sebelum baris ikon apa pun muncul.

## Keputusan

1. **Aturan 8 diubah.** Daftar konten yang sudah dianotasi menggambar setiap aksi
   baris sebagai tombol ikon yang selalu terlihat dengan satu tooltip bersama.
   Daftar yang belum dianotasi tetap memakai aturan lama. Di keduanya, aksi
   merusak paling akhir dan tetap lewat konfirmasi, dan tidak ada tombol merah
   pekat di dalam baris.
2. **Semua atau tidak.** Baris digambar sebagai ikon hanya bila setiap aksinya
   punya glyph. Baris yang memuat kontrol lain (input, panel) tetap memakai menu.
3. **Satu aksi, satu glyph**, di `src/lib/ui/row-icon-paths.ts`, terpisah dari
   glyph navigasi ADR-0120. Tanpa paket ikon dan tanpa font ikon.
4. **Nama.** Kata aksinya tetap ada di tombol dan disembunyikan dari pandangan;
   glyph `aria-hidden`. Tanpa `title` dan `aria-label` di atasnya. Tombol
   dideskripsikan (`aria-describedby`) oleh sel yang menamai baris. Memasukkan
   nama baris ke nama aksesibel adalah usulan standar yang belum diadopsi di hulu
   dan tidak diadopsi di sini.
5. **Tooltip.** Satu elemen, `position: fixed` lewat CSSOM, muncul saat hover dan
   fokus keyboard; penunjuk boleh berpindah ke atasnya dan Escape menutupnya.
   Tanpa tooltip CSS `::after` dan tanpa atribut `style` (CSP `style-src 'self'`).
6. **Target** persegi 36 px, dan 44 px di bawah 768 px.
7. **Tanpa JavaScript** baris berupa tombol teks dan tautan yang membungkus.
   Klien yang mengubahnya menjadi ikon, sehingga baris seperti itu tidak punya
   menu maupun pemicu menu.
8. **Keadaan sibuk** ditulis ke kata-katanya, tidak pernah menimpa anak tombol,
   sehingga glyph tetap ada. Pengguna yang melihat mendapati tombol nonaktif dan
   diredupkan.

## Alternatif

- Pertahankan menu dan hanya tambah tooltip: semua aksi kecuali satu tetap
  tersembunyi, dan itulah yang dihapus standar target.
- Gambar glyph dari klien: kata dan glyph akan hidup di dua tempat.
- Tooltip CSS saja: terpotong tabel yang menggulir dan tidak bisa ditutup Escape.

## Konsekuensi

- Hanya daftar pos (`/admin/blog`) yang dianotasi. Daftar konten lain berpindah
  satu layar sekali, masing-masing dengan ujinya (slice S3 sampai S7 dari #2208).
  Ini **bukan** klaim kepatuhan terhadap standar.
- Baris pos draf menampilkan tujuh glyph. Pengguna yang melihat dan tidak
  mengenal sebuah glyph harus mengarahkan penunjuk atau memfokuskannya; layar
  sentuh tidak punya keduanya, sehingga di sana glyph sendiri yang membawa arti
  sampai konfirmasi aksi itu. Sentuh belum dicoba di perangkat.
- Restore, Purge, dan View yang belum punya endpoint atau rute tetap keputusan
  produk (ADR-0198).

## Verifikasi

`tests/admin-row-actions-contract.test.ts` (glyph per aksi, aksi merusak
terakhir, label sibuk, penempatan tooltip) dan
`tests/e2e/admin-row-icon-actions.e2e.ts` (Chromium pada stylesheet asli: nama,
keyboard, tooltip, kontras di kedua tema, ukuran target, 360 px, CSP, tanpa
JavaScript).

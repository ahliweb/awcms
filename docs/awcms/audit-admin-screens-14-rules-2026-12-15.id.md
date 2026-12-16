🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](audit-admin-screens-14-rules-2026-12-15.md)

<!-- i18n-source-hash: sha256:4b2a9323ab6a10e7c66d9a63f23a7ad54e8e59a31ab3f6a62529cc1951d0f28a -->

# Audit statis layar admin terhadap empat belas aturan, 15 Desember 2026

> **Apa ini.** Hasil tercatat dari kriteria keluar
> [epik #1786](https://github.com/ahliweb/awcms/issues/1786): "audit statis
> layar System dan produk terhadap 14 aturan". Aturannya ada di
> [Bagian 14](14_ui_ux_design_system.id.md). Auditnya adalah
> `bun run admin:ux-rules:audit` (`scripts/admin-ux-rules-audit.ts`, pemeriksaan
> di `scripts/lib/admin-ux-rules.ts`, fixture di
> `tests/admin-ux-rules-audit.test.ts`). Dijalankan pada `main` di `81748bcb`.
> **PR ini tidak memperbaiki layar apa pun.** Setiap aturan yang gagal
> memerlukan PR perbaikan kecil sendiri.

## Putusan

**Kriteria keluar belum terpenuhi.** Dari 108 layar di `src/pages/admin/**`
(layar System dan produk memakai satu shell, jadi satu pindaian mencakup
keduanya), audit menemukan kegagalan pada 9 dari 12 aturan yang bisa diputuskan
mesin, dan lolos pada 3. Dua aturan (9, 11) tidak bisa diputuskan dari source
dan tetap manual. Skrip keluar dengan kode 1, maka **tidak** masuk rantai
`bun run check`; ia masuk hanya ketika temuan sebuah aturan mencapai nol, agar
aturan itu tidak bisa mundur lagi.

## Cara membaca angka

Audit membaca source dan tidak merender. Aturan **static** punya definisi
tekstual yang tepat; aturan **heuristic** mengukur pendekatan dan bisa
melaporkan layar yang sebenarnya patuh dengan cara lain (daftar dibangun
skrip klien, keadaan tersembunyi di komponen bersama). Temuan adalah
kandidat: konfirmasi di layar sebelum memperbaiki, seperti sudah tertulis di
Bagian 14. **Lolos** pada aturan heuristic hanya berarti "tidak ada tanda
pelanggaran di source".

## Hasil per aturan

| Aturan | Jenis     | Hasil  | Temuan (berkas) | Yang dilihat audit                                                                                                        |
| ------ | --------- | ------ | --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 1      | static    | GAGAL  | 2 (2)           | `.btn-primary` kedua di dalam form, dialog, atau kartu terdekat                                                           |
| 2      | static    | GAGAL  | 102 (46)        | `<button>` tanpa kelas `btn`/`button`                                                                                     |
| 3      | static    | GAGAL  | 107 (62)        | `<form>` tanpa leluhur kartu, `AdminFormCard`, atau dialog (form pencarian GET dikecualikan)                              |
| 4      | static    | GAGAL  | 1 (1)           | `<select multiple>` (komentar diabaikan)                                                                                  |
| 5      | heuristic | GAGAL  | 2 (2)           | `.admin-field-hint` yang tak pernah dirujuk `aria-describedby`/`describedby`; `page-description` di dalam form atau kartu |
| 6      | heuristic | GAGAL  | 123 (74)        | Layar ber-`<table>` tanpa `DataListToolbar`/kontrol pencarian, atau tanpa `KeysetPager`/kursor                            |
| 7      | heuristic | GAGAL  | 184 (91)        | Layar ber-`<table>` yang tak menyebut keadaan loading, kosong, tanpa hasil, atau galat                                    |
| 8      | static    | GAGAL  | 2 (2)           | `.btn-danger` di dalam baris tabel, di template atau string skrip                                                         |
| 9      | manual    | MANUAL | -               | Lihat di bawah                                                                                                            |
| 10     | heuristic | LOLOS  | 0               | Form pada layar yang sama sekali tak punya `disabled`, `fieldset`, `readonly`, atau `can...`                              |
| 11     | manual    | MANUAL | -               | Lihat di bawah                                                                                                            |
| 12     | heuristic | GAGAL  | 5 (5)           | Tabel ber-sel tanpa `data-label` di mana pun                                                                              |
| 13     | static    | LOLOS  | 0               | Dua entri navigasi berbeda path dengan label akhir yang sama (semua modul terdaftar)                                      |
| 14     | heuristic | LOLOS  | 0               | Warna literal hex/`rgb()`/`hsl()`/`oklch()` di blok `<style>` atau atribut `style=` (fallback `var(--x, #fff)` boleh)     |

Temuan aturan 6 dan 7 dihitung per kemampuan yang hilang per layar; jumlah
berkas terdampak adalah angka yang dilacak.

## Pelanggar untuk aturan kecil

- **Aturan 1:** `src/pages/admin/channel-accounts/[id].astro:929`,
  `src/pages/admin/omnichannel-inbox/[id].astro:439`.
- **Aturan 4:** `src/pages/admin/blog-homepage.astro:537` (select grid
  kategori). Bagian 14 melacaknya sebagai #1724.
- **Aturan 5:** `src/pages/admin/omnichannel-inbox/settings.astro:357`,
  `src/pages/admin/website-engagement/sources.astro:337`.
- **Aturan 8:** `src/pages/admin/account.astro:781` (cabut sesi),
  `src/pages/admin/crm-leads/[id]/conversion.astro:409`.
- **Aturan 12:** `src/pages/admin/access-policies.astro:135`,
  `account.astro:746`, `index.astro:340`, `push-notifications.astro`,
  `sidebar-menu.astro`.
- **Aturan 2, 3, 6, 7:** terlalu banyak untuk didaftar di sini. Jalankan
  `bun run admin:ux-rules:audit -- --limit 0` untuk setiap `file:line`.
  Aturan-aturan ini terkait isu desain terbuka di Bagian 14 (#1723 tombol,
  #1726 kartu form, #1727 pencarian dan paging).

## Aturan manual dan yang harus diperiksa manusia

| Aturan | Yang harus diperiksa manusia                                                                                                                                                                                      | Gerbang yang ada (sebagian)                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 9      | Zona berisiko adalah blok terakhir layar. Setiap mutasi peran, izin, dan kredensial menuntut step-up baru, ditegakkan di server. Teks source tidak bisa membuktikan keduanya.                                     | `tests/admin-security-page-contract.test.ts` |
| 11     | Setiap nilai pribadi (e-mail, telepon, NIK, NPWP, nomor rekening) tampil tersamar dengan label sensitivitas, dan pengungkapannya dicatat di audit log. Mana string yang merupakan nilai pribadi adalah penilaian. | `sensitive-reads:check`                      |

Separuh manual dari aturan yang bisa diputuskan juga tetap di tangan manusia:
label kata kerja plus objek (2), bilah aksi di dasar kartu (3), baris centang
berkonsekuensi tidak tercentang bawaan (4), ukuran halaman 10/25/50 (6), tiap
keadaan terbaca benar (7), satu kata kerja sekunder dan alasan wajib pada aksi
destruktif (8), fieldset nonaktif yang menyebut izin yang kurang (10), render
pada 360 px (12), kata yang konsisten (13), serta ukuran, radius, dan bayangan
dari token (14).

## Tidak tercakup

- Layar yang baris atau form-nya sepenuhnya dibangun skrip klien (string
  template) hanya terlihat oleh pemeriksaan berbasis teks (aturan 4, 6, 7, 8,
  12, 14); pemeriksaan struktural (1, 2, 3, 5) membaca template, bukan string
  skrip.
- Audit tidak menggantikan gerbang yang ada (`admin:screen-coverage:check`,
  `i18n:screens:check`, `design:token-contrast:check`, e2e responsive-360);
  ia mengukur pertanyaan lain dan merujuk gerbang-gerbang itu.

## Langkah berikutnya

Buka satu PR kecil per keluarga aturan, mulai dari yang paling jelas (aturan
1, 4, 5, 8: total 7 berkas). Ketika temuan sebuah aturan mencapai nol,
tambahkan audit (atau varian berbasis ledger seperti `i18n:screens:check`) ke
rantai `bun run check` agar aturan itu tidak bisa mundur.

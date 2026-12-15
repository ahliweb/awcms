🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](audit-admin-screens-14-rules-2026-12-15.md)

<!-- i18n-source-hash: sha256:62ccb20bcc7e0364afa7e4c2bd63e3c78a1bd012d66799e605b5b6097b344468 -->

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
keduanya), eksekusi pertama (15 Desember, `main` di `81748bcb`) menemukan
kegagalan pada 9 dari 12 aturan yang bisa diputuskan mesin. **Pembaruan, 16
Desember (isu #2121):** aturan 1, 4, 5, 8, dan 12 sudah diperbaiki dan kini
menggagalkan `bun run check` lewat `admin:ux-rules:check` (audit dengan
`--gate`; daftarnya `GATED_RULES` di `scripts/lib/admin-ux-rules.ts` dan hanya
bertambah). Aturan 2, 3, 6, dan 7 masih gagal dan hanya melapor;
`admin:ux-rules:audit` biasa tetap keluar dengan kode 1 sampai semuanya bersih.
Dua aturan (9, 11) tidak bisa diputuskan dari source dan tetap manual. Tabel di
bawah menunjukkan keadaan setelah #2121.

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
| 1      | static    | LOLOS  | 0               | `.btn-primary` kedua di dalam form, dialog, atau kartu terdekat                                                           |
| 2      | static    | GAGAL  | 103 (47)        | `<button>` tanpa kelas `btn`/`button`                                                                                     |
| 3      | static    | GAGAL  | 107 (62)        | `<form>` tanpa leluhur kartu, `AdminFormCard`, atau dialog (form pencarian GET dikecualikan)                              |
| 4      | static    | LOLOS  | 0               | `<select multiple>` (komentar diabaikan)                                                                                  |
| 5      | heuristic | LOLOS  | 0               | `.admin-field-hint` yang tak pernah dirujuk `aria-describedby`/`describedby`; `page-description` di dalam form atau kartu |
| 6      | heuristic | GAGAL  | 123 (74)        | Layar ber-`<table>` tanpa `DataListToolbar`/kontrol pencarian, atau tanpa `KeysetPager`/kursor                            |
| 7      | heuristic | GAGAL  | 184 (91)        | Layar ber-`<table>` yang tak menyebut keadaan loading, kosong, tanpa hasil, atau galat                                    |
| 8      | static    | LOLOS  | 0               | `.btn-danger` di dalam baris tabel, di template atau string skrip                                                         |
| 9      | manual    | MANUAL | -               | Lihat di bawah                                                                                                            |
| 10     | heuristic | LOLOS  | 0               | Form pada layar yang sama sekali tak punya `disabled`, `fieldset`, `readonly`, atau `can...`                              |
| 11     | manual    | MANUAL | -               | Lihat di bawah                                                                                                            |
| 12     | heuristic | LOLOS  | 0               | Tabel ber-sel tanpa `data-label` di mana pun                                                                              |
| 13     | static    | LOLOS  | 0               | Dua entri navigasi berbeda path dengan label akhir yang sama (semua modul terdaftar)                                      |
| 14     | heuristic | LOLOS  | 0               | Warna literal hex/`rgb()`/`hsl()`/`oklch()` di blok `<style>` atau atribut `style=` (fallback `var(--x, #fff)` boleh)     |

Temuan aturan 6 dan 7 dihitung per kemampuan yang hilang per layar; jumlah
berkas terdampak adalah angka yang dilacak.

## Pelanggar untuk aturan kecil (sudah diperbaiki, isu #2121)

Keluarga kecil kini nol temuan dan dijaga `bun run check`
(`admin:ux-rules:check`, yaitu audit dengan `--gate`):

- **Aturan 1:** alur dua langkah tinjau/konfirmasi dan pemilih penugasan
  masing-masing punya `.btn-primary` kedua di kartu yang sama. Tombol langkah
  kini `btn-secondary`; aksi akhir alur ("Confirm and record", "Record that I
  answered") tetap satu-satunya primary (`channel-accounts/[id].astro`,
  `omnichannel-inbox/[id].astro`).
- **Aturan 4:** select grid kategori di `blog-homepage.astro` kini
  `CheckboxChoiceList` (komponen mendapat flag opsional `checked` per opsi agar
  form ubah memulihkan pilihan tersimpan; bentuk API tidak berubah).
- **Aturan 5:** kedua petunjuk sebenarnya sudah terhubung lewat
  `aria-describedby={kondisi ? "id" : undefined}` yang tak terbaca pemindai.
  Dikonfirmasi di layar, dan pemindai kini membaca string literal di dalam
  ekspresi seperti itu (ada fixture); petunjuk yang id-nya tidak muncul di
  ekspresi tetap gagal.
- **Aturan 8:** cabut sesi di `account.astro` pindah ke `RowActions` (item
  menu bahaya di bawah "More", konfirmasi tetap). Pembalikan konversi di
  `crm-leads/[id]/conversion.astro` kini submit sekunder berkontur; dialog
  konfirmasi destruktif tetap langkah merah penuh.
- **Aturan 12:** lima tabel membawa `data-label` di setiap sel dan
  `data-table--stack` (sesi, kebijakan akses, penggunaan dasbor, tiga tabel
  push-notifications, dua tabel sidebar-menu).
- **Aturan 2, 3, 6, 7:** tidak berubah dan hanya melapor. Jalankan
  `bun run admin:ux-rules:audit -- --limit 0` untuk setiap `file:line`.
  Aturan-aturan ini terkait isu desain terbuka di Bagian 14 (#1723 tombol,
  #1726 kartu form, #1727 pencarian dan paging). Aturan 2 bertambah satu
  temuan: item menu "Sign out" yang baru memakai `admin-row-menu-item`, bukan
  kelas `btn`, bentuk yang sama dengan item menu `RowActions` lain.

## Batas aturan yang sudah bersih

- Pembalikan konversi masih menaruh kolom bukti di dalam baris, jadi separuh
  manual aturan 8 (aksi destruktif di balik "More", alasan diisi di panel)
  belum terpenuhi di sana; memindahkannya ke panel alasan adalah keputusan
  desain yang dibiarkan terbuka.
- Gerbang membaca teks source. Layar yang membangun barisnya lewat skrip
  klien hanya diperiksa aturan berbasis teks.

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

Bersihkan keluarga besar satu per satu (#1723, #1726, #1727). Ketika temuan
sebuah aturan mencapai nol, tambahkan nomornya ke `GATED_RULES` dalam PR yang
sama agar tidak bisa mundur.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:1a2d402bde27ca18748e92876a639ea076af4a68d3bf891ebfbc4c2274c15810 -->

# Adendum DPIA penggajian yang disetujui (per deployment)

Direktori ini memuat adendum **yang disetujui** milik deployment yang memakai
modul `hr_payroll` (Issue #1449). Di template ia sengaja kosong: template tidak
membawa adendum deployment mana pun, dan direktori kosong adalah keadaan
fail-closed (penggajian tidak bisa diaktifkan).

- Templat untuk disalin:
  [`../dpia-addendum-hr-payroll-template.id.md`](../dpia-addendum-hr-payroll-template.id.md).
- Ketentuan pemrosesan untuk dijadikan perjanjian:
  [`../payroll-processing-terms-template.id.md`](../payroll-processing-terms-template.id.md).
- Satu berkas per adendum yang disetujui: `<ref>.md`, dengan `<ref>` berupa huruf
  kecil, angka, dan tanda hubung.

## Bagaimana gerbang memakainya

Gerbang baru terbuka setelah pengendali mengadopsi **kedua** dokumen, yaitu DPIA
platform (dokumen A) dan adendumnya. `HR_PAYROLL_DPIA_ADDENDUM_REF`,
`HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON`, `HR_PAYROLL_DPIA_ADDENDUM_SHA256` dan
`HR_PAYROLL_DPIA_ADOPTED_VERSION` (harus versi DPIA yang berlaku) menamai berkas,
tanggal persetujuan, digest, dan versi yang diadopsi. Tanpa keempatnya, berbentuk
benar, modul `hr_payroll` tidak bisa diaktifkan untuk tenant
(`409 PAYROLL_DPIA_ADDENDUM_REQUIRED`) dan setiap endpoint ber-guard miliknya
menjawab `403 PAYROLL_DPIA_ADDENDUM_REQUIRED`, apa pun yang dipegang pemanggil.
`bun run config:validate` dan `bun run security:readiness` memeriksa tambahan bahwa
berkas ada, cocok dengan digest-nya, ber-`status: approved`, memakai
`template-version` yang berlaku, menyebut penandatangan, mencatat versi, tanggal, dan
peran (tanpa nama) adopsi DPIA, mempertahankan setiap bagian wajib, dan tidak punya
penanda kurung-siku-ganda yang belum terisi. Tinjauan penasihat hukum opsional:
`counsel-reviewed-on` boleh tidak ada atau `none`; tanggal di sana harus nyata dan
tidak di masa depan. Kunci yang diisi dua kali atau judul catatan gerbang kedua
ditolak, dan baris di dalam blok kode atau komentar HTML tidak dibaca. Adendum yang
ditulis untuk templat sebelumnya ditolak sampai templat yang berlaku dilengkapi dan
diadopsi.

## Yang tidak dibuktikan gerbang

Bahwa penandatangan adalah orang yang disebut catatan, atau bahwa isinya memadai
secara hukum. Ia membuktikan sebuah deployment tidak bisa go-live tanpa dokumen
yang lengkap, disahkan, dan tidak diubah. Kecukupan hukum tetap pada pengendali
(keputusan pemilik K13). Repositori ini memuat pembacaan proyek atas hukum, bukan
nasihat hukum
([`legal-basis-and-retention.id.md`](../legal-basis-and-retention.id.md)).

## Perubahan mana yang menaikkan versi DPIA

Gerbang hanya menerima adopsi versi DPIA yang berlaku (`PAYROLL_DPIA_VERSION`, harus
persis sama). Hanya perubahan yang mengubah risiko, tujuan, data, penerima, atau
tindakan pengendalian yang menaikkan versi itu; perubahan redaksional tidak. Tindakan yang tadinya direncanakan lalu selesai dibangun juga tidak, selama tidak ada skor yang berubah dan tidak ada tindakan lain yang melemah. Keputusannya ditulis di pull request. Sebuah
uji mengunci digest teks DPIA, sehingga setiap suntingan diputuskan termasuk yang mana.

Kenaikan versi menutup penggajian pada deployment yang sedang berjalan saat upgrade
yang membawanya, sampai pengendali mengadopsi versi baru atau deployment mengosongkan
keempat variabel (penggajian mati).

"Hari ini" untuk tanggal dalam catatan gerbang adalah tanggal menurut UTC. Tanggal
hari ini yang diisikan antara pukul 00.00 dan 07.00 WIB ditolak sampai pukul 07.00.

## Repositori ini publik

Adendum yang disetujui menyebut penandatangan dan menguraikan siapa yang dapat
menjangkau data gaji. Jangan menambahkannya ke template publik. Deployment menyimpannya
di fork privatnya sendiri.

Rancangannya, dan alasan ia ditegakkan di jalur pengaktifan modul serta di
chokepoint `authorizeInTransaction`, ada di
`src/modules/_shared/payroll-dpia-addendum-gate.ts`.

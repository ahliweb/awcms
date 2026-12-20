🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](ai-quality-adoption.md)

<!-- i18n-source-hash: sha256:25c2717d04bf2517e9bb8ac1fe7a26a6d6fed6db8cacbbe4a6febd9778f329c1 -->

# Kualitas keluaran AI dan adopsi konsep eksternal

- Version: 0.2.0
- Date: 2026-12-21
- Status: **mengikat untuk skill `aw-ai-quality-review`** ([ADR-0195](adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)); sisa dokumen ini tetap panduan tidak mengikat
- Related issue: #2144

## Cakupan dan status

Cakupan: backend dan admin SISTEM keluarga AWCMS (system of record): API multi-tenant, layar admin SISTEM, dan modul domain di `src/modules/` (Bun, Astro 7, PostgreSQL dengan RLS). Halaman publik dan admin USER ada di `awcms-astro`.

Aturan yang mengikat di repositori ini hanya berasal dari ADR dan `AGENTS.md`. Sejak [ADR-0195](adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) satu prosedur mengikat: skill [`aw-ai-quality-review`](../.claude/skills/aw-ai-quality-review/SKILL.id.md) **wajib** di langkah alur 4, 11.1, dan 12 untuk pekerjaan yang membuat atau mengubah antarmuka, teks publik, atau spesifikasi atau prototipe visual, dengan Delivery record di badan pull request (pekerjaan backend murni menulis N/A beralasan). Ia disiplin review, bukan check CI. Selebihnya di dokumen ini tetap panduan tidak mengikat: tidak mengubah aturan lain, tidak menambah check wajib, dan tidak mengimpor kode, dependensi, skrip, maupun perilaku runtime. Skill di `.claude/skills/` adalah prosedur, bukan pemberian izin; dokumen ini adalah profil penerapan lokal dan bukan registri skill maupun pemberian izin. Dokumen ini melengkapi [bukti desain dan spesifikasi berbantuan AI](research-ai-assisted-design-evidence-2026-11-28.id.md).

## Pemeriksaan yang berlaku

Untuk UI admin SISTEM (formulir, tabel, navigasi sadar peran), uji kondisi kosong, galat, dan memuat, penggunaan keyboard, tata letak seluler, dan aksi nyata. Untuk konten, verifikasi klaim dan pertahanan XSS rich text. Untuk API tenant, periksa RLS/ABAC dan uji negatif.

- Sebelum bekerja: identifikasi tugas, bukti, desain dan arsitektur yang ada, dan otorisasi. Untuk UI tanpa arah yang disetujui, tandai hasilnya sebagai draf; jangan memaksakan aturan visual generik atau memperkenalkan stack alternatif.
- Untuk UI dan teks yang berlaku: verifikasi perilaku nyata, konten yang jujur, hierarki visual yang bermakna, penggunaan keyboard dan aksesibilitas, tata letak responsif, serta kondisi izin, galat, dan memuat. Untuk komentar kode, pertahankan alasan, invarian, pemberitahuan hukum, dan batasan keselamatan; jangan mengubah kode eksekusi dalam tinjauan komentar saja.
- Untuk pekerjaan API dan cloud yang berlaku: verifikasi kontrak, validasi input, otorisasi, isolasi data, retry dan timeout, penanganan rahasia, dan uji negatif memakai alat yang disetujui. Tidak ada runtime atau penyedia baru tanpa persetujuan.
- Untuk analisis rujukan, pakai pola abstrak dan aset orisinal; jangan meniru ekspresi yang dilindungi. Tidak ada data eksternal, komputasi berbayar, atau installer vendor yang belum disetujui.

## Laporan bukti yang disarankan

Untuk pekerjaan antarmuka, teks publik, dan prototipe laporan ini **wajib** dan menjadi Delivery record skill itu; untuk pemeriksaan lain tetap disarankan. Laporkan PASS, FAIL, NOT RUN, atau N/A per pemeriksaan yang berlaku, beserta persyaratan, perintah atau artefak, lingkungan, tingkat keparahan, dan perbaikannya. N/A disertai alasan. Jalankan lint, build, dan uji milik repositori serta uji visual, aksesibilitas, keamanan, atau kontrak yang relevan; jangan melemahkan check yang ada. Dokumen ini tidak mengubah check wajib, gerbang, maupun ADR apa pun. Perubahan docs ini belum menjalankan uji produk. Implementasi di masa depan tetap tunduk pada alur di [docs/awcms/alur-pengembangan.md](awcms/alur-pengembangan.md) (gerbang 9 dan gerbang 15 bila berlaku) dan gerbang merge di `AGENTS.md`.

## Rujukan publik dan lisensi

Adopsi hanya pada tingkat konsep: tidak ada kode, berkas skill, aturan, atau aset Anti-Slop yang diimpor atau disalin. Skill `aw-ai-quality-review` adalah prosedur yang ditulis mandiri dari standar lintas-portofolio internal pemilik, diteliti terhadap Anti-Slop pada revisi `823aa67efe89` (MIT); asal-usulnya dicatat di sini dan di skill, dan [ADR-0195](adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) adalah ADR yang diminta butir terakhir di bawah.

- [Anti-Slop](https://github.com/miqdadbadjuber/anti-slop): MIT, Copyright (c) 2026 Miqdad Badjuber; tujuh skill dibaca hanya untuk konsep.
- [Repositori publik](https://github.com/davidalfasunarna?tab=repositories) penulisnya ditinjau hanya sebagai konsep. `3d-engineering-video-claude-skills` berlisensi GPL-3.0 dan tidak diimpor. `azure-node-js-hands-on`, `big-data-ibm-watson`, `trail-backend`, `trail-backend-mvc`, dan `universalcoco` tidak memiliki berkas lisensi dan tidak memberi hak menyalin, sehingga tidak ada yang dipakai ulang. `social-media` (MIT) dikutip hanya sebagai rujukan konsep. `http-deep-linking` kosong.
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/) dan [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/) bila berlaku.
- Setiap impor di masa depan di luar skill ini memerlukan ADR dan issue tersendiri, revisi yang dipin, audit lisensi dan dependensi, pemberitahuan yang dipertahankan, dan provenance yang dicatat. Untuk skill ini syarat itu dipenuhi ADR-0195 (revisi terpin `823aa67efe89`, pemberitahuan MIT dipertahankan, tanpa kode sehingga tanpa dependensi untuk diaudit).

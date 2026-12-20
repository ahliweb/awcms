---
name: aw-ai-quality-review
description: Tinjau UI, desain responsif yang aksesibel, teks publik, desain berbasis referensi, dan komentar kode dengan bukti dan gerbang mutu per tugas. Wajib di langkah alur 4, 11.1, dan 12 untuk pekerjaan yang membuat atau mengubah antarmuka, teks publik, atau spesifikasi atau prototipe visual; pekerjaan backend murni menulis N/A beralasan.
---

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](SKILL.md)

<!-- i18n-source-hash: sha256:ec26a18a67589a5ee992c95a52f806de09189be64fd4da0d5fe76f80806eea17 -->

# Kualitas keluaran AI berbasis bukti

Mengikat sejak [ADR-0195](../../../docs/adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)
(alur v2.1.0). Profil penerapan dan asal-usul:
[`docs/ai-quality-adoption.md`](../../../docs/ai-quality-adoption.id.md).

## Cakupan dan otoritas

Dipakai saat membuat atau meninjau UI untuk pengguna, prosa, spesifikasi desain, atau komentar kode. Jangan menerapkan aturan gaya visual ke logika backend, pipeline data, infrastruktur, atau tugas hanya-tes. Kontrak repo, design token, kontrol keamanan, dan persetujuan yang ada tetap berlaku lebih dulu. **Skill ini tidak memberi izin apa pun.** Ia prosedur: tidak menambah alat, dependensi, maupun check CI.

Skill terkait, yang bekerja pada layar yang sama tetapi menjawab pertanyaan berbeda: `awcms-ui-screen` (membangun layar sesuai design system) dan `awcms-ux-review` (mengaudit dan menaikkan layar yang sudah ada). Skill ini adalah disiplin bukti di atas keduanya dan di atas teks.

## Penggunaan wajib

Di alur pengembangan ([`docs/awcms/alur-pengembangan.md`](../../../docs/awcms/alur-pengembangan.id.md)) skill ini wajib, bukan opsional, untuk pekerjaan yang membuat atau mengubah antarmuka (layar admin SISTEM, halaman publik, aplikasi persona di repo konsumen (Lynx)), teks publik, atau spesifikasi atau prototipe visual. Komentar kode masuk cakupan hanya bila tugasnya sendiri menulis atau merapikan komentar, atau komentar itu ada di berkas antarmuka yang diubah.

- **Langkah 4** (prototipe dan UX/UI): arah desain disepakati, atau hasilnya diberi label **draf desain**, tanpa klaim siap rilis. Keluaran alat desain atau artefak adalah **prototipe berstatus draf** sampai lolos token, aksesibilitas, dan state nyata.
- **Langkah 11.1** (frontend dan layar): state nyata, aksesibilitas yang diuji, dan teks tanpa klaim palsu.
- **Langkah 12** (pull request): Delivery record di bawah, di badan PR.

Pekerjaan backend murni, pipeline data, infrastruktur, slice backend-only atau API-only (tanpa UI), dan hanya-tes adalah **N/A dengan alasan tertulis di PR**; ia tidak dilewati diam-diam, dan komentar yang ikut berubah di PR semacam itu tidak memicu kewajiban (satu baris N/A beralasan cukup). Kontrak repo, design token, kontrol keamanan, dan persetujuan manusia tetap berlaku, dan kewajiban ini tidak mengubah gerbang 9 atau 15.

## Prosedur

1. Identifikasi pengguna, tugas, kriteria penerimaan, platform target, design system yang berlaku (`docs/awcms/14_ui_ux_design_system.md`, `src/styles/tokens.css`), dan pola komponen yang ada. Bila tidak ada arah yang disepakati, beri label **draf desain**; tanpa klaim siap rilis.
2. Untuk UI: pilih hierarki semantik dan konten bermakna; hapus kartu bersarang tanpa guna, dekorasi, statistik palsu, kontrol palsu, dan jalan buntu. Verifikasi state memuat, error, kosong, tanpa izin, dan sukses yang nyata. Jangan menyembunyikan kontrol yang dibutuhkan demi estetika. Menyembunyikan kontrol di UI bukan otorisasi: backend dan database tetap menegakkan akses.
3. Untuk aksesibilitas: uji papan ketik, urutan fokus, label, kontras, zoom dan reflow, dan semantik pembaca layar; WCAG 2.2 AA adalah targetnya; periksa berbagai lebar (contoh lebar uji: 320, 375, 768, 1024, dan 1440 px CSS). **Jangan menyimpulkan lolos dari tangkapan layar saja.**
4. Untuk teks: verifikasi setiap angka, klaim, dan kutipan material; jangan memuat testimoni atau klaim karangan; pakai bahasa audiens dan ajakan langsung dengan tujuan nyata. Untuk komentar: pertahankan pemberitahuan hukum, alasan, invarian, peringatan keselamatan, dan dokumentasi API publik; hapus komentar mubazir tanpa mengubah kode yang dieksekusi pada tugas hanya-komentar.
5. Untuk analisis referensi: catat hak, ukur jarak, tipografi, dan perilaku state saja; bangun desain orisinal dari token yang disetujui. Jangan menyalin merek, aset, atau ekspresi khas yang dilindungi tanpa izin.
6. Jalankan check bawaan repo yang berlaku, dan jangan melemahkan atau mematikan satu pun (di bawah). Tanpa perkakas baru sembarangan.

## Bukti bawaan repo

Pakai yang ada di sini; jangan menyebut check yang tidak ada di `package.json`.

- `bun run design:token-contrast:check` (kontras pasangan token), `bun run i18n:screens:check` (layar lewat katalog), `bun run admin:ux-rules:check` dan `bun run admin:screen-coverage:check` (aturan admin dan cakupan layar).
- `tests/e2e/a11y-axe.e2e.ts` (aksesibilitas axe pada keluaran build, tag WCAG 2.2). Interaksi, fokus, dan kontras nyata butuh browser sungguhan terhadap server yang **sudah dibangun**; pembacaan statis tidak dapat menunjukkan elemen yang tampak tetapi tidak berfungsi.
- `bun run lint`, `bun run typecheck`, `bun run test`, `bun run build`, atau seluruh `bun run check`.

## Delivery record

Untuk setiap persyaratan yang berlaku laporkan **PASS / FAIL / NOT RUN / N/A**, dengan bukti (jalur berkas atau perintah), lingkungan, keparahan, pemilik, dan perbaikan. FAIL atau NOT RUN pada check wajib memblokir kesiapan; N/A butuh alasan. Rekaman itu ada di badan pull request dan ditinjau manusia; **ia bukan check CI**. Review mandiri model tidak pernah menjadi persetujuan independen. Tidak ada merge otomatis maupun rilis produksi yang mengikutinya.

## Asal-usul

Diadaptasi dari standar lintas-portofolio internal. Hanya konsep dari sumber publik di bawah; tidak ada sumber atau skrip Anti-Slop yang diimpor. Sumber publik (riset konsep pada revisi `823aa67efe89`):

- [Anti-Slop](https://github.com/miqdadbadjuber/anti-slop) (MIT, hak cipta 2026 Miqdad Badjuber).

Standar: [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/), model mutu ISO/IEC 25010. Pemetaan adalah panduan, bukan sertifikasi. Catatan lisensi dan asal-usul ada di [`docs/ai-quality-adoption.md`](../../../docs/ai-quality-adoption.id.md) §Public references and licensing.

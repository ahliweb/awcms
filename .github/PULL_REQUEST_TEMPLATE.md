<!-- Terima kasih atas kontribusinya. Isi bagian yang relevan; hapus yang tidak. -->

## Ringkasan

<!-- Apa yang diubah dan mengapa. Kaitkan issue: Closes #NNN -->

Closes #

## Jenis perubahan

- [ ] `feat` — fitur baru
- [ ] `fix` — perbaikan bug
- [ ] `docs` — dokumentasi
- [ ] `refactor` / `perf` / `chore`
- [ ] `security` — terkait keamanan
- [ ] `ci` / `build`

## Checklist (Definition of Done)

- [ ] Scope sesuai issue, tidak ada perubahan unrelated (atomic).
- [ ] Migration ditambahkan bila schema berubah (`NNN_awcms_*.sql`, tanpa `BEGIN/COMMIT`).
- [ ] OpenAPI diperbarui bila API berubah; AsyncAPI diperbarui bila event berubah (`api:spec:check` lolos).
- [ ] Mutation high-risk memakai `Idempotency-Key`.
- [ ] Data tenant-scoped memakai tenant context + ABAC (default deny) + RLS.
- [ ] Aksi high-risk menulis audit; data sensitif dimask/redact.
- [ ] Soft delete diterapkan untuk resource deletable; data posted tetap immutable.
- [ ] Test relevan lulus; `bun run build` lulus (bila menyentuh kode).
- [ ] Dokumentasi diperbarui.
- [ ] Bila PR ini menambah/mengubah kategori modul (Core/System/Official Optional Module) atau provider eksternal baru: sudah mengikuti `docs/awcms/21_module_admission_governance.md` + `docs/awcms/templates/module-admission-decision-checklist.md`.
- [ ] Changeset ditambahkan bila perubahan mempengaruhi perilaku (`bun run changeset`).
- [ ] **Tidak ada** secret, kredensial, dump DB, atau data pengguna asli dalam diff.

## Jalur darurat

<!-- Hanya bila insiden SEDANG berdampak ke produksi (docs/awcms/alur-pengembangan.md, Emergency path). Selain itu tulis "N/A: bukan perbaikan darurat". -->

- [ ] N/A: bukan perbaikan darurat, **atau** semua butir di bawah terpenuhi.
- [ ] Issue insiden (label `insiden`; bila label belum ada, tanpa label dengan `[insiden]` di judul) ditautkan: #
- [ ] Rencana rollback tertulis di PR ini.
- [ ] Check wajib tidak dilewati; agent tidak merge, tidak menyetujui PR-nya sendiri, dan tidak memakai bypass untuk melompati check atau review.
- [ ] Tinjauan manusia setelah-fakta akan dicatat di issue insiden; postmortem menyusul.

## Delivery record kualitas keluaran AI

<!-- Wajib bila PR mengubah antarmuka, teks publik, atau spesifikasi/prototipe visual (skill `aw-ai-quality-review`, ADR-0195).
     Tiap butir: PASS / FAIL / NOT RUN / N/A + bukti (jalur berkas atau perintah), lingkungan, keparahan, pemilik, remediasi.
     FAIL atau NOT RUN pada butir wajib memblokir kesiapan; N/A wajib beralasan.
     PR backend murni / pipeline data / infrastruktur / hanya-tes: tulis satu baris, mis. "N/A: backend murni, tanpa UI". -->

| Butir                                                            | Hasil | Bukti / lingkungan / keparahan / pemilik / remediasi |
| ---------------------------------------------------------------- | ----- | ---------------------------------------------------- |
| Arah desain disepakati (atau diberi label draf desain)           |       |                                                      |
| State nyata: memuat, error, kosong, tanpa izin, sukses           |       |                                                      |
| Aksesibilitas diuji: papan ketik, fokus, kontras, zoom, semantik |       |                                                      |
| Teks publik: tanpa angka, klaim, atau testimoni karangan         |       |                                                      |
| Check bawaan repo yang berlaku (kontras token, i18n, axe, lint)  |       |                                                      |

## Validasi yang dijalankan

<!-- Perintah + hasil ringkas. Contoh: `bun test` (xx pass), `bun run api:spec:check` (OK) -->

```text

```

## Catatan keamanan

<!-- Dampak keamanan, atau "tidak ada". Untuk kerentanan JANGAN pakai PR/issue publik — lihat SECURITY.md -->

## Catatan untuk reviewer

<!-- Area yang perlu perhatian khusus, trade-off, atau follow-up -->

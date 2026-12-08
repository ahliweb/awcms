🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0176-the-ci-security-leg-gains-a-per-ecosystem-l1-layer-with-signature-verified-pinned-tools-and-a-shrink-only-baseline.md)

<!-- i18n-source-hash: sha256:37640241d7f4a3fcd95c99f914addbf8f7316cfa5e260d7b27f85d05c6a008e3 -->

# ADR-0176 — Leg keamanan CI mendapat lapis L1 per ekosistem dengan alat terpin yang tanda tangannya diverifikasi dan baseline yang hanya menyusut

- **Status:** Diterima
- **Penerimaan:** repositori ini area approval tinggi. Pemilik menerima ADR ini pada 2026-12-02 lewat instruksi eksplisit untuk me-review dan me-merge pull request yang menerapkannya (keputusan dicatat di pull request itu).
- **Tanggal:** 2026-12-01 (diusulkan), 2026-12-02 (diterima)
- **Pengambil keputusan:** @ahliweb (pemilik), gelombang 1 penerapan L1 (keputusan pemilik 2026-12-01, standar lintas-portofolio internal DL-122).
- **Terkait:** [ADR-0173](0173-static-analysis-runs-on-opengrep-with-a-pinned-copied-rule-set-and-a-shrink-only-baseline-and-codeql-is-retired.id.md) (leg yang diperluas ADR ini; keputusannya tetap berlaku, termasuk nama check wajib); [`branch-protection.md`](../awcms/branch-protection.id.md); [`dependency-governance.md`](../awcms/dependency-governance.id.md) (`deps:audit:check` tetap gerbang dependensi di rantai `check`).

## Konteks

ADR-0173 memberi setiap pull request leg keamanan gitleaks dan OpenGrep. Leg itu mencakup sumber aplikasi dan aturan pola workflow, tetapi tidak ada yang memeriksa ekosistem lain yang dibawa repositori: lockfile (kerentanan dikenal yang sudah punya perbaikan), semantik workflow (injeksi template, peracunan cache, persistensi kredensial), `Dockerfile` produksi, dan skrip shell di `deploy/` dan `ops/`. Standar lintas-portofolio internal DL-122 (keputusan pemilik 2026-11-30) menjadikan satu pemeriksa wajib (L1) per ekosistem terdeteksi bagian dari leg, mewajibkan verifikasi tanda tangan atau provenance alat terpin bila rilisnya menyediakan, dan menetapkan tenggat remediasi. ADR ini mencatat penerapan lapis itu di sini.

## Keputusan

1. **Lapis L1 per ekosistem berjalan di dalam job yang sudah ada `keamanan / sast-rahasia-dependensi`.** Nama check tidak berubah, karena ruleset `11653326` mewajibkannya; tidak ada check wajib baru. Runner dan ujinya ada di `tools/ci/l1/` (`jalankan-l1.ts` dan ujinya). Ekosistem dideteksi dari `git ls-files`:

   | Terdeteksi                                  | Pemeriksa                                                    | Memblokir                                                                  |
   | ------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------- |
   | Lockfile yang didukung (di sini `bun.lock`) | OSV-Scanner v2.7.1, offline terhadap snapshot OSV bertanggal | kritis atau tinggi yang sudah punya perbaikan dan tanpa pengecualian aktif |
   | `.github/workflows/*.yml`                   | zizmor v1.32.0 dan actionlint v1.7.12                        | zizmor `high`; semua temuan actionlint                                     |
   | `Dockerfile*`                               | hadolint v2.15.1                                             | level `error`                                                              |
   | skrip shell                                 | ShellCheck v0.11.0                                           | level `error`                                                              |
   | `*.py`, `*.php`                             | Bandit 1.9.4 (hash PyPI), PHPStan (phar bertanda tangan GPG) | dipasang hanya bila berkas itu ada; hari ini tidak ada di repositori ini   |

   Tingkat lebih rendah dilaporkan di log job dan di `ringkasan-l1.json` (ringkasan job) dan tidak pernah memblokir. actionlint berjalan tanpa integrasi ShellCheck-nya, karena ShellCheck adalah pemeriksa L1 tersendiri.

2. **Alat dipin dan diverifikasi, dan verifikasi gagal tertutup.** `tools/ci/l1/alat-l1.pin.json` memin versi, URL rilis, dan SHA-256 per alat. OSV-Scanner diverifikasi tambahan terhadap provenance SLSA-nya dengan `slsa-verifier` terpin, dan OpenGrep (ADR-0173) terhadap tanda tangan cosign dengan identitas yang dicocokkan persis (workflow `rolling-release.yml` milik proyek OpenGrep di `main`, diterbitkan OIDC GitHub Actions) memakai `cosign` terpin. Pemeriksaan log transparansi tidak dimatikan. Verifikasi gagal, berkas tanda tangan yang SHA-256-nya berbeda dari pin, atau pemverifikasi yang tidak ada berakhir dengan kode keluar `2` dan biner tidak masuk cache. Cache hit hanya memeriksa ulang SHA-256 biner. Trusted root Sigstore dan kunci penandatangan PHPStan dipin di repositori.
3. **Baseline L1 hanya menyusut.** Gerbang gagal pada pemblokir yang tidak ada di `tools/ci/l1/baseline-l1.json`. Repositori ini mengadopsi L1 **tanpa berkas baseline**: pemindaian lolos tanpanya. Baseline hanya dapat dibuat sekali, saat adopsi, dan `baseline --rapikan` hanya membuang entri basi; menambah entri adalah edit tangan beralasan yang ditinjau manusia, dan agent tidak pernah menambahnya untuk meloloskan pull request-nya sendiri.
4. **Pengecualian bertanggal dan berbatas.** Pengecualian kerentanan ada di `tools/ci/l1/pengecualian.json` (belum ada), dengan alasan, pemilik, tanggal dibuat dan kedaluwarsa, serta tingkat yang tenggat remediasinya membatasi umurnya: 7 hari untuk kritis, 30 untuk tinggi, 90 untuk sedang. Pengecualian yang kedaluwarsa gugur pada tanggalnya. Temuan rendah dan informasi tidak bertenggat.
5. **`release.yml` diubah untuk menutup enam temuan zizmor `high` yang akan diblokir lapis ini.** Tiga injeksi template diperbaiki dengan meneruskan `github.ref_name` dan keluaran `latest_flag` lewat `env`, bukan menyisipkannya ke shell. Tiga temuan peracunan cache diperbaiki dengan `no-cache: true` pada `oven-sh/setup-bun` di job rilis dan menghapus langkah `actions/cache` untuk cache instalasi Bun di job rilis. Workflow rilis yang menerbitkan artefak tidak boleh memulihkan cache yang mungkin ditulis workflow pull request. Biayanya `bun install --frozen-lockfile` tanpa cache pada setiap run rilis.
6. **Pilot Betterleaks tetap informasional.** Job terpisah `keamanan / pilot-betterleaks` (PR #1553) tidak berubah, bukan check wajib, berjalan tanpa validasi aktif, dan bukan bagian gerbang L1. gitleaks tetap pemindai rahasia wajib. Pin Bun `1.4.5` tidak berubah.
7. **`tools/ci/sast/opengrep-scan.ts` diselaraskan dengan versi terkini standar**, yang memverifikasi tanda tangan cosign biner OpenGrep sebelum di-cache. Versi OpenGrep terpin, nilai SHA-256, set aturan tersalin, aturan lokal, dan `tools/ci/sast/baseline.json` tidak berubah; pemanggilan `--exclude design` tidak berubah.

## Pengukuran adopsi (2026-12-01, perubahan ini)

Di mesin kerja dengan batas 60 detik standar CI-di-mesin-kerja internal (DL-099): pemindaian L1 kode keluar 0 tanpa baseline, 10 dtk waktu run. OSV-Scanner: 1 lockfile, 0 temuan (snapshot 2026-11-30). zizmor: 6 berkas workflow, 14 temuan, tidak ada `high` (12 medium, 2 informational). actionlint: 0. hadolint: 1 berkas, 3 temuan (info 2, warning 1). ShellCheck: 10 berkas, 5 temuan (warning 2, info 3). Tidak satu pun temuan non-pemblokir ditriase oleh perubahan ini. Pemindaian OpenGrep melebihi 60 detik di mesin kerja, sehingga berjalan di runner GitHub-hosted, seperti yang sudah diukur ADR-0173.

## Konsekuensi

- **Positif:** temuan lockfile, workflow, Dockerfile, dan shell yang tadinya tak terlihat kini digerbangi, dengan bukti per run (versi alat, SHA-256 biner, tanggal snapshot); biner alat diperiksa terhadap tanda tangan upstream, bukan hanya checksum yang disalin saat pin dibuat; workflow rilis tidak lagi menyisipkan data event ke shell atau memulihkan cache.
- **Negatif / trade-off:** job memerlukan akses jaringan ke layanan Sigstore (TUF dan Rekor) dan ke basis data OSV saat memasang alat; gangguan Sigstore menggagalkan job (gagal tertutup). Job menjadi lebih lama oleh pemasangan alat dan pemindaian L1. Run rilis kehilangan cache instalasi Bun. Versi alat baru memerlukan perubahan pin yang ditinjau.
- **Celah yang tersisa:** lapis L2 dan L3 standar adalah rekomendasi dengan kriteria pengecualian dan tidak diadopsi di sini; pemeriksa Python dan PHP terpasang tetapi tidak aktif; 14 temuan zizmor, 3 hadolint, dan 5 ShellCheck yang tidak memblokir belum ditriase.

## Tindakan pemilik

1. Tinjau dan setujui pull request ini (area approval tinggi; agent yang menyiapkannya tidak menyetujui atau me-merge-nya).
2. Tidak perlu mengubah ruleset: nama check wajib tidak berubah.

## Rollback

Revert pull request: ia menghapus `tools/ci/l1/`, langkah L1 di `keamanan.yml`, dan memulihkan `release.yml` dan `opengrep-scan.ts` sebelumnya.

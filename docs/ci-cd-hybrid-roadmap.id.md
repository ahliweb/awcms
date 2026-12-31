🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](ci-cd-hybrid-roadmap.md)

<!-- i18n-source-hash: sha256:a16c05801d98e000366347be3d23b61af6821bf5aa9dbb8aa352623c6a868c8b -->

# CI portabel dan keamanan rantai pasok AWCMS

## Metadata

- Version: `v1.5.0`
- Last updated: `2026-12-31`
- Changeset: `Menjelaskan perintah yang mengambil bukti per SHA dan menilainya.`
- Type: `reference`

Status: usulan implementasi; tidak ada isi dokumen ini yang mengubah workflow, host, atau rahasia. Issue pelacak: https://github.com/ahliweb/awcms/issues/2056.

## Lingkup (P1)

- Audit skrip CI yang sudah ada, lalu pertahankan satu pintu masuk kanonik per kebutuhan: `bun run check` (job `quality`), `bun run ci:local` (setiap job pull request, dijaga selaras dengan workflow oleh `tests/ci-local-parity.test.ts`), dan workflow di `.github/workflows/`.
- Cakupan yang dipastikan, bukan dibangun ulang: lint, typecheck, dan uji unit; suite integrasi RLS, ABAC, dan isolasi tenant; pemeriksaan dependensi, rahasia, dan SAST (ADR-0173, ADR-0176); build. Data uji tetap sintetis.
- Runner: pull request dari kode tak tepercaya tetap di runner GitHub-hosted (semua `runs-on` di workflow saat ini adalah `ubuntu-latest` atau `ubuntu-24.04`). Verifikasi lokal sebelum push lewat pintu masuk kanonik di atas, bukan skrip paralel.
- Repo ini men-deploy ke SATU lingkungan (ADR-0083). Jangan mengarang tahap staging atau UAT untuk template upstream; deployment turunan memiliki miliknya sendiri.
- Bukti rilis mengikuti jenis artefak: manifes rilis, versi alat yang dipin, SBOM dan provenance untuk image terbit (`release.yml` sudah membuat SBOM dan mengattest provenance), validasi konsumen turunan, dan jalur rollback versi template.
- Uji kegagalan: check wajib yang gagal harus memblokir, dan bukti yang dicatat untuk satu commit dianggap basi bila SHA commit berubah.

## Kontrak dan kriteria penerimaan

- Tinjau `AGENTS.md`, ADR, issue pelacak, dan pipeline yang ada sebelum mengubah apa pun; pintu masuk kanonik yang sama dipakai di CI lokal dan CI hosted.
- Catat per run: dependensi dan alat yang dipin, status keluar, profil sumber daya, SHA commit persis, digest pipeline, laporan uji, dan digest artefak bila ada artefak. `NOT_RUN` tidak pernah `verified`.
- Check wajib harus `SUCCESS`; persetujuan manusia mengikuti ruleset repositori; kunci rilis dan langkah rollback ada sebelum rilis.
- Perubahan dokumentasi ini tidak mengubah workflow, host, atau rahasia. Indeks dan changelog diperbarui bersamanya.

## Uji kegagalan dan bukti basi (status 2026-12-12)

- Diimplementasikan di `scripts/ci-local.ts`, diuji di `tests/ci-local.test.ts`: job yang gagal membuat seluruh run gagal (exit 1) apa pun yang lulus, `--allow-skip` tidak pernah menyembunyikannya, dan run yang SHA `HEAD`-nya berubah antara awal dan akhir (atau tidak dapat dibaca di salah satu ujung) berstatus `STALE` (exit 3) dan tidak pernah `PASS`. Pemeriksaan gagal tertutup.
- `ci:local` mencetak ringkasan tetapi tidak menyimpan apa pun; catatan yang disimpan adalah catatan hosted di bawah.

## Artifact bukti per SHA (keputusan pemilik 2026-12-16)

Bukti per SHA commit adalah artifact JSON yang diunggah run GitHub-hosted. Tidak ada manifes yang di-commit ke repositori.

- Job `evidence` di `.github/workflows/ci.yml` berjalan setelah semua job lain (`if: always()`, `contents: read`), menjalankan `bun scripts/ci-evidence.ts`, dan mengunggah `ci-evidence.json` sebagai artifact `ci-evidence-<run id>-<run attempt>` dengan retensi eksplisit 90 hari. Ia bukan check wajib dan tidak mengubah nama check wajib mana pun.
- Dokumennya (skema diperiksa dengan `ajv` di dalam skrip, diuji di `tests/ci-evidence.test.ts`) mencatat: SHA commit persis (head pull request, bukan merge commit), ref, dan event; repositori, workflow, id dan attempt run; OS dan arsitektur runner; versi Bun; SHA-256 `bun.lock` dan `package.json`; SHA-256 setiap file workflow beserta satu digest pipeline; dan per job hasil serta verdict-nya.
- Verdict: hanya hasil job `success` yang `verified`; `failure` adalah `failed`; `skipped`, `cancelled`, atau yang tak dikenal adalah `not_run`, tidak pernah `verified`. Run adalah `failed` bila ada job gagal, `incomplete` bila ada job tidak berjalan, selain itu `verified`.
- Keluarannya deterministik (tanpa jam dinding), skrip tidak memanggil jaringan dan tidak membaca rahasia.
- Deteksi basi: `verifyEvidenceForSha` mengembalikan `STALE` bila dokumen menyebut commit yang berbeda dari yang dinilai, dan `INVALID` bila tidak sesuai skema.
- Membacanya kembali: `bun run ci:evidence:verify [--sha <sha lengkap>]` mencari run CI terbaru untuk commit itu, mengunduh artifact-nya, lalu menilainya. Dokumennya harus menyebut run itu, penilaiannya harus sesuai dengan hasil job di dalamnya, dan GitHub harus melaporkan run itu berhasil. Kode keluar: 0 `verified`, 1 `failed` atau `INVALID`, 2 `incomplete`, `NOT_RUN`, atau tidak terbaca (artifact kedaluwarsa setelah 90 hari), 3 `STALE`, 64 salah pemakaian. Dengan `--file`, yang dinilai adalah berkas yang sudah ada tanpa memeriksa run-nya, sehingga berkas buatan tangan pun lolos. Perintah ini memerlukan CLI `gh` yang sudah masuk, dan hanya membaca.
- Run sebuah pull request menguji gabungan commit itu dengan `main` pada saat itu. Perubahan `main` sesudahnya tidak membuat buktinya `STALE`. Yang dihitung hanya run CI dengan id tertinggi, bukan run lama yang dijalankan ulang.
- Ini bukan gerbang merge. Dokumennya ditulis oleh kode dari commit yang dijelaskannya, sehingga pull request yang mengubah skrip bukti dapat menulis apa saja. Yang memutuskan adalah check wajib dan ruleset.
- Tersisa, tidak tercakup di sini: SBOM atau digest artefak dalam catatan ini (SBOM dan provenance image terbit tetap di `release.yml`).

## Referensi

- [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- [NIST SSDF](https://csrc.nist.gov/pubs/sp/800/218/final)
- [SLSA](https://slsa.dev/)

## Ansible dan DevSecOps (divalidasi 2026-12-12)

Belum ada konten Ansible di repositori ini (dicari 2026-12-12). Ansible untuk operator yang menyediakan atau meluncurkan turunan yang memiliki deployment; template inti tidak mendapat playbook infrastruktur.

Cakupan DevSecOps diverifikasi terhadap kode yang ada, bukan diasumsikan:

- Uji RLS dan ABAC lintas tenant, uji auth dan sesi, uji unggahan, dan pemeriksaan dependensi berjalan di job integrasi dan keamanan yang ada.
- Threat model dan klasifikasi data, tinjauan kode, pemindaian rahasia, SAST, dan SCA, serta lint IaC bila ekosistemnya berlaku; tidak ada pemindai redundan di atas leg yang ada.
- Dependensi dan toolchain dipin; SBOM, provenance, dan penandatanganan menurut jenis artefak; uji negatif, integrasi, dan keamanan; gerbang rilis dan deployment dengan privilese minimum; pemantauan, drift, CVE, insiden, dan rollback.

Bila sebuah turunan memakai Ansible, operator memakai role dan inventory yang sudah ditinjau serta execution environment terisolasi yang dipin. Mode check bukan sandbox. Kredensial pratinjau hanya-baca. Persetujuan terikat pada rencana, target, dan digest. Tanpa shell bebas, tanpa extra variable bebas, dan tanpa rahasia dari pull request. Uji: sintaks dan lint, idempotensi dua run, dan postcondition. Bukti menyebut SHA, toolchain, kebijakan, dan digest artefak yang persis; `NOT_RUN` bukan `verified`. Tidak ada isi dokumen ini yang menjalankan atau men-deploy apa pun.

Referensi: [Ansible check mode](https://docs.ansible.com/projects/ansible/latest/playbook_guide/playbooks_checkmode.html), [SSDF](https://csrc.nist.gov/pubs/sp/800/218/final), [SLSA](https://slsa.dev/).

## Changelog

### 2026-12-31 - v1.5.0

- `bun run ci:evidence:verify` ditambahkan: mengambil bukti sebuah commit lalu menilainya.

### 2026-12-16 - v1.4.0

- Keputusan pemilik dicatat: bukti per SHA adalah artifact JSON dari run hosted; job `evidence`, `scripts/ci-evidence.ts`, dan pemeriksaan bukti basi dijelaskan.

### 2026-12-12 - v1.3.0

- Uji kegagalan dan bukti basi `ci:local` dicatat (exit code 3, `STALE`), celah tersisa disebut.

### 2026-12-12 - v1.2.0

- Ditulis ulang dalam bahasa Inggris (ADR-0097) dengan cermin Indonesia; klaim direkonsiliasi terhadap ADR-0083, ADR-0173, ADR-0176, dan workflow; ketiadaan Ansible dicatat.

### 2026-12-12 - v1.1.0

- Rencana dan kriteria penerimaan DevSecOps dan Ansible.

### 2026-12-12 - v1.0.0

- Baseline roadmap; belum ada perubahan runtime.

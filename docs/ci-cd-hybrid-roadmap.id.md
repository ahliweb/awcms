🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](ci-cd-hybrid-roadmap.md)

<!-- i18n-source-hash: sha256:620476039779806ae81e585e887afd98c4e468d9123fc46c1d1ca95f551f2050 -->

# CI portabel dan keamanan rantai pasok AWCMS

## Metadata

- Version: `v1.2.0`
- Last updated: `2026-12-12`
- Changeset: `Ditulis ulang dalam bahasa Inggris sesuai ADR-0097 (cermin Indonesia ditambahkan); klaim direkonsiliasi terhadap ADR-0083, ADR-0173, ADR-0176, ci.yml, keamanan.yml, dan release.yml.`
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

### 2026-12-12 - v1.2.0

- Ditulis ulang dalam bahasa Inggris (ADR-0097) dengan cermin Indonesia; klaim direkonsiliasi terhadap ADR-0083, ADR-0173, ADR-0176, dan workflow; ketiadaan Ansible dicatat.

### 2026-12-12 - v1.1.0

- Rencana dan kriteria penerimaan DevSecOps dan Ansible.

### 2026-12-12 - v1.0.0

- Baseline roadmap; belum ada perubahan runtime.

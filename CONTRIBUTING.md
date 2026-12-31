# Berkontribusi ke AWCMS

Terima kasih sudah tertarik berkontribusi. Dokumen ini menjelaskan cara berkontribusi ke AWCMS (basis/fondasi modular monolith untuk ERP & solusi bisnis yang dibangun di atasnya di repo terpisah — bukan ERP itu sendiri, lihat [ADR-0022](docs/adr/0022-erp-modules-live-in-extension-repos.md)) secara aman, konsisten, dan sesuai standar.

> **Wajib dibaca lebih dulu:** [`AGENTS.md`](AGENTS.md) adalah kontrak kerja teknis (aturan wajib, guardrail keamanan, alur task), dan [`docs/awcms/alur-pengembangan.md`](docs/awcms/alur-pengembangan.md) adalah alur prosesnya dari ujung ke ujung. Dokumen ini melengkapinya dengan sisi proses kontribusi. Standar dasar (runtime, RLS, ABAC, kontrak API/event) tercatat di [`docs/adr/`](docs/adr/README.md); baca ADR terkait bila mengubah lapisan fondasi.

## Prinsip singkat

1. **Atomic** — satu Pull Request = satu perubahan yang jelas dan terisolasi (satu issue/modul ERP, bukan gabungan beberapa hal).
2. **Aman by default** — jangan pernah commit secret, kredensial, dump database, atau data bisnis/finansial asli (lihat [`SECURITY.md`](SECURITY.md)).
3. **Konsisten dengan standar yang sudah ditetapkan** — ikuti coding standard yang berlaku kecuali ada ADR lokal yang menyatakan penyesuaian untuk kebutuhan ERP.
4. **Terdokumentasi** — perubahan perilaku wajib menyertakan update dokumen dan changeset.

## Alur kontribusi

> **Dokumen ini menjelaskan langkah 10–12** dari alur pengembangan penuh (issue
> → implementasi → PR). Langkah 1–9 (blueprint, riset pengguna + PRD, threat model,
> UX/UI + prototipe tervalidasi, ERD, matriks RBAC/ABAC/RLS, spesifikasi domain,
> kontrak API + mock, review lintas-spesifikasi) dan 13–18 (staging dan UAT tidak berlaku di repo ini: ADR-0083 dan DL-059; go/no-go, produksi, validasi, monitoring) ada di
> **[`docs/awcms/alur-pengembangan.md`](docs/awcms/alur-pengembangan.md)**, yang
> juga memuat tabel **kelas perubahan**: tidak setiap perubahan menempuh 18
> langkah, dan yang menentukan bukan selera.
>
> Sejak alur v2 ([ADR-0156](docs/adr/0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.id.md)),
> langkah 11 terdiri dari **11.1 frontend → 11.2 backend → 11.3 integrasi**,
> berurutan per slice; mekanik di bawah berlaku untuk setiap PR dari ketiganya.
> Rujukan "langkah 4–8" yang ditulis sebelum 30 Oktober 2026 memakai penomoran v1.

```mermaid
flowchart LR
  I[Issue / diskusi] --> B[Branch feature/fix]
  B --> C[Perubahan atomic + test]
  C --> V[Validasi lokal]
  V --> CS[Changeset bila perubahan perilaku]
  CS --> PR[Pull Request + template]
  PR --> R[Review + CI]
  R -->|approve| M[Merge ke main]
  R -->|request changes| C
```

1. **Mulai dari issue.** Bila belum ada issue, buat lebih dulu memakai template (sebutkan modul ERP terkait, mis. `finance`, `inventory`, `hr-payroll`, `integration`).
2. **Buat branch baru dari `main` SEBELUM mulai mengubah kode** — jangan pernah commit langsung ke `main` (push langsung ditolak branch protection, lihat [`docs/awcms/branch-protection.md`](docs/awcms/branch-protection.md)). Penamaan: `feature/<issue>-<nama>`, `fix/<issue>-<nama>`, `security/<issue>-<nama>`, atau `docs/<topik>`. Contoh: `git switch -c feature/178-module-composition`. Satu branch = satu issue.
3. **Kerjakan atomic.** Ikuti aturan wajib di `AGENTS.md`: migration bila schema berubah, OpenAPI bila API berubah, AsyncAPI bila event berubah, idempotency untuk mutation high-risk (posting transaksi, payroll, adjustment finansial, sync integrasi), ABAC + RLS untuk data tenant/entitas-scoped, audit untuk aksi high-risk, masking untuk data sensitif.
4. **Validasi lokal** (lihat di bawah) — jangan buka PR bila validasi gagal.
5. **Tambahkan changeset** bila perubahan mempengaruhi perilaku: `bun run changeset`. Perubahan docs-only/chore boleh tanpa changeset.
6. **Buka Pull Request** dengan mengisi template PR. Kaitkan issue terkait (`Closes #NNN`).

## Issue, label, dan roadmap

Issue dibuat dari form di tab Issues (`.github/ISSUE_TEMPLATE/`) dan mengikuti standar roadmap dan issue lintas-portofolio internal (DL-041):

- **Judul** `[Fase/SEQ] jenis: ringkasan`, mis. `[F1/03A] feat: skema tabel sesi`. Pekerjaan di luar fase memakai `F0`. Issue lama yang berjudul conventional-commit tidak diganti namanya.
- **Label**: tepat satu `jenis:` (`feat`, `fix`, `docs`, `test`, `ci`, `chore`, `refactor`, `riset`), tepat satu `prioritas:` (`P0` sampai `P3`), dan tepat satu `ukuran:` (`S` atau `M`); `area:` nol atau lebih. Triase memasang label akhir. Label lama (`type:*`, `priority:*`, `bug`, `enhancement`) tidak dihapus.
- **Ukuran L tidak ada.** Pekerjaan L dipecah menjadi epik dengan sub-issue S atau M (form Epik; fitur sub-issue GitHub).
- **Badan issue** berisi Context, Goal, Scope (In dan Out), Steps, Acceptance Criteria, Definition of Done, Dependensi, References, dan Size. Issue di repo publik tidak memuat rahasia, data pribadi, atau nama repo privat.
- **Roadmap** ada di [`docs/roadmap.md`](docs/roadmap.md): fase, kriteria keluar, dan status. Ia bukan janji tanggal, dan statusnya berlaku setelah dikonfirmasi pemilik.
- PR menutup issue lewat `Closes #NNN` (sudah ada di template PR).

## Issue gerbang dan jalur darurat

Alur pengembangan ([`docs/awcms/alur-pengembangan.md`](docs/awcms/alur-pengembangan.md), [ADR-0195](docs/adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)) memakai tiga label tambahan. Labelnya dibuat pemilik di GitHub (tindakan di luar repo); mengisi isinya di bawah ini adalah pekerjaan kontributor.

- **`gerbang:9`**: issue gerbang satu slice. Berita acara gerbang 9 ([`docs/awcms/templates/gate-record.md`](docs/awcms/templates/gate-record.md)) disematkan sebagai komentar, terikat ke SHA artefak yang ditinjau.
- **`gerbang:15`**: issue gerbang satu rilis. Berita acara gerbang 15 disematkan di sana, dan bukti rilis (catatan latihan rollback, hasil latihan restore, SBOM, keluaran CI) ditautkan darinya. Keputusan gerbang 15 dan deploy produksi adalah tindakan pemilik.
- **`insiden`**: issue insiden ber-ID untuk insiden yang **sedang berdampak ke produksi** (dampak, waktu mulai, penanggung jawab; bentuk lengkap di [`docs/awcms/incident-postmortem.md`](docs/awcms/incident-postmortem.md)).
- Bila labelnya belum dibuat, buat issue tanpa label dan tulis `[insiden]`, `[gerbang:9]`, atau `[gerbang:15]` di judul.
- Ketiganya issue pelacak, bukan unit kerja, jadi tidak ber-`jenis:` dan `ukuran:`. Tanpa rahasia, alamat IP, atau data pribadi di issue ini.
- **Jalur darurat** (alur §Emergency path) hanya untuk perbaikan saat insiden berdampak: buat issue `insiden` **sebelum merge** dan tautkan dari PR, tulis rencana rollback di PR, **jangan melewati check wajib**, lalu catat tinjauan manusia setelah-fakta dan postmortem di issue insiden. Tenggatnya (ADR-0197): tinjauan setelah-fakta 2 hari kerja setelah merge, postmortem 5 hari kerja (SEV-1) atau 10 (SEV-2).

## Setup pengembangan

```bash
bun install
cp .env.example .env
# docker compose up -d db
# bun run db:migrate && bun run dev
```

Prasyarat: **Bun** (versi terkunci di `package.json` `packageManager`/`engines`). Repositori ini **Bun-only** — jangan menambahkan `node`/`npm`/`npx`/`pnpm`/`yarn` atau tooling yang memaksa runtime Node.js.

## Validasi sebelum PR

Jalankan yang relevan dengan perubahan Anda. Agent di server tempat ia bekerja hanya menjalankan pemeriksaan ringan dan menyerahkan sisanya ke CI ([`AGENTS.md`](AGENTS.md) langkah 7 dan EKS-22).

```bash
bun run check         # gate CI utama — rantai lengkap & urutannya ada di package.json's "check" script, jangan diduplikasi di sini
bun run ci:local      # SEMUA job CI (quality + hygiene + changesets + integration + minimum-supported + e2e) — lihat di bawah
bun run lint          # prettier check
bun run typecheck     # tsc --noEmit
bun test              # unit + integration test (bun:test) di tests/
bun run api:spec:check   # bila mengubah OpenAPI/AsyncAPI
bun run db:migrate       # bila menambah migration
bun run build            # Astro build
bun run knowledge:check  # bila mengubah graphify-out/, .graphifyignore, knowledge/, atau scripts/knowledge-obsidian-sync.ts (lihat docs/awcms/knowledge-graph.md)
```

Sebuah changeset juga ditegakkan sebagai CI check **terpisah dan wajib**
(bukan sekadar saran) — lihat `.github/workflows/changesets.yml`, job
"Changeset required for behavior changes" (`scripts/changeset-policy-check.ts`).

### Seluruh job CI di mesin sendiri: `bun run ci:local`

`bun run check` hanya mencakup job `quality`. Job lain di GitHub Actions — repo
hygiene, kebijakan changeset, tes integrasi Postgres, lantai Bun 1.4.0, dan E2E
Playwright — punya padanan lokal di **`bun run ci:local`**
([`scripts/ci-local.ts`](scripts/ci-local.ts)), yang menjalankan perintah
workflow yang sama dengan urutan yang sama lalu mencetak satu tabel ringkasan:

```bash
bun run ci:local                        # semua job
bun run ci:local --job quality          # satu job (boleh diulang)
CI_LOCAL_DATABASE_URL=postgres://postgres:...@127.0.0.1:5432/postgres \
  bun run ci:local --job integration --job e2e   # job ber-database
```

- Job yang tidak bisa jalan di mesin Anda (tanpa URL Postgres, tanpa Chromium,
  tanpa Bun 1.4.0) dilaporkan **`SKIPPED (alasan)`**, tidak pernah `PASS`. Exit
  code: `0` semua lulus, `1` ada yang gagal, `2` tidak ada yang gagal tetapi ada
  yang dilewati (belum terverifikasi).
- Job `integration`/`e2e` membuat database sementara bernama unik di server
  Postgres **superuser** yang Anda tunjuk dan menghapusnya setelah selesai, juga
  saat gagal. Pakai server Postgres tersendiri, bukan yang melayani aplikasi dev
  Anda.
- Commit dulu sebelum menjalankannya: job `changesets` membandingkan riwayat
  yang sudah di-commit dengan `origin/main`.
- Ini verifikasi **sebelum push**, bukan pengganti ruleset: required status
  checks di GitHub (ruleset `11653326`) tetap yang menentukan boleh-tidaknya
  merge. Rincian lengkap: [`docs/awcms/ci-local.md`](docs/awcms/ci-local.md).

## Menulis test

- Test runner = **`bun test`** (`bun:test`). Berkas test di `tests/`, pola nama `*.test.ts`.
- Pisahkan **logika murni** (unit-testable, tanpa I/O) dari **I/O/orkestrasi** (integration test).
- Setiap perubahan perilaku wajib disertai test yang gagal sebelum fix dan lulus sesudahnya.
- Modul ERP dengan dampak finansial (posting, payroll, rekonsiliasi) memerlukan test skenario negatif (double-submit, saldo tidak seimbang, race condition) selain happy path.

## Konvensi commit

Format [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <ringkasan singkat, imperative>
```

- **Types:** `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `security`, `perf`, `ci`, `build`.
- **Scopes base (dari fondasi):** `foundation`, `db`, `api`, `auth`, `access`, `profile`, `tenant`, `sync`, `ui`, `logging`, `security`, `docs`.
- **Scopes ERP (repo ini):** `finance`, `inventory`, `procurement`, `manufacturing`, `hr-payroll`, `integration`, dan modul domain lain sesuai kebutuhan bisnis.
- Baris badan menjelaskan **alasan** perubahan; footer memakai `Closes #NNN`.

## Definition of Done

Sebuah PR dianggap selesai jika:

- Scope sesuai issue, tanpa perubahan unrelated.
- Migration/OpenAPI/AsyncAPI diperbarui bila schema/API/event berubah.
- Input validation, Auth/ABAC/RLS, audit high-risk, masking data sensitif diterapkan.
- Idempotency diterapkan pada mutation high-risk ERP (posting, payroll run, cancel/return, sync).
- Soft delete diterapkan untuk resource yang deletable; data yang sudah posted/final tetap immutable.
- Test relevan lulus; build lulus; CI hijau.
- Bila PR mengubah antarmuka, teks publik, atau spesifikasi/prototipe visual: badan PR memuat **Delivery record** kualitas keluaran AI (tiap butir skill `aw-ai-quality-review` sebagai PASS/FAIL/NOT RUN/N/A dengan bukti, lingkungan, dan keparahan; FAIL atau NOT RUN pada butir wajib memblokir kesiapan). PR backend murni, pipeline data, infrastruktur, atau hanya-tes menulis satu baris N/A beralasan. Lihat [ADR-0195](docs/adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) dan [`.claude/skills/aw-ai-quality-review/SKILL.md`](.claude/skills/aw-ai-quality-review/SKILL.md).
- Dokumentasi diperbarui; changeset ditambahkan bila perilaku berubah.
- Bila perubahan menyentuh kontrak keluarga (versi module/capability/OpenAPI/AsyncAPI, versi stack, atau semantik kontrol reusable): `awcms-family-compatibility.yaml` diperbarui dan `bun run family:conformance:check` hijau — lihat [`docs/awcms/family-compatibility.md`](docs/awcms/family-compatibility.md).
- Tidak ada secret/data sensitif dalam diff.

## Review

- Modul sensitif (auth, access, sync, dan modul ERP finansial/payroll) memerlukan review keamanan tambahan.
- Maintainer yang tercantum di `.github/CODEOWNERS` otomatis diminta review — saat ini semua pattern memetakan ke org `@ahliweb` sebagai placeholder, menunggu handle maintainer sungguhan.

## Lisensi kontribusi

Dengan mengirim kontribusi, Anda setuju bahwa kontribusi tersebut dilisensikan di bawah [lisensi MIT](LICENSE) proyek ini.

## Pertanyaan

Lihat [`SUPPORT.md`](SUPPORT.md) untuk kanal bantuan. Untuk laporan keamanan, ikuti [`SECURITY.md`](SECURITY.md) — **jangan** buka issue publik untuk kerentanan.

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0002-bun-only-runtime.md)

<!-- i18n-source-hash: sha256:60dbb7ca7488e0ef815ac6b99671cd61dc45fec5b48b5523f484ae5f407f1053 -->

# ADR-0002 — Runtime & tooling Bun-only

- **Status:** Accepted
- **Tanggal:** 2026-07-05
- **Terkait:** `AGENTS.md` (aturan 14), `docs/awcms/10_template_kode_coding_standard.md` (§Standar platform backend), `docs/awcms/18_configuration_env_reference.md` (§Runtime & tooling)

## Konteks

Menjalankan dua runtime (Node.js + Bun) menambah percabangan perilaku, ukuran toolchain, dan permukaan bug. Bun menyediakan runtime, package manager, test runner, dan API bawaan (`Bun.serve`, `Bun.sql`) yang cepat dan cukup untuk kebutuhan base.

## Keputusan

Kami memutuskan **Bun-only**: seluruh backend, script, test, migration, build, dan tooling repository berjalan dengan `bun`. Dilarang menambah `node`/`npm`/`npx`/`pnpm`/`yarn` atau adapter yang **memaksa** runtime Node.js. Import `node:*` diizinkan (API bawaan Bun). Bin dengan shebang node (mis. `astro`, `vite`) dipanggil `bun --bun`. Pengecualian Node.js hanya boleh dengan izin maintainer dan pencatatan di audit standar.

## Amandemen (2026-12-29): pemakaian registry dan rilis Bun terkini

Keputusan pemilik 29 Desember 2026. Ini menambah keputusan di atas dan tidak mengubah hal lain.

- Registry npm (registry.npmjs.org) hanya rujukan versi dan kebutuhan paket serta sumber berkas paket. Node.js dan npm tidak dipasang atau dijalankan; setiap instalasi dan eksekusi memakai Bun. Klausul pengecualian pada keputusan di atas tidak berubah.
- Gunakan rilis stabil Bun terbaru. Pin versi pindah ke rilis itu bersama dalam satu pull request, mengikuti playbook di [`../awcms/dependency-governance.id.md`](../awcms/dependency-governance.id.md).
- Lantai minimum yang didukung bukan pin. `engines.bun` (`>=1.4.0`, [ADR-0192](0192-the-minimum-supported-bun-is-1-4-0-because-the-address-pin-needs-fetch-to-verify-certificates-against-tls-servername.id.md)) dan sel CI `minimum-supported` yang mengujinya tetap; memindahkannya tetap keputusan kontrak dukungan.

## Konsekuensi

- **Positif:** satu toolchain, CI sederhana, performa lebih baik, ambiguitas runtime hilang.
- **Trade-off:** Astro belum punya adapter Bun first-party — SSR memakai seam `Bun.serve` atau `@astrojs/node` yang dijalankan di atas Bun (dicatat sebagai pengecualian tersanksi).
- **Netral:** dependency npm yang murni-JS dan kompatibel Bun tetap boleh dipakai.

## Alternatif yang dipertimbangkan

- **Node.js sebagai platform utama** — ditolak: menghilangkan keuntungan Bun dan menambah dua-runtime.
- **Bun + Node.js berdampingan** — ditolak: percabangan perilaku dan biaya pemeliharaan.

## Penegakan

Aturan ini dijaga oleh test, bukan oleh review. Job CI `Repo hygiene` meng-grep script `package.json`; `tests/bun-only-launch-manifests.test.ts` (Issue #1170) mencakup setiap tempat job atau worker **diluncurkan**:

- Menemukan otomatis `Dockerfile*`, `*.crontab`, `docker-compose*.yml` / `compose*.yml`, unit `*.service`, `*.sh`, dan `.github/workflows`, lalu menolak peluncur Node.js (`node`, `npm`, `npx`, `pnpm`, `yarn`, `tsx`, `ts-node`, ...) baik sebagai perintah, path, image container, maupun shebang. Daemon Socket.IO / `ws` yang hanya-Node ditolak oleh aturan yang sama.
- Setiap image `oven/bun` dan versi `setup-bun` harus sama dengan pin `packageManager` di `package.json` (kecuali sel floor `engines.bun` di CI).
- Setiap job terjadwal dan setiap job registry modul harus menunjuk ke script `package.json` yang Bun dari ujung ke ujung.
- Identitas proses: tiap entrypoint worker yang aman-diimpor di-import dalam proses anak dan harus melihat `process.versions.bun`, global `Bun`, dan `process.execPath` berupa binary Bun.
- Diizinkan, dan dicakup fixture negatif: built-in `node:*`, `node_modules`, `NODE_ENV`, `@astrojs/node` yang dijalankan di atas Bun, paket npm murni yang dijalankan Bun, serta komentar atau prosa yang sekadar menyebut Node.

**Memperluasnya.** Adapter pengiriman masa depan (StarSender/Meta, Mailketing v2, Telegram customer, publikasi sosial, gateway realtime Bun) otomatis tercakup tanpa mengubah test selama worker-nya adalah entri `jobs` modul atau baris crontab dan manifes peluncurannya berjenis yang ditemukan otomatis. Tambahkan target job-nya ke `CHANNEL_WORKER_TARGETS` di test agar penghapusannya dari registry gagal, bukan lolos diam-diam. Jenis manifes baru (misalnya manifes Kubernetes) memerlukan classifier di `discoverManifests` dan scanner di `tests/support/bun-only-launch-scan.ts`, beserta fixture positif dan negatif. Smoke test container yang ter-deploy (`docker run <image> bun -e ...`) memerlukan Docker daemon dan bukan bagian dari gerbang statis ini.

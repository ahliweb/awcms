🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](podman-compatibility-plan.md)

<!-- i18n-source-hash: sha256:2072aa9e9e0d3d2390e6933a890be328efa7a930751d773fad077a90141c45bd -->

# AWCMS — Evaluasi kompatibilitas OCI dan Podman rootless

**USULAN; runtime NOT_RUN.** [#2507](https://github.com/ahliweb/awcms/issues/2507); baseline Git c93df3e3b3c1115d789356af145e617850c09f8b (30-12-2026, hanya-baca). Ini riset, bukan profil deployment didukung atau ADR. [Profil deployment](deployment-profiles.md), [Coolify](deploy-coolify.md) dan [roadmap CI](../ci-cd-hybrid-roadmap.md) tetap otoritatif.

## Lingkup

Pertahankan Docker, job layanan PostgreSQL, Coolify, pemisahan rilis dan aktivasi, dan pemeriksaan kanonik Bun. Evaluasi kandidat di VM Linux disposable dengan data sintetis, volume terpisah, engine, provider Compose eksternal, platform/digest image, SHA sumber dan builder terpin. Tanpa alias global, raw socket, workaround privileged, DB hidup atau dua writer. Rootless bukan sandbox kode tak tepercaya.

| Uji               | Bukti teramati yang wajib                                                                             | Status  |
| ----------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| Build OCI         | sumber/platform/digest, startup/health, tanpa rahasia image; jangan asumsi digest sama lintas builder | NOT_RUN |
| Database/jaringan | DNS, port, readiness, migrasi/seed sintetis, uji negatif RLS/ABAC tenant                              | NOT_RUN |
| Job               | lock, timeout, exit code, retry, teardown dan tanpa job ganda                                         | NOT_RUN |
| Least privilege   | UID/GID, limit, mount, capability dan penolakan socket/privilege berbahaya                            | NOT_RUN |
| Recovery          | restore backup independen, jumlah record/checksum, satu writer, restart/rollback                      | NOT_RUN |
| Rilis             | SBOM/provenance ditandatangani/diverifikasi, bukti sesuai SHA, tanpa aktivasi produksi                | NOT_RUN |

Catat versi engine/provider, SHA persis, digest/platform OCI, log tersamar, exit, durasi dan cleanup. Benchmark terhadap baseline Docker, bukan klaim performa. Pertahankan Docker pada Coolify dan Actions bergantung Docker. Pemeriksaan wajib unknown/gagal memblokir promosi; rollback ke config/image asli yang didukung dan backup teruji, lalu verifikasi kesehatan/data. Issue implementasi terpisah hanya setelah review independen dan persetujuan pemilik.

## References / Referensi

- [Podman CLI](https://docs.podman.io/en/latest/markdown/podman.1.html)
- [Compose provider](https://docs.podman.io/en/latest/markdown/podman-compose.1.html)
- [Podman API service](https://docs.podman.io/en/latest/markdown/podman-system-service.1.html)
- [Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)
- [OCI specification](https://github.com/opencontainers/image-spec)
- [Rootless Docker](https://docs.docker.com/engine/security/rootless/)
- [GitHub runner requirements](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/about-self-hosted-runners)

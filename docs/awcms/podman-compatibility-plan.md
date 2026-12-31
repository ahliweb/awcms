🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](podman-compatibility-plan.id.md)

# AWCMS — OCI and rootless Podman compatibility evaluation

**PROPOSED; runtime NOT_RUN.** [#2507](https://github.com/ahliweb/awcms/issues/2507); Git baseline c93df3e3b3c1115d789356af145e617850c09f8b (2026-12-30, read-only). This is research, not a supported deployment profile or ADR. [Deployment profiles](deployment-profiles.md), [Coolify](deploy-coolify.md) and [CI roadmap](../ci-cd-hybrid-roadmap.md) remain authoritative.

## Scope

Keep Docker, PostgreSQL service jobs, Coolify, release versus activation separation, and canonical Bun checks. Evaluate a candidate in a disposable Linux VM with synthetic data, separate volume, pinned engine, Compose external provider, image platform/digest, source SHA and builder. No global alias, raw socket, privileged workaround, live database or two writers. Rootless is not a sandbox for untrusted code.

| Check            | Required observable evidence                                                                            | Status  |
| ---------------- | ------------------------------------------------------------------------------------------------------- | ------- |
| OCI build        | source/platform/digest, startup/health, no secret in image; do not assume cross-builder digest equality | NOT_RUN |
| Database/network | DNS, port, readiness, synthetic migration/seed, tenant RLS/ABAC negative tests                          | NOT_RUN |
| Jobs             | lock, timeout, exit code, retry, teardown and no duplicate job                                          | NOT_RUN |
| Least privilege  | UID/GID, limits, mounts, capabilities and rejection of unsafe socket/privilege                          | NOT_RUN |
| Recovery         | independent backup restore, record count/checksum, single writer, restart/rollback                      | NOT_RUN |
| Release          | signed/verified SBOM/provenance, SHA-matched evidence, no production activation                         | NOT_RUN |

Record exact engine/provider version, source SHA, OCI digest/platform, redacted logs, exit, duration and cleanup. Benchmark versus Docker baseline, not a performance claim. Maintain Docker on Coolify and Docker-dependent Actions. Unknown/failed required check blocks promotion; rollback returns to original supported config/image and rehearsed backup, then verify health/data. Separate implementation issues only after independent review and owner approval.

## References / Referensi

- [Podman CLI](https://docs.podman.io/en/latest/markdown/podman.1.html)
- [Compose provider](https://docs.podman.io/en/latest/markdown/podman-compose.1.html)
- [Podman API service](https://docs.podman.io/en/latest/markdown/podman-system-service.1.html)
- [Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)
- [OCI specification](https://github.com/opencontainers/image-spec)
- [Rootless Docker](https://docs.docker.com/engine/security/rootless/)
- [GitHub runner requirements](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/about-self-hosted-runners)

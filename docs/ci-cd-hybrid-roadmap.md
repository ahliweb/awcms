# Portable CI dan supply-chain security AWCMS

## Metadata

- Version: `v1.1.0`
- Last updated: `2026-12-12`
- Changeset: `Integrasi DevSecOps dan batas penggunaan Ansible.`
- Tipe: `referensi`

Status: usulan implementasi. Pelacak: https://github.com/ahliweb/awcms/issues/2056.

## Lingkup P1

Audit script CI yang sudah ada; lint/typecheck/unit, RLS/ABAC/tenant isolation, dependency/secret/SAST dan build; gunakan data sintetis. Pertahankan public GitHub-hosted untuk PR tidak dipercaya, direct local CI via entrypoint kanonik. Jangan membuat staging/UAT fiktif pada upstream template; release manifest, tool pins, SBOM/provenance sesuai jenis artifact, downstream consumer validation, rollback versi template. Uji failure dan evidence stale pada SHA berubah.

## Kontrak dan acceptance

Review AGENTS/ADR, issue dan pipeline; gunakan entrypoint kanonik yang sama di CI lokal dan hosted. Catat dependency pin, exit status, resource profile, exact SHA, pipeline digest, test report dan artifact digest jika relevan. NOT_RUN bukan verified. Test failure/retry; check wajib SUCCESS, approval manusia sesuai kebijakan, release lock dan rollback. Tidak mengubah workflow/host/secret dalam PR docs ini. Update indeks dan changelog.

## Referensi

- [GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- [NIST SSDF](https://csrc.nist.gov/pubs/sp/800/218/final)
- [SLSA](https://slsa.dev/)

## Ansible dan DevSecOps (validasi 2026-12-12)

Ansible hanya untuk operator provisioning/rollout pada downstream yang memiliki deployment; tidak menambah playbook infra ke core template. DevSecOps test RLS/ABAC cross-tenant, auth/session, upload dan dependency sesuai kode aktual; artifact release verified, downstream regression, no staging fiktif.

DevSecOps end-to-end: threat model/data classification, review, secret/SAST/SCA dan IaC lint sesuai ekosistem, pin dependency/toolchain, SBOM/provenance/signing sesuai artifact, negative/integration/security test, release gate dan least privilege deployment, monitoring/drift/CVE/incident/rollback. Reuse pipeline kanonik dan kontrol existing; tidak menambah scanner redundan. Jika memakai Ansible, operator memakai reviewed role/inventory dan pinned isolated EE; check mode bukan sandbox, preview credential read-only, approval bound to plan/target/digest, no free-form shell/extra-vars, no secrets from PR. Uji syntax/lint, idempotence dua run dan postcondition. Bukti exact SHA/toolchain/policy/artifact digest, NOT_RUN bukan verified. Tidak ada runtime atau deployment lewat dokumen ini.

Referensi: [Ansible check mode](https://docs.ansible.com/projects/ansible/latest/playbook_guide/playbooks_checkmode.html), [SSDF](https://csrc.nist.gov/pubs/sp/800/218/final), [SLSA](https://slsa.dev/).

## Changelog

### 2026-12-12 - v1.1.0

- Rencana DevSecOps/Ansible dan acceptance criteria.

### 2026-12-12 - v1.0.0

- Baseline roadmap; belum ada perubahan runtime.

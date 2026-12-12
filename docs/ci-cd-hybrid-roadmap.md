# Portable CI dan supply-chain security AWCMS

## Metadata

- Version: `v1.0.0`
- Last updated: `2026-12-12`
- Changeset: `Rencana CI/CD portabel dan evidence.`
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

## Changelog

### 2026-12-12 - v1.0.0

- Baseline roadmap; belum ada perubahan runtime.

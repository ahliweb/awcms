# Security Policy

AWCMS is a Bun + Astro 7 + PostgreSQL modular-monolith foundation for building ERP applications and business-integration solutions on top of it — it is not an ERP itself (ERP domain modules such as finance, inventory, and payroll live in separate extension/derived repos; see [ADR-0022](docs/adr/0022-erp-modules-live-in-extension-repos.md)). Security reports should be handled privately and must not include production secrets, customer data, database dumps, access tokens, or screenshots that expose restricted information — this applies with extra weight given tenant business data handled here and, for derived ERP applications built on this foundation, financial/HR-payroll data.

## Supported Versions

| Version                            | Supported                                                        |
| ---------------------------------- | ---------------------------------------------------------------- |
| `main` / latest tagged release     | Yes — actively developed and supported                           |
| Older tagged releases (not latest) | Best-effort only; upgrading to latest is the primary remediation |

`package.json` is the release version (SemVer, Changesets-driven — see `CHANGELOG.md`). Contract (OpenAPI/AsyncAPI `info.version`) and module descriptor (`src/modules/*/module.ts` `version`/`status`) follow their own independent SemVer policy (see `docs/adr/`) and are not mechanically tied to the package release version.

## Reporting A Vulnerability

Use GitHub private vulnerability reporting from the repository Security tab whenever possible:

<https://github.com/ahliweb/awcms/security/advisories/new>

Include:

- affected file, workflow, dependency, or documented control
- reproduction steps or proof of concept using synthetic data only
- impact and affected security property — including, for derived ERP applications built on this foundation, financial ledgers, payroll, tax/integration data
- suggested fix, if known

Do not open public issues for exploitable vulnerabilities. Public issues are acceptable only for non-sensitive hardening work that does not reveal an exploit path.

## Baseline Security Controls

- Runtime and package manager: Bun.
- Backend platform: Bun-only; Node.js is not allowed unless a maintainer-approved, documented exception exists.
- Database target: PostgreSQL with RLS, enforced on every tenant-scoped and business-entity-scoped table (including, for derived ERP applications built on this foundation, their own ERP domain tables).
- RBAC/ABAC default-deny access control on all non-public endpoints.
- Idempotency required on high-risk mutations (posting transactions, payroll runs, financial adjustments, integration syncs — the last two being concerns of derived ERP applications built on this foundation).
- Audit trail with redaction on sensitive business/financial actions.
- Security automation: GitHub secret scanning, push protection, Dependabot alerts/security updates, GitGuardian, and the security job `keamanan / sast-rahasia-dependensi` (`.github/workflows/keamanan.yml`): OpenGrep static analysis with a pinned, copied rule set that fails a pull request on any new `ERROR` finding outside the shrink-only baseline, plus gitleaks over the commit range of each change. CodeQL was retired by [ADR-0173](docs/adr/0173-static-analysis-runs-on-opengrep-with-a-pinned-copied-rule-set-and-a-shrink-only-baseline-and-codeql-is-retired.md); its results are no longer uploaded to code scanning. The dependency audit (`bun run deps:audit:check`, blocking high/critical advisories) runs in the `check` chain of every pull request.
- Repository policy: no real secrets, credentials, customer data, database dumps, or raw production logs in Git, issues, pull requests, or documentation.
  - `bun run data-files:check` (part of `bun run check`) refuses the usual data files that Git tracks: SQL that writes rows with `COPY … FROM stdin` or as literal values (a migration in a folder such as `sql/` may write up to 100 of the latter), databases and their backups, tables such as CSV, and archives. It goes by the file name, and recognizes a SQLite file, a PostgreSQL backup and an SQL dump under another name too.
  - Commit everything before a push and run `bun run data-files:check --range origin/main..HEAD`. It also reads the files that your commits added and took out again. CI does this for the commits of a pull request.
  - A pass does not mean that a file may be committed. The check does not see data in JSON, program code, documents, `UPDATE` or `INSERT … SET` statements, and it does not look for personal data as such. In the history it does not see anything older than the range, a file that a merge commit added, or a file that was added and taken out again in a folder with an exception.
- External business-solution integrations (payment gateways, marketplaces, tax/Coretax, logistics providers) connect via outbox/queue, never direct synchronous calls from critical transaction paths.

## Response Process

1. Triage privately and confirm the affected scope.
2. Patch in the smallest safe scope.
3. Add or update tests, docs, and audit notes when the issue changes behavior or operating procedure.
4. Verify with available Bun commands and GitHub security checks.
5. Publish an advisory only after the fix is available or an agreed disclosure window is reached.

## Target Response Times

Best-effort targets for good-faith private reports:

| Stage                       | Target                                                    |
| --------------------------- | --------------------------------------------------------- |
| Acknowledge receipt         | within 3 business days                                    |
| Initial severity assessment | within 7 business days                                    |
| Fix or mitigation plan      | within 30 days for high/critical                          |
| Coordinated disclosure      | after fix is available, or 90 days, whichever comes first |

These are goals, not guarantees; timelines depend on severity and complexity.

## Scope

**In scope:** documented security controls and standards in this repository (RBAC/ABAC/RLS design, audit/masking rules, idempotency, sync HMAC, ERP module security), CI/workflow configuration, dependency manifests, and the code under `src/`, `server/`, `scripts/`, and `sql/`.

**Out of scope:** third-party services and providers referenced only as optional integrations, findings that require a compromised host or physical access, and issues in example/illustrative domain content that do not affect the platform standard.

## Safe Harbor

We consider good-faith security research conducted under this policy to be authorized. If you make a good-faith effort to comply with this policy during your research, we will not pursue or support legal action against you for that research. Good faith includes: using only synthetic/test data, not accessing or modifying data you do not own, not degrading service for others, and giving us a reasonable time to remediate before any disclosure. If in doubt, ask first via the private advisory channel.

## Recognition

With your consent, we are happy to credit reporters in the advisory and release notes.

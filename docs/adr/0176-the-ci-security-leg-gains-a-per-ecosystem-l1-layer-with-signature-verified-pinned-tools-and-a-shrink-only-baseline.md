🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0176-the-ci-security-leg-gains-a-per-ecosystem-l1-layer-with-signature-verified-pinned-tools-and-a-shrink-only-baseline.id.md)

# ADR-0176 — The CI security leg gains a per-ecosystem L1 layer with signature-verified pinned tools and a shrink-only baseline

- **Status:** Accepted
- **Acceptance:** this repository is a high-approval area. The owner accepted this ADR on 2026-12-02 by explicit instruction to review and merge the pull request that applies it (decision recorded in that pull request).
- **Date:** 2026-12-01 (proposed), 2026-12-02 (accepted)
- **Decision maker:** @ahliweb (owner), wave 1 of the L1 rollout (owner decision 2026-12-01, internal cross-portfolio standard DL-122).
- **Related:** [ADR-0173](0173-static-analysis-runs-on-opengrep-with-a-pinned-copied-rule-set-and-a-shrink-only-baseline-and-codeql-is-retired.md) (the leg this ADR extends; its decisions stay in force, including the required-check name); [`branch-protection.md`](../awcms/branch-protection.md); [`dependency-governance.md`](../awcms/dependency-governance.md) (`deps:audit:check` stays the dependency gate of the `check` chain).

## Context

ADR-0173 gave every pull request a security leg of gitleaks and OpenGrep. It covers application source and workflow pattern rules, but nothing checks the other ecosystems a repository carries: lockfiles (known vulnerabilities with a published fix), workflow semantics (template injection, cache poisoning, credential persistence), the production `Dockerfile`, and the shell scripts under `deploy/` and `ops/`. The internal cross-portfolio standard DL-122 (owner decision 2026-11-30) makes one mandatory (L1) checker per detected ecosystem part of the leg, requires signature or provenance verification of pinned tools where the release offers it, and sets remediation deadlines. This ADR records applying that layer here.

## Decision

1. **A per-ecosystem L1 layer runs inside the existing job `keamanan / sast-rahasia-dependensi`.** The check name is unchanged, because ruleset `11653326` requires it; no new required check is introduced. Runner and tests live in `tools/ci/l1/` (`jalankan-l1.ts` and its tests). Ecosystems are detected from `git ls-files`:

   | Detected                             | Checker                                                  | Blocks                                                                    |
   | ------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------- |
   | Supported lockfile (`bun.lock` here) | OSV-Scanner v2.7.1, offline against a dated OSV snapshot | critical or high with a published fix and no active exception             |
   | `.github/workflows/*.yml`            | zizmor v1.32.0 and actionlint v1.7.12                    | zizmor `high`; every actionlint finding                                   |
   | `Dockerfile*`                        | hadolint v2.15.1                                         | level `error`                                                             |
   | shell scripts                        | ShellCheck v0.11.0                                       | level `error`                                                             |
   | `*.py`, `*.php`                      | Bandit 1.9.4 (PyPI hashes), PHPStan (GPG-signed phar)    | installed only when such files exist; none exist in this repository today |

   Lower severities are reported in the job log and in `ringkasan-l1.json` (job summary) and never block. actionlint runs without its ShellCheck integration, because ShellCheck is a separate L1 checker.

2. **Tools are pinned and verified, and the verification fails closed.** `tools/ci/l1/alat-l1.pin.json` pins version, release URL and SHA-256 per tool. OSV-Scanner is additionally verified against its SLSA provenance with a pinned `slsa-verifier`, and OpenGrep (ADR-0173) against its cosign signature with an exactly matched identity (the `rolling-release.yml` workflow of the OpenGrep project on `main`, issued by GitHub Actions OIDC) using a pinned `cosign`. Transparency-log checks are not disabled. A failed verification, a signature file whose SHA-256 differs from the pin, or a missing verifier exits `2` and the binary never enters the cache. A cache hit re-checks the binary SHA-256 only. The Sigstore trusted root and the PHPStan signing key are pinned in the repository.
3. **The L1 baseline only shrinks.** The gate fails on a blocker that is not in `tools/ci/l1/baseline-l1.json`. This repository adopts L1 with **no baseline file**: the scan passes without one. The baseline can only be created once, on adoption, and `baseline --rapikan` only removes stale entries; adding an entry is a human-reviewed hand edit with a reason, and an agent never adds one to get its own pull request through.
4. **Exceptions are dated and bounded.** Vulnerability exceptions live in `tools/ci/l1/pengecualian.json` (none exist), with a reason, owner, creation and expiry date, and a severity whose remediation deadline caps the lifetime: 7 days for critical, 30 for high, 90 for medium. An expired exception stops applying on its date. Low and informational findings have no deadline.
5. **`release.yml` is changed to clear the six zizmor `high` findings the layer would otherwise block on.** Three template injections are fixed by passing `github.ref_name` and the `latest_flag` output through `env` instead of interpolating them into shell. Three cache-poisoning findings are fixed by setting `no-cache: true` on `oven-sh/setup-bun` in the release jobs and by removing the `actions/cache` step of the Bun install cache from the release job. A release workflow that publishes artifacts must not restore a cache that a pull-request workflow could have written. The cost is an uncached `bun install --frozen-lockfile` per release run.
6. **The Betterleaks pilot stays informational.** The separate job `keamanan / pilot-betterleaks` (PR #1553) is unchanged, is not a required check, runs without active validation, and is not part of the L1 gate. gitleaks stays the mandatory secret scanner. The Bun pin `1.4.5` is unchanged.
7. **`tools/ci/sast/opengrep-scan.ts` is aligned with the standard's current version**, which verifies the cosign signature of the OpenGrep binary before it is cached. The pinned OpenGrep version, SHA-256 values, the copied rule set, the local rules and `tools/ci/sast/baseline.json` are unchanged; the `--exclude design` invocation is unchanged.

## Measurement at adoption (2026-12-01, this change)

On a developer machine under the 60-second limit of the internal CI-on-workstation standard (DL-099): L1 scan exit 0 with no baseline, 10 s of run time. OSV-Scanner: 1 lockfile, 0 findings (snapshot 2026-11-30). zizmor: 6 workflow files, 14 findings, none `high` (12 medium, 2 informational). actionlint: 0. hadolint: 1 file, 3 findings (info 2, warning 1). ShellCheck: 10 files, 5 findings (warning 2, info 3). None of the non-blocking findings is triaged by this change. The OpenGrep scan exceeds 60 seconds on a workstation, so it runs on the GitHub-hosted runner, as ADR-0173 already measured.

## Consequences

- **Positive:** lockfile, workflow, Dockerfile and shell findings that were invisible are now gated, with evidence per run (tool versions, binary SHA-256, snapshot date); tool binaries are checked against upstream signatures, not only a checksum copied at pin time; the release workflow no longer interpolates event data into shell or restores a cache.
- **Negative / trade-off:** the job needs network access to the Sigstore services (TUF and Rekor) and to the OSV database while installing tools; a Sigstore outage fails the job (fail closed). The job gets longer by the tool installation and the L1 scan. Release runs lose the Bun install cache. A new tool version needs a reviewed pin change.
- **Gaps that remain:** the L2 and L3 layers of the standard are recommendations with exclusion criteria and are not adopted here; Python and PHP checkers are wired but dormant; the 14 zizmor, 3 hadolint and 5 ShellCheck non-blocking findings are untriaged.

## Owner actions

1. Review and approve this pull request (high-approval area; the agent that prepared it does not approve or merge it).
2. No ruleset change is needed: the required check name is unchanged.

## Rollback

Revert the pull request: it removes `tools/ci/l1/`, the L1 steps of `keamanan.yml`, and restores the previous `release.yml` and `opengrep-scan.ts`.

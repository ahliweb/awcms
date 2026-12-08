---
"awcms": patch
---

ci(security): per-ecosystem L1 layer in the existing `keamanan / sast-rahasia-dependensi` job (ADR-0176, internal cross-portfolio standard DL-122). Adds `tools/ci/l1/` (OSV-Scanner, zizmor, actionlint, hadolint, ShellCheck; Bandit and PHPStan when Python or PHP files exist) with pinned, SHA-256-checked binaries and fail-closed cosign or SLSA verification, a shrink-only L1 baseline (none needed at adoption) and dated exceptions capped at 7/30/90 days; aligns `tools/ci/sast/opengrep-scan.ts` so the OpenGrep binary's cosign signature is verified before it is cached. `release.yml` no longer interpolates `github.ref_name` or step outputs into shell (three template injections) and no longer restores or saves a Bun cache in the release jobs (three cache-poisoning findings). The Betterleaks pilot stays informational and the required-check name is unchanged.

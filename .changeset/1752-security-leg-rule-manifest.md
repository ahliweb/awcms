---
"awcms": patch
---

ci(keamanan): align the security leg with the internal cross-portfolio standard revision of 2026-12-06 (Issue #1752). The vendored OpenGrep rule set is now verified against `tools/ci/sast/rules.manifest.json` (sha256 of the LICENSE and of all 212 rule files, CRLF normalised to LF) and `opengrep-scan.ts` fails closed (exit 2) on a missing, altered or extra rule file and on any rule or pattern load error; a `manifest` maintainer subcommand is added. The workflow enumerates files for the Bandit/PHPStan and OSV steps with `git ls-files -z`, and `.gitattributes` marks `tools/ci/sast/rules/**` as `-text`. The required check name `keamanan / sast-rahasia-dependensi`, the rule set, the baseline and `tools/ci/l1/` are unchanged.

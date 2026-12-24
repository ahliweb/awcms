---
"awcms": patch
---

ci: the secret scan and one Redis test no longer pass without checking anything.

- **Secret scan (gitleaks, a required check).** The scanner reports "no leaks found" when git cannot read the commits, and it skips commits when git writes a warning, for example about a mistake in `.gitattributes`. The step now fails in both cases. It also scans what a merge commit itself changed, which it did not see before. Every push to `main` keeps its own scan: a newer push no longer cancels it. The informational second scanner (Betterleaks) reads the same commits.
- **Rate limit with Redis over two processes.** One test read its Redis address from a variable that no pipeline sets, so it was skipped in every run. It now runs in CI, and a new check fails when a test that needs a Redis is missing from the CI step that provides one.

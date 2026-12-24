---
"awcms": patch
---

ci: the secret scan and one Redis test no longer pass without checking anything.

- **Secret scan (gitleaks, a required check).** The scanner reports "no leaks found" when git cannot read the commits, and it skips commits when git writes a warning, for example about a mistake in `.gitattributes`. The step now fails in both cases. It also scans two things that it did not see before: what a merge commit itself changed, and files that git takes for binary, for which one NUL byte is enough. A merge of three or more branches fails the step, because git does not show its changes. Every push to `main` keeps its own scan: a newer push no longer cancels it. The informational second scanner (Betterleaks) reads the same commits.
- **Rate limit with Redis over two processes.** One test read its Redis address from a variable that no pipeline sets, so it was skipped in every run. It now runs in CI, and a new check fails when a test that needs a Redis is missing from the CI step that provides one.

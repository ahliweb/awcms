---
"awcms": patch
---

ci: no `actions/checkout` leaves `GITHUB_TOKEN` in `.git/config`

Issue #2000 (finding F-SEC-07, zizmor's `artipacked` class). Twelve of the
sixteen checkouts did not set `persist-credentials: false`, so the token stayed
readable in `.git/config` for every later step that runs repository code —
including all three checkouts of `release.yml`, whose `sign-attest-publish` job
holds `contents: write`, `id-token: write` and `packages: write`.

zizmor reports this class at Medium and the security leg blocks only on High, so
the scanner alone was never going to fail the build for it. A new policy test
parses the workflow YAML and refuses any checkout without the option, or one
that sets the truthy string `"false"`; the exception list is empty and explicit.

No job name changed, so no required status check is affected, and no job
permission changed.

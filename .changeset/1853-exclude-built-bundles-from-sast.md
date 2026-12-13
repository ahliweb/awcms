---
"awcms": patch
---

ci(security): OpenGrep no longer scans committed built client bundles (Issue #1853, owner decision of 9 December 2026). A minified bundle such as `public/js/blog-preview-overlay.js` put every bundled module on a few lines, so any change to a bundled module shifted every baseline fingerprint in it and reddened unrelated pull requests. The exclusion list is derived per file from the new registry `scripts/lib/generated-bundles.ts` (also read by `build:preview-overlay`), never a glob; `tools/ci/sast/opengrep-scan.ts` fails closed unless each excluded file is a registered bundle (banner `GENERATED` + the same `Source:`) and its source is scanned (checked before the run and against the engine's `paths.scanned`). gitleaks and `bun audit` are unchanged. The 8 stale baseline entries were removed with `baseline --rapikan` (deletions only). No application runtime change.

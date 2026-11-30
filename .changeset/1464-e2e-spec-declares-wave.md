---
"awcms": minor
---

test(e2e): a spec declares its own wave (#1464, epic #1356). One header line, `// @e2e-wave: read` or `// @e2e-wave: write`, classifies a spec; `tests/e2e/support/e2e-waves.ts` merges those declarations with the central lists (renamed `CENTRAL_READ_WAVE` / `CENTRAL_WRITE_WAVE`; the exported `READ_WAVE` / `WRITE_WAVE` are the merged result, so `playwright.config.ts` is unchanged). `tests/e2e-wave-classification.test.ts` still requires every spec on disk to be in exactly one wave and every read-wave spec to import the guarded `test`, and now also fails on an unknown wave, a double declaration, a marker outside a `*.e2e.ts` file, or a spec classified in both places. Moved to headers: `admin-inventory-tax-read/write`, `admin-procurement-read/write`, `admin-booking`; the effective read (17) and write (16) waves are byte-identical to before. Nothing declared = the central lists decide, as before.

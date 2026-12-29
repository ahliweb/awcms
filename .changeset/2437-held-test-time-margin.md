---
"awcms": patch
---

Test only: the scheduled publish test under an outbound hold no longer seeds an article that becomes due at the same instant as the run, which made it fail now and then in CI (Refs #2437).

---
"awcms": patch
---

test: 16 parallel logins no longer lock their own account (#2285). The test sends eight wrong passwords for one account, and five failures in a row lock it, so it failed whenever those were recorded before a correct one. It now sends the wrong ones first and raises that limit while it runs.

---
"awcms": patch
---

test(identity-access): the test of 16 parallel logins no longer depends on the speed of the machine. It holds every password check and then asserts that no login keeps a database slot.

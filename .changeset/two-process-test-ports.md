---
"awcms": patch
---

Tests only: the two-process access revocation test no longer picks ports that the operating system gives to outgoing connections, and it tries again when a port is taken. A required check on `main` failed once because of this.

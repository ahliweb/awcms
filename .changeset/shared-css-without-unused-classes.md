---
"awcms": patch
---

chore(styles): the shared stylesheets hold only classes that something uses (#2318)

- Forty-six classes that no screen uses are gone from the admin and motion stylesheets. No screen looks different.
- Twelve classes without a user here stay, because screens of derived repositories use them.
- A new test names a class that nothing uses, so that its rules leave together with the last user.

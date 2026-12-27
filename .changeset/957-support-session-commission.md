---
"awcms": minor
---

A support session of a partner or of the platform no longer reaches commission. Every `hr_commission` route and the page "My commission" answer it with 403 `SUPPORT_SESSION_FORBIDDEN`, whatever role the tenant gave it, and the subject export withholds the commission table from it and says why. A tenant that let a support session work on commission rules or accruals needs a login of its own for that work. Ordinary users and machine credentials are not affected (#957).

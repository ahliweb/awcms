---
"awcms": patch
---

fix(email): the subject of password reset, invitation and security mail is in the tenant's language, like the text below it (#2255)

- A subject is written when the mail is queued, and these mails always wrote it in English. A tenant whose default language is Indonesian sent "Reset your password" above an Indonesian text.
- Nothing changes for a tenant in English. A language that a template does not have still falls back to English, in the subject and in the text.

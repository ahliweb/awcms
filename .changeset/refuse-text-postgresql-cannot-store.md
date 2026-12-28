---
"awcms": patch
---

fix(api): a JSON body with a character that PostgreSQL cannot store is refused with 400 `VALIDATION_ERROR`, "The request holds a character that cannot be stored.", instead of a server error. The character is U+0000, in a value or in a key. The check is in `readJsonBody`, so it holds for every route that reads its body there, and for the CRM routes, which read theirs with their own limit. A comment with the character was stored without it before; it is refused now. The path or the query of an API request with the character (`%00`) gets the same answer; a page still ignores it. The webhooks of the providers still take a body with it.

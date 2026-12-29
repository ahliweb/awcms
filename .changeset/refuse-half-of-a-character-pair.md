---
"awcms": patch
---

fix(api): a JSON body with half of a surrogate pair (`\ud83d` without its second half) in a text or a key is refused with 400 `VALIDATION_ERROR`, "The request holds a character that cannot be stored.", as a body with U+0000 is. Before, a route that stores the value as `jsonb` answered with a server error, and a text column stored U+FFFD in its place. A complete pair, such as an emoji, is taken as before. The webhooks of the providers still take a body with it.

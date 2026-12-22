---
"awcms": patch
---

fix(admin): the fixed English that was left on the admin screens follows the reader's language (Issue #2233). 142 texts on 28 screens were English for every reader, because they stood inside an expression: both labels of an Enable/Disable button, the empty states of the post and page lists, the health states on `/admin/reporting`. They are now translated, and a sentence that was split by a value is one message with a placeholder. `bun run i18n:screens:check` had not counted them because it walked the characters of a template. It now reads the syntax tree with the parser that the build uses, so a text counts inside an expression, after one, and when it has only two letters. No new dependency.

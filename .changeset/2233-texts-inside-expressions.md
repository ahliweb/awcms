---
"awcms": patch
---

fix(admin): 143 texts on 28 admin screens that were English for every reader follow the reader's language (Issue #2233). Nearly all of them stood inside an expression: both labels of an Enable/Disable button, the empty states of the post and page lists, the health states on `/admin/reporting`. A sentence that was split by a value is one message with a placeholder. On `/admin/blog` the status filter and the visibility choices show their labels, and on `/admin/reporting` the ages and the export schedules are translated. `bun run i18n:screens:check` had not counted these texts because it walked the characters of a template. It now reads the syntax tree with the parser that the build uses, so a text counts inside an expression, after one, and when it has only two letters. No new dependency.

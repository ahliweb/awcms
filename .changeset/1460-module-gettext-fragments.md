---
"awcms": minor
---

feat(i18n): per-module gettext catalogue fragments merged by `i18n:compile` (#1460, epic #1356). A module may own `src/modules/<module>/locales/<locale>.po`; `i18n:compile` and `i18n:catalog:check` read the central `locales/<locale>.po` and every fragment, merge them into the same sorted generated catalogue (byte-identical output for the same entries), and refuse a msgid declared twice across files, a fragment under a directory that is not a module, a file that is not `<supported-locale>.po`, and a header naming another language. Placeholder parity and the `id` untranslated ledger cover fragment entries. Nothing declared means nothing changes; existing entries stay central.

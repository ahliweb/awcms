---
"awcms": patch
---

fix(admin): 66 places on 24 admin screens where a word touched the link, code or text beside it have their space again (Issue #2245). "Categories and tags forblog posts" is "Categories and tags for blog posts", and in the media library the reason of a deletion no longer sticks to its date. Astro 7 drops white space that holds a line break next to an element or an expression, so the space has to be written as `{" "}`. `tests/astro-template-spacing.test.ts` reads every template with the parser that the build uses and fails on a new place.

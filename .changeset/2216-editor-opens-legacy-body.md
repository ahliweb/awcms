---
"awcms": patch
---

The post editor on `/admin/blog` now opens an article whose body has not been converted to Portable Text with its text in place. Before, it opened empty, and saving a new paragraph replaced the old body. If the stored body cannot be converted, the form shows a notice instead of the editor, and saving the other fields leaves the body as it is.

The editor and the preview overlay no longer store a non-breaking space as the literal text `&nbsp;`. Browsers insert that character for a double or trailing space, so ordinary typing was affected too. The search text gets a plain space in its place. (#2216)

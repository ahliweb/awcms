---
"awcms": patch
---

fix(blog-content): the Portable Text renderer now checks the link `href` scheme at render time (`isAllowedPortableTextHref`) and renders the text without an anchor when the scheme is not allowed, so the write-time and render-time layers described in the module are both real.

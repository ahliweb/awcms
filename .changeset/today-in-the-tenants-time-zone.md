---
"awcms": patch
---

fix(admin): "today" is the date in the tenant's time zone on two screens (#2290).

The document date of a new procurement document and the period of the tax report were filled in with the UTC date. Until 07:00 in Jakarta that is yesterday. Both now use the time zone of the tenant's settings.

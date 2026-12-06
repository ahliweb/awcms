---
"awcms": patch
---

fix(admin-ui): roles and permissions are chosen from a checkbox choice list instead of a `<select multiple>` (Issue #1724). `/admin/invitations` ("Roles on acceptance") and `/admin/machine-credentials` ("Permissions", grouped by module) now render a `<fieldset>` with a `<legend>` and one labelled checkbox per option, with a filter field and a "N of M shown" status once the list has more than 8 options. A multi-select needed Ctrl/Cmd-click, which most people do not know, and was hard on touch screens and with a screen reader. The request body is unchanged: still an array of ids (`roleIds`, `allowedPermissionKeys`), read with `FormData.getAll`, and a ticked row hidden by the filter is still sent. "At least one permission" is checked by the page before posting, with a translated message. New `src/components/CheckboxChoiceList.astro` and `src/lib/ui/checkbox-choice-list-client.ts`; three new catalogue strings (en + id).

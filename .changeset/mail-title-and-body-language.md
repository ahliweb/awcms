---
"awcms": patch
---

fix(email): the title and the body of one mail are in one language (#2315). The queue row stores the language (`awcms_email_messages.locale`, `sql/1055`) and the dispatcher renders the body in it. `POST /api/v1/email/announcements`, its preview and the newsletter confirmation use the requested `locale`, or the tenant's default language instead of English when there is none. A template that lacks the language in its subject or in one of its bodies now gives a mail that is wholly in English. `ID`, `id_ID` and `id-ID` are read as `id`. `POST /api/v1/email/templates/{id}/preview` shows and names the language that a mail would have. Mail already in the queue keeps the tenant's language. Run the migration before you start the new version.

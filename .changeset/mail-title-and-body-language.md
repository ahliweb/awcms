---
"awcms": patch
---

fix(email): the title and the body of one mail are in one language (#2315). The queue row stores the language (`awcms_email_messages.locale`, `sql/1055`) and the dispatcher renders the body in it. `POST /api/v1/email/announcements`, its preview and the newsletter confirmation use the requested `locale`, or the tenant's default language instead of English when there is none. Mail already in the queue keeps the tenant's language. Run the migration before you start the new version.

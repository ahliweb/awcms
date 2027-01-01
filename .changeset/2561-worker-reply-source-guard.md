---
"awcms": patch
---

The `awcms_worker` database role can append a reply event of a module's inbox source (`awcms.inbox_source.reply.recorded`) only when that source and module are registered in the new table `awcms_inbox_worker_reply_sources` (`sql/1520`), which only migrations write and which is empty. A source module whose worker job records replies must add its row in a migration; replies recorded on the request path are unchanged.

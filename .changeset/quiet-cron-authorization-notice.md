---
"awcms": patch
---

`deploy/cron/awcms.crontab` now schedules `channel-accounts:authorization-notice`, so an installation from that file sends the e-mail about a channel authorization that ended. The file still does not schedule every declared job; its header now says so, and `ops/awcms-jobs.crontab` is the complete list. If you installed the file by hand, copy the new line to your crontab.

---
"awcms": patch
---

fix(blog-content): articles are published and withdrawn on schedule again when the background jobs have their own database login (`WORKER_DATABASE_URL`) and managed media or the page cache is on (#2435). The job was missing two rights, so its transaction failed: with managed media nothing was published, and with the page cache on or auto nothing was published or withdrawn. Migrations `sql/1201` and `sql/1202` give the worker role read access to the media switch and the right to queue a purge.

Before the upgrade, look at the scheduled articles in `/admin/blog?status=scheduled`: everything that is overdue is published on the first run of the job. They get the time of that run as their publication date, and one tenant gets at most 200 per run. An article whose end time has passed too is published and withdrawn in the same run. An article that should have gone offline may still be public until that run.

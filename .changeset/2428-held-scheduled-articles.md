---
"awcms": minor
---

feat(blog-content): a scheduled article that cannot be published no longer stops the others (#2428). The job remembers why it held an article back, publishes the articles that can be published first and checks the held ones again in turn, each at most once in 15 minutes. The post list shows that an article is held, with the reasons, until it is corrected. The audit trail names each refusal once instead of on every run. Run migration `sql/1200` together with this version: until it has run, no article is published on schedule.

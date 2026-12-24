---
"awcms": patch
---

fix(api): a time on a day that does not exist is refused, not moved to the next month (#2293).

`2027-02-30T01:00:00Z` was read as 2 March 2027 in the times that the API accepts, among them the publication time of an article, the expiry of a machine credential and the end of a legal hold. Such a time is now refused with an error that names the field. So is a time in the year 0, which PostgreSQL cannot store.

---
"awcms": patch
---

The automatic erasure of accounts and profiles now waits while the processing of the person is restricted, or asked to be (#2463, first step; migration `sql/1250`). No notice is sent, no erasure proposal is opened, a waiting proposal cannot be approved (`409 SUBJECT_NOT_DUE`), and a deleted profile without an account and its identifiers are not overwritten. They go on with the first run after the request is refused, closed or lifted. Other scheduled deletions still do not wait.

**Operators:** run the migration. Do not reject a waiting proposal of a restricted person. Say in the privacy notice that the account and the profile of a restricted person are kept longer.

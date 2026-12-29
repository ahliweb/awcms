---
"awcms": minor
---

Screen for restrictions of processing (#2403, slice 3, ADR-0203). `/admin/subject-requests` shows the requests with their 72-hour limit, records, decides and lifts them, and lists what stops by itself and what has to be stopped by hand. The user list and the workforce list mark a restricted person with "Processing restricted". Reading the requests, on the screen or through `GET /api/v1/data-lifecycle/processing-restrictions`, is now recorded as a sensitive read (`sensitive_read.processing_restriction`), because the note and the reasons are free text.

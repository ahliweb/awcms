---
"awcms": patch
---

test(e2e): seed real rows for the dynamic admin-route sweep (Issue #1166). `tests/e2e/auth.setup.ts` now creates, through the real API as the owner, a CRM pipeline, lead and follow-up rule, plus (direct fixture rows, as the restricted-user helper does) one follow-up task, inbox conversation and website-engagement submission; CI e2e-smoke turns on `CRM_LEADS_ENABLED`, `CRM_FOLLOW_UP_ENABLED` and `OMNICHANNEL_INBOX_ENABLED`. Also fixes `.data-table-scroll` lacking `position: relative`, which let an absolutely-positioned `.visually-hidden` header label widen `/admin/omnichannel-inbox/settings` past the viewport at 768px and 1024px.

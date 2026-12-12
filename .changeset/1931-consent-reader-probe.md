---
"awcms": patch
---

test(crm_follow_up/telegram): the `security:readiness` probe of the consent-state reader now proves the body's own session-tenant guard (Issue #1931 LOW-1): it seeds a second tenant that really holds an opted-out contact and asks for it under the first tenant's session, once with RLS on and once with RLS disabled inside the rolled-back probe transaction, so deleting the guard turns the pin red (RLS no longer masks it); a mutation case was added to the pin test. The consent sweep gains a test that a foreign-producer event and an event naming another channel account beside a genuine opt-out are left untouched (LOW-2). The README of `crm_follow_up` (en/id) records that a future purge of the consent ledger must preserve the latest opt-out state while a link is active.

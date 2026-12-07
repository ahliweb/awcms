---
"awcms": patch
---

security(channel-accounts): the audit rows of the social token role are bound to the TRANSITION, not only to the state (Issue #1839 item 2, `sql/900`). The five actions that move a state (`exchange_completed`, `exchange_failed`, `unclaimed_revoked`, `refresh_failed`, `reauthorisation_required`) now require `updated_at = now()` on the connection they name, so the role can no longer write `exchange_failed` for a hand-off that failed last week or `unclaimed_revoked` for a connection a person revoked by hand. `unclaimed_revoke_failed` (the state did not move) is the named exception and stays bound by state. The role gains `SELECT (updated_at)` on the connections, which the policy needs. `security:readiness` pins the new policy and the grant exactly and probes it behaviourally; the existing integration suites follow the latest policy text. Items 1 (audit per swap, owner decision) and 3 (lease margin, waits for the first connector) are not part of this change.

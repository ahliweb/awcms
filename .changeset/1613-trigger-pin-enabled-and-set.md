---
"awcms": patch
---

security(readiness): trigger pins now require `tgenabled = 'O'` and the trigger set of each guarded table is pinned exactly (#1613).

- `pinTriggerFunction` and the inline trigger pins (identity principal link, email sender guard and policy no-delete, channel-account risk acknowledgement) accepted any `tgenabled <> 'D'`, so a trigger switched with `ENABLE REPLICA TRIGGER` (which does not fire under the default `session_replication_role = origin`) or `ENABLE ALWAYS` stayed green. They now require `'O'`.
- New `pinTriggerSet` and `GUARDED_TABLE_TRIGGER_SETS`: the non-internal triggers of the twelve guarded tables (including `awcms_abac_policies`) must equal the reviewed list, so a later-ordered extra trigger (which could rewrite `NEW` after a guard passed) is a finding. A migration that adds a trigger to one of these tables must add it to the list in the same PR.
- Rebase 8 Dec: the two pins that lived in `scripts/lib/` and accepted `'O'` or `'A'` (`channel-accounts-access-guards`, `abac-policy-version-readiness`) now require `'O'` as well; no migration declares `ENABLE ALWAYS` for those triggers, so `'A'` had no written reason. The set list also gained the triggers added on main since (`awcms_email_messages_wake_*`, `awcms_channel_accounts_email_senders_verify_guard`, `awcms_channel_accounts_publish_authorization_guard`).

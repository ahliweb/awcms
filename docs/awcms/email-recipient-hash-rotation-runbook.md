🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](email-recipient-hash-rotation-runbook.id.md)

# Email recipient hash ring: rotation runbook

> **Status (Issue #1829, follow-up of #1828, ADR-0179 slice 2b):** the operator procedure for rotating `EMAIL_RECIPIENT_HASH_KEYS` (and for the one-off deploy that introduces the ring) on a deployment that rolls processes one by one. It describes behaviour that is in the code; it adds no setting.

## 1. Why order matters

`awcms_email_messages.to_address_hash`, `awcms_email_suppression_list.recipient_hash` and `awcms_email_provider_events.recipient_hash` hold `keyId:hex` under the ring. The dispatcher (`email:dispatch`) holds **no** ring and decides "may this queued message go out" by **equality** between the hash the message carries and the hash a suppression carries. Equality proves "same address" only while an address has one form. Two things keep that true during a rotation:

- every process that **writes** (the web app and the seven jobs that enqueue mail: `crm-follow-up:dispatch`, `omnichannel-inbox:sla`, `channel-accounts:authorization-notice`, `domain-events:dispatch-email`, `data-lifecycle:erasure-notices:queue`, `data-lifecycle:account-erasure-notices:queue`, `data-lifecycle:retained-profile-anonymization:run`) must **read** every key of the ring, so its lookups, its cancel-on-suppress guard and its enqueue checks see every form;
- a process must never be the **only** one holding a key that others write under.

A key that some process does not yet hold makes that process blind to rows written under it. The cancel guard of the process that adds a suppression then misses queued mail under the unknown form, and the dispatcher's equality would send it.

Not part of the ring, and unaffected: `email:dispatch` (never given it), `domain-events:dispatch` (the dispatcher for every consumer that does not enqueue mail; since Issue #1869 the consumers that do run in `domain-events:dispatch-email`, which is the only dispatcher holding the ring), the `idempotency` request hash (an HMAC under `IDEMPOTENCY_HMAC_SECRET`).

## 2. Rotating to a new key (`k1` active, add `k2`)

Run the steps in order. Each phase is **complete** (every process, web and jobs, on the new value) before the next starts.

1. **Preflight.** `bun run config:validate` on the new value (32 random bytes, canonical base64, no key shared with another secret; `openssl rand -base64 32`). `bun run security:readiness` shows "Email recipient hashes are all under a key id in the ring" as PASS. Back the new key up with the other rings.
2. **Empty the queue.** Pause what enqueues (announcements, the three jobs above), run `email:dispatch` until the pending depth for `email` is `0` (`queue_pending_count{queue="email"}`, or `email:dispatch` printing `pending=0`), including `retry_wait` and any `sending` rows past their lease. This removes the one window the code cannot close: queued mail under an old form that a new process cannot see.
3. **Phase A: `k1` active, `k2` read.** Set `EMAIL_RECIPIENT_HASH_KEYS=k1:<K1>,k2:<K2>` in **every** environment that carries the ring: the web environment and `ops/awcms-jobs.env-global` / `ops/awcms-jobs.env-scoped` for the three enqueuing jobs. Restart or roll the web replicas and let every job pick the file up (a job run starts its own process, so the next run is enough). Verify no process still runs the old value (replica list, job run logs). Nothing is written under `k2` yet; this phase only teaches every process to read it.
4. **Phase B: flip.** Set `EMAIL_RECIPIENT_HASH_KEYS=k2:<K2>,k1:<K1>` everywhere, the same way. New rows use `k2`; every lookup still matches `k1`. A mixed fleet during this roll is safe because every process already reads both.
5. **Resume** the paused enqueuers.
6. **Retire `k1`** only when `security:readiness` shows **no row on `k1`** in the database or in any retained backup (ADR-0137 section 2). A suppression has no raw value to re-key: it moves to `k2` only when an operator re-adds the address or a provider event for it is confirmed (upgrade on touch), so `k1` may have to stay for as long as the suppression list has rows on it. The same holds for a suppressed newsletter address that was removed (`awcms_newsletter_subscribers.email_hash`, Issue #2449): nobody can re-key it. Dropping a key a row still uses makes that suppression stop suppressing; the readiness check FAILS in that case.

**Roll back** at any phase by restoring the previous value in the same order (everywhere, web and jobs). A row written under `k2` needs `k2` to stay in the ring until it is gone; remove it only after the same readiness check says no row is on it.

## 3. The deploy that introduces the keyed hash (once)

A release **before** ADR-0179 slice 2b writes suppressions with the unkeyed `sha256` form. A new process reads it (dual-read) but the new dispatcher's equality does not see an old-form suppression against a new-form message. During a rolling deploy:

1. Drain the queue exactly as in step 2 above.
2. Deploy the release **and** the ring in one step, or roll the old release off completely before enqueuing resumes. Do not leave old and new web processes accepting writes together.

`config:validate` fails in production when `EMAIL_ENABLED=true` and the ring is missing; the three enqueuing jobs exit non-zero before processing anything when the ring is unusable.

## 4. What the code still guards for you, and its limit

- **Cancel-on-suppress** marks queued mail of the address `suppressed` under every form the writing process knows. Confirming a provider event whose message is already purged derives the forms from the event's hash only when it is keyed under the **active** key; since #1829 it also scans the tenant's queued mail (at most 5000 rows) and adds every older form that a queued address carries. A queue longer than that is refused as `409 ADDRESS_UNAVAILABLE` (the operator adds the address by hand, `POST /email/suppressions`, which sees every form).
- **Provider event dedupe.** A click or unsubscribe reported twice in one UTC day across a rotation is one row: the intake checks every form of the recipient hash before inserting.
- **Test-recipient allow-list** rows are rewritten under the active key when a non-active form is touched; the table is small and a row is added or removed by an administrator.

## 5. Accepted residual

The idempotency request hash of `POST /email/test-recipients` and the test send carries the **normalised address** inside an HMAC under `IDEMPOTENCY_HMAC_SECRET`. That secret is held by every job (`ops/awcms-jobs.env-global`), so whoever holds a database copy **and** the job environment can test an address dictionary against `request_hash` for the retention of the idempotency row (binary membership only, no recovery without a candidate). The alternative, binding the request to a ring-derived hash, changes with every rotation and turns a replay of an old key into a 409 (audit F-4 of #1775). **Accepted by the owner on 2026-12-09 (Issue #1829)** as a recorded risk: the exposure is binary membership only, and only while the idempotency row is retained; there is no code change. The test-recipient allow-list itself leaves after 180 days (`sql/735`), so its rows do not outlive that window either.

## 6. The deploy that splits the domain-event dispatcher (once, Issue #1869)

`domain-events:dispatch` no longer holds the ring; the consumers that enqueue mail (today `hr_workforce.attendance_correction_settler`) run in `domain-events:dispatch-email`. Deploy it in this order and do not skip the checks, because a job that is never scheduled gives no error of its own:

1. Deploy the release.
2. Schedule `domain-events:dispatch-email` at the same cadence as `domain-events:dispatch` (`ops/awcms-jobs.crontab`, or `deploy/cron/awcms.crontab` with `AWCMS_RUN_EMAIL_RING` and `/etc/awcms/email-ring.env`). Replace the host copies of `ops/awcms-jobs.env-scoped` and `ops/run-job.sh` (the image-drift check compares them).
3. Take the ring out of the environment of `domain-events:dispatch` (a shared `worker.env` is the usual place). If it is left there the job still runs and logs `domain_events.dispatch.ring_in_environment` once per run, never the value; the job cannot use it either way (it installs a source that throws).
4. **Verify** all of these, not just the first:
   - `domain-events:dispatch --dry-run` and `domain-events:dispatch-email --dry-run` both exit 0;
   - the new job appears in the scheduler's log with a recent `domain-events:dispatch-email complete` line (a missing line is the failure: nothing else reports it);
   - the gauge `domain_event_delivery_oldest_pending_seconds{consumerName="hr_workforce.attendance_correction_settler"}` is published and falls to `0` after a run; it is published by `domain-events:dispatch` as well, so a stuck value means the e-mail job is not running, not that the gauge is missing;
   - no `domain_events.dispatch.ring_in_environment` line in the log of `domain-events:dispatch`.
5. Until step 2 is done the marked consumer's deliveries stay pending (attendance-correction settlement waits); none is lost. A consumer that reaches the ring without being declared `requiresEmailRing` fails with `RingForbiddenInRingFreeJob`, is retried and ends in `dead_letter` where the console shows it: fix the descriptor, then replay.

/**
 * domain-events-dispatch-email.ts — `bun run domain-events:dispatch-email`.
 *
 * The dispatcher for the domain-event consumers that ENQUEUE E-MAIL (Issue
 * #1869, ADR-0179 section 2 as amended 2026-12-09). It is the only dispatcher
 * whose environment holds `EMAIL_RECIPIENT_HASH_KEYS`: a consumer whose
 * descriptor says `requiresEmailRing: true` (today `hr_workforce`'s
 * attendance-correction settler, which mails the requester the outcome) hashes
 * the recipient under the keyed ring, and a process that holds the ring can test
 * an address against a database copy. Every OTHER consumer runs in
 * `domain-events:dispatch`, which therefore holds no ring.
 *
 * The run logic is shared (`scripts/domain-events-dispatch.ts`,
 * `runDomainEventsDispatchJob`): same lease, ordering, retry and dead-letter
 * behaviour per (tenant, consumer), over the disjoint set of consumers marked
 * for the ring. `tests/domain-event-dispatch-job-split.test.ts` holds the two
 * jobs to that, and `domain-events:consumers:check` holds the marker to the code.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import {
  emailRecipientRingPreflightRefusal,
  installEmailRecipientRingFromEnv
} from "../src/modules/email/domain/email-recipient-ring-env";
import { runDomainEventsDispatchJob } from "./domain-events-dispatch";

// Composition root (ADR-0179 section 2): the consumers this job runs enqueue
// e-mail, which hashes the recipient under EMAIL_RECIPIENT_HASH_KEYS, so this
// process installs the ring source itself.
installEmailRecipientRingFromEnv();

export const DOMAIN_EVENTS_DISPATCH_EMAIL_JOB = "domain-events:dispatch-email";

async function main() {
  // Preflight (audit M-2 of #1828): with email on and no usable ring the enqueue
  // answers "queued: 0", which a consumer reads as "handled" and consumes its
  // pending work. Refuse BEFORE any statement; the work stays pending.
  const refusal = emailRecipientRingPreflightRefusal(
    DOMAIN_EVENTS_DISPATCH_EMAIL_JOB
  );

  if (refusal !== null) {
    console.error(refusal);
    process.exitCode = 1;

    return;
  }

  const sql = getWorkerDatabaseClient();

  try {
    await runDomainEventsDispatchJob(sql, {
      jobName: DOMAIN_EVENTS_DISPATCH_EMAIL_JOB,
      description:
        "Claims/executes/finalizes due awcms_domain_event_deliveries rows for every active tenant and every registered consumer that enqueues e-mail (requiresEmailRing), the only dispatcher that holds the recipient-hash ring.",
      partition: "email_ring"
    });
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}

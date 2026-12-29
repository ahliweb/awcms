/**
 * The injection seam of the recipient-hash ring (Issue #1663, ADR-0179 section 2
 * as amended by slice 2b; the same shape as `extension-point-source.ts`,
 * ADR-0164).
 *
 * The code that hashes a recipient (the outbox enqueue, the suppression list,
 * the provider-event intake) does NOT read `EMAIL_RECIPIENT_HASH_KEYS` itself. A
 * file that names that variable is, to `jobs:env-allowlist`, a reader: every
 * cron job whose static import closure reaches it must be handed the ring. The
 * enqueue code is reached, through `hr_workforce`'s lazy import of the workflow
 * adapter, by EVERY script that imports the module registry (seventy-odd of
 * them), and handing a ring to all of them would be a regression in exactly the
 * property the ring exists for.
 *
 * So the variable is read in ONE file, `email-recipient-ring-env.ts`, that only a
 * COMPOSITION ROOT imports: the web entry (`src/middleware.ts`) and the jobs
 * that enqueue mail (`crm-follow-up:dispatch`, `omnichannel-inbox:sla`,
 * `channel-accounts:authorization-notice`,
 * `domain-events:dispatch-email`, Issue #1869), which install a source here once. `email:dispatch`
 * (the job that sends) installs none and so stays key-free (ADR-0179 section
 * 4.4), and a job that enqueues without installing one fails CLOSED with a
 * clear error and a log line, never with an unkeyed hash.
 * `tests/email-recipient-ring-source.test.ts` holds both directions to the code.
 */
import type { KeyRingResult } from "../../../lib/security/field-encryption";

export type EmailRecipientRingSource = () => KeyRingResult;

let source: EmailRecipientRingSource | null = null;

export function installEmailRecipientRingSource(
  next: EmailRecipientRingSource
): void {
  source = next;
}

export function isEmailRecipientRingSourceInstalled(): boolean {
  return source !== null;
}

/**
 * The installed ring, or `{ ok: false }` when none is configured OR when this
 * process installed no source (a process that is not a composition root of the
 * recipient hash). The two are one answer to the caller (fail closed); the
 * reason tells an operator which it was.
 */
export function resolveInstalledEmailRecipientRing(): KeyRingResult {
  if (source === null) {
    return {
      ok: false,
      reason:
        "This process installed no recipient-hash ring source (installEmailRecipientRingFromEnv from its composition root: src/middleware.ts or the enqueuing job script)."
    };
  }

  return source();
}

/** Test seam only. */
export function uninstallEmailRecipientRingSourceForTests(): void {
  source = null;
}

/**
 * Thrown by the source a RING-FREE job installs (Issue #1869, audit M-2). The
 * enqueue paths read "no ring" as "queue nothing" and their callers read that as
 * "handled", so a consumer that enqueues mail but was never marked
 * `requiresEmailRing` would, in `domain-events:dispatch`, consume its pending
 * work silently. With this installed it throws instead, the delivery fails, is
 * retried and finally dead-lettered, where an operator sees it.
 */
export class RingForbiddenInRingFreeJob extends Error {
  readonly code = "RING_FORBIDDEN_IN_RING_FREE_JOB";

  constructor(jobName: string) {
    super(
      `The recipient-hash ring is not available in ${jobName}: a consumer that reaches it must be declared requiresEmailRing and runs in domain-events:dispatch-email (ADR-0179 section 2, Issue #1869).`
    );
    this.name = "RingForbiddenInRingFreeJob";
  }
}

/** A source that reads no environment and always throws `RingForbiddenInRingFreeJob`. */
export function forbiddenEmailRecipientRingSource(
  jobName: string
): EmailRecipientRingSource {
  return () => {
    throw new RingForbiddenInRingFreeJob(jobName);
  };
}

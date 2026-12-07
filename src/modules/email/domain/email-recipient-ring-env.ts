/**
 * The ONE file that reads `EMAIL_RECIPIENT_HASH_KEYS` (Issue #1663, ADR-0179).
 *
 * Imported by composition roots only (see `email-recipient-ring-source.ts` for
 * why): `src/middleware.ts`, the enqueuing job scripts, `config:validate`,
 * `security:readiness` and tests. The literal read stays here, spelled as the
 * env-coverage scanner finds variables, so the job env allow-list can tell
 * exactly which jobs reach the ring.
 */
import {
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRingResult
} from "../../../lib/security/field-encryption";
import { installEmailRecipientRingSource } from "./email-recipient-ring-source";

/** The ring as the environment spells it. */
export function resolveEmailRecipientRing(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "EMAIL_RECIPIENT_HASH_KEYS",
    { EMAIL_RECIPIENT_HASH_KEYS: env.EMAIL_RECIPIENT_HASH_KEYS },
    STRICT_KEY_RING_OPTIONS
  );
}

/**
 * Called once by a composition root. The source resolves from `env` at each use
 * (the same moment the old per-call read did), so a ring that is added or
 * rotated in the environment is seen without a second install.
 */
export function installEmailRecipientRingFromEnv(
  env: NodeJS.ProcessEnv = process.env
): void {
  installEmailRecipientRingSource(() => resolveEmailRecipientRing(env));
}

/** The log line a refused preflight prints; a test and an operator's grep read it. */
export const EMAIL_RECIPIENT_RING_PREFLIGHT_MARKER =
  "email.recipient_ring.preflight_failed";

/**
 * The answer an ENQUEUING job asks for before it touches anything (audit M-2 of
 * #1828). With `EMAIL_ENABLED=true` and no usable ring, the enqueue paths of the
 * workflow port queue nothing, and the job's callers (the follow-up dispatcher,
 * the SLA summary, the domain-event consumers) read "queued: 0" as "handled" and
 * CONSUME their pending work: a notice that was due is gone for good. A job that
 * cannot enqueue must not run, so it exits non-zero here, before any statement,
 * and the work stays pending until the ring is configured.
 *
 * Returns `null` when the job may run (email off, or a usable ring), otherwise
 * ONE line without any secret (the ring's own reason names the variable, never a
 * value). With `EMAIL_ENABLED` not `"true"` the enqueue paths are inert and the
 * ring is not needed, exactly as `config:validate` treats it.
 */
export function emailRecipientRingPreflightRefusal(
  jobName: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (env.EMAIL_ENABLED?.trim() !== "true") return null;

  const ring = resolveEmailRecipientRing(env);

  if (ring.ok) return null;

  return `${EMAIL_RECIPIENT_RING_PREFLIGHT_MARKER} job=${jobName} EMAIL_ENABLED=true but the recipient-hash ring is not usable (${ring.reason}); refusing to run so no pending work is consumed (ADR-0179).`;
}

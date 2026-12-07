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

/**
 * Start-up warm-up of the passkey (WebAuthn) verifier (ADR-0168 S3
 * prerequisite, Issue #1608).
 *
 * `supportedCoseAlgorithms()` finds out which signature algorithms this
 * runtime can really verify by a sign/verify round trip per algorithm, and the
 * first call generates three key pairs synchronously (about 40-70 ms measured,
 * RSA-2048 key generation dominates). That blocks the event loop, so it must
 * never happen inside a ceremony request: it is paid once, here, before any
 * route handler runs.
 *
 * Called from the web composition root (`src/middleware.ts`), the module that
 * already installs the process-wide start-up state. Astro loads that module
 * once per process, before it runs the first request's middleware and
 * therefore before any passkey endpoint can run. It is a no-op unless
 * `AUTH_PASSKEY_ENABLED=true` (the whole feature ships off, ADR-0168), so a
 * deployment that does not use passkeys pays nothing.
 */
import {
  supportedCoseAlgorithms,
  type CoseAlgorithm
} from "../domain/webauthn-cose";

/** Returns the algorithms probed, or `null` when passkeys are not enabled. */
export function warmPasskeyCapabilities(
  env: NodeJS.ProcessEnv = process.env
): readonly CoseAlgorithm[] | null {
  if (env.AUTH_PASSKEY_ENABLED !== "true") return null;
  return supportedCoseAlgorithms();
}

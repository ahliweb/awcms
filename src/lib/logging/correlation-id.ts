/**
 * Validation of a client-supplied `X-Correlation-ID` (Issue #1959).
 *
 * The header is echoed on the response and persisted in logs and the audit
 * trail, so an unvalidated value is a reflection and log-injection channel
 * (CR/LF, control characters, megabyte-sized values). Only a value of a sane
 * shape is accepted; anything else is replaced by a fresh UUID and is never
 * reflected. A UUID matches the accepted shape.
 */

/** Upper bound shared by the request gate and the audit writer. */
export const CORRELATION_ID_MAX_LENGTH = 64;

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;

/**
 * Returns the incoming value unchanged when it is acceptable (no trimming, no
 * case folding), otherwise a freshly generated UUID.
 */
export function resolveCorrelationIdValue(incoming: string | null): string {
  return incoming !== null && CORRELATION_ID_PATTERN.test(incoming)
    ? incoming
    : crypto.randomUUID();
}

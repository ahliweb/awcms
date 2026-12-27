/**
 * Whether location evidence may run at all (Issue #2401).
 *
 * ADR-0138: enabling it in any tenant is blocked until a granted erasure request
 * reaches `awcms_hr_erase_location_evidence` (Issue #2402). The flag is code on
 * purpose: no environment variable and no tenant setting can open it, only a
 * reviewed change. #2402 sets it to `true`.
 *
 * A switch that a tenant already turned on stays stored, so that it can be read
 * and turned off, but it has no effect while the flag is `false`.
 */
let erasureLinked = false;

export function isGeolocationErasureLinked(): boolean {
  return erasureLinked;
}

/**
 * For tests of either state. Returns the function that puts the value back. A
 * test refuses any caller under `src/` or `scripts/`.
 */
export function setGeolocationErasureLinkedForTesting(
  linked: boolean
): () => void {
  const previous = erasureLinked;
  erasureLinked = linked;

  return () => {
    erasureLinked = previous;
  };
}

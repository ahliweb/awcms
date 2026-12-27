/**
 * Whether location evidence may run at all (Issue #2401).
 *
 * ADR-0138: no tenant may record a verdict unless a granted erasure request
 * deletes it. Issue #2402 linked that (the eraser of
 * `hr_workforce.attendance_location_evidence`), so the flag is `true`. It is code
 * on purpose: no environment variable and no tenant setting can change it, only a
 * reviewed change. To block the feature again, set it to `false`.
 *
 * While it is `false`, a switch that a tenant already turned on stays stored, so
 * that it can be read and turned off, but it has no effect.
 */
let erasureLinked = true;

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

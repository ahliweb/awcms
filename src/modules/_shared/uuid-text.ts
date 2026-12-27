/**
 * Comparing ids as text.
 *
 * A uuid column accepts several spellings of one value (upper case, without
 * hyphens, in braces) and always prints the same one. An id from a request must
 * therefore be compared in that normalized form, never as it was sent.
 */
const UUID_SPELLING = /^(?:[0-9a-f]{4}-?){7}[0-9a-f]{4}$/i;

/** The form a uuid column prints, or `value` unchanged when it is not a uuid. */
export function normalizeUuidText(value: string): string {
  const inner =
    value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value;

  if (!UUID_SPELLING.test(inner)) return value;

  return inner
    .replaceAll("-", "")
    .toLowerCase()
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Whether two ids are the same uuid. Text that is not a uuid equals only itself. */
export function sameUuid(a: string, b: string): boolean {
  return normalizeUuidText(a) === normalizeUuidText(b);
}

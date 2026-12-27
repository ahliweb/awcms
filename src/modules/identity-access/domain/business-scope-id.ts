/**
 * The ids the business-scope routes accept are all `uuid` columns (`sql/027`,
 * `sql/029`). A value of another shape is refused with a validation error before
 * it reaches a query (Issue #2395). Every spelling a uuid column accepts passes. An absent value (`undefined` or `null`) is
 * left to the caller's own "is required" rules; an empty string is a value.
 */
import { isKeysetCursorId as isUuid } from "../../_shared/keyset-pagination";
import { normalizeUuidText } from "../../_shared/uuid-text";

export function malformedIdProblem(
  ids: Readonly<Record<string, string | null | undefined>>
): string | null {
  for (const [field, value] of Object.entries(ids)) {
    if (
      value !== undefined &&
      value !== null &&
      !isUuid(normalizeUuidText(value))
    ) {
      return `${field} must be a UUID.`;
    }
  }

  return null;
}

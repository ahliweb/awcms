/**
 * The ids the business-scope routes accept are all `uuid` columns (`sql/027`,
 * `sql/029`). A value of another shape is refused with a validation error before
 * it reaches a query (Issue #2395). An absent value is left to the caller's own
 * "is required" rules.
 */
import { isKeysetCursorId as isUuid } from "../../_shared/keyset-pagination";

export function malformedIdProblem(
  ids: Readonly<Record<string, string | null | undefined>>
): string | null {
  for (const [field, value] of Object.entries(ids)) {
    if (value && !isUuid(value)) {
      return `${field} must be a UUID.`;
    }
  }

  return null;
}

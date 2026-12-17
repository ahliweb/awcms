/**
 * ADR-0193 amendment (owner decision 2026-12-17): the fence on
 * `ROUTE_RATE_LIMIT_MODE=enforce`.
 *
 * The number of operations whose handler is limited ONLY by the route factories
 * and whose OpenAPI response set does not declare `429`. While it is above zero
 * the public contract does not describe a refusal the factory would send, so
 * `config:validate` refuses `enforce` and `security:readiness` reports it as
 * critical. Migration plan step 3 adds the `429` declarations and takes this to
 * zero, which lifts the fence.
 *
 * ## Why a committed constant
 *
 * The runtime and the validator must read the count cheaply, without parsing a
 * 790-operation bundle or walking route files. A committed number is read for
 * free, and it cannot go stale silently: `tests/route-rate-limit-factory-wiring.test.ts`
 * recomputes the count from the real bundle and route files and FAILS when it
 * differs from this value in either direction (a lower real count must lower
 * this number; a higher one is a regression). So the number is always the truth
 * at merge time, and it can only be lowered by actually declaring `429`.
 */
export const FACTORY_LIMITED_OPERATIONS_WITHOUT_429 = 249;

/** The refusal text shared by `config:validate` and `security:readiness`. */
export function enforceFenceProblem(
  gap: number = FACTORY_LIMITED_OPERATIONS_WITHOUT_429
): string | null {
  return gap > 0
    ? `ROUTE_RATE_LIMIT_MODE=enforce is refused while ${gap} factory-limited operation(s) do not declare 429 in the OpenAPI contract (ADR-0193 migration plan step 3 declares them and lowers FACTORY_LIMITED_OPERATIONS_WITHOUT_429 to zero).`
    : null;
}

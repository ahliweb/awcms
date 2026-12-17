/**
 * ADR-0193 amendment (owner decision 2026-12-17): the fence on
 * `ROUTE_RATE_LIMIT_MODE=enforce`.
 *
 * The number of operations a limiter (a helper or a route factory) can refuse
 * whose OpenAPI response set does not declare `429`. While it is above zero
 * the public contract does not describe a refusal the factory would send, so
 * `config:validate` refuses `enforce` and `security:readiness` reports it as
 * critical. Migration plan step 3 added the `429` declarations (the shared
 * `RateLimited` response, with `Retry-After`) and took this to zero, which lifts
 * the fence. The two gates that keep it at zero are the whole-bundle sweep
 * (`tests/openapi-rate-limit-and-idempotency-declared.test.ts`) and the
 * recomputation below; a NEW factory route without `429` fails both.
 *
 * ## Why a committed constant
 *
 * The runtime and the validator must read the count cheaply, without parsing a
 * 790-operation bundle or walking route files. A committed number is read for
 * free, and it cannot go stale silently: `tests/route-rate-limit-factory-wiring.test.ts`
 * recomputes the count from the real bundle and route files and FAILS when it
 * differs from this value in either direction (a lower real count must lower
 * this number; a higher one is a regression), and lists the offenders. So the
 * number is always the truth at merge time and cannot be raised to pass.
 */
export const FACTORY_LIMITED_OPERATIONS_WITHOUT_429 = 0;

let gapOverrideForTests: number | null = null;

/**
 * Test-only: the gap `enforceFenceProblem()` sees when called without an
 * argument (`null` restores the committed constant). Cannot be set from the
 * environment; it lets the fence logic stay tested now that the real gap is 0.
 */
export function setEnforceFenceGapForTests(gap: number | null): void {
  gapOverrideForTests = gap;
}

/** The refusal text shared by `config:validate` and `security:readiness`. */
export function enforceFenceProblem(
  gap: number = gapOverrideForTests ?? FACTORY_LIMITED_OPERATIONS_WITHOUT_429
): string | null {
  return gap > 0
    ? `ROUTE_RATE_LIMIT_MODE=enforce is refused while ${gap} factory-limited operation(s) do not declare 429 in the OpenAPI contract (ADR-0193 migration plan step 3 declares them and lowers FACTORY_LIMITED_OPERATIONS_WITHOUT_429 to zero).`
    : null;
}

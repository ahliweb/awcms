/**
 * Holds back what must not happen unless the transaction committed. A cookie set
 * inside `withTenant` leaves with the answer even when the COMMIT fails and the
 * answer is a `503`, so a route that starts or ends a session queues the write
 * and applies it here, to the answer the transaction returned.
 */
export function applyAfterCommit(
  response: Response,
  afterCommit: ReadonlyArray<() => void>
): Response {
  if (response.ok) {
    for (const write of afterCommit) write();
  }

  return response;
}

/**
 * Answers a public request at a fixed pace, so the time it took says nothing
 * about what was found.
 *
 * The answer leaves at the next multiple of `stepMs` after the work began. One
 * step has to be well above the slowest ordinary run; rounding UP to the next
 * step, instead of waiting for a minimum only, keeps an unusually slow run from
 * showing its exact duration.
 *
 * Call it OUTSIDE the transaction: `work` opens and closes its own, so the wait
 * holds no connection and no work-class slot. What it costs is one open request
 * for at most one step, which the caller's rate limit bounds.
 */
export async function pacedResponse<T>(
  stepMs: number,
  work: () => Promise<T>,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> } = {
    now: () => performance.now(),
    sleep: Bun.sleep
  }
): Promise<T> {
  const startedAt = clock.now();

  try {
    return await work();
  } finally {
    const elapsed = clock.now() - startedAt;
    const steps = Math.max(1, Math.ceil(elapsed / stepMs));

    await clock.sleep(steps * stepMs - elapsed);
  }
}

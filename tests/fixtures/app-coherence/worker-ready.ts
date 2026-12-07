/**
 * Readiness wait for a fixture worker process, shared by the two-process
 * coherence suites. A worker that never answers `/who` used to surface only as
 * "worker N not up", with its output discarded. This helper keeps the worker's
 * stderr (a bounded tail) and fails fast when the process has already exited,
 * so the error says why the worker did not come up.
 */

/** Shared deadline for both workers; the CI test timeout is sized above it. */
export const WORKER_READY_DEADLINE_MS = 60_000;

const TAIL_LINES = 40;
const TAIL_CHARS = 32_000;

export type StderrCapture = { text(): string; drained: Promise<void> };

/** Drains the worker's stderr continuously, keeping only a bounded tail. */
export function captureStderr(
  stream: ReadableStream<Uint8Array>
): StderrCapture {
  let text = "";
  const decoder = new TextDecoder();
  const drained = (async () => {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text = (text + decoder.decode(value, { stream: true })).slice(
        -TAIL_CHARS
      );
    }
  })().catch(() => {});

  return { text: () => text, drained };
}

function workerError(
  worker: number,
  reason: string,
  stderr: StderrCapture
): Error {
  const tail = stderr
    .text()
    .split("\n")
    .slice(-TAIL_LINES)
    .join("\n")
    .trimEnd();

  return new Error(
    `worker ${worker} not up: ${reason}\n` +
      `--- worker stderr (last ${TAIL_LINES} lines, truncated) ---\n` +
      (tail || "(empty)")
  );
}

/**
 * Polls `probe` until it succeeds. Throws early, with the exit code and the
 * stderr tail, when the worker process exits before becoming ready.
 */
export async function awaitWorkerUp(args: {
  worker: number;
  proc: { exitCode: number | null };
  stderr: StderrCapture;
  probe: () => Promise<unknown>;
  deadline: number;
}): Promise<void> {
  const { worker, proc, stderr, probe, deadline } = args;

  for (;;) {
    if (proc.exitCode !== null) {
      await Promise.race([stderr.drained, Bun.sleep(1000)]);
      throw workerError(
        worker,
        `process exited with code ${proc.exitCode} before it was ready`,
        stderr
      );
    }

    try {
      await probe();

      return;
    } catch {
      if (Date.now() > deadline) {
        throw workerError(
          worker,
          "still not answering at the deadline",
          stderr
        );
      }

      await Bun.sleep(100);
    }
  }
}

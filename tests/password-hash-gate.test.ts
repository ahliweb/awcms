/**
 * The `auth_hash` gate (Issue #1962): bounded concurrency, a bounded FIFO
 * queue, a fast `503 AUTH_BUSY` + `Retry-After` when it is full, cancellation
 * of a queued caller, and — the property the login path depends on — that a
 * known and an unknown identifier pass through the SAME gate.
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";

import {
  generateUnusablePasswordHash,
  hashPassword,
  verifyPassword
} from "../src/lib/auth/password";
import {
  acquirePasswordHashSlot,
  answerPasswordHashBusy,
  getPasswordHashGateSaturation,
  PASSWORD_HASH_BUSY_RETRY_AFTER_SECONDS,
  PASSWORD_HASH_QUEUE_DEPTH_MULTIPLIER,
  PASSWORD_HASH_QUEUE_TIMEOUT_MS,
  PasswordHashBusyError,
  resetPasswordHashGateForTests,
  resolvePasswordHashLimits,
  withPasswordHashSlot
} from "../src/lib/auth/password-hash-gate";
import { verifyPasswordOrDummy } from "../src/modules/identity-access/application/login-policy";

afterEach(() => {
  resetPasswordHashGateForTests();
});

// Built at runtime: GitGuardian scans every committed literal.
const RUN_SECRET = randomBytes(12).toString("hex");
const CORRECT_PASSWORD = `${RUN_SECRET}-Cor1!`;
const SOME_PASSWORD = `${RUN_SECRET}-Som2!`;
const GUESS = `${RUN_SECRET}-Gue3!`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

async function busyReason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PasswordHashBusyError) return error.reason;
    throw error;
  }

  throw new Error("expected PasswordHashBusyError");
}

describe("resolvePasswordHashLimits", () => {
  test("one process gets one slot per vCPU and a queue four times that", () => {
    expect(resolvePasswordHashLimits(4, undefined)).toEqual({
      maxConcurrency: 4,
      maxQueueDepth: 4 * PASSWORD_HASH_QUEUE_DEPTH_MULTIPLIER,
      queueTimeoutMs: PASSWORD_HASH_QUEUE_TIMEOUT_MS
    });
  });

  test("N processes share the node's vCPUs", () => {
    expect(resolvePasswordHashLimits(8, "2").maxConcurrency).toBe(4);
    expect(resolvePasswordHashLimits(3, "2").maxConcurrency).toBe(1);
  });

  test("never below one slot, and an invalid process count counts as one", () => {
    expect(resolvePasswordHashLimits(1, "").maxConcurrency).toBe(1);
    expect(resolvePasswordHashLimits(4, "nine").maxConcurrency).toBe(4);
    expect(resolvePasswordHashLimits(4, "64").maxConcurrency).toBe(4);
  });
});

describe("acquirePasswordHashSlot", () => {
  test("runs at most maxConcurrency at once and drains back to empty", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 2, maxQueueDepth: 10 });

    let running = 0;
    let peak = 0;
    const gates = Array.from({ length: 6 }, () => deferred());

    const work = gates.map((gate) =>
      withPasswordHashSlot(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await gate.promise;
        running -= 1;
      })
    );

    await Bun.sleep(1);
    expect(getPasswordHashGateSaturation()).toMatchObject({
      active: 2,
      queued: 4
    });

    for (const gate of gates) gate.resolve();
    await Promise.all(work);

    expect(peak).toBe(2);
    expect(getPasswordHashGateSaturation()).toMatchObject({
      active: 0,
      queued: 0
    });
  });

  test("hands freed slots to waiters in FIFO order", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 5 });

    const first = await acquirePasswordHashSlot();
    const order: number[] = [];
    const waiters = [1, 2, 3].map((n) =>
      acquirePasswordHashSlot().then((slot) => {
        order.push(n);
        slot.release();
      })
    );

    first.release();
    await Promise.all(waiters);

    expect(order).toEqual([1, 2, 3]);
  });

  test("a full queue is refused at once with 503 AUTH_BUSY and Retry-After", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 1 });

    const held = await acquirePasswordHashSlot();
    const queued = acquirePasswordHashSlot();
    const startedAt = performance.now();
    let refusal: unknown;

    try {
      await acquirePasswordHashSlot();
    } catch (error) {
      refusal = error;
    }

    expect(performance.now() - startedAt).toBeLessThan(50);
    expect(refusal).toBeInstanceOf(PasswordHashBusyError);
    expect((refusal as PasswordHashBusyError).reason).toBe("queue_full");

    const response = (refusal as PasswordHashBusyError).response;
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe(
      String(PASSWORD_HASH_BUSY_RETRY_AFTER_SECONDS)
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      success: false,
      error: { code: "AUTH_BUSY" }
    });

    held.release();
    (await queued).release();
  });

  test("the queue never grows past its cap, however many arrive", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 2, maxQueueDepth: 3 });

    const attempts = Array.from({ length: 100 }, () =>
      acquirePasswordHashSlot().then(
        (slot) => ({ slot }),
        (error: unknown) => ({ error })
      )
    );

    await Bun.sleep(1);
    expect(getPasswordHashGateSaturation()).toMatchObject({
      active: 2,
      queued: 3
    });

    resetPasswordHashGateForTests();
    const settled = await Promise.all(attempts);
    const refused = settled.filter((s) => "error" in s);

    // 2 ran, 3 queued (refused by the reset), 95 refused on arrival.
    expect(refused).toHaveLength(98);
  });

  test("a queued caller gives up after the queue timeout", async () => {
    resetPasswordHashGateForTests({
      maxConcurrency: 1,
      maxQueueDepth: 4,
      queueTimeoutMs: 20
    });

    const held = await acquirePasswordHashSlot();

    expect(await busyReason(acquirePasswordHashSlot())).toBe("timeout");
    expect(getPasswordHashGateSaturation().queued).toBe(0);

    held.release();
    expect(getPasswordHashGateSaturation().active).toBe(0);
  });

  test("an abort while queued leaves the queue at once", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 4 });

    const held = await acquirePasswordHashSlot();
    const controller = new AbortController();
    const waiting = acquirePasswordHashSlot({ signal: controller.signal });

    await Bun.sleep(1);
    expect(getPasswordHashGateSaturation().queued).toBe(1);

    controller.abort();

    expect(await busyReason(waiting)).toBe("aborted");
    expect(getPasswordHashGateSaturation().queued).toBe(0);

    // The freed slot is not handed to the departed waiter.
    held.release();
    expect(getPasswordHashGateSaturation().active).toBe(0);
  });

  test("an already-aborted signal is refused without queueing", async () => {
    const controller = new AbortController();
    controller.abort();

    expect(
      await busyReason(acquirePasswordHashSlot({ signal: controller.signal }))
    ).toBe("aborted");
  });

  test("releasing a slot twice frees it once", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 2, maxQueueDepth: 2 });

    const a = await acquirePasswordHashSlot();
    await acquirePasswordHashSlot();

    a.release();
    a.release();

    expect(getPasswordHashGateSaturation().active).toBe(1);
  });

  test("work that throws still gives its slot back", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 1 });

    await expect(
      withPasswordHashSlot(async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    expect(getPasswordHashGateSaturation().active).toBe(0);
  });
});

describe("every argon2id call goes through the gate", () => {
  async function saturate() {
    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 0 });

    return acquirePasswordHashSlot();
  }

  test("hashPassword and verifyPassword are refused when the gate is full", async () => {
    const held = await saturate();

    expect(await busyReason(hashPassword(SOME_PASSWORD))).toBe("queue_full");
    expect(await busyReason(verifyPassword(SOME_PASSWORD, "$argon2id$x"))).toBe(
      "queue_full"
    );

    held.release();
  });

  // Enumeration: the unknown-identifier branch (dummy hash) and the known one
  // meet the same gate, so a saturated gate answers both identically and
  // neither is cheaper.
  test("verifyPasswordOrDummy is refused alike for a known and an unknown identifier", async () => {
    resetPasswordHashGateForTests();
    const realHash = await hashPassword(CORRECT_PASSWORD);
    const held = await saturate();

    expect(await busyReason(verifyPasswordOrDummy(GUESS, undefined))).toBe(
      "queue_full"
    );
    expect(await busyReason(verifyPasswordOrDummy(GUESS, realHash))).toBe(
      "queue_full"
    );

    held.release();
  });

  test("with a free slot both still run argon2id", async () => {
    const realHash = await hashPassword(CORRECT_PASSWORD);

    expect(await verifyPasswordOrDummy(GUESS, undefined)).toBe(false);
    expect(await verifyPasswordOrDummy(CORRECT_PASSWORD, realHash)).toBe(true);
    expect(getPasswordHashGateSaturation().active).toBe(0);
  });
});

describe("generateUnusablePasswordHash (no argon2id run, so it is safe in a transaction)", () => {
  // Issue #1962: the credential of an identity whose owner never chose a
  // password (registration approval, SSO provisioning, a second tenant of a
  // person who already has a global credential) used to be an argon2id hash of
  // a discarded secret, computed INSIDE the transaction.
  test("is instant, never queues and never refuses, even when the gate is full", async () => {
    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 0 });
    const held = await acquirePasswordHashSlot();

    try {
      const started = performance.now();
      const hashes = Array.from({ length: 20 }, () =>
        generateUnusablePasswordHash()
      );

      // Twenty argon2id runs would take over a second; this is arithmetic.
      expect(performance.now() - started).toBeLessThan(100);
      expect(new Set(hashes).size).toBe(20);
      expect(getPasswordHashGateSaturation()).toMatchObject({
        active: 1,
        queued: 0
      });
    } finally {
      held.release();
    }
  });

  test("has the shape and parameters of a real credential and matches no password", async () => {
    const hash = generateUnusablePasswordHash();

    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=65536,t=2,p=1\$[A-Za-z0-9+/]{43}\$[A-Za-z0-9+/]{43}$/
    );
    // A verify runs the full argon2id cost and answers false; it does not throw.
    expect(await verifyPassword(CORRECT_PASSWORD, hash)).toBe(false);
    expect(await verifyPassword("", hash)).toBe(false);
  });
});

describe("answerPasswordHashBusy (the central safety net)", () => {
  test("turns an escaped PasswordHashBusyError into the 503 AUTH_BUSY answer", async () => {
    const response = await answerPasswordHashBusy(async () => {
      throw new PasswordHashBusyError("timeout");
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe(
      String(PASSWORD_HASH_BUSY_RETRY_AFTER_SECONDS)
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      success: false,
      error: { code: "AUTH_BUSY" }
    });
  });

  test("is applied to every next() of the middleware", async () => {
    const source = await Bun.file("src/middleware.ts").text();

    expect(source).toContain("answerPasswordHashBusy(() => nextHandler(");
    // The only `next` the handler body uses is the wrapped one.
    expect(source).not.toMatch(/await nextHandler\(/);
  });

  test("passes a response through and rethrows every other error", async () => {
    const fine = new Response("ok");

    expect(await answerPasswordHashBusy(async () => fine)).toBe(fine);
    await expect(
      answerPasswordHashBusy(async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
  });
});

describe("a client abort while a verify is running", () => {
  // `Bun.password` cannot be interrupted, so the verify finishes and its slot
  // is handed on exactly once: the queued waiter behind it gets ONE slot, the
  // one behind that keeps waiting, and the count never goes negative.
  test("does not cancel the verify and releases the slot exactly once", async () => {
    resetPasswordHashGateForTests({
      maxConcurrency: 1,
      maxQueueDepth: 4,
      queueTimeoutMs: 30_000
    });

    const original = Bun.password.verify;
    const release = deferred();
    let verifyStarted = false;

    (Bun.password as { verify: typeof Bun.password.verify }).verify =
      (async () => {
        verifyStarted = true;
        await release.promise;

        return true;
      }) as typeof Bun.password.verify;

    try {
      const controller = new AbortController();
      const running = verifyPassword(GUESS, "$argon2id$x", {
        signal: controller.signal
      });

      while (!verifyStarted) await Bun.sleep(1);

      const second = acquirePasswordHashSlot();
      const third = acquirePasswordHashSlot();

      expect(getPasswordHashGateSaturation()).toMatchObject({
        active: 1,
        queued: 2
      });

      controller.abort();
      await Bun.sleep(5);

      // The abort changed nothing: the verify still holds its slot.
      expect(getPasswordHashGateSaturation()).toMatchObject({
        active: 1,
        queued: 2
      });

      release.resolve();
      expect(await running).toBe(true);

      const slot = await second;

      // One slot passed to ONE waiter: still one active, one queued.
      expect(getPasswordHashGateSaturation()).toMatchObject({
        active: 1,
        queued: 1
      });

      slot.release();
      slot.release();
      (await third).release();
      expect(getPasswordHashGateSaturation()).toMatchObject({
        active: 0,
        queued: 0
      });
    } finally {
      (Bun.password as { verify: typeof Bun.password.verify }).verify =
        original;
    }
  });
});

/**
 * The limits on confirmation mails of reply subscriptions (Issue #2592): they
 * fail closed, only a queued mail of a committed transaction stays charged for
 * tenant, deployment and mailbox, and a refusal is counted by limit.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  CONFIRMATION_MAIL_LIMITS,
  refundOnRollback,
  spendConfirmationMailBudget,
  spendConfirmationSourceBudget
} from "../src/modules/comments/application/confirmation-mail-budget";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import { resetRateLimitForTests } from "../src/lib/security/rate-limit";

const NOW = 1_800_000_000_000;
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const LIMITS = CONFIRMATION_MAIL_LIMITS;

beforeEach(() => resetRateLimitForTests());
afterEach(() => resetMetricsPortForTests());

/** The Redis commands the limiter uses; `failOn` makes matching keys throw. */
function fakeRedis(failOn?: RegExp) {
  const counts = new Map<string, number>();

  return {
    counts,
    async send(command: string, args: string[]): Promise<unknown> {
      // The shared limiter encodes the bucket name in the Redis key.
      const name = decodeURIComponent(args[0]!);

      if (failOn?.test(name)) throw new Error("redis is down");
      if (command === "SET") {
        if (counts.has(name)) return null;
        counts.set(name, 0);

        return "OK";
      }
      if (command === "GET") return counts.get(name) ?? null;
      if (command === "PEXPIRE") return 1;

      const step = command === "INCR" ? 1 : -1;
      const next = (counts.get(name) ?? 0) + step;
      counts.set(name, next);

      return next;
    }
  };
}

/** The sum of the counters whose key contains `part`. */
const counted = (redis: ReturnType<typeof fakeRedis>, part: string) =>
  [...redis.counts]
    .filter(([name]) => name.includes(part))
    .reduce((total, [, count]) => total + count, 0);

describe("an unreachable Redis means no mail", () => {
  test("the source and the mail budget refuse", async () => {
    const deps = { client: fakeRedis(/./), now: NOW };

    expect(await spendConfirmationSourceBudget("192.0.2.1", deps)).toBe(false);
    expect(
      await spendConfirmationMailBudget(TENANT, "mailbox", deps)
    ).toBeNull();
  });

  test("a failure on the last counter gives the earlier charges back", async () => {
    const client = fakeRedis(/:address:/);

    expect(
      await spendConfirmationMailBudget(TENANT, "mailbox", {
        client,
        now: NOW
      })
    ).toBeNull();
    expect(counted(client, ":tenant:")).toBe(0);
    expect(counted(client, ":deployment")).toBe(0);
  });
});

describe("each limit", () => {
  test("one source may ask five times an hour", async () => {
    const deps = { client: fakeRedis(), now: NOW };
    const answers: boolean[] = [];

    for (let attempt = 0; attempt <= LIMITS.source.maxAttempts; attempt++) {
      answers.push(await spendConfirmationSourceBudget("192.0.2.1", deps));
    }

    expect(answers).toEqual([true, true, true, true, true, false]);
    expect(await spendConfirmationSourceBudget("192.0.2.2", deps)).toBe(true);
  });

  test("one mailbox gets three mails, and a refusal costs nobody else", async () => {
    const client = fakeRedis();
    const deps = { client, now: NOW };

    for (let mail = 0; mail < LIMITS.mailbox.maxAttempts; mail++) {
      expect(
        await spendConfirmationMailBudget(TENANT, "mailbox", deps)
      ).not.toBeNull();
    }
    expect(
      await spendConfirmationMailBudget(TENANT, "mailbox", deps)
    ).toBeNull();

    expect(counted(client, ":tenant:")).toBe(3);
    expect(counted(client, ":deployment")).toBe(3);
  });

  test("one tenant has a ceiling that does not stop another tenant", async () => {
    const deps = { client: fakeRedis(), now: NOW };

    for (let mail = 0; mail < LIMITS.tenant.maxAttempts; mail++) {
      await spendConfirmationMailBudget(TENANT, `box-${mail}`, deps);
    }

    expect(await spendConfirmationMailBudget(TENANT, "next", deps)).toBeNull();
    expect(
      await spendConfirmationMailBudget(OTHER_TENANT, "next", deps)
    ).not.toBeNull();
  });

  test("the deployment has a ceiling over all tenants", async () => {
    const client = fakeRedis();
    const deps = { client, now: NOW };

    for (let mail = 0; mail < LIMITS.deployment.maxAttempts; mail++) {
      const tenant = `tenant-${Math.floor(mail / LIMITS.tenant.maxAttempts)}`;
      await spendConfirmationMailBudget(tenant, `box-${mail}`, deps);
    }

    expect(
      await spendConfirmationMailBudget(OTHER_TENANT, "next", deps)
    ).toBeNull();
    expect(counted(client, OTHER_TENANT)).toBe(0);
  });

  test("without Redis the limits count in process", async () => {
    const deps = { client: null, now: NOW };

    for (let mail = 0; mail < LIMITS.mailbox.maxAttempts; mail++) {
      await spendConfirmationMailBudget(TENANT, "mailbox", deps);
    }

    expect(
      await spendConfirmationMailBudget(TENANT, "mailbox", deps)
    ).toBeNull();
  });
});

describe("a mail that is not queued is not charged", () => {
  for (const [name, makeClient] of [
    ["with Redis", () => fakeRedis()],
    ["without Redis", () => null]
  ] as const) {
    test(`giving the charge back restores the mailbox ${name}`, async () => {
      const deps = { client: makeClient(), now: NOW };

      for (let attempt = 0; attempt < 10; attempt++) {
        const refund = await spendConfirmationMailBudget(
          TENANT,
          "mailbox",
          deps
        );

        expect(refund).not.toBeNull();
        await refund!();
      }
    });
  }
});

describe("a transaction that rolls back is not charged", () => {
  test("a throw gives the kept charges back and is passed on", async () => {
    const client = fakeRedis();
    const deps = { client, now: NOW };

    await expect(
      refundOnRollback(async (keep) => {
        keep((await spendConfirmationMailBudget(TENANT, "mailbox", deps))!);

        throw new Error("rolled back");
      })
    ).rejects.toThrow("rolled back");

    expect(counted(client, ":tenant:")).toBe(0);
    expect(counted(client, ":deployment")).toBe(0);
    expect(counted(client, ":address:")).toBe(0);
  });

  test("a commit keeps them", async () => {
    const client = fakeRedis();
    const deps = { client, now: NOW };

    await refundOnRollback(async (keep) => {
      keep((await spendConfirmationMailBudget(TENANT, "mailbox", deps))!);
    });

    expect(counted(client, ":address:")).toBe(1);
  });

  test("a charge given back twice is given back once", async () => {
    const client = fakeRedis();
    const deps = { client, now: NOW };
    await spendConfirmationMailBudget(TENANT, "mailbox", deps);
    const refund = await spendConfirmationMailBudget(TENANT, "mailbox", deps);

    await refund!();
    await refund!();

    expect(counted(client, ":address:")).toBe(1);
  });
});

describe("a refusal is counted", () => {
  const recorded: { name: string; labels: Record<string, string> }[] = [];

  beforeEach(() => {
    recorded.length = 0;
    setMetricsPort({
      incrementCounter: (name, labels) => recorded.push({ name, labels }),
      observeHistogram: () => undefined,
      setGauge: () => undefined
    });
  });

  test("by the limit that refused, with no address and no tenant", async () => {
    const deps = { client: fakeRedis(), now: NOW };

    for (let mail = 0; mail <= LIMITS.mailbox.maxAttempts; mail++) {
      await spendConfirmationMailBudget(TENANT, "mailbox", deps);
    }

    expect(recorded).toEqual([
      {
        name: "comments_confirmation_mail_refusals_total",
        labels: { limit: "mailbox", cause: "exhausted" }
      }
    ]);
  });

  test("and as unavailable when the counter cannot be consulted", async () => {
    await spendConfirmationSourceBudget("192.0.2.1", {
      client: fakeRedis(/./),
      now: NOW
    });

    expect(recorded.map((entry) => entry.labels)).toEqual([
      { limit: "source", cause: "unavailable" }
    ]);
  });
});

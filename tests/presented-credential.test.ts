/**
 * What a presented credential may cost before it is known to be good
 * (`lib/auth/presented-credential.ts`): one that cannot be a credential costs no
 * database work, and a source that keeps failing gets one lookup at a time
 * without ever refusing a credential that was already verified.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { Glob } from "bun";
import type { AstroCookies } from "astro";

import {
  FAILED_CREDENTIAL_LIMIT,
  FAILED_CREDENTIAL_QUEUE_LIMIT,
  isCredentialShaped,
  presentCredential,
  rejectPresentedCredential,
  resetPresentedCredentialsForTests,
  runWithCredentialSource,
  verifyPresentedCredential
} from "../src/lib/auth/presented-credential";
import {
  generateSessionToken,
  hashSessionToken
} from "../src/lib/auth/session-token";
import { generateMachineCredentialToken } from "../src/lib/auth/machine-credential-token";
import { generatePrincipalSelectionToken } from "../src/lib/auth/principal-selection-token";
import { generateDelegatedAccessCode } from "../src/lib/auth/delegated-access-code";
import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import { withTenant } from "../src/lib/database/tenant-context";
import { resetRateLimitForTests } from "../src/lib/security/rate-limit";
import { resolveAuthInputs } from "../src/modules/identity-access/application/access-guard";

const TENANT = randomUUID();

const noCookies = { get: () => undefined } as unknown as AstroCookies;

function cookies(values: Record<string, string>): AstroCookies {
  return {
    get: (name: string) =>
      name in values ? { value: values[name] } : undefined
  } as unknown as AstroCookies;
}

/** A pool that counts the transactions opened on it. */
function countingPool() {
  const state = { opened: 0, active: 0, peak: 0 };
  const sql = {
    begin: async (work: (tx: unknown) => Promise<unknown>) => {
      state.opened += 1;
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      try {
        return await work({ unsafe: async () => [] });
      } finally {
        state.active -= 1;
      }
    }
  } as unknown as Bun.SQL;

  return { sql, state };
}

const UNAUTHORIZED = () => new Response(null, { status: 401 });

/** One request that presents `token`; the lookup finds it only when `valid`. */
function request(
  pool: Bun.SQL,
  source: string,
  token: string,
  valid: boolean,
  lookupMs = 0
): Promise<Response> {
  return runWithCredentialSource(
    () => source,
    async () => {
      if (!presentCredential(token)) return UNAUTHORIZED();

      return withTenant<Response>(pool, TENANT, async () => {
        await Bun.sleep(lookupMs);
        if (!valid) return UNAUTHORIZED();
        verifyPresentedCredential(hashSessionToken(token));

        return new Response(null, { status: 200 });
      });
    }
  );
}

async function failRepeatedly(pool: Bun.SQL, source: string): Promise<void> {
  for (let attempt = 0; attempt <= FAILED_CREDENTIAL_LIMIT; attempt += 1) {
    await request(pool, source, generateSessionToken(), false);
  }
}

beforeEach(() => {
  resetPresentedCredentialsForTests();
  resetRateLimitForTests();
  resetDatabaseCircuitBreakerForTests();
});

describe("credential shape", () => {
  test("everything this application issues as an authenticating credential is accepted", () => {
    for (let round = 0; round < 200; round += 1) {
      expect(isCredentialShaped(generateSessionToken())).toBe(true);
    }
    expect(isCredentialShaped(generateMachineCredentialToken(TENANT))).toBe(
      true
    );
  });

  test("a value that no lookup could find is not a credential", () => {
    const session = generateSessionToken();
    const machine = generateMachineCredentialToken(TENANT);

    for (const value of [
      "",
      "nonsense",
      session.slice(1),
      `${session}A`,
      `${session.slice(1)}!`,
      `${session.slice(1)}=`,
      `${session}\n`,
      machine.slice(0, -1),
      `${machine}A`,
      randomBytes(32).toString("hex"),
      "A".repeat(100_000)
    ]) {
      expect(isCredentialShaped(value)).toBe(false);
    }
  });

  test("the two token kinds that never authenticate are refused by shape too", () => {
    expect(isCredentialShaped(generatePrincipalSelectionToken())).toBe(false);
    expect(isCredentialShaped(generateDelegatedAccessCode())).toBe(false);
  });

  test("resolveAuthInputs yields no token for such a value, from the header or the cookie", () => {
    const token = generateSessionToken();
    const withHeader = (value: string) =>
      new Request("http://localhost/", {
        headers: {
          authorization: `Bearer ${value}`,
          "x-awcms-tenant-id": TENANT
        }
      });

    expect(resolveAuthInputs(withHeader(token), noCookies)).toEqual({
      tenantId: TENANT,
      token
    });
    expect(resolveAuthInputs(withHeader("nonsense"), noCookies)).toEqual({
      tenantId: TENANT,
      token: null
    });
    // The header still wins: a bad header does not fall back to the cookie.
    expect(
      resolveAuthInputs(
        withHeader("nonsense"),
        cookies({ awcms_session: token })
      ).token
    ).toBeNull();
    expect(
      resolveAuthInputs(
        new Request("http://localhost/"),
        cookies({ awcms_session: "nonsense", awcms_tenant_id: TENANT })
      )
    ).toEqual({ tenantId: TENANT, token: null });
  });
});

describe("a source that keeps presenting unknown credentials", () => {
  test("gets one lookup at a time, and a bounded queue behind it", async () => {
    const { sql, state } = countingPool();
    await failRepeatedly(sql, "203.0.113.7");
    state.opened = 0;
    state.peak = 0;

    const flood = 1 + FAILED_CREDENTIAL_QUEUE_LIMIT + 30;
    const statuses = (
      await Promise.all(
        Array.from({ length: flood }, () =>
          request(sql, "203.0.113.7", generateSessionToken(), false, 1)
        )
      )
    ).map((response) => response.status);

    expect(state.peak).toBe(1);
    expect(state.opened).toBe(1 + FAILED_CREDENTIAL_QUEUE_LIMIT);
    expect(statuses.filter((status) => status === 429)).toHaveLength(30);
  });

  test("the refusal says when to retry and is not cacheable", async () => {
    const { sql } = countingPool();
    await failRepeatedly(sql, "203.0.113.7");

    const responses = await Promise.all(
      Array.from({ length: FAILED_CREDENTIAL_QUEUE_LIMIT + 2 }, () =>
        request(sql, "203.0.113.7", generateSessionToken(), false, 1)
      )
    );
    const refused = responses.find((response) => response.status === 429)!;

    expect(refused.headers.get("retry-after")).toBe("1");
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(((await refused.json()) as any).error.code).toBe("RATE_LIMITED");
  });

  test("a credential verified before is never slowed or refused at that address", async () => {
    const { sql } = countingPool();
    const colleague = generateSessionToken();
    expect((await request(sql, "203.0.113.7", colleague, true)).status).toBe(
      200
    );
    await failRepeatedly(sql, "203.0.113.7");

    let looked = 0;
    const flood = Array.from({ length: 60 }, async () => {
      const { status } = await request(
        sql,
        "203.0.113.7",
        generateSessionToken(),
        false,
        20
      );
      if (status === 401) looked += 1;
    });
    const statuses = await Promise.all(
      Array.from(
        { length: 5 },
        async () => (await request(sql, "203.0.113.7", colleague, true)).status
      )
    );
    const lookedBefore = looked;
    await Promise.all(flood);

    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    // Answered while the queue still stood, not after it.
    expect(lookedBefore).toBeLessThan(FAILED_CREDENTIAL_QUEUE_LIMIT / 2);
    expect(looked).toBe(1 + FAILED_CREDENTIAL_QUEUE_LIMIT);
  });

  test("a new sign-in at that address is served from the queue, then no longer waits", async () => {
    const { sql } = countingPool();
    await failRepeatedly(sql, "203.0.113.7");
    const fresh = generateSessionToken();

    const flood = Array.from({ length: 10 }, () =>
      request(sql, "203.0.113.7", generateSessionToken(), false, 2)
    );
    expect((await request(sql, "203.0.113.7", fresh, true)).status).toBe(200);
    await Promise.all(flood);

    const full = Array.from({ length: 60 }, () =>
      request(sql, "203.0.113.7", generateSessionToken(), false, 2)
    );
    expect((await request(sql, "203.0.113.7", fresh, true)).status).toBe(200);
    await Promise.all(full);
  });

  test("the lane is given up when the credential is verified, not when the request ends", async () => {
    const { sql } = countingPool();
    await failRepeatedly(sql, "203.0.113.7");
    const slow = generateSessionToken();
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));

    const longRequest = runWithCredentialSource(
      () => "203.0.113.7",
      async () => {
        presentCredential(slow);

        return withTenant<Response>(sql, TENANT, async () => {
          verifyPresentedCredential(hashSessionToken(slow));
          await held;

          return new Response(null, { status: 200 });
        });
      }
    );
    const other = await request(
      sql,
      "203.0.113.7",
      generateSessionToken(),
      true
    );
    finish();

    expect(other.status).toBe(200);
    expect((await longRequest).status).toBe(200);
  });

  test("another source is not affected", async () => {
    const { sql, state } = countingPool();
    await failRepeatedly(sql, "203.0.113.7");
    state.peak = 0;

    await Promise.all(
      Array.from({ length: 4 }, () =>
        request(sql, "198.51.100.9", generateSessionToken(), true, 5)
      )
    );

    expect(state.peak).toBe(4);
  });

  test("a credential that stopped being valid is no longer trusted", async () => {
    const { sql, state } = countingPool();
    const revoked = generateSessionToken();
    await request(sql, "203.0.113.7", revoked, true);
    await request(sql, "203.0.113.7", revoked, false);
    await failRepeatedly(sql, "203.0.113.7");
    state.peak = 0;

    await Promise.all(
      Array.from({ length: 5 }, () =>
        request(sql, "203.0.113.7", revoked, false, 1)
      )
    );

    expect(state.peak).toBe(1);
  });

  test("a verified caller whose request is refused with 401 is not counted", async () => {
    const { sql, state } = countingPool();
    const token = generateSessionToken();

    for (let round = 0; round <= FAILED_CREDENTIAL_LIMIT + 5; round += 1) {
      await runWithCredentialSource(
        () => "203.0.113.7",
        async () => {
          presentCredential(token);
          verifyPresentedCredential(hashSessionToken(token));

          return UNAUTHORIZED();
        }
      );
    }
    state.peak = 0;
    await Promise.all(
      Array.from({ length: 3 }, () =>
        request(sql, "203.0.113.7", generateSessionToken(), true, 5)
      )
    );

    expect(state.peak).toBe(3);
  });

  test("work outside a request, and a request without a credential, pass untouched", async () => {
    const { sql } = countingPool();
    await failRepeatedly(sql, "203.0.113.7");
    rejectPresentedCredential();

    expect(await withTenant(sql, TENANT, async () => "worker")).toBe("worker");
    expect(
      await runWithCredentialSource(
        () => "203.0.113.7",
        () => withTenant(sql, TENANT, async () => "public")
      )
    ).toBe("public");
  });
});

describe("every place that reads a credential", () => {
  test("checks its shape before it is used", async () => {
    const readers: string[] = [];
    const unchecked: string[] = [];

    for await (const file of new Glob("src/**/*.{ts,astro}").scan(".")) {
      const source = await Bun.file(file).text();

      if (
        !/cookies\.get\(SESSION_COOKIE_NAME\)|(?<!function )extractBearerToken\(/.test(
          source
        )
      ) {
        continue;
      }

      readers.push(file);
      if (!/\b(presentCredential|isCredentialShaped)\(/.test(source)) {
        unchecked.push(file);
      }
    }

    expect(readers.length).toBeGreaterThan(5);
    expect(unchecked).toEqual([]);
  });
});

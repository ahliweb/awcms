/**
 * Issue #1962 (second slice) — the owner password of a NEW tenant is hashed
 * outside the transaction that creates it, on both creation paths: the one-time
 * setup wizard (`POST /api/v1/setup/initialize`) and platform provisioning
 * (`POST /api/v1/tenants`).
 *
 * Creating a tenant takes the setup singleton (or the tenant-code uniqueness)
 * and writes a dozen rows; hashing inside that transaction held a pool
 * connection, an `interactive` slot and those locks for the whole argon2id run.
 *
 * WORLD 2 (see harness.ts): real handlers against the migrated `DATABASE_URL`
 * database. Skipped unless `DATABASE_URL` is set and carries the schema.
 */
import { randomBytes } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as provision } from "../../src/pages/api/v1/tenants/index";
import { resetPasswordHashGateForTests } from "../../src/lib/auth/password-hash-gate";
import { getWorkClassSaturation } from "../../src/lib/database/work-class";

// Built at runtime: GitGuardian scans every committed literal.
const RUN_SECRET = randomBytes(12).toString("hex");
const OWNER_PASSWORD = `${RUN_SECRET}-Own1!`;
const CUSTOMER_PASSWORD = `${RUN_SECRET}-Cus2!`;
const OWNER_IDENTIFIER = "owner@example.com";
const CUSTOMER_IDENTIFIER = "customer-owner@example.com";

let ready = false;
const suite = integrationEnabled ? describe : describe.skip;

function setupBody(password = OWNER_PASSWORD) {
  return {
    tenantName: "Acme",
    tenantCode: "acme",
    officeCode: "hq",
    officeName: "HQ",
    ownerLoginIdentifier: OWNER_IDENTIFIER,
    ownerPassword: password,
    ownerDisplayName: "Owner"
  };
}

function runSetup(password = OWNER_PASSWORD) {
  return invoke<{
    data?: { tenantId: string };
    error?: { code: string };
  }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: setupBody(password)
  });
}

async function signIn(
  tenantId: string,
  loginIdentifier: string,
  password: string
): Promise<string | null> {
  const response = await invoke<{ data?: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password },
    cookies: createCookieJar()
  });

  return response.status === 200 ? response.body.data!.token : null;
}

function provisionCustomer(
  platformTenantId: string,
  token: string,
  idempotencyKey: string
) {
  return invoke<{
    data?: { tenant: { id: string } };
    error?: { code: string };
  }>(provision, {
    method: "POST",
    path: "/api/v1/tenants",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": platformTenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": idempotencyKey
    },
    body: {
      tenantName: "Customer",
      tenantCode: "customer",
      officeCode: "hq",
      officeName: "Customer HQ",
      ownerLoginIdentifier: CUSTOMER_IDENTIFIER,
      ownerPassword: CUSTOMER_PASSWORD,
      ownerDisplayName: "Customer Owner"
    }
  });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await Bun.sleep(5);
  }
}

async function idleInTransaction(): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND state LIKE 'idle in transaction%'
  `) as { n: number }[];

  return rows[0]!.n;
}

/**
 * Holds the FIRST `Bun.password.hash` until released and counts every call, so
 * a test sees the moment argon2id is running and how many times it ran.
 */
function holdHash(): {
  entered: () => boolean;
  calls: () => number;
  release: () => void;
  restore: () => void;
} {
  const original = Bun.password.hash;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let entered = false;

  (Bun.password as { hash: typeof Bun.password.hash }).hash = async (
    ...args
  ) => {
    calls += 1;

    if (calls === 1) {
      entered = true;
      await held;
    }

    return original(...args);
  };

  return {
    entered: () => entered,
    calls: () => calls,
    release,
    restore: () => {
      (Bun.password as { hash: typeof Bun.password.hash }).hash = original;
      release();
    }
  };
}

function interactiveActive(): number {
  return getWorkClassSaturation().find((s) => s.workClass === "interactive")!
    .active;
}

suite(
  "tenant creation: the owner password is hashed outside the transaction (Issue #1962)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
    });

    beforeEach(async () => {
      if (!ready) return;
      await resetHandlerDatabase();
      resetPasswordHashGateForTests();
    });

    afterEach(() => {
      resetPasswordHashGateForTests();
    });

    afterAll(async () => {
      if (!integrationEnabled) return;
      await teardownHandlerDatabase();
    });

    test("setup: while the owner password is hashed no transaction is open, and the owner can then sign in", async () => {
      if (!ready) return;

      const hashing = holdHash();

      try {
        const pending = runSetup();

        await waitUntil(hashing.entered);

        expect(await idleInTransaction()).toBe(0);

        hashing.release();

        const response = await pending;

        expect(response.status).toBe(200);
        expect(hashing.calls()).toBe(1);

        const tenantId = response.body.data!.tenantId;

        expect(
          await signIn(tenantId, OWNER_IDENTIFIER, OWNER_PASSWORD)
        ).not.toBeNull();
      } finally {
        hashing.restore();
      }
    });

    test("setup: a finished installation answers 403 without spending an argon2id run", async () => {
      if (!ready) return;

      expect((await runSetup()).status).toBe(200);

      const hashing = holdHash();

      try {
        // `holdHash` would block the first call forever if the route hashed.
        const second = await Promise.race([
          runSetup(`${RUN_SECRET}-Zzz9!`),
          Bun.sleep(5_000).then(() => "hung" as const)
        ]);

        expect(second).not.toBe("hung");
        expect((second as { status: number }).status).toBe(403);
        expect(hashing.calls()).toBe(0);
      } finally {
        hashing.restore();
      }
    });

    test("provisioning: the password is hashed with no transaction open, the customer owner signs in, and a replay hashes nothing", async () => {
      if (!ready) return;

      const setup = await runSetup();

      expect(setup.status).toBe(200);

      const platformTenantId = setup.body.data!.tenantId;
      const token = await signIn(
        platformTenantId,
        OWNER_IDENTIFIER,
        OWNER_PASSWORD
      );

      expect(token).not.toBeNull();

      const key = crypto.randomUUID();
      const hashing = holdHash();

      try {
        const pending = provisionCustomer(platformTenantId, token!, key);

        await waitUntil(hashing.entered);

        expect(interactiveActive()).toBe(0);
        expect(await idleInTransaction()).toBe(0);

        hashing.release();

        const created = await pending;

        expect(created.status).toBe(200);
        expect(hashing.calls()).toBe(1);

        expect(
          await signIn(
            created.body.data!.tenant.id,
            CUSTOMER_IDENTIFIER,
            CUSTOMER_PASSWORD
          )
        ).not.toBeNull();

        // The same Idempotency-Key replays the stored answer in the first pass,
        // before any hash: no second tenant, and no argon2id run spent on it.
        const replay = await provisionCustomer(platformTenantId, token!, key);

        expect(replay.status).toBe(200);
        expect(replay.body.data!.tenant.id).toBe(created.body.data!.tenant.id);
        expect(hashing.calls()).toBe(1);
      } finally {
        hashing.restore();
      }
    });
  }
);

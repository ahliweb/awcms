/**
 * Issue #1508 / ADR-0172 measurement plan item 3 — an access revocation made on
 * process A is honoured by process B, across TWO REAL app processes (the real
 * supervisor forking `tests/fixtures/app-coherence/authz-worker.ts`), against
 * the real database as the least-privilege `awcms_app` login.
 *
 * Complements `abac-policy-cache-cross-process.integration.test.ts` (#1482),
 * which proves the version-check mechanism with ONE test process standing in for
 * two. This file owns the cross-PROCESS leg: separate module state, separate
 * connection pools, a real HTTP hop on each side.
 *
 * ## The stated bounds (what is asserted)
 *
 * - ABAC policy change (create a deny, disable it, re-enable it): visible to B's
 *   VERY NEXT authorization. Mechanism: the exact per-request policy-version
 *   check (#1487, K19.19) — the version rides on the principal query, so a hit
 *   costs no extra round trip. The bound is therefore "zero further requests",
 *   plus a wall-clock ceiling (`REVOCATION_CEILING_MS`) on commit-ack -> denied
 *   response that is a sanity guard, not the promise. The 5-minute
 *   `POLICY_CACHE_MAX_AGE_MS` only covers a version the check cannot see (a
 *   sequence rewound by a restore) and is not exercised here.
 * - Session revocation (admin revoke of a user's sessions, and the
 *   password-reset revoke-all): there is NO per-process session cache — every
 *   authorization resolves the session row in the database — so B refuses the
 *   revoked session on its very next request. Bound: same, zero further requests.
 *
 * Measured latencies are LOCAL and indicative; they are printed, and only the
 * request-count bound and the ceiling are asserted.
 *
 * Needs the harness database (skipped without it, like every file here).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import net from "node:net";

import {
  appRoleActivated,
  appRoleUrlForDatabase,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  awaitWorkerUp,
  captureStderr,
  WORKER_READY_DEADLINE_MS
} from "../fixtures/app-coherence/worker-ready";
import { OWNER_GRANT_EXCLUDED_PERMISSION_KEYS } from "../../src/modules/_shared/owner-grant-exclusions";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";

const TENANT = "c1508c15-08c1-4508-8508-c1508c1508c1";

/** Sanity ceiling on commit-ack (A) -> denied response (B), in milliseconds. */
const REVOCATION_CEILING_MS = 2000;

const ready = () => integrationEnabled && appRoleActivated;

let tokenHash = "";
let identityId = "";
let tenantUserId = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'c1508', 'Two process 1508', 'active')
  `;

  const role = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name, is_system)
    VALUES (${TENANT}, 'owner', 'Owner', true)
    RETURNING id
  `) as { id: string }[];
  const roleId = role[0]!.id;

  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${roleId}, id FROM awcms_permissions
    WHERE (module_key || '.' || activity_code || '.' || action) NOT IN (
      SELECT jsonb_array_elements_text(${[...OWNER_GRANT_EXCLUDED_PERMISSION_KEYS]}::jsonb)
    )
  `;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'owner')
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'owner-1508@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  identityId = identity[0]!.id;

  const tenantUser = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identityId})
    RETURNING id
  `) as { id: string }[];

  tenantUserId = tenantUser[0]!.id;

  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, tenant_user_id, role_id, scope_type, scope_id,
       granted_by_tenant_user_id)
    VALUES (${TENANT}, ${tenantUserId}, ${roleId}, 'tenant', ${TENANT},
            ${tenantUserId})
  `;

  const token = generateSessionToken();

  tokenHash = hashSessionToken(token);

  await admin`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${TENANT}, ${identityId}, ${tokenHash}, now() + interval '1 hour')
  `;
}

async function portFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const s = net
      .createServer()
      .once("error", () => resolve(false))
      .listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

async function pickPorts(): Promise<{ shared: number; base: number }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const base = 41000 + Math.floor(Math.random() * 8000);
    const ports = [base, base + 1, base + 2, base + 3];

    if ((await Promise.all(ports.map(portFree))).every(Boolean)) {
      return { shared: base + 3, base };
    }
  }

  throw new Error("no free port range");
}

type Fixture = {
  stop(): Promise<void>;
  at(worker: 1 | 2, route: string): Promise<Record<string, unknown>>;
};

let fixture: Fixture | null = null;

/** Bound on whole-fixture restarts after losing the probe-to-bind port race. */
const PORT_RACE_MAX_ATTEMPTS = 5;

/**
 * `pickPorts` can only probe: another process may take a port between the probe
 * closing its listener and a worker binding it. That surfaces as a worker that
 * exits with "Failed to start server. Is port N in use?". The probe cannot be
 * made atomic, so on exactly that failure the whole fixture is started again
 * on a freshly probed range. Any other failure is thrown unchanged.
 */
async function startFixture(): Promise<Fixture> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startFixtureOnce();
    } catch (err) {
      const portTaken =
        err instanceof Error && /Is port \d+ in use/i.test(err.message);

      if (!portTaken || attempt >= PORT_RACE_MAX_ATTEMPTS) throw err;
      console.warn(
        `fixture start lost a port race (attempt ${attempt}/${PORT_RACE_MAX_ATTEMPTS}); retrying on a new range`
      );
    }
  }
}

async function startFixtureOnce(): Promise<Fixture> {
  const { shared, base } = await pickPorts();
  const proc = Bun.spawn(["bun", "tests/fixtures/app-coherence/primary.ts"], {
    env: {
      ...process.env,
      FIXTURE_COUNT: "2",
      FIXTURE_WORKER: "./authz-worker.ts",
      FIXTURE_PORT: String(shared),
      FIXTURE_PORT_BASE: String(base),
      FIXTURE_DB_URL: appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME)
    },
    stdout: "ignore",
    stderr: "pipe"
  });
  const stderr = captureStderr(proc.stderr);
  const stop = async () => {
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, Bun.sleep(5000)]);
    proc.kill("SIGKILL");
  };
  const at = async (worker: 1 | 2, route: string) =>
    (await (
      await fetch(`http://127.0.0.1:${base + worker}${route}`)
    ).json()) as Record<string, unknown>;
  const deadline = Date.now() + WORKER_READY_DEADLINE_MS;

  try {
    for (const worker of [1, 2] as const) {
      await awaitWorkerUp({
        worker,
        proc,
        stderr,
        deadline,
        probe: () => at(worker, "/who")
      });
    }
  } catch (err) {
    await stop();
    throw err;
  }

  return { stop, at };
}

const qs = (params: Record<string, string>) =>
  new URLSearchParams({ tenant: TENANT, ...params }).toString();

const authorizeOn = async (worker: 1 | 2) => {
  const r = await fixture!.at(worker, `/authorize?${qs({ token: tokenHash })}`);

  return { allowed: r.allowed as boolean, status: r.status as number };
};

/** Time, in ms, from A's committed-write response to B's response. */
async function timedAuthorizeOnB(): Promise<{
  allowed: boolean;
  status: number;
  ms: number;
}> {
  const started = performance.now();
  const r = await authorizeOn(2);

  return { ...r, ms: Math.round(performance.now() - started) };
}

describe("access revocation across two real processes (Issue #1508)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    if (ready()) fixture = await startFixture();
  }, 120_000);

  afterAll(async () => {
    await fixture?.stop();
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    if (!ready()) return;
    await resetDatabase();
    await seed();
  });

  test("the two workers are distinct processes", async () => {
    if (!ready()) return;

    const a = await fixture!.at(1, "/who");
    const b = await fixture!.at(2, "/who");

    expect(a.worker).not.toBe(b.worker);
  });

  test("a deny created on A, and then disabled and re-enabled on A, is honoured by B's very next request", async () => {
    if (!ready()) return;

    // B primes ITS OWN cache with the empty policy set, and allows.
    expect((await authorizeOn(2)).allowed).toBe(true);
    expect((await authorizeOn(2)).allowed).toBe(true);

    const created = (await fixture!.at(
      1,
      `/policy/insert-deny?${qs({ code: "t1508.deny" })}`
    )) as { id: string };

    const denied = await timedAuthorizeOnB();

    expect(denied.allowed).toBe(false);
    expect(denied.status).toBe(403);

    await fixture!.at(
      1,
      `/policy/active?${qs({ id: created.id, active: "0" })}`
    );

    const restored = await timedAuthorizeOnB();

    expect(restored.allowed).toBe(true);

    await fixture!.at(
      1,
      `/policy/active?${qs({ id: created.id, active: "1" })}`
    );

    const redenied = await timedAuthorizeOnB();

    expect(redenied.allowed).toBe(false);

    console.log(
      `ABAC change on A -> B: first request after the commit ack reflected it; ` +
        `B round trip ${denied.ms} / ${restored.ms} / ${redenied.ms} ms ` +
        `(create / disable / re-enable; bound: next request, ceiling ${REVOCATION_CEILING_MS} ms; LOCAL, indicative)`
    );
    for (const ms of [denied.ms, restored.ms, redenied.ms]) {
      expect(ms).toBeLessThanOrEqual(REVOCATION_CEILING_MS);
    }
  }, 60_000);

  test("a session revoked on A (admin revoke of the user's sessions) is refused by B's very next request", async () => {
    if (!ready()) return;

    expect((await authorizeOn(2)).allowed).toBe(true);
    expect((await authorizeOn(2)).allowed).toBe(true);

    const revoked = await fixture!.at(
      1,
      `/session/revoke-user?${qs({
        tenantUser: tenantUserId,
        caller: hashSessionToken(generateSessionToken())
      })}`
    );

    expect(revoked.outcome).toBe("revoked");

    const after = await timedAuthorizeOnB();

    expect(after.allowed).toBe(false);
    expect(after.status).toBe(401);
    console.log(
      `session revoke on A -> B: first request after the commit ack was refused; ` +
        `B round trip ${after.ms} ms (bound: next request, no per-process session cache, ` +
        `ceiling ${REVOCATION_CEILING_MS} ms; LOCAL, indicative)`
    );
    expect(after.ms).toBeLessThanOrEqual(REVOCATION_CEILING_MS);
  }, 60_000);

  test("a session revoked by the password-reset revoke-all on A is refused by B's very next request", async () => {
    if (!ready()) return;

    expect((await authorizeOn(2)).allowed).toBe(true);

    await fixture!.at(
      1,
      `/session/revoke-identity?${qs({ identity: identityId })}`
    );

    const after = await authorizeOn(2);

    expect(after.allowed).toBe(false);
    expect(after.status).toBe(401);
  }, 60_000);
});

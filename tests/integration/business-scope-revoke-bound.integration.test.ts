/**
 * The bound on ending a business-scope assignment (ADR-0191 amendment 5, Issue
 * #2176), against a real PostgreSQL, behind `IDENTITY_ACCESS_GRANTER_BOUND_MODE`:
 * a person who is confined to some scopes may not end a live confinement of
 * anybody, themselves included, unless another one stays that ends no earlier,
 * because that lifts the confinement, now or later.
 *
 * `off` and `report` must never refuse or change the result; `enforce` refuses
 * and leaves nothing behind but its audit row.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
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
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { revokeBusinessScopeAssignment } from "../../src/modules/identity-access/application/business-scope-assignment-service";
import { runBusinessScopeExpiry } from "../../src/modules/identity-access/application/business-scope-expiry-job";
import { setTenantUserStatus } from "../../src/modules/identity-access/application/user-admin";

const TENANT = "f8888888-8888-4888-8888-888888888888";
const id = (n: number) =>
  `f8000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const REVOKER = id(1); // the revoke key tenant-wide; confined by most tests
const FREE = id(2); // the same, never confined
const OWNER = id(3); // the system owner role
const TARGET = id(4);
const SCOPED = id(5); // the revoke key only through a scoped grant

const ROLE_REVOKER = id(11);
const ROLE_OWNER = id(12);

const A = "f8aaaaaa-0000-4000-8000-0000000000aa";
const B = "f8aaaaaa-0000-4000-8000-0000000000bb";

const MODE = "IDENTITY_ACCESS_GRANTER_BOUND_MODE";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const ahead = (days: number) => ago(-days);

async function seedUser(userId: string, label: string): Promise<void> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${`Display ${label}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, ${`${label}@example.test`}, 'x') RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${userId}, ${TENANT}, ${identity[0]!.id})
  `;
}

async function seedRoleWithRevokeKey(
  roleId: string,
  code: string,
  isSystem: boolean
): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_roles (id, tenant_id, role_code, role_name, is_system)
    VALUES (${roleId}, ${TENANT}, ${code}, ${code}, ${isSystem})
  `;

  const inserted = (await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${roleId}, id FROM awcms_permissions
    WHERE module_key = 'identity_access'
      AND activity_code = 'business_scope_assignments' AND action = 'revoke'
    RETURNING role_id
  `) as unknown[];

  expect(inserted).toHaveLength(1);
}

async function seedGrant(
  userId: string,
  roleId: string,
  scopeId = TENANT
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
       effective_from)
    VALUES (${TENANT}, 'tenant_user', ${userId}, ${roleId},
            ${scopeId === TENANT ? "tenant" : "office"}, ${scopeId}, ${ago(10)})
  `;
}

type Confinement = {
  from?: Date;
  to?: Date | null;
  status?: "active" | "expired" | "revoked";
  scopeType?: string;
};

/** A scope assignment of `userId`; returns its id. */
async function confine(
  userId: string,
  scopeId: string = A,
  options: Confinement = {}
): Promise<string> {
  const status = options.status ?? "active";
  const revoked = status === "revoked";
  const rows = (await getAdminSql()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
       effective_to, granted_by_tenant_user_id, status,
       revoked_at, revoked_by_tenant_user_id, revoke_reason)
    VALUES (${TENANT}, ${userId}, ${options.scopeType ?? "office"}, ${scopeId},
            ${options.from ?? ago(10)}, ${options.to ?? null}, ${OWNER},
            ${status}, ${revoked ? new Date() : null},
            ${revoked ? OWNER : null}, ${revoked ? "ended" : null})
    RETURNING id::text AS id
  `) as { id: string }[];

  return rows[0]!.id;
}

function revoke(
  actor: string,
  assignmentId: string,
  revokeReason = "done",
  now = new Date()
) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    revokeBusinessScopeAssignment(
      tx,
      TENANT,
      actor,
      assignmentId,
      { revokeReason },
      undefined,
      now
    )
  );
}

const releases: Array<() => void> = [];

/**
 * A promise and the function that resolves it. A transaction that waits for one
 * is let go after the test in any case, so a failure does not hold up the rest.
 */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));

  releases.push(open);

  return { opened, open };
}

/** A revocation that is written but not committed until `release` is called. */
async function revokeAndHold(actor: string, assignmentId: string) {
  const { opened: held, open: release } = gate();
  const { opened: reached, open: written } = gate();
  const done = withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    const result = await revokeBusinessScopeAssignment(
      tx,
      TENANT,
      actor,
      assignmentId,
      { revokeReason: "held" }
    );

    written();
    await held;

    return result;
  });

  await Promise.race([reached, done]);

  return { done, release };
}

/** Waits until `count` statements of this database wait for a lock. */
async function untilBlocked(count: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const rows = (await getAdminSql()`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `) as { n: number }[];

    if (rows[0]!.n >= count) return;
    await Bun.sleep(25);
  }

  throw new Error(`fewer than ${count} statement(s) waited for a lock`);
}

const runExpiry = () =>
  runBusinessScopeExpiry(getRuntimeSql(), {
    correlationId: "revoke-bound-expiry",
    runId: "revoke-bound-expiry",
    dryRun: false,
    signal: new AbortController().signal
  });

async function statusOf(assignmentId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT status FROM awcms_business_scope_assignments WHERE id = ${assignmentId}
  `) as { status: string }[];

  return rows[0]!.status;
}

/** `ok`, or the reason of the refusal. */
async function outcome(actor: string, assignmentId: string): Promise<string> {
  const result = await revoke(actor, assignmentId);

  return result.ok ? "ok" : result.reason;
}

async function boundAudits() {
  return (await getAdminSql()`
    SELECT action, severity, actor_tenant_user_id::text AS actor,
           resource_type, resource_id::text AS resource_id, attributes
    FROM awcms_audit_events
    WHERE tenant_id = ${TENANT}
      AND action IN ('grant_bound_refused', 'grant_bound_would_refuse')
    ORDER BY created_at
  `) as Array<{
    action: string;
    severity: string;
    actor: string;
    resource_type: string;
    resource_id: string;
    attributes: Record<string, unknown>;
  }>;
}

/** Every row a revocation touches, and the number of audit rows. */
async function footprint() {
  const rows = (await getAdminSql()`
    SELECT
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id)::text
         FROM awcms_business_scope_assignments a) AS assignments,
      (SELECT count(*)::int FROM awcms_business_scope_assignment_events) AS events,
      (SELECT count(*)::int FROM awcms_audit_events) AS audits
  `) as Array<{ assignments: string | null; events: number; audits: number }>;

  return rows[0]!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the bound on ending a business-scope assignment (Issue #2176)", () => {
  const previous = process.env[MODE];

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'revoke-bound', 'Revoke Bound', 'active')
    `;
    await seedUser(REVOKER, "revoker");
    await seedUser(FREE, "free");
    await seedUser(OWNER, "owner");
    await seedUser(TARGET, "target");
    await seedRoleWithRevokeKey(ROLE_REVOKER, "revoker", false);
    await seedRoleWithRevokeKey(ROLE_OWNER, "owner", true);
    await seedGrant(REVOKER, ROLE_REVOKER);
    await seedGrant(FREE, ROLE_REVOKER);
    await seedGrant(OWNER, ROLE_OWNER);
    process.env[MODE] = "enforce";
  });

  afterEach(() => {
    for (const release of releases.splice(0)) release();
    if (previous === undefined) delete process.env[MODE];
    else process.env[MODE] = previous;
  });

  describe("a confined person", () => {
    test("cannot end their own last confinement: nothing written but one audit row, with no scope id", async () => {
      const own = await confine(REVOKER);
      const before = await footprint();

      expect(await outcome(REVOKER, own)).toBe("last_confinement");
      expect(await footprint()).toEqual({
        ...before,
        audits: before.audits + 1
      });

      const rows = await boundAudits();

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "grant_bound_refused",
        severity: "warning",
        actor: REVOKER,
        resource_type: "tenant_user",
        resource_id: REVOKER
      });
      expect(rows[0]!.attributes).toEqual({
        rule: "last_confinement",
        mode: "enforce",
        path: "revoke_business_scope",
        scopeType: "office"
      });
    });

    test("cannot end another person's last confinement", async () => {
      await confine(REVOKER);

      const last = await confine(TARGET, B);
      const before = await footprint();

      expect(await outcome(REVOKER, last)).toBe("last_confinement");
      expect(await footprint()).toEqual({
        ...before,
        audits: before.audits + 1
      });
      expect((await boundAudits())[0]).toMatchObject({
        actor: REVOKER,
        resource_id: TARGET
      });
    });

    test("ends any confinement but the last, of their own and of another person", async () => {
      for (const person of [REVOKER, TARGET]) {
        const first = await confine(person, A);
        const second = await confine(person, B);

        expect(await outcome(REVOKER, first)).toBe("ok");
        expect(await outcome(REVOKER, second)).toBe("last_confinement");
      }
      expect(await boundAudits()).toHaveLength(2);
    });

    test("one that ends earlier is not left in place of one that ends later", async () => {
      for (const person of [REVOKER, TARGET]) {
        const permanent = await confine(person, A);
        const dated = await confine(person, B, { to: ahead(5) });

        // A temporary cover beside a permanent one can be taken back.
        expect(await outcome(REVOKER, permanent)).toBe("last_confinement");
        expect(await outcome(REVOKER, dated)).toBe("ok");
        expect(await outcome(REVOKER, permanent)).toBe("last_confinement");
      }
    });

    test("of two with an end date, the one that ends later stays", async () => {
      await confine(REVOKER);

      const later = await confine(TARGET, A, { to: ahead(6) });
      const sooner = await confine(TARGET, B, { to: ahead(5) });

      expect(await outcome(REVOKER, later)).toBe("last_confinement");
      expect(await outcome(REVOKER, sooner)).toBe("ok");
    });

    test("one that ends at the same time is enough, also at the same scope", async () => {
      await confine(REVOKER);

      for (const to of [null, ahead(5)]) {
        const first = await confine(TARGET, A, { to });

        await confine(TARGET, A, { to });
        expect(await outcome(REVOKER, first)).toBe("ok");
        await getAdminSql()`
          DELETE FROM awcms_business_scope_assignments
          WHERE tenant_user_id = ${TARGET} AND status = 'active'
        `;
      }
    });

    test("a microsecond is a difference", async () => {
      await confine(REVOKER);

      const first = await confine(TARGET, A, { to: ahead(5) });
      const second = await confine(TARGET, B, { to: ahead(5) });
      const move = (assignmentId: string, by: string) => getAdminSql()`
        UPDATE awcms_business_scope_assignments
        SET effective_to = (
          SELECT effective_to FROM awcms_business_scope_assignments
          WHERE id = ${first}
        ) + ${by}::interval
        WHERE id = ${assignmentId}
      `;

      await move(second, "-1 microsecond");
      expect(await outcome(REVOKER, first)).toBe("last_confinement");
      await move(second, "1 microsecond");
      expect(await outcome(REVOKER, second)).toBe("last_confinement");
      expect(await outcome(REVOKER, first)).toBe("ok");
    });

    test("the clock of the database decides what has ended", async () => {
      await confine(REVOKER);

      const only = await confine(TARGET, A, { to: ahead(1) });
      const ended = await confine(TARGET, B, { to: ago(1) });
      const judged = async (assignmentId: string, now: Date) => {
        const result = await revoke(REVOKER, assignmentId, "done", now);

        return result.ok ? "ok" : result.reason;
      };

      expect(await judged(only, ahead(2))).toBe("last_confinement");
      expect(await judged(only, ago(2))).toBe("last_confinement");
      expect(await judged(ended, ago(2))).toBe("ok");
    });

    test("a holder of the tenant-wide owner role is free, for their own and for another person's", async () => {
      const own = await confine(OWNER);

      expect(await outcome(OWNER, await confine(TARGET))).toBe("ok");
      expect(await outcome(OWNER, own)).toBe("ok");
      expect(await boundAudits()).toEqual([]);
    });

    test("the owner role held through a group is the owner role", async () => {
      const admin = getAdminSql();

      await seedUser(SCOPED, "scoped");
      const last = await confine(SCOPED);

      const group = (await admin`
        INSERT INTO awcms_user_groups (tenant_id, group_code, group_name)
        VALUES (${TENANT}, 'owners', 'owners') RETURNING id
      `) as { id: string }[];

      await admin`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
        VALUES (${TENANT}, 'user_group', ${group[0]!.id}, ${ROLE_OWNER}, 'tenant', ${TENANT})
      `;
      expect(await outcome(SCOPED, last)).toBe("last_confinement");
      await admin`
        INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
        VALUES (${TENANT}, ${group[0]!.id}, ${SCOPED})
      `;
      expect(await outcome(SCOPED, last)).toBe("ok");
    });

    test("ids are compared in normalized form", async () => {
      await confine(REVOKER);

      const last = await confine(TARGET);

      expect(await outcome(REVOKER, last.toUpperCase())).toBe(
        "last_confinement"
      );
      expect(await outcome(REVOKER.toUpperCase(), last)).toBe(
        "last_confinement"
      );
    });

    test("the owner role held only at a scope is no exception", async () => {
      await seedUser(SCOPED, "scoped");
      await seedGrant(SCOPED, ROLE_REVOKER);
      await seedGrant(SCOPED, ROLE_OWNER, A);
      expect(await outcome(SCOPED, await confine(SCOPED))).toBe(
        "last_confinement"
      );
    });

    test("one that has not started counts, for the person who revokes and for the person who is left", async () => {
      await confine(REVOKER, A, { from: ahead(1) });

      const first = await confine(TARGET, A);
      const future = await confine(TARGET, B, { from: ahead(1) });

      expect(await outcome(REVOKER, first)).toBe("ok");
      expect(await outcome(REVOKER, future)).toBe("last_confinement");
    });

    test("an ended, revoked, expired or tenant-wide assignment is not a confinement that is left", async () => {
      await confine(REVOKER);
      await confine(TARGET, A, { to: ago(1) });
      await confine(TARGET, A, { status: "revoked" });
      await confine(TARGET, A, { status: "expired", to: ago(1) });
      await confine(TARGET, TENANT, { scopeType: "tenant" });
      // Nor is one that another person holds.
      await confine(FREE, B);

      expect(await outcome(REVOKER, await confine(TARGET, B))).toBe(
        "last_confinement"
      );
    });

    test("an assignment that confines nobody any more can be closed", async () => {
      await confine(REVOKER);

      const ended = await confine(TARGET, A, { to: ago(1) });
      const tenantWide = await confine(TARGET, TENANT, {
        scopeType: "tenant"
      });

      expect(await outcome(REVOKER, ended)).toBe("ok");
      expect(await outcome(REVOKER, tenantWide)).toBe("ok");
      // Also beside a single confinement that stays.
      await confine(TARGET, A);
      expect(
        await outcome(REVOKER, await confine(TARGET, B, { to: ago(1) }))
      ).toBe("ok");
      expect(await boundAudits()).toEqual([]);
    });

    test("a person whose revoke key is not tenant-wide counts as confined", async () => {
      await seedUser(SCOPED, "scoped");
      await seedGrant(SCOPED, ROLE_REVOKER, A);
      expect(await outcome(SCOPED, await confine(TARGET))).toBe(
        "last_confinement"
      );
    });
  });

  test("a person who is not confined ends the last confinement of anybody", async () => {
    expect(await outcome(FREE, await confine(TARGET))).toBe("ok");
    expect(await outcome(FREE, await confine(REVOKER))).toBe("ok");
    // Their own confinement is over, so they are free again.
    await confine(FREE, A, { to: ago(1) });
    await confine(FREE, B, { status: "revoked" });
    expect(await outcome(FREE, await confine(TARGET))).toBe("ok");
    expect(await boundAudits()).toEqual([]);
  });

  test("deactivating and reactivating a person ends no assignment, and neither does an office that is gone", async () => {
    // No office row exists for any scope of this file.
    const last = await confine(TARGET);

    await confine(REVOKER);
    for (const status of ["inactive", "active"] as const) {
      const changed = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        setTenantUserStatus(tx, TENANT, FREE, TARGET, status)
      );

      expect(changed.outcome).toBe("updated");
    }
    expect(await outcome(REVOKER, last)).toBe("last_confinement");
  });

  test.each([
    ["permanent", null],
    ["with the same end date", ahead(5)]
  ])(
    "two revocations at the same moment cannot take the last two (%s)",
    async (_, to) => {
      await confine(REVOKER);

      const first = await confine(TARGET, A, { to });
      const second = await confine(TARGET, B, { to });
      const one = await revokeAndHold(REVOKER, first);
      const two = revoke(REVOKER, second, "two");
      const early = await Promise.race([
        two.then(() => "answered"),
        Bun.sleep(400).then(() => "waiting")
      ]);

      one.release();

      expect((await one.done).ok).toBe(true);
      expect(await two).toEqual({ ok: false, reason: "last_confinement" });
      expect(early).toBe("waiting");
    }
  );

  test("a confinement that ends while the revocation waits confines nobody", async () => {
    await confine(REVOKER);

    const last = await confine(TARGET);
    const admin = getAdminSql();
    const { opened: held, open: release } = gate();
    const { opened: reached, open: locked } = gate();

    await admin`
      UPDATE awcms_business_scope_assignments
      SET effective_to = clock_timestamp() + interval '3 seconds'
      WHERE id = ${last}
    `;

    const blocker = admin.begin(async (tx) => {
      await tx`SELECT 1 FROM awcms_business_scope_assignments WHERE id = ${last} FOR UPDATE`;
      locked();
      await held;
    });

    await reached;

    const waiting = outcome(REVOKER, last);

    await untilBlocked(1);
    for (;;) {
      const rows = (await admin`
        SELECT effective_to <= clock_timestamp() AS ended
        FROM awcms_business_scope_assignments WHERE id = ${last}
      `) as { ended: boolean }[];

      if (rows[0]!.ended) break;
      await Bun.sleep(50);
    }
    release();
    await blocker;
    expect(await waiting).toBe("ok");
    expect(await boundAudits()).toEqual([]);
  });

  test("a revocation by somebody who is free at the same moment is seen", async () => {
    await confine(REVOKER);

    const first = await confine(TARGET, A);
    const second = await confine(TARGET, B);
    const free = await revokeAndHold(FREE, first);
    const confined = revoke(REVOKER, second);

    await untilBlocked(1);
    free.release();

    expect((await free.done).ok).toBe(true);
    expect(await confined).toEqual({ ok: false, reason: "last_confinement" });
    expect(await statusOf(second)).toBe("active");
  });

  test("the expiry job at the same moment: what it ends is not counted as left", async () => {
    await confine(REVOKER);

    const open = await confine(TARGET, A);
    const ending = await confine(TARGET, B, { to: ago(1) });
    const { opened: held, open: release } = gate();
    const { opened: reached, open: locked } = gate();
    // Stops the job after it has changed the row and before it commits.
    const blocker = getAdminSql().begin(async (tx) => {
      await tx`LOCK TABLE awcms_business_scope_assignment_events IN SHARE ROW EXCLUSIVE MODE`;
      locked();
      await held;
    });

    await reached;

    const job = runExpiry();

    await untilBlocked(1);

    // The clock of the host says that the second one has not ended yet.
    const revocation = revoke(REVOKER, open, "done", ago(2));
    const early = await Promise.race([
      revocation.then(() => "answered"),
      Bun.sleep(5_000).then(() => "waiting")
    ]);

    release();
    await blocker;

    expect((await job).assignmentsExpired).toBe(1);
    expect(await revocation).toEqual({ ok: false, reason: "last_confinement" });
    expect(early).toBe("answered");
    expect(await statusOf(open)).toBe("active");
    expect(await statusOf(ending)).toBe("expired");
  });

  test("the expiry job leaves an ended assignment that is being revoked", async () => {
    await confine(REVOKER);

    const ended = await confine(TARGET, A, { to: ago(1) });
    const revocation = await revokeAndHold(REVOKER, ended);
    const job = runExpiry();

    await untilBlocked(1);
    revocation.release();

    expect((await revocation.done).ok).toBe(true);
    expect((await job).assignmentsExpired).toBe(0);
    expect(await statusOf(ended)).toBe("revoked");
  });

  describe("the switch", () => {
    test("off, report and the default give the same result as before the rule", async () => {
      const seen: string[] = [];

      await confine(REVOKER);

      for (const mode of ["off", "report", undefined]) {
        if (mode === undefined) delete process.env[MODE];
        else process.env[MODE] = mode;

        const last = await confine(TARGET);
        const before = await footprint();
        const result = await revoke(REVOKER, last);
        const after = await footprint();

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        seen.push(
          JSON.stringify([
            result.assignment.status,
            result.assignment.revokedByTenantUserId,
            result.assignment.revokeReason,
            after.events - before.events
          ])
        );
        expect(after.audits - before.audits).toBe(mode === "off" ? 1 : 2);
      }

      expect(new Set(seen).size).toBe(1);

      const rows = await boundAudits();

      expect(rows.map((row) => row.action)).toEqual([
        "grant_bound_would_refuse",
        "grant_bound_would_refuse"
      ]);
      expect(rows[0]!.attributes).toEqual({
        rule: "last_confinement",
        mode: "report",
        path: "revoke_business_scope",
        scopeType: "office"
      });
    });

    test("an unknown value fails closed", async () => {
      process.env[MODE] = "enforced";
      expect(await outcome(REVOKER, await confine(REVOKER))).toBe(
        "last_confinement"
      );
    });
  });

  test("a missing reason, an unknown id and an ended assignment answer first and are not audited as a bound", async () => {
    const own = await confine(REVOKER);
    const blank = await revoke(REVOKER, own, " ");

    expect(blank.ok ? "ok" : blank.reason).toBe("validation");
    expect(await outcome(REVOKER, id(99))).toBe("not_found");
    expect(
      await outcome(REVOKER, await confine(TARGET, A, { status: "revoked" }))
    ).toBe("already_revoked");
    expect(await boundAudits()).toEqual([]);
  });
});

/**
 * Issue #1918 / `sql/710` — a legal hold cannot be deleted or rewritten by
 * `awcms_app` (a gate for ADR-0185 S5).
 *
 * Every refusal here is proved as a REAL `awcms_app` LOGIN (not `SET ROLE` from a
 * superuser: a privilege is not visible to a source test) and, where the guard is
 * a trigger that must bind EVERY role, as the superuser and the table owner too.
 * Each control is then BROKEN on purpose (the revoked DELETE granted back, the
 * trigger disabled, dropped, or replaced by a hollow body) and the test requires
 * the failure to be visible: a control with no test that goes red when the control
 * is broken has not been tested.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleActivated,
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getOwnerSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import {
  createLegalHold,
  fetchActiveLegalHoldsForPlanning,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { probeLegalHoldIntegrity } from "../../scripts/lib/legal-hold-integrity-probe";
import {
  LEGAL_HOLD_GUARD_TRIGGERS,
  pinTriggerFunction
} from "../../scripts/security-readiness";

const TENANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACTOR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TABLE = "awcms_data_lifecycle_legal_holds";
const TRIGGER = "awcms_data_lifecycle_legal_hold_guard";

const suite = integrationEnabled ? describe : describe.skip;

type Failure = Error & { errno?: string; code?: string };

function sqlstate(error: Error): string {
  const failure = error as Failure;

  return String(failure.errno ?? failure.code ?? "");
}

const validHoldInput = (descriptorKey: string | null) => ({
  descriptorKey,
  scopeDescription: "Preserve data for an ongoing legal matter.",
  reason: "Litigation hold opened 2026-12 — do not purge.",
  authorityReference: "Court order 2026-12-CV-001",
  endsAt: null
});

async function seed(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT_A}, 'lh-a', 'LH A', 'active'),
           (${TENANT_B}, 'lh-b', 'LH B', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
}

/** A hold created the way the application creates it: as the real `awcms_app` login. */
async function appCreatesHold(
  descriptorKey: string | null = "identity_access.sessions"
): Promise<string> {
  resetDatabaseCircuitBreakerForTests();

  const created = await withTenantOrThrow(getAppRoleSql(), TENANT_A, (tx) =>
    createLegalHold(tx, TENANT_A, ACTOR, validHoldInput(descriptorKey))
  );

  if (created instanceof Response || !created.ok) {
    throw new Error("createLegalHold unexpectedly failed");
  }

  return created.hold.id;
}

/** `statement` as the real `awcms_app` login, in tenant A's context. */
function asApp(
  statement: (tx: Bun.TransactionSQL) => Promise<unknown>
): Promise<unknown> {
  // Refusals are DATABASE errors the circuit breaker counts; a run of expected
  // refusals must not open it and turn the next statement into DATABASE_BUSY.
  resetDatabaseCircuitBreakerForTests();

  return withTenantOrThrow(getAppRoleSql(), TENANT_A, statement);
}

suite("legal-hold integrity (#1918, sql/710)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await seed();
  });

  test("catalogue: awcms_app keeps SELECT/INSERT/UPDATE and loses DELETE; the worker stays read-only", async () => {
    if (!appRoleActivated) return;

    const rows = (await getAdminSql()`
      SELECT
        has_table_privilege('awcms_app', ${TABLE}, 'SELECT') AS app_sel,
        has_table_privilege('awcms_app', ${TABLE}, 'INSERT') AS app_ins,
        has_table_privilege('awcms_app', ${TABLE}, 'UPDATE') AS app_upd,
        has_table_privilege('awcms_app', ${TABLE}, 'DELETE') AS app_del,
        has_table_privilege('awcms_app', ${TABLE}, 'TRUNCATE') AS app_trunc,
        has_table_privilege('awcms_worker', ${TABLE}, 'SELECT') AS wk_sel,
        has_table_privilege('awcms_worker', ${TABLE}, 'INSERT') AS wk_ins,
        has_table_privilege('awcms_worker', ${TABLE}, 'UPDATE') AS wk_upd,
        has_table_privilege('awcms_worker', ${TABLE}, 'DELETE') AS wk_del
    `) as Record<string, boolean>[];

    expect(rows[0]).toEqual({
      app_sel: true,
      app_ins: true,
      app_upd: true,
      app_del: false,
      app_trunc: false,
      wk_sel: true,
      wk_ins: false,
      wk_upd: false,
      wk_del: false
    });
  });

  test("the application's own paths still work as awcms_app: create, list, release, and a released hold stops guarding", async () => {
    if (!appRoleActivated) return;

    const id = await appCreatesHold();
    const app = getAppRoleSql();

    const active = await withTenantOrThrow(app, TENANT_A, (tx) =>
      fetchActiveLegalHoldsForPlanning(tx, TENANT_A)
    );

    if (active instanceof Response) throw new Error("unexpected 503");
    expect(active.map((hold) => hold.id)).toEqual([id]);

    const released = await withTenantOrThrow(app, TENANT_A, (tx) =>
      releaseLegalHold(tx, TENANT_A, ACTOR, id, {
        releaseReason: "The matter is closed."
      })
    );

    if (released instanceof Response || !released.ok) {
      throw new Error("releaseLegalHold unexpectedly failed");
    }
    expect(released.hold.status).toBe("released");
    expect(released.hold.releasedAt).toBeInstanceOf(Date);

    const after = await withTenantOrThrow(app, TENANT_A, (tx) =>
      fetchActiveLegalHoldsForPlanning(tx, TENANT_A)
    );

    if (after instanceof Response) throw new Error("unexpected 503");
    expect(after).toEqual([]);

    // A second release is the service's own "already released", not a guard error.
    const again = await withTenantOrThrow(app, TENANT_A, (tx) =>
      releaseLegalHold(tx, TENANT_A, ACTOR, id, {
        releaseReason: "Released twice."
      })
    );

    if (again instanceof Response) throw new Error("unexpected 503");
    expect(again).toEqual({ ok: false, reason: "already_released" });
  });

  test("as awcms_app: DELETE and TRUNCATE of a hold are refused with 42501 and the row survives", async () => {
    if (!appRoleActivated) return;

    const id = await appCreatesHold();

    for (const [verb, run] of [
      [
        "DELETE of an active hold",
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_data_lifecycle_legal_holds WHERE id = ${id}`
      ],
      [
        "DELETE of every hold",
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_data_lifecycle_legal_holds`
      ],
      [
        "TRUNCATE",
        (tx: Bun.TransactionSQL) =>
          tx.unsafe("TRUNCATE awcms_data_lifecycle_legal_holds")
      ]
    ] as const) {
      const error = await assertRejected(
        asApp(run as (tx: Bun.TransactionSQL) => Promise<unknown>),
        verb
      );

      expect(sqlstate(error), verb).toBe("42501");
    }

    const survivors = (await getAdminSql()`
      SELECT status FROM awcms_data_lifecycle_legal_holds WHERE id = ${id}
    `) as { status: string }[];

    expect(survivors).toEqual([{ status: "active" }]);
  });

  test("as awcms_app: no column of an ACTIVE hold can be rewritten (55000), the hold keeps guarding", async () => {
    if (!appRoleActivated) return;

    const id = await appCreatesHold();

    for (const [column, value] of [
      ["descriptor_key", "'identity_access.users'"],
      ["descriptor_key", "NULL"],
      ["starts_at", "now() - interval '9 days'"],
      ["ends_at", "now() - interval '1 day'"],
      ["ends_at", "now() + interval '400 days'"],
      ["scope_description", "'rewritten'"],
      ["reason", "'rewritten'"],
      ["authority_reference", "'rewritten'"],
      ["authority_metadata", `'{"x":1}'::jsonb`],
      ["requested_by", "gen_random_uuid()"],
      ["approved_by", "gen_random_uuid()"],
      ["approved_at", "now()"],
      ["tenant_id", `'${TENANT_B}'::uuid`],
      ["id", "gen_random_uuid()"],
      ["created_at", "now() - interval '1 year'"]
    ] as const) {
      const error = await assertRejected(
        asApp((tx) =>
          tx.unsafe(`UPDATE ${TABLE} SET ${column} = ${value} WHERE id = $1`, [
            id
          ])
        ),
        `moving ${column} of an active hold`
      );

      expect(sqlstate(error), `${column} = ${value}`).toBe("55000");
    }

    const row = (await getAdminSql()`
      SELECT descriptor_key, status, ends_at FROM awcms_data_lifecycle_legal_holds
      WHERE id = ${id}
    `) as { descriptor_key: string; status: string; ends_at: Date | null }[];

    expect(row).toEqual([
      {
        descriptor_key: "identity_access.sessions",
        status: "active",
        ends_at: null
      }
    ]);
  });

  test("as awcms_app: a release must be complete and stamped by the database clock, and may carry no other change", async () => {
    if (!appRoleActivated) return;

    const id = await appCreatesHold();
    const release = (extra: string, releasedAt = "now()", by = "$2::uuid") =>
      asApp((tx) =>
        tx.unsafe(
          `UPDATE ${TABLE} SET status = 'released', released_by = ${by},
             released_at = ${releasedAt}, release_reason = 'closed'${extra}
           WHERE id = $1`,
          by.includes("$2") ? [id, ACTOR] : [id]
        )
      );

    expect(
      sqlstate(
        await assertRejected(
          release("", "now() - interval '90 days'"),
          "a forged released_at"
        )
      )
    ).toBe("55000");
    expect(
      sqlstate(
        await assertRejected(
          release("", "now() + interval '90 days'"),
          "a future released_at"
        )
      )
    ).toBe("55000");
    expect(
      sqlstate(
        await assertRejected(
          release(", descriptor_key = 'identity_access.users'"),
          "a release that moves the scope"
        )
      )
    ).toBe("55000");
    expect(
      sqlstate(
        await assertRejected(
          release(", ends_at = now() - interval '1 day'"),
          "a release that moves the clock"
        )
      )
    ).toBe("55000");
    expect(
      sqlstate(
        await assertRejected(
          release("", "now()", "NULL"),
          "a release with no releaser"
        )
      )
    ).toBe("55000");

    const stillActive = (await getAdminSql()`
      SELECT status FROM awcms_data_lifecycle_legal_holds WHERE id = ${id}
    `) as { status: string }[];

    expect(stillActive).toEqual([{ status: "active" }]);

    await release("");

    const after = (await getAdminSql()`
      SELECT status, released_by, release_reason FROM awcms_data_lifecycle_legal_holds
      WHERE id = ${id}
    `) as { status: string; released_by: string; release_reason: string }[];

    expect(after).toEqual([
      { status: "released", released_by: ACTOR, release_reason: "closed" }
    ]);
  });

  test("as awcms_app: a released hold is final — it cannot be revived, re-stamped or edited", async () => {
    if (!appRoleActivated) return;

    const id = await appCreatesHold();

    resetDatabaseCircuitBreakerForTests();
    const released = await withTenantOrThrow(getAppRoleSql(), TENANT_A, (tx) =>
      releaseLegalHold(tx, TENANT_A, ACTOR, id, {
        releaseReason: "The matter is closed."
      })
    );

    if (released instanceof Response || !released.ok) {
      throw new Error("the setup release unexpectedly failed");
    }

    for (const [label, assignment] of [
      [
        "reviving",
        "status = 'active', released_by = NULL, released_at = NULL, release_reason = NULL"
      ],
      ["rewriting the release reason", "release_reason = 'rewritten'"],
      [
        "re-stamping the release time",
        "released_at = now() - interval '2 days'"
      ],
      ["moving the descriptor", "descriptor_key = NULL"],
      ["shortening the clock", "ends_at = now() - interval '1 day'"],
      ["touching updated_at", "updated_at = now()"]
    ] as const) {
      const error = await assertRejected(
        asApp((tx) =>
          tx.unsafe(`UPDATE ${TABLE} SET ${assignment} WHERE id = $1`, [id])
        ),
        label
      );

      expect(sqlstate(error), label).toBe("55000");
    }

    const stillReleased = (await getAdminSql()`
      SELECT status FROM awcms_data_lifecycle_legal_holds WHERE id = ${id}
    `) as { status: string }[];

    expect(stillReleased).toEqual([{ status: "released" }]);
  });

  test("the trigger binds the superuser and the table owner too, not only awcms_app", async () => {
    if (!appRoleActivated) return;

    const id = await appCreatesHold();

    for (const [who, db] of [
      ["superuser", getAdminSql()],
      ["table owner", getOwnerSql()]
    ] as const) {
      // The owner is subject to FORCE RLS: give it tenant context.
      const run = (statement: string): Promise<unknown> =>
        db.begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
          await tx.unsafe(statement, [id]);
        });

      const moved = await assertRejected(
        run(
          `UPDATE ${TABLE} SET descriptor_key = 'identity_access.users' WHERE id = $1`
        ),
        `${who} moving descriptor_key`
      );

      expect(sqlstate(moved), who).toBe("55000");

      const ended = await assertRejected(
        run(
          `UPDATE ${TABLE} SET ends_at = now() + interval '1 day' WHERE id = $1`
        ),
        `${who} setting ends_at`
      );

      expect(sqlstate(ended), who).toBe("55000");
    }
  });

  test("MUTATION: the DELETE privilege granted back is caught — a real awcms_app login erases the hold and the probe reports it", async () => {
    if (!appRoleActivated) return;

    const admin = getAdminSql();

    expect(await probeLegalHoldIntegrity(admin)).toEqual([]);

    await admin.unsafe(`GRANT DELETE ON ${TABLE} TO awcms_app`);
    try {
      const probe = await probeLegalHoldIntegrity(admin);

      expect(probe?.join("; ")).toContain(
        "deleting an active hold: was allowed"
      );
      expect(probe?.join("; ")).toContain(
        "deleting a released hold: was allowed"
      );

      const id = await appCreatesHold();

      await asApp(
        (tx) =>
          tx`DELETE FROM awcms_data_lifecycle_legal_holds WHERE id = ${id}`
      );

      const gone = (await admin`
        SELECT count(*)::int AS n FROM awcms_data_lifecycle_legal_holds WHERE id = ${id}
      `) as { n: number }[];

      expect(gone[0]!.n).toBe(0);
    } finally {
      await admin.unsafe(`REVOKE DELETE ON ${TABLE} FROM awcms_app`);
    }

    expect(await probeLegalHoldIntegrity(admin)).toEqual([]);
  });

  test("MUTATION: with the trigger disabled, dropped or hollowed out, an awcms_app rewrite succeeds and BOTH the pin and the probe turn red", async () => {
    if (!appRoleActivated) return;

    const admin = getAdminSql();
    const pin = LEGAL_HOLD_GUARD_TRIGGERS[0]!;

    expect(await pinTriggerFunction(admin, pin)).toBeNull();

    const rewriteSucceeds = async (): Promise<boolean> => {
      const id = await appCreatesHold();

      try {
        await asApp(
          (tx) =>
            tx`UPDATE awcms_data_lifecycle_legal_holds
               SET descriptor_key = 'identity_access.users' WHERE id = ${id}`
        );

        return true;
      } catch {
        return false;
      }
    };

    expect(await rewriteSucceeds()).toBe(false);

    const mutations: [string, string[], string[]][] = [
      [
        "DISABLE TRIGGER",
        [`ALTER TABLE ${TABLE} DISABLE TRIGGER ${TRIGGER}`],
        [`ALTER TABLE ${TABLE} ENABLE TRIGGER ${TRIGGER}`]
      ],
      [
        "ENABLE REPLICA TRIGGER",
        [`ALTER TABLE ${TABLE} ENABLE REPLICA TRIGGER ${TRIGGER}`],
        [`ALTER TABLE ${TABLE} ENABLE TRIGGER ${TRIGGER}`]
      ],
      [
        "hollow function body",
        [
          `CREATE OR REPLACE FUNCTION ${TRIGGER}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN NEW; END; $$`
        ],
        []
      ]
    ];

    // The reviewed function body, to restore after the hollow mutation.
    const original = (await admin`
      SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.proname = ${TRIGGER}
    `) as { def: string }[];

    for (const [label, apply, restore] of mutations) {
      for (const statement of apply) await admin.unsafe(statement);
      try {
        expect(
          await rewriteSucceeds(),
          `${label}: the rewrite must now succeed`
        ).toBe(true);
        expect(await pinTriggerFunction(admin, pin), label).not.toBeNull();
        expect(
          (await probeLegalHoldIntegrity(admin))?.length ?? 0,
          `${label}: the probe must report`
        ).toBeGreaterThan(0);
      } finally {
        for (const statement of restore) await admin.unsafe(statement);
        if (label === "hollow function body") {
          await admin.unsafe(original[0]!.def);
        }
      }
      expect(
        await pinTriggerFunction(admin, pin),
        `${label} restored`
      ).toBeNull();
      expect(await probeLegalHoldIntegrity(admin), `${label} restored`).toEqual(
        []
      );
    }

    // DROP TRIGGER, then re-create it from the migration's own statement.
    await admin.unsafe(`DROP TRIGGER ${TRIGGER} ON ${TABLE}`);
    try {
      expect(await rewriteSucceeds()).toBe(true);
      expect(await pinTriggerFunction(admin, pin)).toContain("missing");
      expect(
        (await probeLegalHoldIntegrity(admin))?.length ?? 0
      ).toBeGreaterThan(0);
    } finally {
      await admin.unsafe(
        `CREATE TRIGGER ${TRIGGER} BEFORE UPDATE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION ${TRIGGER}()`
      );
    }
    expect(await pinTriggerFunction(admin, pin)).toBeNull();
    expect(await probeLegalHoldIntegrity(admin)).toEqual([]);
  });

  test("MUTATION: a guard that loosens one rule is caught by the probe (forged release time, revival)", async () => {
    if (!appRoleActivated) return;

    const admin = getAdminSql();
    const original = (await admin`
      SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.proname = ${TRIGGER}
    `) as { def: string }[];
    const def = original[0]!.def;

    const loosened: [string, string, string][] = [
      [
        "released_at no longer pinned to now()",
        "OR NEW.released_at IS DISTINCT FROM now()",
        ""
      ],
      [
        "a released hold may be edited",
        "IF OLD.status = 'released' THEN",
        "IF false THEN"
      ],
      [
        "an active hold may be edited freely",
        "OR (to_jsonb(NEW) - 'updated_at'::text) IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at'::text)",
        ""
      ]
    ];

    for (const [label, from, to] of loosened) {
      expect(def, `${label}: the migration text changed`).toContain(from);
      await admin.unsafe(def.replace(from, to));
      try {
        const probe = await probeLegalHoldIntegrity(admin);

        expect(probe?.length ?? 0, label).toBeGreaterThan(0);
        expect(
          await pinTriggerFunction(admin, LEGAL_HOLD_GUARD_TRIGGERS[0]!),
          label
        ).not.toBeNull();
      } finally {
        await admin.unsafe(def);
      }
    }
    expect(await probeLegalHoldIntegrity(admin)).toEqual([]);
  });

  test("the worker role (retention jobs) reads holds and cannot write them", async () => {
    if (!workerRoleActivated || !appRoleActivated) return;

    const id = await appCreatesHold();
    const worker = getWorkerRoleSql();

    const read = await withTenantOrThrow(worker, TENANT_A, async (tx) => {
      const rows = (await tx`
        SELECT id FROM awcms_data_lifecycle_legal_holds WHERE status = 'active'
      `) as { id: string }[];

      return rows.map((row) => row.id);
    });

    expect(read).toEqual([id]);

    for (const statement of [
      `UPDATE ${TABLE} SET updated_at = now()`,
      `DELETE FROM ${TABLE}`
    ]) {
      const error = await assertRejected(
        withTenantOrThrow(worker, TENANT_A, (tx) => tx.unsafe(statement)),
        statement
      );

      expect(sqlstate(error), statement).toBe("42501");
    }
  });
});

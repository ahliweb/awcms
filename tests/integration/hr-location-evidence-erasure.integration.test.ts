/**
 * Issue #2402 - a granted erasure request deletes the person's location verdicts,
 * run as the real `awcms_app` role with FORCE RLS on. `approve` does what the
 * decide route does: the claim and the erasure in one transaction. The route
 * itself is covered in `hr-geolocation-evidence.integration.test.ts`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import { readFileSync } from "node:fs";

import {
  appRoleActivated,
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
import { checkHrLocationEvidenceErasure } from "../../scripts/security-readiness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { listModules } from "../../src/modules";
import {
  createLegalHold,
  fetchActiveLegalHoldsForPlanning,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  findSubjectErasureBlock,
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure
} from "../../src/modules/data-lifecycle/application/subject-data-executor";
import {
  claimPendingErasure,
  createErasureRequest,
  resolveSubject
} from "../../src/modules/data-lifecycle/application/subject-request-service";
import {
  buildSubjectPlan,
  erasureTargets
} from "../../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../src/modules/data-lifecycle/domain/subject-data-registry";
import {
  descriptorsForScope,
  type SubjectRequestScopeKey
} from "../../src/modules/data-lifecycle/domain/subject-request-scope";

const TENANT_A = "a2402000-0000-4000-8000-00000000000a";
const TENANT_B = "a2402000-0000-4000-8000-00000000000b";
const TABLE = "awcms_hr_attendance_location_evidence";
const DESCRIPTOR_KEY = "hr_workforce.attendance_location_evidence";

type Person = { userId: string; profileId: string };

async function seedPerson(tenantId: string, tag: string): Promise<Person> {
  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Person ${tag}`}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile!.id}, ${`${tag}@example.test`}, 'x') RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity!.id}) RETURNING id
  `) as { id: string }[];

  return { userId: user!.id, profileId: profile!.id };
}

async function employ(
  tenantId: string,
  person: Person,
  employeeNo: string,
  state: "current" | "ended" | "deleted" = "current"
): Promise<string> {
  const id = crypto.randomUUID();

  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_hr_employments
        (id, tenant_id, profile_id, tenant_user_id, employee_no, hired_on,
         terminated_on, deleted_at)
      VALUES (${id}, ${tenantId}, ${person.profileId},
              ${state === "current" ? person.userId : null}, ${employeeNo},
              '2026-01-01', ${state === "ended" ? "2026-06-01" : null},
              ${state === "deleted" ? new Date() : null})
    `;
  });

  return id;
}

/** One clock-in and its verdict. The guards of the feature have their own tests. */
async function seedVerdict(
  tenantId: string,
  employmentId: string
): Promise<void> {
  const eventId = crypto.randomUUID();

  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_hr_attendance_events
        (id, tenant_id, employment_id, kind, occurred_at, source, client_event_key)
      VALUES (${eventId}, ${tenantId}, ${employmentId}, 'clock_in', now(), 'self',
              ${eventId})
    `;
    await insertVerdict(tx, tenantId, employmentId, eventId);
  });
}

async function insertVerdict(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string,
  eventId: string
): Promise<void> {
  await tx`
    INSERT INTO awcms_hr_attendance_location_evidence
      (tenant_id, event_id, employment_id, verdict, distance_band,
       accuracy_band, geofence_id, rule_version, evaluated_at)
    VALUES (${tenantId}, ${eventId}, ${employmentId}, 'outside', 'lt_250m',
            'lt_25m', ${crypto.randomUUID()}, 1, now())
  `;
}

async function countRows(table: string, employmentId?: string) {
  const rows = (await getAdminSql().unsafe(
    `SELECT count(*)::int AS n FROM ${table}` +
      (employmentId ? ` WHERE employment_id = '${employmentId}'` : "")
  )) as { n: number }[];

  return rows[0]!.n;
}

const inTenant = <T>(
  tenantId: string,
  run: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getAppRoleSql(), tenantId, run);

async function planFor(
  tx: Bun.SQL,
  person: Person,
  scope: SubjectRequestScopeKey = "full"
) {
  const resolution = await resolveSubject(tx, TENANT_A, person.userId);

  if (!resolution.resolved) throw new Error("subject did not resolve");

  return buildSubjectPlan(
    descriptorsForScope(collectSubjectDataDescriptors(listModules()), scope),
    resolution.subject
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("a granted erasure request deletes location verdicts (#2402)", () => {
  let alice: Person;
  let bob: Person;
  let maker: Person;
  let checker: Person;
  let aliceCurrent = "";
  let aliceEnded = "";
  let aliceDeleted = "";
  let bobEmployment = "";

  beforeAll(async () => {
    await setupIntegrationDatabase();

    if (!appRoleActivated) {
      throw new Error("awcms_app cannot log in: nothing would be proven.");
    }
  }, 60_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  }, 60_000);

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'geo-era-a', 'Geo A'), (${TENANT_B}, 'geo-era-b', 'Geo B')
    `;
    alice = await seedPerson(TENANT_A, "alice");
    bob = await seedPerson(TENANT_A, "bob");
    maker = await seedPerson(TENANT_A, "maker");
    checker = await seedPerson(TENANT_A, "checker");
    aliceCurrent = await employ(TENANT_A, alice, "E-1");
    aliceEnded = await employ(TENANT_A, alice, "E-2", "ended");
    aliceDeleted = await employ(TENANT_A, alice, "E-3", "deleted");
    bobEmployment = await employ(TENANT_A, bob, "E-4");
    await seedVerdict(TENANT_A, aliceCurrent);
    await seedVerdict(TENANT_A, aliceCurrent);
    await seedVerdict(TENANT_A, aliceEnded);
    await seedVerdict(TENANT_A, aliceDeleted);
    await seedVerdict(TENANT_A, bobEmployment);
  });

  const request = (tx: Bun.SQL, person: Person) =>
    createErasureRequest(tx, TENANT_A, {
      subjectTenantUserId: person.userId,
      reason: "The person asked for it.",
      requestedBy: maker.userId,
      correlationId: null
    });

  const claim = (tx: Bun.SQL, requestId: string, approved = true) =>
    claimPendingErasure(tx, TENANT_A, requestId, checker.userId, {
      approved,
      reason: "Decided in the test."
    });

  /** The claim and the erasure, as the decide route runs them. */
  async function approveIn(
    tx: Bun.TransactionSQL,
    person: Person,
    requestId: string
  ) {
    const plan = await planFor(tx, person);
    const claimed = await claim(tx, requestId);

    if (!claimed.claimed) throw new Error(claimed.reason);

    const tables = erasureTargets(plan).map((entry) => entry.tableName);

    return runSubjectErasure(
      tx,
      TENANT_A,
      plan,
      await loadColumnTypes(tx, tables),
      await loadUniqueColumns(tx, tables),
      { revokedByTenantUserId: checker.userId }
    );
  }

  /** Calls the database function as the application does, without the eraser. */
  async function callFunction(
    tx: Bun.SQL,
    person: Person,
    tenantId = TENANT_A
  ): Promise<number> {
    const rows = (await tx`
      SELECT awcms_hr_erase_subject_location_evidence(
        ${tenantId}::uuid, ${person.userId}::uuid) AS n
    `) as { n: number }[];

    return rows[0]!.n;
  }

  async function sqlState(run: () => Promise<unknown>): Promise<string> {
    try {
      await run();
    } catch (error) {
      return error instanceof Bun.SQL.PostgresError
        ? (error.errno ?? "none")
        : String(error);
    }

    return "accepted";
  }

  async function hold(descriptorKey: string | null): Promise<string> {
    const created = await inTenant(TENANT_A, (tx) =>
      createLegalHold(tx, TENANT_A, checker.userId, {
        descriptorKey,
        scopeDescription: "Preserve attendance evidence for a dispute.",
        reason: "Dispute opened over a disputed clock-in.",
        authorityReference: "Case 2026-GEO-001",
        endsAt: null
      })
    );

    if (!created.ok) throw new Error(JSON.stringify(created));

    return created.hold.id;
  }

  test("every employment of the person, ended and deleted ones too, and nobody else's", async () => {
    // The same person's data in another tenant is another tenant's to erase.
    const elsewhere = await seedPerson(TENANT_B, "alice");
    await seedVerdict(TENANT_B, await employ(TENANT_B, elsewhere, "E-1"));

    const result = await inTenant(TENANT_A, async (tx) =>
      approveIn(tx, alice, (await request(tx, alice)).id)
    );

    expect(result.outcomes.filter((o) => o.key === DESCRIPTOR_KEY)).toEqual([
      {
        key: DESCRIPTOR_KEY,
        tableName: TABLE,
        erasure: "hard_delete",
        rowsAffected: 4
      }
    ]);
    for (const employment of [aliceCurrent, aliceEnded, aliceDeleted]) {
      expect(await countRows(TABLE, employment)).toBe(0);
    }
    expect(await countRows(TABLE, bobEmployment)).toBe(1);
    expect(await countRows(TABLE)).toBe(2);
    // The clock-ins are work records and stay.
    expect(await countRows("awcms_hr_attendance_events")).toBe(6);
  });

  test("a person without verdicts is erased as before, with a count of zero", async () => {
    const result = await inTenant(TENANT_A, async (tx) =>
      approveIn(tx, maker, (await requestBy(tx, maker, bob)).id)
    );

    expect(
      result.outcomes.find((o) => o.key === DESCRIPTOR_KEY)?.rowsAffected
    ).toBe(0);
    expect(await countRows(TABLE)).toBe(5);
  });

  const requestBy = (tx: Bun.SQL, person: Person, by: Person) =>
    createErasureRequest(tx, TENANT_A, {
      subjectTenantUserId: person.userId,
      reason: "The person asked for it.",
      requestedBy: by.userId,
      correlationId: null
    });

  test("a failure after the deletion brings the verdicts and the pending request back", async () => {
    const requestId = await inTenant(
      TENANT_A,
      async (tx) => (await request(tx, alice)).id
    );

    expect(
      await sqlState(() =>
        inTenant(TENANT_A, async (tx) => {
          await approveIn(tx, alice, requestId);
          throw new Error("something later failed");
        })
      )
    ).toContain("something later failed");

    expect(await countRows(TABLE)).toBe(5);
    expect(
      (await getAdminSql()`
        SELECT status FROM awcms_subject_requests WHERE id = ${requestId}
      `) as unknown
    ).toEqual([{ status: "pending_approval" }]);
  });

  describe("the database asks for the approved request itself", () => {
    const refusedWith = (
      prepare: (tx: Bun.TransactionSQL) => Promise<unknown>,
      tenantId?: string
    ) =>
      sqlState(() =>
        inTenant(TENANT_A, async (tx) => {
          await prepare(tx);
          await callFunction(tx, alice, tenantId);
        })
      );

    test("a request approved in this transaction is accepted", async () => {
      expect(
        await inTenant(TENANT_A, async (tx) => {
          await claim(tx, (await request(tx, alice)).id);

          return callFunction(tx, alice);
        })
      ).toBe(4);
    });

    test("no request, a pending one and a rejected one are refused", async () => {
      expect(await refusedWith(async () => {})).toBe("42501");
      expect(await refusedWith((tx) => request(tx, alice))).toBe("42501");
      expect(
        await refusedWith(async (tx) =>
          claim(tx, (await request(tx, alice)).id, false)
        )
      ).toBe("42501");
      expect(await countRows(TABLE)).toBe(5);
    });

    test("somebody else's request is refused", async () => {
      expect(
        await refusedWith(async (tx) => claim(tx, (await request(tx, bob)).id))
      ).toBe("42501");
    });

    test("a request approved in an earlier transaction is refused", async () => {
      await inTenant(TENANT_A, async (tx) => {
        await claim(tx, (await request(tx, alice)).id);
      });

      expect(await refusedWith(async () => {})).toBe("42501");
    });

    test("an approval of the account class alone is refused", async () => {
      expect(
        await refusedWith(async (tx) => {
          const { id } = await request(tx, alice);
          await tx`UPDATE awcms_subject_requests SET scope = 'account_class'
                   WHERE id = ${id}`;
          await claim(tx, id);
        })
      ).toBe("42501");
    });

    test("an export and a completed request that nobody decided are refused", async () => {
      const write = (type: string, status: string, decider: string | null) =>
        refusedWith(
          (tx) => tx`
            INSERT INTO awcms_subject_requests
              (tenant_id, subject_tenant_user_id, request_type, status, reason,
               requested_by, decided_by, decided_at, completed_at)
            VALUES (${TENANT_A}, ${alice.userId}, ${type}, ${status}, 'x',
                    ${maker.userId}, ${decider},
                    CASE WHEN ${decider}::uuid IS NULL THEN NULL ELSE now() END,
                    now())
          `
        );

      expect(await write("export", "disclosed", checker.userId)).toBe("42501");
      expect(await write("erasure", "completed", null)).toBe("42501");
      // The same statement with a decision is the accepted shape.
      expect(await write("erasure", "completed", checker.userId)).toBe(
        "accepted"
      );
    });

    test("another tenant, and no tenant at all, are refused", async () => {
      const approve = async (tx: Bun.TransactionSQL) =>
        claim(tx, (await request(tx, alice)).id);

      expect(await refusedWith(approve, TENANT_B)).toBe("42501");
      expect(
        await sqlState(() =>
          getAppRoleSql().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', '', true)`;
            await callFunction(tx, alice);
          })
        )
      ).toBe("42501");
      expect(await countRows(TABLE)).toBe(5);
    });
  });

  test("the application still cannot delete a verdict itself, and the worker cannot call the new function", async () => {
    expect(
      await sqlState(() =>
        inTenant(TENANT_A, (tx) => tx.unsafe(`DELETE FROM ${TABLE}`))
      )
    ).toBe("42501");
    expect(
      await sqlState(() =>
        inTenant(
          TENANT_A,
          (tx) =>
            tx`SELECT awcms_hr_erase_location_evidence(${TENANT_A}, ${aliceCurrent})`
        )
      )
    ).toBe("42501");

    if (!workerRoleActivated) throw new Error("awcms_worker cannot log in");

    expect(
      await sqlState(() =>
        withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
          callFunction(tx, alice)
        )
      )
    ).toBe("42501");
    expect(await countRows(TABLE)).toBe(5);
  });

  describe("a legal hold", () => {
    const blockFor = (person: Person) =>
      inTenant(TENANT_A, async (tx) =>
        findSubjectErasureBlock(tx, await planFor(tx, person))
      );

    for (const [label, key] of [
      ["on the verdicts", DESCRIPTOR_KEY],
      ["on the whole tenant", null]
    ] as const) {
      test(`${label} stops the erasure, and the database refuses too`, async () => {
        await hold(key);

        expect(await blockFor(alice)).toBe("hr_workforce.legal_hold");
        expect(
          await sqlState(() =>
            inTenant(TENANT_A, async (tx) => {
              await claim(tx, (await request(tx, alice)).id);
              await callFunction(tx, alice);
            })
          )
        ).toBe("55000");
        expect(await countRows(TABLE)).toBe(5);
      });
    }

    test("does not concern a person who has no verdict", async () => {
      await hold(DESCRIPTOR_KEY);

      expect(await blockFor(maker)).toBeNull();
    });

    test("on another table, or released, does not stop it", async () => {
      const held = await hold(DESCRIPTOR_KEY);
      await hold("hr_workforce.attendance_events");
      await inTenant(TENANT_A, (tx) =>
        releaseLegalHold(tx, TENANT_A, checker.userId, held, {
          releaseReason: "Dispute settled."
        })
      );

      expect(
        await inTenant(TENANT_A, async (tx) => {
          expect(
            await fetchActiveLegalHoldsForPlanning(tx, TENANT_A)
          ).toHaveLength(1);
          await approveIn(tx, alice, (await request(tx, alice)).id);

          return true;
        })
      ).toBe(true);
      expect(await countRows(TABLE)).toBe(1);
    });

    test("created while the function runs waits for the approval to end", async () => {
      let created = false;
      let waiting: Promise<string> | undefined;

      await inTenant(TENANT_A, async (tx) => {
        await claim(tx, (await request(tx, alice)).id);
        await callFunction(tx, alice);
        waiting = hold(DESCRIPTOR_KEY).then((id) => {
          created = true;

          return id;
        });
        await waitForLock("advisory");
        expect(created).toBe(false);
      });
      await waiting;
      expect(created).toBe(true);
    });
  });

  /** Resolves once a session of this database waits for a lock of that kind. */
  async function waitForLock(kind: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = (await getAdminSql()`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND wait_event = ${kind}
      `) as unknown[];

      if (rows.length > 0) return;
      await Bun.sleep(50);
    }

    throw new Error(`nothing waited for a lock of kind ${kind}`);
  }

  test("a clock-in under way finishes first, and its verdict is deleted too", async () => {
    const requestId = await inTenant(
      TENANT_A,
      async (tx) => (await request(tx, alice)).id
    );
    let approval: ReturnType<typeof approveIn> | undefined;

    await getAdminSql().begin(async (tx) => {
      const eventId = crypto.randomUUID();

      // With its foreign keys on, as a real clock-in: it locks the employment.
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
      await tx`
        INSERT INTO awcms_hr_attendance_events
          (id, tenant_id, employment_id, kind, occurred_at, source, client_event_key)
        VALUES (${eventId}, ${TENANT_A}, ${aliceCurrent}, 'clock_out', now(),
                'self', ${eventId})
      `;
      approval = inTenant(TENANT_A, (approving) =>
        approveIn(approving, alice, requestId)
      );
      await waitForLock("transactionid");
      await tx`SET LOCAL session_replication_role = replica`;
      await insertVerdict(tx, TENANT_A, aliceCurrent, eventId);
    });

    const result = await approval!;

    expect(
      result.outcomes.find((o) => o.key === DESCRIPTOR_KEY)?.rowsAffected
    ).toBe(5);
    expect(await countRows(TABLE)).toBe(1);
  });

  test("under a legal hold, a first verdict that is being recorded is waited for and stops the approval", async () => {
    await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx.unsafe(`DELETE FROM ${TABLE}`);
    });
    await hold(DESCRIPTOR_KEY);
    let block: Promise<string | null> | undefined;

    await getAdminSql().begin(async (tx) => {
      const eventId = crypto.randomUUID();

      await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
      await tx`
        INSERT INTO awcms_hr_attendance_events
          (id, tenant_id, employment_id, kind, occurred_at, source, client_event_key)
        VALUES (${eventId}, ${TENANT_A}, ${aliceCurrent}, 'clock_out', now(),
                'self', ${eventId})
      `;
      block = inTenant(TENANT_A, async (approving) =>
        findSubjectErasureBlock(approving, await planFor(approving, alice))
      );
      await waitForLock("transactionid");
      await tx`SET LOCAL session_replication_role = replica`;
      await insertVerdict(tx, TENANT_A, aliceCurrent, eventId);
    });

    expect(await block!).toBe("hr_workforce.legal_hold");
  });

  test("an eraser that does not report its own count fails the approval", async () => {
    const error = await inTenant(TENANT_A, async (tx) => {
      const plan = await planFor(tx, alice);
      const silent = {
        ...plan,
        entries: plan.entries.map((entry) =>
          entry.key === DESCRIPTOR_KEY
            ? {
                ...entry,
                eraser: {
                  ...entry.eraser!,
                  run: {
                    ...entry.eraser!.run,
                    erase: async () => ({ rowsAffected: {}, notReached: [] })
                  }
                }
              }
            : entry
        )
      };
      const tables = erasureTargets(silent).map((entry) => entry.tableName);

      await runSubjectErasure(
        tx,
        TENANT_A,
        silent,
        await loadColumnTypes(tx, tables),
        await loadUniqueColumns(tx, tables),
        { revokedByTenantUserId: checker.userId }
      );
    }).then(
      () => "accepted",
      (caught: unknown) => String(caught)
    );

    expect(error).toContain("did not report how many rows it deleted");
    expect(await countRows(TABLE)).toBe(5);
  });

  test("a retention proposal for the account class does not touch them", async () => {
    const targets = await inTenant(TENANT_A, async (tx) =>
      erasureTargets(await planFor(tx, alice, "account_class")).map(
        (e) => e.key
      )
    );

    expect(targets).not.toContain(DESCRIPTOR_KEY);
  });

  test("security:readiness finds the role and the functions as reviewed, and each change", async () => {
    const admin = getAdminSql();

    expect(await checkHrLocationEvidenceErasure(admin)).toMatchObject({
      status: "pass",
      severity: "critical"
    });

    const role = "awcms_hr_location_subject_eraser";
    const fn = "awcms_hr_erase_subject_location_evidence(uuid, uuid)";
    const old = "awcms_hr_erase_location_evidence(uuid, uuid)";

    for (const change of [
      `GRANT DELETE ON ${TABLE} TO ${role}`,
      `GRANT SELECT (reason) ON awcms_subject_requests TO ${role}`,
      `REVOKE SELECT (scope) ON awcms_subject_requests FROM ${role}`,
      `GRANT ${role} TO awcms_worker`,
      `GRANT EXECUTE ON FUNCTION ${fn} TO awcms_worker`,
      `GRANT EXECUTE ON FUNCTION ${old} TO awcms_app`,
      `ALTER FUNCTION ${fn} OWNER TO CURRENT_USER`,
      `CREATE OR REPLACE FUNCTION awcms_hr_erase_subject_location_evidence(
         p_tenant_id uuid, p_tenant_user_id uuid) RETURNS integer
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
         AS 'BEGIN RETURN 0; END;'`,
      `CREATE OR REPLACE FUNCTION awcms_hr_erase_location_evidence(
         p_tenant_id uuid, p_employment_id uuid) RETURNS integer
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
         AS 'BEGIN RETURN 0; END;'`,
      `ALTER ROLE ${role} BYPASSRLS`,
      `ALTER ROLE ${role} LOGIN`,
      `GRANT EXECUTE ON FUNCTION ${fn} TO PUBLIC`,
      `ALTER FUNCTION ${fn} SECURITY INVOKER`,
      `ALTER FUNCTION ${fn} SET search_path = public`,
      `CREATE POLICY extra ON awcms_hr_employments TO ${role} USING (true)`,
      `CREATE TABLE awcms_owned (id int); ALTER TABLE awcms_owned OWNER TO ${role}`,
      `GRANT SELECT (verdict) ON ${TABLE} TO awcms_hr_geo_evidence_eraser`
    ]) {
      let status = "";

      await admin
        .begin(async (tx) => {
          await tx.unsafe(change);
          status = (await checkHrLocationEvidenceErasure(tx)).status;
          throw new Error("roll back");
        })
        .catch((error: Error) => {
          if (error.message !== "roll back") throw error;
        });

      expect({ change, status }).toEqual({ change, status: "fail" });
    }
  });

  test("sql/1161 switches every stored switch off once, and keeps the rest of the settings", async () => {
    const noticeId = crypto.randomUUID();

    await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_hr_geolocation_settings
          (tenant_id, enabled, dpia_reference, dpia_recorded_on, notice_id,
           updated_at, updated_by)
        VALUES
          (${TENANT_A}, true, 'DPIA-1', '2026-10-01', ${noticeId},
           '2026-10-02', ${maker.userId}),
          (${TENANT_B}, false, 'DPIA-2', '2026-10-01', NULL, '2026-10-02', NULL)
      `;
    });

    // As the migration owner: no superuser, bound by FORCE RLS.
    await getOwnerSql().begin(async (tx) => {
      await tx.unsafe(
        readFileSync(
          "sql/1161_awcms_hr_geolocation_switch_off_once.sql",
          "utf8"
        )
      );
    });

    const rows = (await getAdminSql()`
      SELECT tenant_id, enabled, dpia_reference, notice_id, updated_by,
             updated_at > now() - interval '1 minute' AS touched
      FROM awcms_hr_geolocation_settings ORDER BY tenant_id
    `) as unknown[];

    expect(rows).toEqual([
      {
        tenant_id: TENANT_A,
        enabled: false,
        dpia_reference: "DPIA-1",
        notice_id: noticeId,
        updated_by: null,
        touched: true
      },
      {
        tenant_id: TENANT_B,
        enabled: false,
        dpia_reference: "DPIA-2",
        notice_id: null,
        updated_by: null,
        touched: false
      }
    ]);
    expect(
      (await getAdminSql()`
        SELECT relforcerowsecurity AS forced FROM pg_class
        WHERE oid = 'awcms_hr_geolocation_settings'::regclass
      `) as unknown
    ).toEqual([{ forced: true }]);
  });

  test("sql/1162 removes the verdict from stored clock-in answers in every tenant, and nothing else", async () => {
    const admin = getAdminSql();
    const answer = (locationVerdict: string | null) => ({
      success: true,
      data: { id: "event", kind: "clock_in", locationVerdict },
      meta: {}
    });
    const clockIn = "hr_workforce_attendance_event_create";

    for (const tenantId of [TENANT_A, TENANT_B]) {
      for (const [scope, label, body] of [
        [clockIn, "verdict", answer("outside")],
        [clockIn, "switched-off", answer(null)],
        ["another_scope", "other", answer("inside")]
      ] as const) {
        await admin`
          INSERT INTO awcms_idempotency_keys
            (tenant_id, request_scope, actor_key, idempotency_key, request_hash,
             response_status, response_body)
          VALUES (${tenantId}, ${scope}, 'anonymous', ${`m1162-${label}`}, 'h', 201,
                  ${body})
        `;
      }
    }

    // As the migration owner: no superuser, bound by FORCE RLS.
    await getOwnerSql().begin(async (tx) => {
      await tx.unsafe(
        readFileSync(
          "sql/1162_awcms_hr_clock_in_answers_without_verdict.sql",
          "utf8"
        )
      );
    });

    const rows = (await admin`
      SELECT tenant_id, idempotency_key AS label, response_status AS status,
             response_body AS body
      FROM awcms_idempotency_keys WHERE idempotency_key LIKE 'm1162-%'
      ORDER BY tenant_id, idempotency_key
    `) as unknown[];
    const without = {
      success: true,
      data: { id: "event", kind: "clock_in" },
      meta: {}
    };

    expect(rows).toEqual(
      [TENANT_A, TENANT_B].sort().flatMap((tenant_id) => [
        {
          tenant_id,
          label: "m1162-other",
          status: 201,
          body: answer("inside")
        },
        {
          tenant_id,
          label: "m1162-switched-off",
          status: 201,
          body: answer(null)
        },
        { tenant_id, label: "m1162-verdict", status: 201, body: without }
      ])
    );
    expect(
      (await admin`
        SELECT relforcerowsecurity AS forced FROM pg_class
        WHERE oid = 'awcms_idempotency_keys'::regclass
      `) as unknown
    ).toEqual([{ forced: true }]);
  });
});

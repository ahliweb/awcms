/**
 * `security:readiness` pins the request role's reach over the test-send
 * allowlist (`sql/468`, `sql/490`, Issue #1627). Proven both ways against a
 * migrated database: the real schema PASSES, and each widening FAILS, by the
 * exact privilege pin and by the rolled-back behavioural probe as `awcms_app`
 * (an UPDATE grant, a lost DELETE, a tenant policy widened to `USING (true)`, a
 * dropped `WITH CHECK`).
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/490, connected as a
 * superuser: the probe seeds two tenants and assumes `awcms_app`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  checkEmailTestRecipientsGrants,
  checkEmailTestRecipientsRetention,
  checkRuntimeRoleGrants,
  checkWorkerSetupRoleGrants,
  EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY,
  EMAIL_TEST_RECIPIENT_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction,
  RETIRED_TENANT_TABLE_PRIVILEGES
} from "../scripts/security-readiness";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const POLICY = "awcms_email_test_recipients_tenant_isolation";
const TABLE = "awcms_email_test_recipients";

test("the pinned privilege set is exactly SELECT, INSERT, DELETE (no UPDATE)", () => {
  expect(RETIRED_TENANT_TABLE_PRIVILEGES[TABLE]).toEqual([
    "SELECT",
    "INSERT",
    "DELETE"
  ]);
});

test("sql/490 grants exactly INSERT and DELETE and nothing broader", () => {
  const source = readFileSync(
    "sql/490_awcms_email_test_recipients_manage.sql",
    "utf8"
  );
  const grants = [...source.matchAll(/^GRANT ([^;]+) ON (\S+) TO (\S+);/gm)];

  expect(grants.map((g) => [g[1], g[2], g[3]])).toEqual([
    ["INSERT, DELETE", TABLE, "awcms_app"]
  ]);
});

/**
 * The probe seeds two tenants and assumes `awcms_app`, so it needs a superuser.
 * Evaluated once, synchronously-by-top-level-await, so `test.skipIf` reports the
 * tests as SKIPPED instead of passing them empty.
 */
const SUPERUSER = DATABASE_URL
  ? await (async () => {
      const sql = new Bun.SQL(DATABASE_URL, { max: 1 });

      try {
        return (
          (
            (await sql`
              SELECT rolsuper FROM pg_roles WHERE rolname = current_user
            `) as { rolsuper: boolean }[]
          )[0]?.rolsuper === true
        );
      } finally {
        await sql.close({ timeout: 1 });
      }
    })()
  : false;
const testAsSuperuser = test.skipIf(!SUPERUSER);

describeOrSkip("security:readiness — test-recipient allowlist grants", () => {
  async function withAdmin<T>(work: (sql: Bun.SQL) => Promise<T>): Promise<T> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      return await work(sql);
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  async function mutated(
    apply: string[],
    undo: string[],
    run: () => Promise<void>
  ): Promise<void> {
    await withAdmin(async (sql) => {
      for (const statement of apply) await sql.unsafe(statement);
    });

    try {
      await run();
    } finally {
      await withAdmin(async (sql) => {
        for (const statement of undo) await sql.unsafe(statement);
      });
    }
  }

  testAsSuperuser(
    "the real schema passes both the exact pin and the probe",
    async () => {
      const probe = await checkEmailTestRecipientsGrants();
      const grants = await checkRuntimeRoleGrants();

      expect(probe.status, probe.evidence).toBe("pass");
      expect(probe.evidence).toContain("rolled-back probe as awcms_app");
      expect(grants.status, grants.evidence).toBe("pass");
    }
  );

  testAsSuperuser(
    "an UPDATE grant fails the pin and the probe, and restoring passes",
    async () => {
      await mutated(
        [`GRANT UPDATE ON ${TABLE} TO awcms_app`],
        [`REVOKE UPDATE ON ${TABLE} FROM awcms_app`],
        async () => {
          const probe = await checkEmailTestRecipientsGrants();
          const grants = await checkRuntimeRoleGrants();

          expect(probe.status).toBe("fail");
          expect(probe.evidence).toContain("an UPDATE");
          expect(grants.status).toBe("fail");
          expect(grants.evidence).toContain(TABLE);
        }
      );

      expect((await checkEmailTestRecipientsGrants()).status).toBe("pass");
    }
  );

  testAsSuperuser(
    "a lost DELETE or INSERT grant fails the pin and the probe",
    async () => {
      for (const verb of ["DELETE", "INSERT"]) {
        await mutated(
          [`REVOKE ${verb} ON ${TABLE} FROM awcms_app`],
          [`GRANT ${verb} ON ${TABLE} TO awcms_app`],
          async () => {
            expect((await checkEmailTestRecipientsGrants()).status, verb).toBe(
              "fail"
            );
            expect((await checkRuntimeRoleGrants()).status, verb).toBe("fail");
          }
        );
      }

      expect((await checkEmailTestRecipientsGrants()).status).toBe("pass");
    }
  );

  testAsSuperuser(
    "a tenant policy widened to USING (true), or without WITH CHECK, fails the probe",
    async () => {
      const canonical = `CREATE POLICY ${POLICY} ON ${TABLE}
      USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid)`;

      for (const [label, widened] of [
        [
          "USING (true)",
          `CREATE POLICY ${POLICY} ON ${TABLE} USING (true) WITH CHECK (true)`
        ],
        [
          "no WITH CHECK on the tenant column",
          `CREATE POLICY ${POLICY} ON ${TABLE}
           USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
           WITH CHECK (true)`
        ]
      ] as const) {
        await mutated(
          [`DROP POLICY ${POLICY} ON ${TABLE}`, widened],
          [`DROP POLICY ${POLICY} ON ${TABLE}`, canonical],
          async () => {
            const probe = await checkEmailTestRecipientsGrants();

            expect(probe.status, label).toBe("fail");
          }
        );
      }

      expect((await checkEmailTestRecipientsGrants()).status).toBe("pass");
    }
  );
});

/**
 * Retention of the allowlist (Issue #1829, `sql/735`): the floor policy and both
 * triggers are pinned exactly, and the rolled-back probe as `awcms_worker` is
 * the behavioural half. Every control is broken in turn and must turn red.
 */
const FLOOR = "awcms_email_test_recipients_worker_retention_floor";
const DELETE_FLOOR_FN = "awcms_email_test_recipients_delete_floor";
const STAMP_FN = "awcms_email_test_recipients_stamp";
const FLOOR_POLICY_SQL = `CREATE POLICY ${FLOOR} ON ${TABLE} AS RESTRICTIVE FOR DELETE TO awcms_worker USING (created_at < now() - interval '30 days')`;

describeOrSkip("security:readiness — test-recipient retention (#1829)", () => {
  async function withAdmin<T>(work: (sql: Bun.SQL) => Promise<T>): Promise<T> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      return await work(sql);
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  async function mutated(
    apply: string[],
    undo: string[],
    run: () => Promise<void>
  ): Promise<void> {
    await withAdmin(async (sql) => {
      for (const statement of apply) await sql.unsafe(statement);
    });

    try {
      await run();
    } finally {
      await withAdmin(async (sql) => {
        for (const statement of undo) await sql.unsafe(statement);
      });
    }
  }

  /** The reviewed definition of a trigger function, to restore it after a mutation. */
  async function definitionOf(fn: string): Promise<string> {
    return withAdmin(async (sql) => {
      const rows = (await sql`
        SELECT pg_get_functiondef(to_regproc(${fn})) AS def
      `) as { def: string }[];

      return rows[0]!.def;
    });
  }

  testAsSuperuser(
    "the real schema passes the pins and the worker probe",
    async () => {
      const result = await checkEmailTestRecipientsRetention();

      expect(result.status, result.evidence).toBe("pass");
      expect(result.evidence).toContain("rolled-back probe as awcms_worker");
      expect(
        await withAdmin((sql) =>
          pinPolicyExpression(sql, EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY)
        )
      ).toBeNull();
    }
  );

  testAsSuperuser(
    "a widened floor policy (true OR ..., a shorter window, no window) fails the exact pin",
    async () => {
      for (const [label, using] of [
        ["true OR", "true OR created_at < now() - interval '30 days'"],
        ["a 1-day window", "created_at < now() - interval '1 day'"],
        ["no window", "true"]
      ] as const) {
        await mutated(
          [
            `DROP POLICY ${FLOOR} ON ${TABLE}`,
            `CREATE POLICY ${FLOOR} ON ${TABLE} AS RESTRICTIVE FOR DELETE TO awcms_worker USING (${using})`
          ],
          [`DROP POLICY ${FLOOR} ON ${TABLE}`, FLOOR_POLICY_SQL],
          async () => {
            const finding = await withAdmin((sql) =>
              pinPolicyExpression(
                sql,
                EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY
              )
            );

            expect(finding, label).not.toBeNull();
          }
        );
      }

      // A PERMISSIVE policy of the same name is not the floor either.
      await mutated(
        [
          `DROP POLICY ${FLOOR} ON ${TABLE}`,
          `CREATE POLICY ${FLOOR} ON ${TABLE} FOR DELETE TO awcms_worker USING (created_at < now() - interval '30 days')`
        ],
        [`DROP POLICY ${FLOOR} ON ${TABLE}`, FLOOR_POLICY_SQL],
        async () => {
          expect(
            await withAdmin((sql) =>
              pinPolicyExpression(
                sql,
                EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY
              )
            )
          ).not.toBeNull();
        }
      );
    }
  );

  testAsSuperuser(
    "the floor policy dropped AND the trigger neutralised fails the probe, restoring passes",
    async () => {
      const original = await definitionOf(DELETE_FLOOR_FN);

      await mutated(
        [
          `DROP POLICY ${FLOOR} ON ${TABLE}`,
          `CREATE OR REPLACE FUNCTION ${DELETE_FLOOR_FN}() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN OLD; END; $f$`
        ],
        [
          `DROP POLICY IF EXISTS ${FLOOR} ON ${TABLE}`,
          FLOOR_POLICY_SQL,
          original
        ],
        async () => {
          const result = await checkEmailTestRecipientsRetention();

          expect(result.status).toBe("fail");
          expect(result.evidence).toContain("the worker deleted");
        }
      );

      expect((await checkEmailTestRecipientsRetention()).status).toBe("pass");
    }
  );

  testAsSuperuser(
    "a trigger floor keyed on another role, or one with a shorter window, fails its body pin",
    async () => {
      const original = await definitionOf(DELETE_FLOOR_FN);
      const pin = EMAIL_TEST_RECIPIENT_TRIGGERS.find(
        (candidate) => candidate.events === "delete"
      )!;

      for (const [label, body] of [
        [
          "another role",
          "IF current_user = 'nobody' AND OLD.created_at >= now() - interval '30 days' THEN"
        ],
        [
          "a shorter window",
          "IF current_user = 'awcms_worker' AND OLD.created_at >= now() - interval '1 day' THEN"
        ]
      ] as const) {
        await mutated(
          [
            `CREATE OR REPLACE FUNCTION ${DELETE_FLOOR_FN}() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN ${body} RAISE EXCEPTION 'x' USING ERRCODE = '23514'; END IF; RETURN OLD; END; $f$`
          ],
          [original],
          async () => {
            expect(
              await withAdmin((sql) => pinTriggerFunction(sql, pin)),
              label
            ).not.toBeNull();
          }
        );
      }
    }
  );

  testAsSuperuser(
    "a clock that accepts the future (stamp trigger neutralised or dropped) fails the probe and the pin",
    async () => {
      const original = await definitionOf(STAMP_FN);
      const pin = EMAIL_TEST_RECIPIENT_TRIGGERS.find(
        (candidate) => candidate.events === "insert"
      )!;

      await mutated(
        [
          `CREATE OR REPLACE FUNCTION ${STAMP_FN}() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN NEW; END; $f$`
        ],
        [original],
        async () => {
          const result = await checkEmailTestRecipientsRetention();

          expect(result.status).toBe("fail");
          expect(result.evidence).toContain("not clamped");
          expect(
            await withAdmin((sql) => pinTriggerFunction(sql, pin))
          ).not.toBeNull();
        }
      );

      await mutated(
        [`ALTER TABLE ${TABLE} DISABLE TRIGGER ${STAMP_FN}`],
        [`ALTER TABLE ${TABLE} ENABLE TRIGGER ${STAMP_FN}`],
        async () => {
          expect((await checkEmailTestRecipientsRetention()).status).toBe(
            "fail"
          );
        }
      );

      expect((await checkEmailTestRecipientsRetention()).status).toBe("pass");
    }
  );

  testAsSuperuser(
    "a worker grant widened to INSERT or UPDATE fails the probe and the exact grant pin",
    async () => {
      for (const verb of ["INSERT", "UPDATE"]) {
        await mutated(
          [`GRANT ${verb} ON ${TABLE} TO awcms_worker`],
          [`REVOKE ${verb} ON ${TABLE} FROM awcms_worker`],
          async () => {
            const result = await checkEmailTestRecipientsRetention();
            const grants = await checkWorkerSetupRoleGrants();

            expect(result.status, verb).toBe("fail");
            expect(grants.status, verb).toBe("fail");
            expect(grants.evidence).toContain(TABLE);
          }
        );
      }

      expect((await checkEmailTestRecipientsRetention()).status).toBe("pass");
    },
    30_000
  );

  testAsSuperuser(
    "the worker's DELETE grant lost fails the exact grant pin",
    async () => {
      await mutated(
        [`REVOKE DELETE ON ${TABLE} FROM awcms_worker`],
        [`GRANT DELETE ON ${TABLE} TO awcms_worker`],
        async () => {
          const grants = await checkWorkerSetupRoleGrants();

          expect(grants.status).toBe("fail");
          expect(grants.evidence).toContain(TABLE);
        }
      );
    },
    30_000
  );
});

/**
 * Audit M-1 and LOW-1 of #1909: the worker/setup matrix used to look at the four
 * DML verbs only, so `GRANT TRUNCATE ... TO awcms_worker` (which ignores RLS and
 * every row trigger and empties every tenant's rows and retention floors) kept
 * the check green; and the delete floor was keyed on the literal role name.
 */
const PROVIDER_EVENTS = "awcms_email_provider_events";
const LITERAL_FLOOR_BODY = `BEGIN IF current_user = 'awcms_worker' AND OLD.created_at >= now() - interval '30 days' THEN RAISE EXCEPTION 'a test recipient is purged only past its retention window' USING ERRCODE = '23514'; END IF; RETURN OLD; END;`;

describeOrSkip(
  "security:readiness — worker/setup grants beyond the four verbs (#1909 M-1)",
  () => {
    async function withAdmin<T>(
      work: (sql: Bun.SQL) => Promise<T>
    ): Promise<T> {
      const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

      try {
        return await work(sql);
      } finally {
        await sql.close({ timeout: 1 });
      }
    }

    testAsSuperuser(
      "TRUNCATE, TRIGGER or REFERENCES held by the worker or the setup role is a finding, on the allow-list, the provider events and any other table",
      async () => {
        for (const [role, table] of [
          ["awcms_worker", TABLE],
          ["awcms_worker", PROVIDER_EVENTS],
          ["awcms_worker", "awcms_audit_events"],
          ["awcms_setup", "awcms_tenants"]
        ] as const) {
          for (const verb of ["TRUNCATE", "TRIGGER", "REFERENCES"]) {
            await withAdmin((sql) =>
              sql.unsafe(`GRANT ${verb} ON ${table} TO ${role}`)
            );

            try {
              const result = await checkWorkerSetupRoleGrants();

              expect(result.status, `${role} ${verb} on ${table}`).toBe("fail");
              expect(result.evidence).toContain(table);
              expect(result.evidence).toContain(verb);
            } finally {
              await withAdmin((sql) =>
                sql.unsafe(`REVOKE ${verb} ON ${table} FROM ${role}`)
              );
            }
          }
        }

        expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
      },
      60_000
    );

    testAsSuperuser(
      "a column-level REFERENCES grant is a finding too",
      async () => {
        await withAdmin((sql) =>
          sql.unsafe(`GRANT REFERENCES (id) ON ${TABLE} TO awcms_worker`)
        );

        try {
          const result = await checkWorkerSetupRoleGrants();

          expect(result.status).toBe("fail");
          expect(result.evidence).toContain("column-level REFERENCES");
        } finally {
          await withAdmin((sql) =>
            sql.unsafe(`REVOKE REFERENCES (id) ON ${TABLE} FROM awcms_worker`)
          );
        }

        expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
      },
      30_000
    );

    testAsSuperuser(
      "a TRUNCATE grant also turns the retention probe red (the worker really can empty the table)",
      async () => {
        await withAdmin((sql) =>
          sql.unsafe(`GRANT TRUNCATE ON ${TABLE} TO awcms_worker`)
        );

        try {
          const result = await checkEmailTestRecipientsRetention();

          expect(result.status).toBe("fail");
          expect(result.evidence).toContain("TRUNCATE by the worker");
        } finally {
          await withAdmin((sql) =>
            sql.unsafe(`REVOKE TRUNCATE ON ${TABLE} FROM awcms_worker`)
          );
        }

        expect((await checkEmailTestRecipientsRetention()).status).toBe("pass");
      },
      30_000
    );

    testAsSuperuser(
      "the delete floor keyed on the literal role name fails its body pin; with the policy gone a MEMBER of the worker role gets through and the probe says so",
      async () => {
        const pin = EMAIL_TEST_RECIPIENT_TRIGGERS.find(
          (candidate) => candidate.events === "delete"
        )!;

        expect(pin.body).toContain("pg_has_role(current_user, 'awcms_worker'");

        const original = await withAdmin(async (sql) => {
          const rows = (await sql`
            SELECT pg_get_functiondef(to_regproc(${pin.fn})) AS def
          `) as { def: string }[];

          return rows[0]!.def;
        });

        try {
          await withAdmin(async (sql) => {
            await sql.unsafe(`DROP POLICY ${FLOOR} ON ${TABLE}`);
            await sql.unsafe(
              `CREATE OR REPLACE FUNCTION ${pin.fn}() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ ${LITERAL_FLOOR_BODY} $f$`
            );
          });

          expect(
            await withAdmin((sql) => pinTriggerFunction(sql, pin))
          ).not.toBeNull();

          const result = await checkEmailTestRecipientsRetention();

          expect(result.status).toBe("fail");
          expect(result.evidence).toContain(
            "a member of the worker role deleted"
          );
        } finally {
          await withAdmin(async (sql) => {
            await sql.unsafe(`DROP POLICY IF EXISTS ${FLOOR} ON ${TABLE}`);
            await sql.unsafe(FLOOR_POLICY_SQL);
            await sql.unsafe(original);
          });
        }

        expect((await checkEmailTestRecipientsRetention()).status).toBe("pass");
      },
      30_000
    );
  }
);

/**
 * Issue #1613 — the readiness trigger pins require `tgenabled = 'O'` (an
 * `ENABLE REPLICA` trigger never fires under the default
 * `session_replication_role = origin`) and pin the EXACT non-internal trigger
 * set of every guarded table (a later-ordered trigger can rewrite `NEW` after
 * the pinned guard passed).
 *
 * Every mutation runs inside a transaction that is rolled back, so the shared
 * database is never left altered. Gated on `DATABASE_URL`, migrated.
 */
import { describe, expect, test } from "bun:test";

import {
  ABAC_POLICY_VERSION_TRIGGERS,
  pinAbacPolicyVersionBump
} from "../scripts/lib/abac-policy-version-readiness";
import {
  CHANNEL_ACCOUNTS_ACCESS_GUARDS,
  pinChannelAccountsAccessGuards
} from "../scripts/lib/channel-accounts-access-guards";
import {
  EMAIL_PROVIDER_EVENT_TRIGGERS,
  EMAIL_TEST_RECIPIENT_TRIGGERS,
  EMAIL_WORKER_GUARD_TRIGGERS,
  DOMAIN_EVENTS_RETENTION_TRIGGERS,
  ENGAGEMENT_SUBMISSION_TRIGGERS,
  EVERY_PINNED_TRIGGER_FAMILY,
  GUARDED_TABLE_TRIGGER_SETS,
  LEGAL_HOLD_GUARD_TRIGGERS,
  SOCIAL_DISPATCH_TRIGGERS,
  SOCIAL_TERMINAL_STAMP_TRIGGERS,
  SOCIAL_TOKEN_TRIGGERS,
  WHATSAPP_META_AUDIT_TRIGGERS,
  checkWorkerSetupRoleGrants,
  pinTriggerFunction,
  pinTriggerSet,
  type PinnedTrigger
} from "../scripts/security-readiness";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;

class Rollback extends Error {}

const FAMILIES: Record<string, readonly PinnedTrigger[]> = {
  "email provider events": EMAIL_PROVIDER_EVENT_TRIGGERS,
  "email test recipients": EMAIL_TEST_RECIPIENT_TRIGGERS,
  "email worker guard": EMAIL_WORKER_GUARD_TRIGGERS,
  "whatsapp meta audit": WHATSAPP_META_AUDIT_TRIGGERS,
  "social terminal stamp": SOCIAL_TERMINAL_STAMP_TRIGGERS,
  "social dispatch": SOCIAL_DISPATCH_TRIGGERS,
  "legal hold guard": LEGAL_HOLD_GUARD_TRIGGERS,
  "domain events retention": DOMAIN_EVENTS_RETENTION_TRIGGERS,
  "website submission evidence": ENGAGEMENT_SUBMISSION_TRIGGERS
};

/**
 * Every family the readiness script declares (Issue #1937). This used to be a
 * hand-written list, and a family added without being added here was never
 * exercised by any test below; `EVERY_PINNED_TRIGGER_FAMILY` is checked against
 * the source's own exports in
 * `tests/security-readiness-trigger-pin-shapes.test.ts`.
 */
const EVERY_FAMILY: Record<string, readonly PinnedTrigger[]> =
  EVERY_PINNED_TRIGGER_FAMILY;

describeOrSkip("security:readiness trigger pins (Issue #1613)", () => {
  /** Run `work` in a transaction and always roll it back. */
  async function rolledBack(
    work: (tx: Bun.SQL) => Promise<void>
  ): Promise<void> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      await sql
        .begin(async (tx) => {
          await work(tx as unknown as Bun.SQL);
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  test("the migrated schema is green for every pin and every set", async () => {
    await rolledBack(async (tx) => {
      for (const pins of Object.values(FAMILIES)) {
        for (const pin of pins) {
          expect(await pinTriggerFunction(tx, pin)).toBeNull();
        }
      }
      for (const set of GUARDED_TABLE_TRIGGER_SETS) {
        expect(await pinTriggerSet(tx, set)).toBeNull();
      }
    });
  });

  for (const [family, pins] of Object.entries(FAMILIES)) {
    test(`${family}: ENABLE REPLICA TRIGGER is a finding, ENABLE restores green`, async () => {
      await rolledBack(async (tx) => {
        for (const pin of pins) {
          await tx.unsafe(
            `ALTER TABLE ${pin.table} ENABLE REPLICA TRIGGER ${pin.trigger}`
          );
          expect(await pinTriggerFunction(tx, pin)).toContain("disabled");

          const set = GUARDED_TABLE_TRIGGER_SETS.find(
            (candidate) => candidate.table === pin.table
          );

          expect(set).toBeDefined();
          expect(await pinTriggerSet(tx, set!)).toContain(
            `${pin.trigger} (tgenabled R)`
          );

          await tx.unsafe(
            `ALTER TABLE ${pin.table} ENABLE TRIGGER ${pin.trigger}`
          );
          expect(await pinTriggerFunction(tx, pin)).toBeNull();
          expect(await pinTriggerSet(tx, set!)).toBeNull();
        }
      });
    });

    test(`${family}: ENABLE ALWAYS is not what the pin means (finding)`, async () => {
      await rolledBack(async (tx) => {
        const pin = pins[0]!;

        await tx.unsafe(
          `ALTER TABLE ${pin.table} ENABLE ALWAYS TRIGGER ${pin.trigger}`
        );
        expect(await pinTriggerFunction(tx, pin)).toContain("disabled");
      });
    });
  }

  // Pins that lived in scripts/lib/* used to accept `ALWAYS` as well as `ORIGIN`;
  // no migration declares ENABLE ALWAYS for them, so only `O` is accepted now.
  for (const mode of ["REPLICA", "ALWAYS"] as const) {
    test(`channel-accounts access guards: ENABLE ${mode} is a finding, ENABLE restores green`, async () => {
      await rolledBack(async (tx) => {
        expect(await pinChannelAccountsAccessGuards(tx)).toEqual([]);
        for (const pin of CHANNEL_ACCOUNTS_ACCESS_GUARDS) {
          await tx.unsafe(
            `ALTER TABLE ${pin.table} ENABLE ${mode} TRIGGER ${pin.trigger}`
          );
          expect(
            (await pinChannelAccountsAccessGuards(tx)).join("\n"),
            pin.trigger
          ).toContain("not enabled for ordinary sessions");
          await tx.unsafe(
            `ALTER TABLE ${pin.table} ENABLE TRIGGER ${pin.trigger}`
          );
          expect(await pinChannelAccountsAccessGuards(tx)).toEqual([]);
        }
      });
    });

    test(`abac policy version bump: ENABLE ${mode} is a finding, ENABLE restores green`, async () => {
      await rolledBack(async (tx) => {
        expect(await pinAbacPolicyVersionBump(tx)).toEqual([]);
        for (const pin of ABAC_POLICY_VERSION_TRIGGERS) {
          await tx.unsafe(
            `ALTER TABLE awcms_abac_policies ENABLE ${mode} TRIGGER ${pin.name}`
          );
          expect(
            (await pinAbacPolicyVersionBump(tx)).join("\n"),
            pin.name
          ).toContain(`trigger ${pin.name} is not enabled`);
          await tx.unsafe(
            `ALTER TABLE awcms_abac_policies ENABLE TRIGGER ${pin.name}`
          );
          expect(await pinAbacPolicyVersionBump(tx)).toEqual([]);
        }
      });
    });
  }

  test("an extra later-ordered trigger on ANY guarded table is a finding; dropping it restores green", async () => {
    for (const set of GUARDED_TABLE_TRIGGER_SETS) {
      await rolledBack(async (tx) => {
        await tx.unsafe(`
          CREATE FUNCTION public.zz_t1613_rewrite() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$
        `);
        await tx.unsafe(`
          CREATE TRIGGER zz_t1613_after_guard BEFORE INSERT OR UPDATE ON ${set.table}
          FOR EACH ROW EXECUTE FUNCTION public.zz_t1613_rewrite()
        `);

        const finding = await pinTriggerSet(tx, set);

        expect(finding, set.table).toContain("zz_t1613_after_guard");
        expect(finding).toContain("unreviewed trigger");

        await tx.unsafe(`DROP TRIGGER zz_t1613_after_guard ON ${set.table}`);
        expect(await pinTriggerSet(tx, set)).toBeNull();
      });
    }
  });

  test("the full readiness check turns red on a replica-only trigger and green again once restored", async () => {
    const admin = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      const baseline = await checkWorkerSetupRoleGrants();

      expect(baseline.status, baseline.evidence).toBe("pass");

      await admin.unsafe(
        "ALTER TABLE awcms_identities ENABLE REPLICA TRIGGER awcms_identities_principal_link_once"
      );
      try {
        const red = await checkWorkerSetupRoleGrants();

        expect(red.status).toBe("fail");
        expect(red.evidence).toContain("awcms_identities");
      } finally {
        await admin.unsafe(
          "ALTER TABLE awcms_identities ENABLE TRIGGER awcms_identities_principal_link_once"
        );
      }
      expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
    } finally {
      await admin.close({ timeout: 1 });
    }
  });
});

describeOrSkip("security:readiness role attributes (Issue #2395)", () => {
  test.each([
    "awcms_social_dispatch",
    "awcms_social_source_check",
    "awcms_social_credential_report",
    "awcms_social_token",
    "awcms_telegram_engagement_health_report",
    "awcms_channel_reply"
  ])("%s may not create roles, create databases or replicate", async (role) => {
    const admin = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      for (const [grant, revoke] of [
        ["CREATEROLE", "NOCREATEROLE"],
        ["CREATEDB", "NOCREATEDB"],
        ["REPLICATION", "NOREPLICATION"]
      ]) {
        await admin.unsafe(`ALTER ROLE ${role} ${grant}`);
        try {
          const red = await checkWorkerSetupRoleGrants();

          expect(red.status, grant).toBe("fail");
          expect(red.evidence).toContain(`${role} may create roles`);
        } finally {
          await admin.unsafe(`ALTER ROLE ${role} ${revoke}`);
        }
      }
    } finally {
      await admin.close({ timeout: 1 });
    }
  });
});

describeOrSkip(
  "security:readiness trigger FUNCTION attributes (Issue #1768)",
  () => {
    async function rolledBack(
      work: (tx: Bun.SQL) => Promise<void>
    ): Promise<void> {
      const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

      try {
        await sql
          .begin(async (tx) => {
            await work(tx as unknown as Bun.SQL);
            throw new Rollback();
          })
          .catch((error: unknown) => {
            if (!(error instanceof Rollback)) throw error;
          });
      } finally {
        await sql.close({ timeout: 1 });
      }
    }

    const everyPin = Object.entries(EVERY_FAMILY).flatMap(([family, pins]) =>
      pins.map((pin) => ({ family, pin }))
    );

    test("every pinned trigger function is green as migrated", async () => {
      await rolledBack(async (tx) => {
        for (const { family, pin } of everyPin) {
          expect(await pinTriggerFunction(tx, pin), family).toBeNull();
        }
      });
    });

    test("ALTER FUNCTION ... to the other SECURITY mode is a finding on every pinned trigger function; the reviewed mode restores green", async () => {
      await rolledBack(async (tx) => {
        for (const { family, pin } of everyPin) {
          // A definer BY DESIGN names its owner, so its other mode is INVOKER.
          const [other, reviewed, finding] = pin.definerOwner
            ? ["INVOKER", "DEFINER", "no longer SECURITY DEFINER"]
            : ["DEFINER", "INVOKER", "SECURITY DEFINER (current_user"];

          await tx.unsafe(`ALTER FUNCTION ${pin.fn}() SECURITY ${other}`);
          expect(await pinTriggerFunction(tx, pin), family).toContain(finding);
          await tx.unsafe(`ALTER FUNCTION ${pin.fn}() SECURITY ${reviewed}`);
          expect(await pinTriggerFunction(tx, pin), family).toBeNull();
        }
      });
    });

    test("losing or changing SET search_path is a finding on every pinned trigger function", async () => {
      await rolledBack(async (tx) => {
        for (const { family, pin } of everyPin) {
          const original = pin.searchPath ?? "public, pg_temp";

          await tx.unsafe(`ALTER FUNCTION ${pin.fn}() RESET search_path`);
          expect(await pinTriggerFunction(tx, pin), family).toContain(
            "search_path"
          );

          await tx.unsafe(
            `ALTER FUNCTION ${pin.fn}() SET search_path = pg_temp, public`
          );
          expect(await pinTriggerFunction(tx, pin), family).toContain(
            "search_path"
          );

          await tx.unsafe(
            `ALTER FUNCTION ${pin.fn}() SET search_path = ${original}`
          );
          expect(await pinTriggerFunction(tx, pin), family).toBeNull();
        }
      });
    });

    test("an extra proconfig entry is a finding", async () => {
      await rolledBack(async (tx) => {
        const pin = SOCIAL_TOKEN_TRIGGERS[0]!;

        await tx.unsafe(`ALTER FUNCTION ${pin.fn}() SET work_mem = '64MB'`);
        expect(await pinTriggerFunction(tx, pin)).toContain("search_path");
      });
    });

    // The one carve-out: a trigger function that is a definer BY DESIGN names
    // its NOLOGIN owner. Both directions are tested, so the rule is not "never
    // SECURITY DEFINER" and a declared definer cannot be silently swapped.
    test("a pin that declares definerOwner requires SECURITY DEFINER and exactly that owner", async () => {
      await rolledBack(async (tx) => {
        const base = SOCIAL_TOKEN_TRIGGERS[0]!;
        const owner = "awcms_t1768_definer_owner";
        const other = "awcms_t1768_other_owner";

        await tx.unsafe(`CREATE ROLE ${owner} NOLOGIN`);
        await tx.unsafe(`CREATE ROLE ${other} NOLOGIN`);

        const declared: PinnedTrigger = { ...base, definerOwner: owner };

        // Invoker function but the pin says definer: a finding.
        expect(await pinTriggerFunction(tx, declared)).toContain(
          "no longer SECURITY DEFINER"
        );

        await tx.unsafe(`ALTER FUNCTION ${base.fn}() SECURITY DEFINER`);
        await tx.unsafe(`ALTER FUNCTION ${base.fn}() OWNER TO ${owner}`);
        expect(await pinTriggerFunction(tx, declared)).toBeNull();
        // An undeclared pin still refuses the same function.
        expect(await pinTriggerFunction(tx, base)).toContain(
          "SECURITY DEFINER"
        );

        await tx.unsafe(`ALTER FUNCTION ${base.fn}() OWNER TO ${other}`);
        expect(await pinTriggerFunction(tx, declared)).toContain(
          `owned by ${other}`
        );
      });
    });

    // Issue #1937. `tgtype` carries ROW/BEFORE/INSERT/DELETE/UPDATE and nothing
    // else, so a guard recreated with a column list or a WHEN condition keeps
    // every bit the shape check examines while no longer running for the write
    // it exists to refuse. Both are recreated here and then restored, so the
    // test proves the finding AND that the pin is green on the real shape.

    /** The event clause `sql/` declares for a pin, as PostgreSQL spells it. */
    function eventClause(pin: PinnedTrigger, columns?: string): string {
      const of = columns === undefined ? "" : ` OF ${columns}`;

      switch (pin.events) {
        case "delete":
          return "BEFORE DELETE";
        case "insert":
          return "BEFORE INSERT";
        case "update":
          return `BEFORE UPDATE${of}`;
        default:
          return `BEFORE INSERT OR UPDATE${of}`;
      }
    }

    async function recreate(
      tx: Bun.SQL,
      pin: PinnedTrigger,
      clause: string,
      when = ""
    ): Promise<void> {
      await tx.unsafe(`DROP TRIGGER ${pin.trigger} ON ${pin.table}`);
      await tx.unsafe(
        `CREATE TRIGGER ${pin.trigger} ${clause} ON ${pin.table}
         FOR EACH ROW ${when} EXECUTE FUNCTION ${pin.fn}()`
      );
    }

    for (const [family, pins] of Object.entries(EVERY_FAMILY)) {
      const updating = pins.filter(
        (pin) => pin.events === undefined || pin.events === "update"
      );

      if (updating.length > 0)
        test(`${family}: a column list the guard does not name is a finding, the declared shape restores green`, async () => {
          await rolledBack(async (tx) => {
            for (const pin of updating) {
              // A real column of the table that the pin does NOT name, so the
              // narrowing moves the guard off the write it exists to refuse.
              const [other] = (await tx`
                SELECT a.attname::text AS name
                FROM pg_attribute a
                WHERE a.attrelid = to_regclass(${pin.table})
                  AND a.attnum > 0 AND NOT a.attisdropped
                  AND NOT (a.attname = ANY(${[...(pin.columns ?? [])]}::text[]))
                ORDER BY a.attnum
                LIMIT 1
              `) as { name: string }[];

              expect(other, pin.trigger).toBeDefined();

              await recreate(tx, pin, eventClause(pin, other!.name));
              expect(await pinTriggerFunction(tx, pin), pin.trigger).toContain(
                `fires on UPDATE OF ${other!.name}`
              );

              await recreate(
                tx,
                pin,
                eventClause(
                  pin,
                  pin.columns === undefined ? undefined : pin.columns.join(", ")
                )
              );
              expect(await pinTriggerFunction(tx, pin), pin.trigger).toBeNull();
            }
          });
        });

      test(`${family}: an argument the body never reads is a finding, dropping it restores green`, async () => {
        await rolledBack(async (tx) => {
          for (const pin of pins) {
            const declared = eventClause(
              pin,
              pin.columns === undefined || pin.events === "insert"
                ? undefined
                : pin.columns.join(", ")
            );

            await tx.unsafe(`DROP TRIGGER ${pin.trigger} ON ${pin.table}`);
            await tx.unsafe(
              `CREATE TRIGGER ${pin.trigger} ${declared} ON ${pin.table}
               FOR EACH ROW EXECUTE FUNCTION ${pin.fn}('awcms_t1937')`
            );
            expect(await pinTriggerFunction(tx, pin), pin.trigger).toContain(
              "argument(s)"
            );

            await recreate(tx, pin, declared);
            expect(await pinTriggerFunction(tx, pin), pin.trigger).toBeNull();
          }
        });
      });

      test(`${family}: a dropped trigger is a finding, recreating the declared shape restores green`, async () => {
        await rolledBack(async (tx) => {
          for (const pin of pins) {
            const declared = eventClause(
              pin,
              pin.columns === undefined || pin.events === "insert"
                ? undefined
                : pin.columns.join(", ")
            );

            await tx.unsafe(`DROP TRIGGER ${pin.trigger} ON ${pin.table}`);
            expect(await pinTriggerFunction(tx, pin), pin.trigger).toContain(
              "is missing"
            );

            await tx.unsafe(
              `CREATE TRIGGER ${pin.trigger} ${declared} ON ${pin.table}
               FOR EACH ROW EXECUTE FUNCTION ${pin.fn}()`
            );
            expect(await pinTriggerFunction(tx, pin), pin.trigger).toBeNull();
          }
        });
      });

      test(`${family}: WHEN (false) is a finding, dropping the condition restores green`, async () => {
        await rolledBack(async (tx) => {
          for (const pin of pins) {
            const declared = eventClause(
              pin,
              pin.columns === undefined || pin.events === "insert"
                ? undefined
                : pin.columns.join(", ")
            );

            await recreate(tx, pin, declared, "WHEN (false)");
            expect(await pinTriggerFunction(tx, pin), pin.trigger).toContain(
              "carries a WHEN condition"
            );

            await recreate(tx, pin, declared);
            expect(await pinTriggerFunction(tx, pin), pin.trigger).toBeNull();
          }
        });
      });
    }
  }
);

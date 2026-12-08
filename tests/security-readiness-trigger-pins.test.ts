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
  EMAIL_WORKER_GUARD_TRIGGERS,
  GUARDED_TABLE_TRIGGER_SETS,
  SOCIAL_DISPATCH_TRIGGERS,
  SOCIAL_TERMINAL_STAMP_TRIGGERS,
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
  "email worker guard": EMAIL_WORKER_GUARD_TRIGGERS,
  "whatsapp meta audit": WHATSAPP_META_AUDIT_TRIGGERS,
  "social terminal stamp": SOCIAL_TERMINAL_STAMP_TRIGGERS,
  "social dispatch": SOCIAL_DISPATCH_TRIGGERS
};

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

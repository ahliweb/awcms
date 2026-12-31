/**
 * Which leads the retention sweep erases within 7 days, with one phone
 * destination each (Issue #2378, `sql/1080`; ADR-0153 and ADR-0189 addenda of 27
 * December 2026), against a real PostgreSQL and the REAL worker login.
 *
 * ## Two clocks
 *
 * Most tests run on the real clock and keep whole days between a lead and the
 * limit, so the end of a month cannot move one across it. The exact limit, the
 * end of a month and the comparison with the sweep run on a FROZEN clock: inside
 * one rolled-back transaction `now()` in the two functions and in the policies
 * of their owner roles is replaced by a setting (`frozen` below). Nothing else
 * of them changes, so what is compared is the migration's own text.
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
  assertRejected,
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { restoreCrmEnv, useCrmEnv } from "./crm-leads-fixture";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { setLogSink } from "../../src/lib/logging/logger";
import { encryptField } from "../../src/lib/security/field-encryption";
import type { CrmLeadErasureCursor } from "../../src/modules/_shared/ports/crm-lead-port";
import { createCrmLeadContactPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-contact-port-adapter";
import { createCrmLeadErasureNoticeAdapter } from "../../src/modules/crm-leads/application/crm-lead-erasure-notice-adapter";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { sweepLeadRetention } from "../../src/modules/crm-leads/application/lead-retention";
import { resolveCrmLeadsEncryptionRingUnchecked } from "../../src/modules/crm-leads/domain/crm-leads-config";
import { CONTACT_POINT_AAD_PURPOSE } from "../../src/modules/crm-leads/domain/crm-leads-constants";
import {
  CRM_LEAD_ERASURE_NOTICE_FUNCTION,
  CRM_LEAD_IDENTITY_ERASED_FLOOR_POLICIES,
  CRM_LEAD_IDENTITY_ERASED_FUNCTION,
  CRM_LEAD_NOTICE_READER_FLOOR_POLICIES,
  checkCrmLeadIdentityErasedReader,
  checkCrmLeadNoticeReader,
  findNonUtcDefaults
} from "../../scripts/lib/crm-lead-erasure-notice-readiness";
import {
  pinDefinerFunction,
  pinPolicyExpression
} from "../../scripts/security-readiness";

const T1 = "e2378000-0000-4000-8000-0000000000a1";
const T2 = "e2378000-0000-4000-8000-0000000000b1";
const READER = "awcms_crm_lead_notice_reader";
const RETAINER = "awcms_crm_lead_retainer";
const ERASED_READER = "awcms_crm_lead_identity_erased_reader";
const PHONE = "+6281200023781";
const OLD_PHONE = "+6281200023782";
const EMAIL = "notice.2378@example.com";

type Tx = Bun.TransactionSQL;
type Row = {
  lead_id: string;
  action: string;
  due_at: Date;
  contact_point_id: string | null;
  value_encrypted: string | null;
  live_phone_count: number;
};

const pipelines: Record<string, { pipeline: string; revision: string }> = {};
const users: Record<string, string> = {};
let counter = 0;

async function seedTenants(): Promise<void> {
  for (const [id, code] of [
    [T1, "notice-one"],
    [T2, "notice-two"]
  ] as const) {
    await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
        VALUES (${id}, ${code}, ${code}, 'active')
      `;

      const one = async (query: Promise<unknown>) =>
        ((await query) as { id: string }[])[0]!.id;
      const profile = await one(tx`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${id}, 'person', 'Staff') RETURNING id
      `);
      const identity = await one(tx`
        INSERT INTO awcms_identities
          (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${id}, ${profile}, ${`${code}@example.test`}, 'x') RETURNING id
      `);

      users[id] = await one(tx`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${id}, ${identity}) RETURNING id
      `);

      const pipeline = await one(tx`
        INSERT INTO awcms_crm_pipelines
          (tenant_id, code, name, current_revision_number)
        VALUES (${id}, 'notice', 'Notice', 1) RETURNING id
      `);
      const revision = await one(tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${id}, ${pipeline}, 1, 'new', ${"0".repeat(64)}, ${users[id]!})
        RETURNING id
      `);

      pipelines[id] = { pipeline, revision };

      for (const [index, category] of [
        "new",
        "working",
        "qualified",
        "lost",
        "disqualified",
        "converted"
      ].entries()) {
        await tx`
          INSERT INTO awcms_crm_pipeline_stages
            (tenant_id, revision_id, stage_key, name, position, category)
          VALUES (${id}, ${revision}, ${category}, ${category}, ${index + 1}, ${category})
        `;
      }
    });
  }
}

type Point = {
  kind?: "phone" | "email";
  value?: string;
  /** A stored text that is no envelope of ours. */
  raw?: string;
  createdDaysAgo?: number;
  revoked?: boolean;
  erased?: boolean;
};

type Spec = {
  tenant?: string;
  category?: string;
  status?: "open" | "merged" | "anonymized";
  named?: boolean;
  points?: Point[];
  /** SQL expressions of the clocks. A merged lead points nowhere: the foreign keys are off. */
  entered: string;
  updated?: string;
  ended?: string;
  recorded?: string;
};

/** A lead with the triggers off, so that the clocks are ours. */
async function lead(spec: Spec, db?: Tx): Promise<string> {
  if (!db) return (await getAdminSql().begin((tx) => lead(spec, tx))) as string;

  const tenant = spec.tenant ?? T1;
  const { pipeline, revision } = pipelines[tenant]!;
  const category = spec.category ?? "new";
  const status = spec.status ?? "open";
  const id = crypto.randomUUID();

  counter += 1;
  await db`SET LOCAL session_replication_role = replica`;

  await db.unsafe(
    `INSERT INTO awcms_crm_leads
       (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category,
        stage_entered_at, display_name, status, anonymized_at,
        external_customer_ref, merged_into_lead_id, updated_at,
        relationship_ended_at, relationship_end_recorded_at,
        relationship_end_change_ref, relationship_end_occurred_at)
     VALUES ($1, $2, $3, $4, $5, $5, ${spec.entered}, $6, $7,
             ${status === "anonymized" ? "now()" : "NULL"}, $8, $9,
             ${spec.updated ?? "now()"}, ${spec.ended ?? "NULL"},
             ${spec.ended ? (spec.recorded ?? "now() - interval '40 days'") : "NULL"},
             ${spec.ended ? "'end-1', now()" : "NULL, NULL"})`,
    [
      id,
      tenant,
      pipeline,
      revision,
      category,
      spec.named === false || status === "anonymized"
        ? null
        : `Prospect ${counter}`,
      status,
      category === "converted" ? `cust-${counter}` : null,
      status === "merged" ? crypto.randomUUID() : null
    ]
  );

  const ring = resolveCrmLeadsEncryptionRingUnchecked();

  if (!ring.ok) throw new Error(ring.reason);

  for (const [index, point] of (
    spec.points ?? [{ kind: "phone", value: PHONE }]
  ).entries()) {
    const pointId = crypto.randomUUID();
    const kind = point.kind ?? "phone";
    const stored = point.erased
      ? null
      : (point.raw ??
        encryptField(
          point.value ?? (kind === "phone" ? PHONE : EMAIL),
          {
            purpose: CONTACT_POINT_AAD_PURPOSE,
            tenantId: tenant,
            rowId: pointId
          },
          ring
        ));

    await db`
      INSERT INTO awcms_crm_lead_contact_points
        (id, tenant_id, lead_id, kind, value_encrypted, value_hash, value_masked,
         created_at, revoked_at, erased_at)
      VALUES (${pointId}, ${tenant}, ${id}, ${kind}, ${stored},
              ${stored === null ? null : `h1:${index}${pointId.replaceAll("-", "").padEnd(63, "0")}`},
              ${stored === null ? null : "***"},
              now() - make_interval(days => ${point.createdDaysAgo ?? 1}::int),
              ${point.revoked ? db`now()` : null},
              ${point.erased ? db`now()` : null})
    `;
  }

  await db`SET LOCAL session_replication_role = origin`;

  return id;
}

/** A clock whose window of `months` ends `ahead` from now. */
const endsIn = (ahead: string, months = 12) =>
  `now() + interval '${ahead}' - interval '${months} months'`;

/** A former customer whose period of 12 months ends `ahead` from now. */
const formerCustomer = (ahead: string, more: Partial<Spec> = {}): Spec => ({
  category: "converted",
  entered: "now() - interval '3 years'",
  ended: endsIn(ahead),
  ...more
});

async function settings(
  values: {
    unconverted?: number;
    closed?: number;
    text?: number;
    identity?: number | null;
    changed?: string;
  },
  tenant = T1,
  db?: Tx
): Promise<void> {
  if (!db) {
    await getAdminSql().begin((tx) => settings(values, tenant, tx));
    return;
  }

  const identity = values.identity ?? null;

  await db`SET LOCAL session_replication_role = replica`;
  await db`DELETE FROM awcms_crm_leads_settings WHERE tenant_id = ${tenant}`;
  await db.unsafe(
    `INSERT INTO awcms_crm_leads_settings
       (tenant_id, retention_unconverted_months, retention_closed_months,
        retention_converted_text_days, retention_converted_identity_months,
        retention_converted_identity_changed_at)
     VALUES ($1, $2, $3, $4, $5,
             ${identity === null ? "NULL" : (values.changed ?? "now() - interval '40 days'")})`,
    [
      tenant,
      values.unconverted ?? 12,
      values.closed ?? 6,
      values.text ?? 90,
      identity
    ]
  );
  await db`SET LOCAL session_replication_role = origin`;
}

async function hold(
  descriptorKey: string | null,
  tenant = T1,
  db: Bun.SQL = getAdminSql()
): Promise<void> {
  await db`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason,
       authority_reference, requested_by)
    VALUES (${tenant}, ${descriptorKey}, 'scope', 'reason long enough', 'ref-1',
            ${users[tenant]!})
  `;
}

async function releaseHolds(): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_data_lifecycle_legal_holds
    SET status = 'released', released_at = now(), released_by = requested_by,
        release_reason = 'done'
    WHERE status = 'active'
  `;
}

const call = (
  tx: Bun.SQL,
  tenant: string,
  limit: number | null = 100,
  after: [string, string] | null = null
) =>
  tx`
    SELECT * FROM awcms_crm_lead_erasure_notice_due(
      ${tenant}, ${limit}::int, ${after?.[0] ?? null}::timestamptz,
      ${after?.[1] ?? null}::uuid)
  ` as Promise<Row[]>;

const asWorker = <T>(
  work: (tx: Bun.SQL) => Promise<T>,
  tenant = T1
): Promise<T> =>
  withTenantOrThrow(getWorkerRoleSql(), tenant, work, {
    workClass: "maintenance"
  });

const answered = async (tenant = T1) =>
  (await asWorker((tx) => call(tx, tenant), tenant)).map((row) => row.lead_id);

const list = (
  request: { after: CrmLeadErasureCursor | null; limit: number } = {
    after: null,
    limit: 100
  },
  adapter = createCrmLeadErasureNoticeAdapter(),
  tenant = T1
) =>
  asWorker(
    (tx) => adapter.listLeadsNearingErasure(tx, tenant, request),
    tenant
  );

/** A change of one lead with every trigger on, as a person's request would make it. */
const change = (id: string, assignments: string) =>
  getAdminSql().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
    await tx.unsafe(
      `UPDATE awcms_crm_leads SET ${assignments} WHERE id = '${id}'`
    );
  });

/** `work` in a tenant transaction of the superuser that is always rolled back. */
async function rolledBack(
  work: (tx: Tx) => Promise<void>,
  tenant = T1
): Promise<void> {
  const sentinel = new Error("rollback");

  try {
    await getAdminSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await work(tx);
      throw sentinel;
    });
  } catch (error) {
    if (error !== sentinel) throw error;
  }
}

/** Rolled back too, with `now()` of both functions and their floors under `at`. */
async function frozen(
  work: (tx: Tx, at: (moment: string) => Promise<void>) => Promise<void>
): Promise<void> {
  await rolledBack(async (tx) => {
    const clock = "(current_setting('test.now')::timestamptz)";
    const freeze = (text: string) => text.replace(/\bnow\(\)/g, clock);
    const functions = (await tx`
      SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p
      WHERE p.proname IN ('awcms_crm_lead_erasure_notice_due',
                          'awcms_crm_lead_retention_due')
    `) as { definition: string }[];
    const policies = (await tx`
      SELECT p.polname AS name, p.polrelid::regclass::text AS table_name,
             pg_get_expr(p.polqual, p.polrelid) AS expression
      FROM pg_policy p
      WHERE p.polcmd = 'r'
        AND p.polroles && ARRAY(
          SELECT oid FROM pg_roles WHERE rolname IN (${READER}, ${RETAINER}))
    `) as { name: string; table_name: string; expression: string }[];

    expect(functions).toHaveLength(2);

    for (const { definition } of functions) {
      expect(definition).toContain("now()");
      await tx.unsafe(freeze(definition));
    }

    for (const { name, table_name, expression } of policies) {
      await tx.unsafe(
        `ALTER POLICY ${name} ON ${table_name} USING (${freeze(expression)})`
      );
    }

    await work(tx, async (moment) => {
      await tx`SELECT set_config('test.now', ${moment}, true)`;
    });
  });
}

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error(
      "awcms_worker is not activated in the CI integration database; the erasure notice tests would silently pass."
    );
  }

  return false;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("leads nearing erasure (Issue #2378)", () => {
  beforeAll(async () => {
    useCrmEnv();
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenants();
  });

  describe("who is answered", () => {
    test("each kind of lead the sweep erases within a day, with its id, its date and its number", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const open = await lead({ entered: endsIn("1 day") });
      const closed = await lead({
        category: "lost",
        entered: endsIn("1 day", 6)
      });
      const merged = await lead({
        status: "merged",
        entered: endsIn("1 day"),
        updated: "now() - interval '60 days'"
      });
      const customer = await lead(formerCustomer("1 day"));
      const answer = await list();

      if (!answer.ok) throw new Error(answer.reason);

      const actions = Object.fromEntries(
        answer.leads.map((row) => [row.leadId, row.action])
      );

      expect(actions).toEqual({
        [open]: "anonymize",
        [closed]: "anonymize",
        [merged]: "anonymize_merged",
        [customer]: "erase_identity"
      });
      expect(answer.next).toBeNull();

      for (const row of answer.leads) {
        const hours = (row.dueAt.getTime() - Date.now()) / 3_600_000;

        // A month's end moves the date by less than a day, and only earlier.
        expect(hours).toBeLessThan(25);
        expect(hours).toBeGreaterThan(-73);
        expect(row.destination?.kind).toBe("phone");
        expect(row.destination?.value).toBe(PHONE);
        expect(row.noDestinationReason).toBeNull();
        expect(row.livePhoneCount).toBe(1);
      }
    });

    test("the limit is 7 days exactly, for every clock of every kind", async () => {
      await frozen(async (tx, at) => {
        const T = "2027-01-15 12:00:00+00";

        await at(T);

        const base = `timestamptz '${T}'`;
        const old = `${base} - interval '5 years'`;
        const longSettled = `${base} - interval '60 days'`;
        const spec = (ahead: string): Record<string, Spec> => {
          const x = `${base} + interval '${ahead}'`;

          return {
            open: { entered: `${x} - interval '12 months'` },
            closed: {
              category: "disqualified",
              entered: `${x} - interval '6 months'`
            },
            "merged, by its stage": {
              status: "merged",
              entered: `${x} - interval '12 months'`,
              updated: longSettled
            },
            "merged, by its undo window": {
              status: "merged",
              entered: old,
              updated: `${x} - interval '30 days'`
            },
            "customer, by the end": {
              category: "converted",
              entered: old,
              ended: `${x} - interval '12 months'`,
              recorded: longSettled
            },
            "customer, by the report": {
              category: "converted",
              entered: old,
              ended: old,
              recorded: `${x} - interval '30 days'`
            },
            "customer, by the text window": {
              category: "converted",
              entered: `${x} - interval '90 days'`,
              ended: old,
              recorded: longSettled
            }
          };
        };

        await settings({ identity: 12, changed: old }, T1, tx);

        for (const name of Object.keys(spec("0 hours"))) {
          const inside: string[] = [];
          const outside: string[] = [];

          for (const ahead of ["-1 hour", "167 hours", "7 days"]) {
            inside.push(await lead(spec(ahead)[name]!, tx));
          }
          for (const ahead of ["7 days 1 microsecond", "169 hours"]) {
            outside.push(await lead(spec(ahead)[name]!, tx));
          }

          const got = (await call(tx, T1)).map((row) => row.lead_id);

          expect({ name, got }).toEqual({ name, got: inside });
          await tx.unsafe(`SET LOCAL ROLE ${READER}`);

          // The floor says the same, whatever the function says.
          const seen = (await tx`SELECT id FROM awcms_crm_leads`) as {
            id: string;
          }[];

          expect(seen.map((row) => row.id).sort()).toEqual([...inside].sort());
          await tx`RESET ROLE`;
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`DELETE FROM awcms_crm_lead_contact_points`;
          await tx`DELETE FROM awcms_crm_leads`;
        }

        // The setting's own 30 days.
        const customer = await lead(
          {
            category: "converted",
            entered: old,
            ended: old,
            recorded: longSettled
          },
          tx
        );

        for (const [ahead, expected] of [
          ["7 days", [customer]],
          ["7 days 1 microsecond", []]
        ] as const) {
          await settings(
            {
              identity: 12,
              changed: `${base} + interval '${ahead}' - interval '30 days'`
            },
            T1,
            tx
          );
          expect((await call(tx, T1)).map((row) => row.lead_id)).toEqual([
            ...expected
          ]);
        }
      });
    });

    test("a lead whose stage changed is no longer answered", async () => {
      if (!workerReady()) return;

      const id = await lead({ entered: endsIn("1 day") });

      expect(await answered()).toEqual([id]);
      await change(
        id,
        "stage_key = 'working', stage_category = 'working', stage_entered_at = now()"
      );
      expect(await answered()).toEqual([]);
    });

    test("a lead past its date that no sweep has taken is answered as overdue, and is gone after the sweep", async () => {
      if (!workerReady()) return;

      const late = await lead({ entered: endsIn("-10 days") });
      const ahead = await lead({ entered: endsIn("2 days") });
      const first = await list();

      expect(first.ok && first.leads.map((r) => [r.leadId, r.overdue])).toEqual(
        [
          [late, true],
          [ahead, false]
        ]
      );
      await asWorker((tx) => sweepLeadRetention(tx, T1, 100));
      expect(await answered()).toEqual([ahead]);
      expect(
        await asWorker((tx) =>
          createCrmLeadPortAdapter().listErasedLeadIds(tx, T1, [late, ahead])
        )
      ).toEqual([late]);
    });

    test("nobody is told about the erasure of free text, about a relationship nobody reported as ended, or while the period is off", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const textOnly = await lead({
        category: "converted",
        entered: "now() - interval '89 days'"
      });

      await getAdminSql()`
        INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
        VALUES (${T1}, ${textOnly}, 'call after lunch', ${users[T1]!})
      `;

      const customer = await lead(formerCustomer("1 day"));

      expect(await answered()).toEqual([customer]);
      await settings({ identity: null });
      expect(await answered()).toEqual([]);
    });

    test("a lead somebody already anonymised is not answered, and a deleted one is, as in the sweep", async () => {
      if (!workerReady()) return;

      await lead({
        status: "anonymized",
        entered: endsIn("-30 days"),
        points: []
      });

      const deleted = await lead({ entered: endsIn("1 day") });

      await change(deleted, `deleted_at = now(), deleted_by = '${users[T1]!}'`);
      expect(await answered()).toEqual([deleted]);
    });
  });

  describe("a restriction of processing (#2463)", () => {
    test("nobody is told about a lead that a restriction holds, nor one merged into it", async () => {
      if (!workerReady()) return;

      const admin = getAdminSql();
      const held = await lead({ entered: endsIn("1 day") });
      const absorbed = await lead({
        status: "merged",
        entered: endsIn("1 day"),
        updated: "now() - interval '60 days'"
      });
      const other = await lead({ entered: endsIn("1 day") });
      const [profile] = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${T1}, 'person', 'Held') RETURNING id
      `) as { id: string }[];

      await admin.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_crm_leads SET merged_into_lead_id = ${held}
          WHERE id = ${absorbed}
        `;
      });
      await admin`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id,
           method, provenance_ref, linked_by)
        VALUES (${T1}, ${profile!.id}, 'crm_leads', 'lead', ${held},
                'first_party_form', 'prov-1', ${users[T1]!})
      `;
      await admin`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${T1}, ${profile!.id}, now(), 'Asked by letter.', ${users[T1]!})
      `;

      const told = async () => {
        const answer = await list();

        if (!answer.ok) throw new Error(answer.reason);

        return answer.leads.map((row) => row.leadId).sort();
      };

      expect(await told()).toEqual([other]);

      await admin`DELETE FROM awcms_processing_restrictions WHERE tenant_id = ${T1}`;

      expect(await told()).toEqual([held, absorbed, other].sort());
    });

    test("nobody is told about the survivor of a live merge whose absorbed lead a restriction holds", async () => {
      if (!workerReady()) return;

      const admin = getAdminSql();
      const survivor = await lead({ entered: endsIn("1 day") });
      const absorbed = await lead({
        status: "merged",
        entered: endsIn("1 day"),
        updated: "now() - interval '60 days'"
      });
      const other = await lead({ entered: endsIn("1 day") });
      const [profile] = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${T1}, 'person', 'Held') RETURNING id
      `) as { id: string }[];

      await admin.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_crm_leads SET merged_into_lead_id = ${survivor}
          WHERE id = ${absorbed}
        `;
        await tx`
          INSERT INTO awcms_crm_lead_merges
            (tenant_id, survivor_lead_id, absorbed_lead_id, snapshot, note,
             merged_by, undo_until)
          VALUES (${T1}, ${survivor}, ${absorbed}, '{}'::jsonb, 'same person',
                  ${users[T1]!}, now() + interval '7 days')
        `;
      });
      await admin`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id,
           method, provenance_ref, linked_by)
        VALUES (${T1}, ${profile!.id}, 'crm_leads', 'lead', ${absorbed},
                'first_party_form', 'prov-1', ${users[T1]!})
      `;
      await admin`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${T1}, ${profile!.id}, now(), 'Asked by letter.', ${users[T1]!})
      `;

      const told = async () => {
        const answer = await list();

        if (!answer.ok) throw new Error(answer.reason);

        return answer.leads.map((row) => row.leadId).sort();
      };

      expect(await told()).toEqual([other]);

      await admin.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_crm_lead_merges
          SET reverted_at = now(), reverted_by = ${users[T1]!}
          WHERE tenant_id = ${T1} AND absorbed_lead_id = ${absorbed}
        `;
      });

      expect(await told()).toEqual([survivor, other].sort());

      await admin`DELETE FROM awcms_processing_restrictions WHERE tenant_id = ${T1}`;

      expect(await told()).toEqual([survivor, absorbed, other].sort());
    });
  });

  describe("the sweep and the notice agree", () => {
    /** A small deterministic generator, so a failure can be repeated. */
    function random(seed: number) {
      let state = seed;

      return (max: number) => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;

        return Math.floor((state / 0x7fffffff) * max) % max;
      };
    }

    const all = async (tx: Tx) => {
      const rows: Row[] = [];
      let after: [string, string] | null = null;

      for (;;) {
        const page = (await tx`
          SELECT *, due_at::text AS due_text
          FROM awcms_crm_lead_erasure_notice_due(
            ${T1}, 100, ${after?.[0] ?? null}::timestamptz,
            ${after?.[1] ?? null}::uuid)
        `) as (Row & { due_text: string })[];

        rows.push(...page);
        if (page.length < 100) return rows;
        after = [page[99]!.due_text, page[99]!.lead_id];
      }
    };
    const sweepSays = async (tx: Tx) =>
      (
        (await tx`
          SELECT lead_id, action FROM awcms_crm_lead_retention_due(${T1}, 1000)
        `) as { lead_id: string; action: string }[]
      )
        .filter((row) => row.action !== "erase_text")
        .map((row) => `${row.action} ${row.lead_id}`)
        .sort();

    test("over the ends of months, four settings and every kind of lead: whoever the sweep takes at any moment of the next 7 days is answered now, and stays answered", async () => {
      await frozen(async (tx, at) => {
        const pick = random(2378);
        const ends = [
          "2027-02-28 23:00:00+00",
          "2028-02-29 12:00:00+00",
          "2027-08-31 01:00:00+00",
          "2027-05-30 12:00:00+00"
        ];
        // Half of them within a day of the end of the month.
        const clock = (months: number) =>
          `timestamptz '${ends[pick(ends.length)]}' - interval '${months} months' + interval '${pick(2) ? pick(48) - 24 : pick(240) - 120} hours'`;
        const back = (days: number) =>
          `timestamptz '${ends[pick(ends.length)]}' - interval '${days} days' + interval '${pick(240) - 120} hours'`;
        const pointSets: Point[][] = [
          [{ kind: "phone" }],
          [{ kind: "email" }],
          [{ kind: "phone", revoked: true }],
          [{ kind: "phone", erased: true }],
          []
        ];

        for (let index = 0; index < 220; index += 1) {
          const category = ["new", "qualified", "lost", "converted"][pick(4)]!;
          const customer = category === "converted";
          const months = [1, 3, 6, 12][pick(4)]!;

          await lead(
            {
              category,
              status: !customer && pick(3) === 0 ? "merged" : "open",
              named: pick(3) > 0,
              points: pointSets[pick(pointSets.length)]!,
              entered:
                customer && pick(2) ? back([90, 30][pick(2)]!) : clock(months),
              updated: pick(2)
                ? back(30)
                : "timestamptz '2026-01-01 00:00:00+00'",
              ...(customer && pick(5) > 0
                ? {
                    ended: clock(months),
                    recorded: pick(2)
                      ? back(30)
                      : "timestamptz '2026-01-01 00:00:00+00'"
                  }
                : {})
            },
            tx
          );
        }

        let compared = 0;
        let flickers = 0;
        const kinds = new Set<string>();
        const dates = new Map<string, Date>();
        const HOUR = 3_600_000;

        for (const values of [
          null,
          { unconverted: 3, closed: 1, text: 30, identity: 3 },
          { identity: 6 },
          { identity: 1, changed: "timestamptz '2027-08-04 00:00:00+00'" }
        ]) {
          if (values) {
            await settings(
              { changed: "timestamptz '2026-01-01 00:00:00+00'", ...values },
              T1,
              tx
            );
          }

          dates.clear();

          for (const end of ends) {
            // Every 7 hours: over two weeks the sample passes every hour of the
            // day, so also those before and after the hour of a daily job.
            const moments: { at: number; sweep: string[]; notice: string[] }[] =
              [];

            for (let hour = -238; hour <= 168; hour += 7) {
              const moment = Date.parse(end) + hour * HOUR;

              await at(new Date(moment).toISOString());

              const notice = await all(tx);

              for (const row of notice) {
                kinds.add(row.action);
                dates.set(row.lead_id, row.due_at);
                // Nobody with more time than that.
                expect(row.due_at.getTime()).toBeLessThanOrEqual(
                  moment + 168 * HOUR
                );
              }

              moments.push({
                at: moment,
                sweep: await sweepSays(tx),
                notice: notice.map((r) => `${r.action} ${r.lead_id}`)
              });
            }

            for (const [index, { at: now, notice }] of moments.entries()) {
              const answered = new Set(notice);
              const missing = moments
                .filter((m) => m.at >= now && m.at <= now + 168 * HOUR)
                .flatMap((m) => m.sweep)
                .filter((row) => !answered.has(row));
              const lost = (moments[index - 1]?.notice ?? []).filter(
                (row) => !answered.has(row)
              );

              expect({ now: new Date(now), missing, lost }).toEqual({
                now: new Date(now),
                missing: [],
                lost: []
              });
              compared += notice.length;
              // The sweep's own condition does turn false again.
              flickers += (moments[index - 1]?.sweep ?? []).filter(
                (row) => !moments[index]!.sweep.includes(row)
              ).length;
            }
          }

          // Never due before the date, and due within one day after it.
          for (const [id, date] of [...dates].slice(0, 60)) {
            await at(new Date(date.getTime() - 1000).toISOString());
            expect((await sweepSays(tx)).join()).not.toContain(id);
            await at(new Date(date.getTime() + 24 * HOUR).toISOString());
            expect((await sweepSays(tx)).join()).toContain(id);
          }
        }

        expect(compared).toBeGreaterThan(5000);
        // Without this the sample would not hold the case it is here for.
        expect(flickers).toBeGreaterThan(20);
        expect([...kinds].sort()).toEqual([
          "anonymize",
          "anonymize_merged",
          "erase_identity"
        ]);
      });
    }, 90_000);

    test("at the end of a month a lead is answered for the whole 7 days, whatever the hour of the job", async () => {
      await frozen(async (tx, at) => {
        // Six months after 28 February 12:00 is 28 August 12:00. The sweep's own
        // condition is true then, false again on the mornings of 29, 30 and 31
        // August (six months before each is 28 February, but earlier in the
        // day), and true for good from 1 September.
        const id = await lead(
          { category: "lost", entered: "timestamptz '2027-02-28 12:00:00+00'" },
          tx
        );
        const due = "2027-08-28T12:00:00.000Z";

        for (const [moment, expected] of [
          ["2027-08-21 11:59:59+00", []],
          ["2027-08-21 12:00:00+00", [id]],
          ["2027-08-22 05:00:00+00", [id]],
          ["2027-08-23 05:00:00+00", [id]],
          ["2027-08-24 05:00:00+00", [id]],
          ["2027-08-27 05:00:00+00", [id]],
          ["2027-08-28 12:00:00+00", [id]],
          ["2027-08-29 05:00:00+00", [id]],
          ["2027-08-31 05:00:00+00", [id]],
          ["2027-09-01 05:00:00+00", [id]]
        ] as const) {
          await at(moment);

          const rows = await call(tx, T1);

          expect({ moment, ids: rows.map((row) => row.lead_id) }).toEqual({
            moment,
            ids: [...expected]
          });
          for (const row of rows) expect(row.due_at.toISOString()).toBe(due);

          await tx.unsafe(`SET LOCAL ROLE ${READER}`);
          expect(await tx`SELECT id FROM awcms_crm_leads`).toHaveLength(
            expected.length
          );
          await tx`RESET ROLE`;
        }

        await at("2027-08-28 12:00:00+00");
        expect(await sweepSays(tx)).toEqual([`anonymize ${id}`]);
        await at("2027-08-29 05:00:00+00");
        expect(await sweepSays(tx)).toEqual([]);
      });
    });

    test("a daily job sees every lead at least 6 days before the sweep can take it", async () => {
      await frozen(async (tx, at) => {
        const HOUR = 3_600_000;
        const start = Date.parse("2027-08-18 00:00:00+00");
        const seen = new Map<string, number>();
        const taken = new Map<string, number>();
        const ids: string[] = [];

        // Six months later is the end of August, or one of the days around it.
        for (let hour = -72; hour <= 72; hour += 5) {
          ids.push(
            await lead(
              {
                category: "lost",
                entered: `timestamptz '2027-02-28 12:00:00+00' + interval '${hour} hours'`
              },
              tx
            )
          );
        }

        // The job runs at 05:00 each day. The sweep is asked every hour, so this
        // is the earliest pass that any schedule of it could have.
        for (let hour = 0; hour <= 18 * 24; hour += 1) {
          const now = start + hour * HOUR;

          await at(new Date(now).toISOString());
          for (const row of await sweepSays(tx)) {
            const id = row.split(" ")[1]!;

            if (!taken.has(id)) taken.set(id, now);
          }
          if (hour % 24 !== 5) continue;
          for (const { lead_id } of await call(tx, T1)) {
            if (!seen.has(lead_id)) seen.set(lead_id, now);
          }
        }

        const warning = ids.map(
          (id) => (taken.get(id)! - seen.get(id)!) / HOUR
        );

        expect(warning.every(Number.isFinite)).toBe(true);
        expect(Math.min(...warning)).toBeGreaterThanOrEqual(6 * 24);
        // The sample holds a lead that came in just after a run of the job.
        expect(Math.min(...warning)).toBeLessThanOrEqual(6 * 24 + 6);
      });
    }, 60_000);

    test("the caller's time zone does not move the limit", async () => {
      await frozen(async (tx, at) => {
        // Behind UTC, 1 March 05:00 is still 28 February, and six months later
        // is 28 August there: three days before the 1 September of UTC. Ahead of
        // UTC, 28 August 20:00 is already the 29th, and six months later is the
        // last of February there too, on what is still the 27th in UTC.
        const zones = [
          "UTC",
          "Asia/Jakarta",
          "Pacific/Kiritimati",
          "Etc/GMT+12",
          "<-12>+12",
          "<-100>+100",
          "<+14>-14",
          // A zone that is CALLED UTC and is not. PostgreSQL 18 looks the name
          // in AT TIME ZONE 'UTC' up in the session's own zone first.
          "UTC+12",
          "UTC-14"
        ];

        for (const [moment, entered, due] of [
          [
            "2027-08-22 06:00:00+00",
            "2027-03-01 05:00:00+00",
            "2027-09-01T05:00:00.000Z"
          ],
          [
            "2027-02-21 10:00:00+00",
            "2026-08-28 20:00:00+00",
            "2027-02-28T20:00:00.000Z"
          ]
        ] as const) {
          await tx`RESET ROLE`;
          await tx`SET LOCAL TimeZone TO 'UTC'`;

          const id = await lead(
            { category: "lost", entered: `timestamptz '${entered}'` },
            tx
          );

          for (const zone of zones) {
            const see = async (ahead: string) => {
              await tx`RESET ROLE`;
              await tx`SET LOCAL TimeZone TO 'UTC'`;
              await at(ahead);
              await tx.unsafe(`SET LOCAL TimeZone TO '${zone}'`);
              await tx`SET LOCAL ROLE awcms_worker`;

              const rows = await call(tx, T1);

              await tx.unsafe(`SET LOCAL ROLE ${READER}`);

              const floor = (await tx`
                SELECT id FROM awcms_crm_leads WHERE id = ${id}
              `) as { id: string }[];

              return {
                due: rows
                  .filter((row) => row.lead_id === id)
                  .map((row) => row.due_at.toISOString()),
                floor: floor.length
              };
            };

            // Ten more hours or more: not yet, in any zone.
            expect({ zone, moment, seen: await see(moment) }).toEqual({
              zone,
              moment,
              seen: { due: [], floor: 0 }
            });
            // Seven days later it is answered everywhere, on one date.
            expect({
              zone,
              seen: await see(
                new Date(Date.parse(moment) + 168 * 3_600_000).toISOString()
              )
            }).toEqual({ zone, seen: { due: [due], floor: 1 } });
          }
        }
      });
    });
  });

  describe("what cannot be reached", () => {
    test("a lead with more time left: not answered, not with a chosen cursor or limit, and its number is not readable another way", async () => {
      if (!workerReady()) return;

      const far = await lead({ entered: endsIn("20 days") });
      const near = await lead({ entered: endsIn("1 day") });

      expect(await answered()).toEqual([near]);

      for (const after of [
        ["-infinity", "00000000-0000-0000-0000-000000000000"],
        ["2000-01-01T00:00:00Z", far],
        ["infinity", far]
      ] as [string, string][]) {
        const rows = await asWorker((tx) => call(tx, T1, 1000, after));

        expect(rows.map((row) => row.lead_id)).not.toContain(far);
      }

      await rolledBack(async (tx) => {
        await tx`SET LOCAL ROLE awcms_worker`;

        for (const statement of [
          "SELECT value_encrypted FROM awcms_crm_lead_contact_points",
          "SELECT id FROM awcms_crm_lead_contact_points",
          "SELECT display_name FROM awcms_crm_leads",
          "SELECT stage_entered_at FROM awcms_crm_leads",
          "UPDATE awcms_crm_leads_settings SET retention_unconverted_months = 1",
          "UPDATE awcms_data_lifecycle_legal_holds SET status = 'released'"
        ]) {
          await assertRejected(
            tx.savepoint((sp) => sp.unsafe(statement)),
            statement
          );
        }
      });

      // It cannot become the owner role either.
      expect(
        await getAdminSql()`
          SELECT count(*)::int AS members FROM pg_auth_members
          WHERE roleid = to_regrole(${READER})::oid
             OR member = to_regrole(${READER})::oid
        `
      ).toEqual([{ members: 0 }]);

      // The owner role itself sees only the lead inside the window.
      await rolledBack(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${READER}`);
        expect(await tx`SELECT id FROM awcms_crm_leads`).toEqual([
          { id: near }
        ]);
        expect(
          await tx`SELECT lead_id FROM awcms_crm_lead_contact_points`
        ).toEqual([{ lead_id: near }]);
        expect(
          await tx`
            SELECT value_encrypted FROM awcms_crm_lead_contact_points
            WHERE lead_id = ${far}
          `
        ).toHaveLength(0);
      });
    });

    test("nothing under a legal hold on everything or on the leads, by the function and by the floors; a hold of another module, a released one and another tenant's do not count", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const near = [
        await lead({ entered: endsIn("1 day") }),
        await lead(formerCustomer("2 days"))
      ];
      const seen = async () => {
        let ids: string[] = [];

        await rolledBack(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${READER}`);
          ids = (
            (await tx`
              SELECT l.id FROM awcms_crm_leads l
              UNION ALL
              SELECT c.lead_id FROM awcms_crm_lead_contact_points c
            `) as { id: string }[]
          ).map((row) => row.id);
        });

        return ids.sort();
      };
      const both = [...near, ...near].sort();

      for (const key of [null, "crm_leads.leads", "crm_leads.lead_notes"]) {
        await hold(key);
        expect({ key, ids: await answered() }).toEqual({ key, ids: [] });
        expect({ key, ids: await seen() }).toEqual({ key, ids: [] });
        await releaseHolds();
        expect(await answered()).toEqual(near);
      }

      await hold("crm_follow_up.tasks");
      await hold("crmaleads.leads");
      await hold(null, T2);
      expect(await answered()).toEqual(near);
      expect(await seen()).toEqual(both);
    });

    test("another tenant: refused by argument, without a tenant, and absent from the answer and from the floors", async () => {
      if (!workerReady()) return;

      const mine = await lead({ entered: endsIn("1 day") });
      const theirs = await lead({ tenant: T2, entered: endsIn("1 day") });

      expect(await answered(T1)).toEqual([mine]);
      expect(await answered(T2)).toEqual([theirs]);

      await rolledBack(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${READER}`);
        expect(await tx`SELECT id FROM awcms_crm_leads`).toEqual([
          { id: mine }
        ]);
        await tx`RESET ROLE`;
        await tx`SET LOCAL ROLE awcms_worker`;

        const refusal = async (
          context: string,
          argument: string | null
        ): Promise<string | undefined> => {
          let code: string | undefined;

          await tx
            .savepoint(async (sp) => {
              await sp`SELECT set_config('app.current_tenant_id', ${context}, true)`;
              await call(sp, argument as string);
            })
            .catch((error: { errno?: string; code?: string }) => {
              code = error.errno ?? error.code;
            });

          return code;
        };

        expect(await refusal(T1, T2)).toBe("42501");
        expect(await refusal(T1, null)).toBe("42501");
        expect(await refusal("", T1)).toBe("42501");
        expect(await refusal(T1, T1)).toBeUndefined();
      });
    });

    test("only the worker may ask: not the application role, not the public, not the sweep's own role", async () => {
      const rows = (await getAdminSql()`
        SELECT r.rolname AS role,
               has_function_privilege(r.oid, p.oid, 'EXECUTE') AS can
        FROM pg_proc p
        CROSS JOIN pg_roles r
        WHERE p.proname = 'awcms_crm_lead_erasure_notice_due'
          AND r.rolname LIKE 'awcms\\_%' AND NOT r.rolsuper
      `) as { role: string; can: boolean }[];

      expect(rows.length).toBeGreaterThan(5);
      expect(
        rows
          .filter((row) => row.can)
          .map((row) => row.role)
          .sort()
      ).toEqual([READER, "awcms_worker"].sort());
    });
  });

  describe("pages", () => {
    test("every lead once over the pages, also when several share one moment", async () => {
      if (!workerReady()) return;

      const ids: string[] = [];

      await getAdminSql().begin(async (tx) => {
        for (let index = 0; index < 25; index += 1) {
          ids.push(
            await lead(
              {
                // Five at one moment, and moments one microsecond apart.
                entered: `date_trunc('second', now()) + interval '1 day' - interval '12 months' + interval '${Math.floor(index / 5)} microseconds'`
              },
              tx
            )
          );
        }
      });

      const got: string[] = [];
      let after: CrmLeadErasureCursor | null = null;
      let pages = 0;

      do {
        const page = await list({ after, limit: 7 });

        if (!page.ok) throw new Error(page.reason);

        got.push(...page.leads.map((row) => row.leadId));
        after = page.next;
        pages += 1;
      } while (after && pages < 10);

      expect(pages).toBe(4);
      expect(got).toHaveLength(25);
      expect([...got].sort()).toEqual([...ids].sort());
    });

    test("a page costs what it answers and not one lookup for each lead of the backlog", async () => {
      const LEADS = 10_000;

      await settings({ identity: 12 });
      await rolledBack(async (tx) => {
        const { pipeline, revision } = pipelines[T1]!;

        await tx`SET LOCAL session_replication_role = replica`;
        // All overdue: seven of ten open, the others former customers.
        await tx`
          INSERT INTO awcms_crm_leads
            (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
             stage_entered_at, display_name, external_customer_ref,
             relationship_ended_at, relationship_end_recorded_at,
             relationship_end_change_ref, relationship_end_occurred_at)
          SELECT ${T1}, ${pipeline}, ${revision}, c.category, c.category,
                 now() - interval '14 months' - make_interval(hours => n), 'Load',
                 CASE WHEN c.category = 'converted' THEN 'cust-' || n END,
                 CASE WHEN c.category = 'converted'
                      THEN now() - interval '13 months' - make_interval(hours => n) END,
                 CASE WHEN c.category = 'converted' THEN now() - interval '40 days' END,
                 CASE WHEN c.category = 'converted' THEN 'end' END,
                 CASE WHEN c.category = 'converted' THEN now() END
          FROM generate_series(1, ${LEADS}::int) AS n,
               LATERAL (SELECT CASE WHEN n % 10 < 7 THEN 'new'
                                    ELSE 'converted' END AS category) AS c
        `;
        await tx`SET LOCAL session_replication_role = origin`;
        await tx`ANALYZE awcms_crm_leads`;

        const reads = async () =>
          (
            (await tx`
              SELECT
                (SELECT seq_scan + coalesce(idx_scan, 0)
                 FROM pg_stat_xact_user_tables
                 WHERE relname = 'awcms_crm_leads_settings')::int AS settings,
                (SELECT seq_scan + coalesce(idx_scan, 0)
                 FROM pg_stat_xact_user_tables
                 WHERE relname = 'awcms_data_lifecycle_legal_holds')::int AS holds,
                -- For an index this is the number of its entries that were read.
                pg_stat_get_xact_tuples_returned(
                  'awcms_crm_leads_retention_idx'::regclass)::int AS open_leads
            `) as { settings: number; holds: number; open_leads: number }[]
          )[0]!;
        const cost = async (after: [string, string] | null) => {
          const before = await reads();
          const rows = await call(tx, T1, 100, after);
          const now = await reads();

          return {
            rows: rows.length,
            settings: now.settings - before.settings,
            holds: now.holds - before.holds,
            open_leads: now.open_leads - before.open_leads
          };
        };
        const newest = (
          (await tx`
            SELECT (max(stage_entered_at) + interval '12 months'
                    - interval '100 hours')::text AS due
            FROM awcms_crm_leads WHERE stage_category = 'new'
          `) as { due: string }[]
        )[0]!.due;

        for (const after of [
          null,
          [newest, "00000000-0000-0000-0000-000000000000"]
        ] as ([string, string] | null)[]) {
          const page = await cost(after);

          // Measured: 11 and 4. One for each lead would be 10,000.
          expect(page.rows).toBe(100);
          expect(page.settings).toBeLessThan(100);
          expect(page.holds).toBeLessThan(100);
          // The end of the backlog reads the end of the index.
          if (after) {
            expect(page.open_leads).toBeGreaterThan(0);
            expect(page.open_leads).toBeLessThan(1000);
          }
        }
      });
    });

    test("the size is held between 1 and 100, and half a cursor is refused", async () => {
      if (!workerReady()) return;

      await getAdminSql().begin(async (tx) => {
        for (let index = 0; index < 103; index += 1) {
          await lead({ entered: endsIn("1 day"), points: [] }, tx);
        }
      });

      for (const [limit, size] of [
        [null, 1],
        [0, 1],
        [-5, 1],
        [2, 2],
        [101, 100],
        [100000, 100]
      ] as const) {
        const rows = await asWorker((tx) => call(tx, T1, limit));

        expect({ limit, size: rows.length }).toEqual({ limit, size });
      }

      const page = await list({ after: null, limit: 1000 });

      expect(page.ok && page.leads.length).toBe(100);
      expect(page.ok && page.next).not.toBeNull();

      await rolledBack(async (tx) => {
        for (const half of [
          "now(), NULL",
          "NULL, '00000000-0000-0000-0000-000000000000'"
        ]) {
          await assertRejected(
            tx.savepoint((sp) =>
              sp.unsafe(
                `SELECT * FROM awcms_crm_lead_erasure_notice_due('${T1}', 1, ${half})`
              )
            ),
            half
          );
        }
      });
    });

    test("the caller's date style changes neither the dates nor the pages", async () => {
      if (!workerReady()) return;

      const ids: string[] = [];

      for (const days of [1, 2, 3]) {
        ids.push(await lead({ entered: endsIn(`${days} days`) }));
      }

      const adapter = createCrmLeadErasureNoticeAdapter();
      const run = (style: string, zone: string) =>
        asWorker(async (tx) => {
          await tx.unsafe(`SET LOCAL DateStyle TO '${style}'`);
          await tx.unsafe(`SET LOCAL TimeZone TO '${zone}'`);

          const seen: [string, string][] = [];
          const cursors: string[] = [];
          let after: CrmLeadErasureCursor | null = null;

          for (let page = 0; page < 5; page += 1) {
            const answer = await adapter.listLeadsNearingErasure(tx, T1, {
              after,
              limit: 1
            });

            if (!answer.ok) throw new Error(`${style}: ${answer.reason}`);

            for (const row of answer.leads) {
              seen.push([row.leadId, row.dueAt.toISOString()]);
            }

            after = answer.next;
            if (!after) break;
            cursors.push(after.dueAt);
          }

          return { seen, cursors };
        });
      const iso = await run("ISO, MDY", "UTC");

      expect(iso.seen.map(([id]) => id)).toEqual(ids);

      for (const cursor of iso.cursors) {
        expect(cursor).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      }

      for (const [style, zone] of [
        ["SQL, DMY", "Asia/Jakarta"],
        ["German", "UTC"],
        ["Postgres, MDY", "America/New_York"]
      ] as const) {
        expect(await run(style, zone)).toEqual(iso);
      }
    });

    test("a cursor that is not one is refused before anything is read", async () => {
      if (!workerReady()) return;

      await lead({ entered: endsIn("1 day") });

      const at = "2027-01-01T00:00:00.000000Z";
      const id = crypto.randomUUID();

      for (const request of [
        { after: { dueAt: "yesterday", leadId: id }, limit: 5 },
        { after: { dueAt: "", leadId: id }, limit: 5 },
        { after: { dueAt: "2027-01-01 00:00:00+00", leadId: id }, limit: 5 },
        {
          after: { dueAt: "2027-13-01T00:00:00.000000Z", leadId: id },
          limit: 5
        },
        {
          after: { dueAt: "2027-02-30T00:00:00.000000Z", leadId: id },
          limit: 5
        },
        { after: { dueAt: at, leadId: "x" }, limit: 5 },
        { after: null, limit: Number.NaN },
        { after: null, limit: 1.5 }
      ]) {
        expect(await list(request)).toEqual({
          ok: false,
          reason: "input_invalid"
        });
      }
    });
  });

  describe("the one destination", () => {
    test("the newest live phone, the number of live ones, and never a revoked, erased or other contact", async () => {
      if (!workerReady()) return;

      const two = await lead({
        entered: endsIn("1 day"),
        points: [
          { value: PHONE, createdDaysAgo: 2 },
          { value: OLD_PHONE, createdDaysAgo: 9 },
          { value: "+6281200023783", createdDaysAgo: 1, revoked: true },
          { kind: "email" }
        ]
      });
      const none = await lead({
        entered: endsIn("2 days"),
        points: [{ kind: "email" }, { revoked: true }, { erased: true }]
      });
      const answer = await list();

      if (!answer.ok) throw new Error(answer.reason);

      expect(answer.leads).toHaveLength(2);
      expect(answer.leads[0]).toMatchObject({
        leadId: two,
        destination: { kind: "phone", value: PHONE },
        noDestinationReason: null,
        livePhoneCount: 2
      });
      expect(answer.leads[1]).toMatchObject({
        leadId: none,
        destination: null,
        noDestinationReason: "no_live_phone",
        livePhoneCount: 0
      });
    });

    test("a former customer without a name is answered too, whatever kind of contact is left", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const byEmail = await lead(
        formerCustomer("1 day", { named: false, points: [{ kind: "email" }] })
      );
      const byRevoked = await lead(
        formerCustomer("2 days", { named: false, points: [{ revoked: true }] })
      );

      await lead(
        formerCustomer("1 day", { named: false, points: [{ erased: true }] })
      );
      await lead(formerCustomer("1 day", { named: false, points: [] }));

      const rows = await asWorker((tx) => call(tx, T1));

      expect(rows.map((row) => [row.lead_id, row.value_encrypted])).toEqual([
        [byEmail, null],
        [byRevoked, null]
      ]);
    });

    test("one value that does not decrypt costs that lead its destination and nobody else", async () => {
      if (!workerReady()) return;

      const good = await lead({ entered: endsIn("1 day") });
      const bad = await lead({
        entered: endsIn("2 days"),
        points: [{ raw: "v2:k9:AAAA:AAAA:AAAA" }]
      });
      const last = await lead({ entered: endsIn("3 days") });
      const answer = await list();

      if (!answer.ok) throw new Error(answer.reason);

      expect(
        answer.leads.map((row) => [
          row.leadId,
          row.destination?.value ?? null,
          row.noDestinationReason
        ])
      ).toEqual([
        [good, PHONE, null],
        [bad, null, "undecryptable"],
        [last, PHONE, null]
      ]);
    });

    test("without the key nothing is asked and nothing is recorded, and only this adapter answers", async () => {
      if (!workerReady()) return;

      await lead({ entered: endsIn("1 day") });

      const refused = { ok: false, reason: "keys_unavailable" } as const;
      const keys = process.env.CRM_LEADS_ENCRYPTION_KEYS;

      expect(await list(undefined, createCrmLeadPortAdapter())).toEqual(
        refused
      );
      expect(await list(undefined, createCrmLeadContactPortAdapter())).toEqual(
        refused
      );

      try {
        delete process.env.CRM_LEADS_ENCRYPTION_KEYS;
        expect(
          await list(undefined, createCrmLeadErasureNoticeAdapter())
        ).toEqual(refused);
      } finally {
        process.env.CRM_LEADS_ENCRYPTION_KEYS = keys;
      }

      expect(
        await getAdminSql()`SELECT 1 FROM awcms_audit_events`
      ).toHaveLength(0);
    });

    test("it needs one key, not the two of the request side, and gives no other destination", async () => {
      if (!workerReady()) return;

      const id = await lead({ entered: endsIn("1 day") });
      const hash = process.env.CRM_LEADS_HASH_KEYS;

      try {
        delete process.env.CRM_LEADS_HASH_KEYS;

        const adapter = createCrmLeadErasureNoticeAdapter();
        const answer = await list(undefined, adapter);

        expect(answer.ok && answer.leads[0]?.destination?.value).toBe(PHONE);
        expect(
          await asWorker((tx) =>
            adapter.resolveContactDestination(tx, T1, {
              leadId: id,
              kind: "phone"
            })
          )
        ).toEqual({ outcome: "keys_unavailable" });
      } finally {
        process.env.CRM_LEADS_HASH_KEYS = hash;
      }
    });
  });

  describe("after the erasure: which former customers lost their name and contacts", () => {
    const erasedOf = (ids: string[], tenant = T1) =>
      asWorker(
        (tx) =>
          createCrmLeadPortAdapter().listIdentityErasedLeadIds(tx, tenant, ids),
        tenant
      );
    /** With its live conversion, which the triggers ask for when the sweep runs. */
    const customerOf = async (ahead: string | null, tenant = T1) => {
      const id = await lead(
        ahead === null
          ? {
              category: "converted",
              entered: "now() - interval '3 years'",
              tenant
            }
          : formerCustomer(ahead, { tenant })
      );

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_crm_lead_conversions
            (tenant_id, lead_id, mode, external_customer_ref, evidence_ref,
             occurred_at, recorded_by)
          SELECT tenant_id, id, 'authority_confirmed', external_customer_ref,
                 ${`evidence-${id}`},
                 stage_entered_at, ${users[tenant]!}
          FROM awcms_crm_leads WHERE id = ${id}
        `;
      });

      return id;
    };
    /** The text of the error, so that another failure is not taken for a refusal. */
    const refusal = (attempt: Promise<unknown>) =>
      attempt.then(
        () => "it was answered",
        (error: unknown) => String((error as Error).message)
      );
    const sweep = (tenant = T1) =>
      asWorker((tx) => sweepLeadRetention(tx, tenant, 100), tenant);

    test("a job learns it from the sweep on, and of nobody else", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const customer = await customerOf("-1 day");
      const removed = await customerOf("-1 day");
      const later = await customerOf("2 days");
      const current = await customerOf(null);
      const prospect = await lead({ entered: endsIn("-1 day") });
      const asked = [
        customer.toUpperCase(),
        customer,
        removed,
        later,
        current,
        prospect,
        crypto.randomUUID(),
        "not-an-id"
      ];

      // A deleted lead is swept too, and its person has the same right to know.
      await change(removed, "deleted_at = now()");
      expect(await erasedOf(asked)).toEqual([]);
      await sweep();
      expect((await erasedOf(asked)).sort()).toEqual(
        [customer, removed].sort()
      );
      expect(await erasedOf([later, current])).toEqual([]);
      expect(await erasedOf([])).toEqual([]);

      // The two questions share no lead: an anonymised one is the other's.
      expect(
        await asWorker((tx) =>
          createCrmLeadPortAdapter().listErasedLeadIds(tx, T1, [
            customer,
            removed,
            later,
            current,
            prospect
          ])
        )
      ).toEqual([prospect]);
    });

    test("no longer once the relationship is active again, or the lead is anonymised", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const again = await customerOf("-1 day");
      const gone = await customerOf("-1 day");

      await sweep();
      expect(await erasedOf([again, gone])).toHaveLength(2);
      await change(
        again,
        "relationship_ended_at = NULL, relationship_end_change_ref = NULL, relationship_end_occurred_at = NULL"
      );
      expect(await erasedOf([again, gone])).toEqual([gone]);
      await change(
        gone,
        "status = 'anonymized', anonymized_at = now(), external_customer_ref = NULL"
      );
      expect(await erasedOf([again, gone])).toEqual([]);
    });

    /** With every trigger on, as staff would enter it. The values are invented. */
    const enterContact = (id: string, revoked = false) =>
      getAdminSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
        await tx`
          INSERT INTO awcms_crm_lead_contact_points
            (tenant_id, lead_id, kind, value_encrypted, value_hash, value_masked,
             revoked_at)
          VALUES (${T1}, ${id}, 'email', 'stored',
                  ${`h1:${crypto.randomUUID().replaceAll("-", "").padEnd(64, "0")}`},
                  '***', ${revoked ? tx`now()` : null})
        `;
      });

    test("not while there is a name or a contact again, and again once that is erased", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const untouched = await customerOf("-1 day");
      const named = await customerOf("-1 day");
      const reachable = await customerOf("-1 day");
      const withdrawn = await customerOf("-1 day");
      const all = [untouched, named, reachable, withdrawn];

      await sweep();
      expect((await erasedOf(all)).sort()).toEqual([...all].sort());

      await change(named, "display_name = 'Entered Again'");
      expect((await erasedOf(all)).sort()).toEqual(
        [untouched, reachable, withdrawn].sort()
      );
      await enterContact(reachable);
      expect((await erasedOf(all)).sort()).toEqual(
        [untouched, withdrawn].sort()
      );
      // A revoked contact still holds its value, so the sweep counts it as well.
      await enterContact(withdrawn, true);
      expect(await erasedOf(all)).toEqual([untouched]);

      // The marker alone would have said yes to all four.
      expect(
        await getAdminSql()`
          SELECT count(*)::int AS marked FROM awcms_crm_leads
          WHERE id IN ${getAdminSql()(all)} AND identity_erased_at IS NOT NULL
        `
      ).toEqual([{ marked: 4 }]);

      await sweep();
      expect((await erasedOf(all)).sort()).toEqual([...all].sort());
    });

    test("a legal hold keeps what was entered again, so the answer stays no until it is released and swept", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const untouched = await customerOf("-1 day");
      const again = await customerOf("-1 day");

      await sweep();
      await enterContact(again);

      try {
        await hold("crm_leads.leads");
        await sweep();
        // What was erased before the hold stays erased.
        expect(await erasedOf([untouched, again])).toEqual([untouched]);
      } finally {
        await releaseHolds();
      }

      expect(await erasedOf([untouched, again])).toEqual([untouched]);
      await sweep();
      expect(await erasedOf([untouched, again])).toHaveLength(2);
    });

    test("at most 1,000 ids in one question, and more is refused, not cut", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });

      const customer = await customerOf("-1 day");
      const others = Array.from({ length: 999 }, () => crypto.randomUUID());

      await sweep();
      expect(await erasedOf([...others, customer])).toEqual([customer]);
      expect(
        await refusal(erasedOf([...others, crypto.randomUUID(), customer]))
      ).toContain("at most 1000 lead ids");
    });

    test("another tenant: refused by argument, without a tenant, and absent from the answer and from the floor", async () => {
      if (!workerReady()) return;

      await settings({ identity: 12 });
      await settings({ identity: 12 }, T2);

      const mine = await customerOf("-1 day");
      const kept = await customerOf("2 days");
      const other = await customerOf("-1 day", T2);

      await sweep();
      await sweep(T2);
      expect(await erasedOf([mine, other])).toEqual([mine]);
      expect(await erasedOf([mine, other], T2)).toEqual([other]);

      const ask = (tx: Bun.SQL, tenant: string | null) =>
        tx`SELECT awcms_crm_lead_identity_erased(${tenant}::uuid, ${other}::uuid)`;

      expect(await refusal(asWorker((tx) => ask(tx, T2)))).toContain(
        "transaction tenant"
      );
      expect(await refusal(asWorker((tx) => ask(tx, null)))).toContain(
        "transaction tenant"
      );
      expect(
        await refusal(getWorkerRoleSql().begin((tx) => ask(tx, T2)))
      ).toContain("transaction tenant");

      // The owner role itself sees the erased leads of this tenant and no more.
      await rolledBack(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${ERASED_READER}`);

        const seen = (await tx`SELECT id FROM awcms_crm_leads`) as {
          id: string;
        }[];

        expect(seen.map((row) => row.id)).toEqual([mine]);
        expect(seen.map((row) => row.id)).not.toContain(kept);
        expect(
          await tx`SELECT lead_id FROM awcms_crm_lead_contact_points`
        ).toEqual([]);
      });

      // Of a contact entered again it sees that it is there, and no value. A lead
      // with a name again it does not see at all, so no name can be read.
      const renamed = await customerOf("-1 day");

      await sweep();
      await change(renamed, "display_name = 'Entered Again'");
      await enterContact(mine);
      await enterContact(renamed);
      await rolledBack(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${ERASED_READER}`);
        expect(await tx`SELECT id, display_name FROM awcms_crm_leads`).toEqual([
          { id: mine, display_name: null }
        ]);
        expect(
          await tx`SELECT lead_id FROM awcms_crm_lead_contact_points`
        ).toEqual([{ lead_id: mine }]);
        expect(
          await refusal(
            tx.savepoint(
              (sp) => sp`SELECT value_masked FROM awcms_crm_lead_contact_points`
            )
          )
        ).toContain("permission denied");
      });
    });

    test("only the worker may ask, and it gets a yes or no and not the date", async () => {
      if (!workerReady()) return;

      const executors = (await getAdminSql()`
        SELECT DISTINCT a.grantee::regrole::text AS name
        FROM pg_proc p, aclexplode(p.proacl) AS a
        WHERE p.oid = to_regprocedure('awcms_crm_lead_identity_erased(uuid,uuid)')
          AND a.privilege_type = 'EXECUTE'
      `) as { name: string }[];

      expect(executors.map((row) => row.name).sort()).toEqual(
        [ERASED_READER, "awcms_worker"].sort()
      );
      expect(
        await refusal(
          asWorker((tx) => tx`SELECT identity_erased_at FROM awcms_crm_leads`)
        )
      ).toContain("permission denied");
      expect(
        await refusal(
          rolledBack(async (tx) => {
            await tx`SET LOCAL ROLE awcms_app`;
            await tx`SELECT awcms_crm_lead_identity_erased(${T1}, ${T1})`;
          })
        )
      ).toContain("permission denied");
    });
  });

  describe("security:readiness", () => {
    const FUNCTION =
      "awcms_crm_lead_erasure_notice_due(uuid, integer, timestamptz, uuid)";
    const findings = async (db: Bun.SQL) => [
      await pinDefinerFunction(db, CRM_LEAD_ERASURE_NOTICE_FUNCTION),
      ...(await Promise.all(
        CRM_LEAD_NOTICE_READER_FLOOR_POLICIES.map((pin) =>
          pinPolicyExpression(db, pin)
        )
      )),
      ...(await checkCrmLeadNoticeReader(db)),
      await pinDefinerFunction(db, CRM_LEAD_IDENTITY_ERASED_FUNCTION),
      ...(await Promise.all(
        CRM_LEAD_IDENTITY_ERASED_FLOOR_POLICIES.map((pin) =>
          pinPolicyExpression(db, pin)
        )
      )),
      ...(await checkCrmLeadIdentityErasedReader(db))
    ];
    const ERASED_FUNCTION = "awcms_crm_lead_identity_erased(uuid, uuid)";
    const ERASED_FLOOR = "awcms_crm_leads_identity_erased_reader_floor";
    const ERASED_POINTS_FLOOR =
      "awcms_crm_lead_contact_points_identity_erased_reader_floor";

    test("the migrated database has no finding", async () => {
      expect((await findings(getAdminSql())).filter(Boolean)).toEqual([]);
    });

    test("a default time zone that is not UTC is named, for the database and for the background role", async () => {
      const name = (
        (await getAdminSql()`SELECT current_database() AS name`) as {
          name: string;
        }[]
      )[0]!.name;
      const after = async (...statements: string[]) => {
        let found: string[] = [];

        await rolledBack(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);
          found = await findNonUtcDefaults(tx);
        });

        return found;
      };
      const database = (zone: string) =>
        `ALTER DATABASE "${name}" SET TimeZone TO '${zone}'`;
      const role = (zone: string, where = "") =>
        `ALTER ROLE awcms_worker ${where} SET TimeZone TO '${zone}'`;

      expect(await after()).toEqual([]);
      expect(await after(database("Etc/UTC"), role("GMT"))).toEqual([]);
      // The database's own default is every other session's.
      expect(await after(database("Asia/Jakarta"))).toHaveLength(2);
      expect(await after(database("Asia/Jakarta"), role("UTC"))).toEqual([
        expect.stringContaining("Asia/Jakarta")
      ]);
      expect(await after(role("America/New_York"))).toEqual([
        expect.stringContaining("awcms_worker")
      ]);
      // The most specific setting wins, and a name that begins with UTC is not UTC.
      expect(
        await after(role("UTC"), role("UTC+12", `IN DATABASE "${name}"`))
      ).toEqual([expect.stringContaining("UTC+12")]);
      expect(
        await after(role("UTC+12"), role("UTC", `IN DATABASE "${name}"`))
      ).toEqual([]);
    });

    const POINTS = "awcms_crm_lead_contact_points";

    for (const [what, statement] of [
      [
        "the application role may ask",
        `GRANT EXECUTE ON FUNCTION ${FUNCTION} TO awcms_app`
      ],
      ["everybody may ask", `GRANT EXECUTE ON FUNCTION ${FUNCTION} TO PUBLIC`],
      [
        "another search path",
        `ALTER FUNCTION ${FUNCTION} SET search_path = pg_temp, public`
      ],
      ["another owner", `ALTER FUNCTION ${FUNCTION} OWNER TO CURRENT_USER`],
      ["it runs as the caller", `ALTER FUNCTION ${FUNCTION} SECURITY INVOKER`],
      [
        "no floor on the leads",
        "DROP POLICY awcms_crm_leads_notice_reader_floor ON awcms_crm_leads"
      ],
      [
        "no floor on the contacts",
        `DROP POLICY ${POINTS}_notice_reader_floor ON ${POINTS}`
      ],
      [
        "a wider floor",
        `ALTER POLICY ${POINTS}_notice_reader_floor ON ${POINTS} USING (true)`
      ],
      [
        "a permissive policy of its own",
        `CREATE POLICY extra ON ${POINTS} FOR SELECT TO ${READER} USING (true)`
      ],
      [
        "a permissive policy for everybody",
        `CREATE POLICY extra ON ${POINTS} FOR SELECT USING (true)`
      ],
      ["a column more", `GRANT SELECT (value_hash) ON ${POINTS} TO ${READER}`],
      ["a column less", `REVOKE SELECT (kind) ON ${POINTS} FROM ${READER}`],
      ["a write", `GRANT UPDATE (revoked_at) ON ${POINTS} TO ${READER}`],
      ["a whole table", `GRANT SELECT ON awcms_crm_leads TO ${READER}`],
      ["another table", `GRANT SELECT (id) ON awcms_profiles TO ${READER}`],
      ["a login", `ALTER ROLE ${READER} LOGIN`],
      ["no row security", `ALTER ROLE ${READER} BYPASSRLS`],
      ["a member", `GRANT ${READER} TO awcms_worker`],
      [
        "a second function",
        `ALTER FUNCTION awcms_crm_lead_retention_held(uuid) OWNER TO ${READER}`
      ],
      [
        "row security not forced",
        `ALTER TABLE ${POINTS} NO FORCE ROW LEVEL SECURITY`
      ],
      [
        "the application role may ask who was erased",
        `GRANT EXECUTE ON FUNCTION ${ERASED_FUNCTION} TO awcms_app`
      ],
      [
        "who was erased, by another owner",
        `ALTER FUNCTION ${ERASED_FUNCTION} OWNER TO CURRENT_USER`
      ],
      [
        "who was erased, without the floor",
        `DROP POLICY ${ERASED_FLOOR} ON awcms_crm_leads`
      ],
      [
        "who was erased, with a wider floor",
        `ALTER POLICY ${ERASED_FLOOR} ON awcms_crm_leads USING (true)`
      ],
      [
        "who was erased, with a permissive policy of its own",
        `CREATE POLICY extra ON awcms_crm_leads FOR SELECT TO ${ERASED_READER} USING (true)`
      ],
      [
        "who was erased, with a column more",
        `GRANT SELECT (external_customer_ref) ON awcms_crm_leads TO ${ERASED_READER}`
      ],
      [
        "who was erased, with a column less",
        `REVOKE SELECT (identity_erased_at) ON awcms_crm_leads FROM ${ERASED_READER}`
      ],
      [
        "who was erased, with a floor that shows a name",
        `ALTER POLICY ${ERASED_FLOOR} ON awcms_crm_leads USING (identity_erased_at IS NOT NULL)`
      ],
      [
        "who was erased, without the contact floor",
        `DROP POLICY ${ERASED_POINTS_FLOOR} ON ${POINTS}`
      ],
      [
        "who was erased, with a wider contact floor",
        `ALTER POLICY ${ERASED_POINTS_FLOOR} ON ${POINTS} USING (erased_at IS NULL)`
      ],
      [
        "who was erased, with a contact floor that hides what is left",
        `ALTER POLICY ${ERASED_POINTS_FLOOR} ON ${POINTS} USING (false)`
      ],
      [
        "who was erased, with a contact value",
        `GRANT SELECT (value_encrypted) ON ${POINTS} TO ${ERASED_READER}`
      ],
      [
        "who was erased, blind to the name",
        `REVOKE SELECT (display_name) ON awcms_crm_leads FROM ${ERASED_READER}`
      ],
      // The function says yes when it sees NO contact, so hiding them is a danger.
      [
        "a restrictive policy for everybody that hides the contacts",
        `CREATE POLICY extra ON ${POINTS} AS RESTRICTIVE FOR SELECT USING (false)`
      ],
      [
        "a policy that hides the contacts under the name of the lead floor",
        `CREATE POLICY ${ERASED_FLOOR} ON ${POINTS} AS RESTRICTIVE FOR SELECT TO ${ERASED_READER} USING (false)`
      ],
      [
        "no tenant isolation on the contacts",
        `DROP POLICY ${POINTS}_tenant_isolation ON ${POINTS}`
      ],
      [
        "the tenant isolation of the contacts for another role only",
        `ALTER POLICY ${POINTS}_tenant_isolation ON ${POINTS} TO awcms_app`
      ],
      [
        "the tenant isolation of the leads for another role only",
        "ALTER POLICY awcms_crm_leads_tenant_isolation ON awcms_crm_leads TO awcms_app"
      ],
      ["who was erased, with a login", `ALTER ROLE ${ERASED_READER} LOGIN`],
      [
        "who was erased, with a member",
        `GRANT ${ERASED_READER} TO awcms_worker`
      ],
      [
        "who was erased, with a second function",
        `ALTER FUNCTION awcms_crm_lead_retention_held(uuid) OWNER TO ${ERASED_READER}`
      ]
    ] as const) {
      test(`is a finding: ${what}`, async () => {
        let found: (string | null)[] = [];

        await rolledBack(async (tx) => {
          await tx.unsafe(statement);
          found = await findings(tx);
        });

        expect(found.filter(Boolean).length).toBeGreaterThan(0);
      });
    }
  });

  test("one audit row with counts for a page that is not empty, and the number, the name and the ids are nowhere: no log line, no event, no audit row", async () => {
    if (!workerReady()) return;

    await settings({ identity: 12 });

    const ids = [
      await lead({ entered: endsIn("-10 days") }),
      await lead(formerCustomer("1 day")),
      await lead({
        entered: endsIn("2 days"),
        points: [{ raw: "v2:k9:AAAA:AAAA:AAAA" }]
      }),
      await lead({ entered: endsIn("3 days"), points: [{ kind: "email" }] })
    ];
    const logged: unknown[] = [];

    setLogSink((entry) => logged.push(entry));

    try {
      const answer = await list();

      expect(answer.ok && answer.leads).toHaveLength(4);
      // An empty page writes nothing.
      expect((await list(undefined, undefined, T2)).ok).toBe(true);
    } finally {
      setLogSink(null);
    }

    const audits = (await getAdminSql()`
      SELECT tenant_id, module_key, action, resource_type, resource_id, severity,
             actor_tenant_user_id, message, attributes::text AS attributes
      FROM awcms_audit_events
    `) as Record<string, string | null>[];

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenant_id: T1,
      module_key: "crm_leads",
      action: "crm_leads.lead.erasure_notice_listed",
      resource_type: "lead",
      resource_id: null,
      actor_tenant_user_id: null
    });
    expect(JSON.parse(audits[0]!.attributes!)).toEqual({
      anonymize: 3,
      anonymizeMerged: 0,
      eraseIdentity: 1,
      withDestination: 2,
      withoutDestination: 1,
      undecryptable: 1,
      overdue: 1
    });
    expect(await getAdminSql()`SELECT 1 FROM awcms_domain_events`).toHaveLength(
      0
    );

    const traces = JSON.stringify([logged, audits]);

    for (const secret of [
      PHONE,
      PHONE.slice(1),
      PHONE.slice(-8),
      EMAIL,
      "Prospect",
      "v2:",
      ...ids
    ]) {
      expect({ secret, found: traces.includes(secret) }).toEqual({
        secret,
        found: false
      });
    }
  });
});

/**
 * Which leads the retention sweep erases within 96 hours, with one phone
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
  CRM_LEAD_NOTICE_READER_FLOOR_POLICIES,
  checkCrmLeadNoticeReader
} from "../../scripts/lib/crm-lead-erasure-notice-readiness";
import {
  pinDefinerFunction,
  pinPolicyExpression
} from "../../scripts/security-readiness";

const T1 = "e2378000-0000-4000-8000-0000000000a1";
const T2 = "e2378000-0000-4000-8000-0000000000b1";
const READER = "awcms_crm_lead_notice_reader";
const RETAINER = "awcms_crm_lead_retainer";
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

    test("the limit is 96 hours exactly, for every clock of every kind", async () => {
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

          for (const ahead of ["-1 hour", "95 hours", "96 hours"]) {
            inside.push(await lead(spec(ahead)[name]!, tx));
          }
          for (const ahead of ["96 hours 1 microsecond", "97 hours"]) {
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
          ["96 hours", [customer]],
          ["96 hours 1 microsecond", []]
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

    test("over the ends of months, four settings and every kind of lead: answered now = due in 96 hours, and no date is too late", async () => {
      await frozen(async (tx, at) => {
        const pick = random(2378);
        const ends = [
          "2027-02-28 23:00:00+00",
          "2028-02-29 12:00:00+00",
          "2027-08-31 01:00:00+00",
          "2027-05-01 00:00:00+00"
        ];
        const clock = (months: number) =>
          `timestamptz '${ends[pick(ends.length)]}' - interval '${months} months' + interval '${pick(240) - 120} hours'`;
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
        const kinds = new Set<string>();
        const dates = new Map<string, Date>();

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
            for (let hour = -168; hour <= 72; hour += 8) {
              const now = new Date(Date.parse(end) + hour * 3_600_000);

              await at(now.toISOString());

              const notice = await all(tx);

              await at(new Date(now.getTime() + 96 * 3_600_000).toISOString());

              const expected = await sweepSays(tx);

              expect({
                now,
                got: notice.map((r) => `${r.action} ${r.lead_id}`).sort()
              }).toEqual({ now, got: expected });
              compared += expected.length;

              for (const row of notice) {
                kinds.add(row.action);
                dates.set(row.lead_id, row.due_at);
              }
            }
          }

          // Never due before the date, and due at most one day after it.
          for (const [id, date] of [...dates].slice(0, 60)) {
            await at(new Date(date.getTime() - 1000).toISOString());
            expect((await sweepSays(tx)).join()).not.toContain(id);
            await at(new Date(date.getTime() + 24 * 3_600_000).toISOString());
            expect((await sweepSays(tx)).join()).toContain(id);
          }
        }

        expect(compared).toBeGreaterThan(5000);
        expect([...kinds].sort()).toEqual([
          "anonymize",
          "anonymize_merged",
          "erase_identity"
        ]);
      });
    }, 60_000);

    test("the caller's time zone does not move the limit", async () => {
      await frozen(async (tx, at) => {
        // 96 hours ahead it is 31 August 05:00 UTC, and 6 months before that is
        // 28 February 05:00 UTC: the lead has seven hours too many. Where it is
        // still 30 August, 6 months before is 28 February 17:00 LOCAL time, which
        // is 1 March 05:00 UTC, and the lead would be due.
        await at("2027-08-27 05:00:00+00");
        await lead(
          { category: "lost", entered: "timestamptz '2027-02-28 12:00:00+00'" },
          tx
        );
        await tx`SET LOCAL ROLE awcms_worker`;

        for (const zone of ["UTC", "<-12>+12", "<-100>+100", "<+14>-14"]) {
          await tx.unsafe(`SET LOCAL TimeZone TO '${zone}'`);
          expect({ zone, rows: await call(tx, T1) }).toEqual({
            zone,
            rows: []
          });
          await tx.unsafe(`SET LOCAL ROLE ${READER}`);
          expect(await tx`SELECT id FROM awcms_crm_leads`).toHaveLength(0);
          await tx`SET LOCAL ROLE awcms_worker`;
        }
      });
    });
  });

  describe("what cannot be reached", () => {
    test("a lead with more time left: not answered, not with a chosen cursor or limit, and its number is not readable another way", async () => {
      if (!workerReady()) return;

      const far = await lead({ entered: endsIn("8 days") });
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

    test("a cursor that is not one is refused before anything is read", async () => {
      if (!workerReady()) return;

      await lead({ entered: endsIn("1 day") });

      const at = "2027-01-01 00:00:00+00";
      const id = crypto.randomUUID();

      for (const request of [
        { after: { dueAt: "yesterday", leadId: id }, limit: 5 },
        { after: { dueAt: "", leadId: id }, limit: 5 },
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
      ...(await checkCrmLeadNoticeReader(db))
    ];

    test("the migrated database has no finding", async () => {
      expect((await findings(getAdminSql())).filter(Boolean)).toEqual([]);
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

/**
 * The autonomous retention sweep of leads — Issue #1682, ADR-0189
 * (`sql/980`, `sql/981`), against a real PostgreSQL under the WORLD-1
 * ephemeral-database harness, driving the REAL roles: the job through
 * `awcms_worker`, and the owner role of the functions (`awcms_crm_lead_retainer`,
 * NOLOGIN) through `SET LOCAL ROLE`, which is what its policies key on.
 *
 * The windows are the owner's (6 and 8 December 2026): an unconverted lead with
 * no stage change for 12 months and a lost/disqualified lead 6 months after it
 * closed are ANONYMISED; the free text of a converted lead goes 90 days after it
 * converted; the converted lead itself is never anonymised or deleted.
 *
 * MUTATION PROOFS (run, not assumed: each mutation was applied to `sql/981` (or
 * `sql/980`), the whole file run, and the migration restored; the tests that go
 * RED are listed, always together with "the readiness pins hold", which pins
 * the exact function bodies and policy expressions). The windows, the converted
 * guard and the caps are enforced by TWO layers (the due function and the
 * floors), so a mutation of one layer alone is absorbed by the other, which is
 * the design: those are mutated in BOTH layers.
 *
 * - Window -1 month in both layers (unconverted / closed / converted -30 days)
 *   -> "11 months and 29 days is not due, 12 months and 1 day is" /
 *   "5 months and 29 days ..." / "goes 90 days after conversion, not 89" go RED.
 * - Anonymise branch drops `l.status = 'open'` -> "a second pass changes nothing,
 *   and an anonymised lead is not counted again" and both "a backlog above the
 *   batch limit drains" tests go RED.
 * - Converted branch drops the "text left" test -> "a converted lead with no text
 *   left is not counted again" and "a clean converted lead does not starve a dirty
 *   one" go RED.
 * - Due drops the legal-hold early return -> the hold test goes RED; a floor
 *   (transitions, leads) drops its hold clause -> "the floors carry the hold too".
 * - Drop the tenant guard of both functions -> "a tenant other than the
 *   transaction's is refused" goes RED.
 * - The leads WITH CHECK admits a converted lead -> "it cannot write any value
 *   but the erasure values" goes RED; due + lock + WITH CHECK all admit it ->
 *   eight tests go RED, among them "a converted lead is never anonymised or
 *   deleted".
 * - Due drops the `LEAST(.., platform)` caps -> "a tenant cannot lengthen a
 *   window even if the CHECK were dropped" goes RED.
 * - Contact-point floor drops `erased_at = now()`, the extensions floor drops its
 *   non-converted test, the notes floor drops its anonymised-lead tie -> "it
 *   cannot write any value but the erasure values" goes RED.
 * - GRANT UPDATE (stage_entered_at) and UPDATE on the settings to the owner role
 *   -> "it cannot move the clock, the stage, the windows or a hold" and the
 *   privilege pin go RED. GRANT SELECT on awcms_crm_leads to awcms_worker -> "the
 *   worker holds no table privilege" goes RED. The leads SELECT floor widened
 *   with `true OR` -> "it sees only the leads past their window" and "a young
 *   lead's children cannot be reached" go RED.
 * - NOT mutation-proven (reported): the lock query's `stage_category = 'converted'`
 *   tie of the text branch, and the lock query's `<> 'converted'` of the
 *   anonymise branch, are second layers behind the due function and the floors
 *   (their mutation turns only the exact-body pin RED).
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
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  countDueLeadRetention,
  sweepLeadRetention
} from "../../src/modules/crm-leads/application/lead-retention";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { anonymizeLead } from "../../src/modules/crm-leads/application/lead-directory";
import { refreshLeadFunnel } from "../../src/modules/crm-leads/application/lead-funnel";
import { updateSettings } from "../../src/modules/crm-leads/application/settings-directory";
import { runLeadRetention } from "../../src/modules/crm-leads/application/lead-retention-job";
import { LEAD_REFERRERS } from "../../src/modules/crm-leads/domain/lead-retention-referrers";
import {
  CRM_LEAD_RETAINER_FLOOR_POLICIES,
  CRM_LEAD_RETENTION_FUNCTIONS,
  CRM_LEADS_LIFECYCLE_COUNT_FUNCTION,
  checkCrmLeadRetainerPrivileges,
  checkCrmLeadWorkerGrants,
  WORKER_COLUMN_GRANTS,
  pinDefinerFunction,
  pinPolicyExpression,
  probeCrmLeadRetention
} from "../../scripts/security-readiness";

const T1 = "e1682000-0000-4000-8000-0000000000a1";
const T2 = "e1682000-0000-4000-8000-0000000000b1";
const ROLE = "awcms_crm_lead_retainer";

type Kind =
  "new" | "working" | "qualified" | "lost" | "disqualified" | "converted";

let counter = 0;
const users: Record<string, string> = {};
const pipelines: Record<string, { pipeline: string; revision: string }> = {};
const fieldIds: Record<string, string> = {};

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [T1, "ret-one"],
    [T2, "ret-two"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${id}, ${code}, ${code}, 'active')
    `;

    counter += 1;
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${id}, 'person', 'Staff') RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${id}, ${profile[0]!.id}, ${`ret-${counter}@example.test`}, 'x')
      RETURNING id
    `) as { id: string }[];
    const user = (await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${id}, ${identity[0]!.id}) RETURNING id
    `) as { id: string }[];

    users[id] = user[0]!.id;

    // The deferred initial-stage foreign key and the triggers are off for the
    // fixture; every assertion runs as the role under test with them ON.
    const made = await admin.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;

      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
        VALUES (${id}, 'ret', 'Retention', 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${id}, ${pipeline[0]!.id}, 1, 'new', ${"0".repeat(64)}, ${users[id]!})
        RETURNING id
      `) as { id: string }[];

      let position = 0;

      for (const category of [
        "new",
        "working",
        "qualified",
        "lost",
        "disqualified",
        "converted"
      ]) {
        position += 1;
        await tx`
          INSERT INTO awcms_crm_pipeline_stages
            (tenant_id, revision_id, stage_key, name, position, category)
          VALUES (${id}, ${revision[0]!.id}, ${category}, ${category}, ${position}, ${category})
        `;
      }

      return { pipeline: pipeline[0]!.id, revision: revision[0]!.id };
    });

    pipelines[id] = made;

    const field = (await admin`
      INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type)
      VALUES (${id}, 'budget', 'Budget', 'number') RETURNING id
    `) as { id: string }[];

    fieldIds[id] = field[0]!.id;
  }
}

/** The stage clock, as an offset from `now()` on the database: `'12 months'`, `'-1 day'` and so on. */
type Age = { base: string; delta: string };

/** A lead whose stage was entered `base` + `delta` ago (delta: `'1 day'` older, `'-1 day'` younger). */
function ago(base: string, delta = "0 days"): Age {
  return { base, delta };
}

type LeadSpec = {
  tenant?: string;
  category: Kind;
  age: Age;
  status?: "open" | "merged" | "anonymized";
  withText?: boolean;
  /** A merged lead points at its survivor and was last written this many days ago (the merge time). */
  mergedInto?: string;
  updatedDaysAgo?: number;
};

type Seeded = {
  id: string;
  tenant: string;
  contactPoint: string;
  note: string | null;
  transition: string;
  milestone: string;
  link: string;
  extension: string;
  conversion: string | null;
};

async function lead(spec: LeadSpec): Promise<Seeded> {
  const admin = getAdminSql();
  const tenant = spec.tenant ?? T1;
  const user = users[tenant]!;
  const { pipeline, revision } = pipelines[tenant]!;
  const withText = spec.withText !== false;

  counter += 1;

  const made = await admin.begin(async (tx) => {
    // The fixture is written with the triggers off; every assertion runs as the
    // role under test with them ON.
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
         stage_entered_at, display_name, status, anonymized_at,
         external_customer_ref, merged_into_lead_id, updated_at, updated_by)
      VALUES (${tenant}, ${pipeline}, ${revision}, ${spec.category}, ${spec.category},
              now() - ${spec.age.base}::interval - ${spec.age.delta}::interval,
              ${spec.status === "anonymized" ? null : `Prospect ${counter}`},
              ${spec.status ?? "open"},
              ${spec.status === "anonymized" ? tx`now()` : null},
              ${spec.category === "converted" ? `cust-${counter}` : null},
              ${spec.mergedInto ?? null},
              now() - make_interval(days => ${spec.updatedDaysAgo ?? 0}::int), ${user})
      RETURNING id
    `) as { id: string }[];
    const id = rows[0]!.id;

    const point = (await tx`
      INSERT INTO awcms_crm_lead_contact_points
        (tenant_id, lead_id, kind, value_encrypted, value_hash, value_masked, created_by)
      VALUES (${tenant}, ${id}, 'email', ${`enc-${counter}`}, ${`h1:${"a".repeat(64)}`},
              ${`p***@e***`}, ${user})
      RETURNING id
    `) as { id: string }[];
    const transition = (await tx`
      INSERT INTO awcms_crm_lead_transitions
        (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
         from_stage_key, from_category, to_stage_key, to_category, reason,
         actor_tenant_user_id, occurred_at)
      VALUES (${tenant}, ${id}, 2, 'moved', ${pipeline}, ${revision},
              'new', 'new', ${spec.category}, ${spec.category},
              ${withText ? "called twice, asked for a discount" : null}, ${user}, now())
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_lead_source_touches
        (tenant_id, lead_id, touch_number, source_kind, occurred_at, recorded_by)
      VALUES (${tenant}, ${id}, 1, 'manual', now(), ${user})
    `;

    const note = withText
      ? ((await tx`
          INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
          VALUES (${tenant}, ${id}, 'wants a call after lunch', ${user})
          RETURNING id
        `) as { id: string }[])
      : [];
    const milestoneType = (await tx`
      INSERT INTO awcms_crm_milestone_types (tenant_id, code, label)
      VALUES (${tenant}, ${`m${counter}`}, 'Milestone') RETURNING id
    `) as { id: string }[];
    const milestone = (await tx`
      INSERT INTO awcms_crm_lead_milestones
        (tenant_id, lead_id, milestone_type_id, occurred_at, evidence_ref, recorded_by)
      VALUES (${tenant}, ${id}, ${milestoneType[0]!.id}, now(), '081234567890', ${user})
      RETURNING id
    `) as { id: string }[];
    const link = (await tx`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_by)
      VALUES (${tenant}, ${id}, ${crypto.randomUUID()}, ${`ref-${counter}`},
              'first_party_form', 'prov-1', now(), ${user})
      RETURNING id
    `) as { id: string }[];
    const extension = (await tx`
      INSERT INTO awcms_crm_lead_extensions
        (tenant_id, lead_id, field_id, value_number, updated_by)
      VALUES (${tenant}, ${id}, ${fieldIds[tenant]!}, 5000000, ${user})
      RETURNING id
    `) as { id: string }[];

    let conversion: string | null = null;

    if (spec.category === "converted") {
      const rowsC = (await tx`
        INSERT INTO awcms_crm_lead_conversions
          (tenant_id, lead_id, mode, external_customer_ref, evidence_ref, note,
           occurred_at, recorded_by)
        VALUES (${tenant}, ${id}, 'authority_confirmed', ${`cust-${counter}`},
                ${`ev-${counter}`}, ${withText ? "customer asked for invoice by email" : null},
                now(), ${user})
        RETURNING id
      `) as { id: string }[];

      conversion = rowsC[0]!.id;
    }

    return {
      id,
      tenant,
      contactPoint: point[0]!.id,
      note: note[0]?.id ?? null,
      transition: transition[0]!.id,
      milestone: milestone[0]!.id,
      link: link[0]!.id,
      extension: extension[0]!.id,
      conversion
    } satisfies Seeded;
  });

  return made;
}

async function mergeNote(
  tenant: string,
  survivor: string,
  absorbed: string
): Promise<string> {
  const rows = (await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    return tx`
      INSERT INTO awcms_crm_lead_merges
        (tenant_id, survivor_lead_id, absorbed_lead_id, snapshot, note, merged_by, undo_until)
      VALUES (${tenant}, ${survivor}, ${absorbed}, '{}'::jsonb, 'same person, verified by phone',
              ${users[tenant]!}, now() + interval '7 days')
      RETURNING id
    `;
  })) as { id: string }[];

  return rows[0]!.id;
}

async function hold(
  tenant: string,
  descriptorKey: string | null
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
    VALUES (${tenant}, ${descriptorKey}, 'scope', 'reason long enough', 'ref-1', ${users[tenant]!})
  `;
}

async function releaseHolds(tenant: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_data_lifecycle_legal_holds
    SET status = 'released', released_at = now(), released_by = requested_by,
        release_reason = 'done' WHERE tenant_id = ${tenant} AND status = 'active'
  `;
}

type LeadRow = {
  id: string;
  status: string;
  display_name: string | null;
  stage_category: string;
  stage_entered_at: Date;
  anonymized_at: Date | null;
  version: number;
};

async function leadRow(id: string): Promise<LeadRow> {
  return (
    (await getAdminSql()`
    SELECT id, status, display_name, stage_category, stage_entered_at,
           anonymized_at, version
    FROM awcms_crm_leads WHERE id = ${id}
  `) as LeadRow[]
  )[0]!;
}

/** What is left of a seeded lead's personal data. */
async function remains(seeded: Seeded) {
  const admin = getAdminSql();
  const id = seeded.id;
  const one = async <T>(query: Promise<unknown>): Promise<T> =>
    ((await query) as T[])[0]!;

  return {
    lead: await leadRow(id),
    point: await one<{
      value_encrypted: string | null;
      value_hash: string | null;
      value_masked: string | null;
      erased_at: Date | null;
    }>(admin`
      SELECT value_encrypted, value_hash, value_masked, erased_at
      FROM awcms_crm_lead_contact_points WHERE id = ${seeded.contactPoint}
    `),
    transition: await one<{
      reason: string | null;
      to_category: string;
    }>(admin`
      SELECT reason, to_category FROM awcms_crm_lead_transitions
      WHERE id = ${seeded.transition}
    `),
    note: seeded.note
      ? await one<{
          body: string | null;
          erased_at: Date | null;
          erase_reason: string | null;
        }>(admin`
          SELECT body, erased_at, erase_reason FROM awcms_crm_lead_notes
          WHERE id = ${seeded.note}
        `)
      : null,
    milestone: await one<{ evidence_ref: string | null }>(admin`
      SELECT evidence_ref FROM awcms_crm_lead_milestones WHERE id = ${seeded.milestone}
    `),
    link: await one<{
      contact_ref: string | null;
      erased_at: Date | null;
      revoked_at: Date | null;
      revoked_by: string | null;
      revoke_reason: string | null;
    }>(admin`
      SELECT contact_ref, erased_at, revoked_at, revoked_by, revoke_reason
      FROM awcms_contact_link_evidence WHERE id = ${seeded.link}
    `),
    extension: await one<{ value_number: string | null }>(admin`
      SELECT value_number FROM awcms_crm_lead_extensions WHERE id = ${seeded.extension}
    `),
    conversion: seeded.conversion
      ? await one<{ note: string | null; evidence_ref: string }>(admin`
          SELECT note, evidence_ref FROM awcms_crm_lead_conversions
          WHERE id = ${seeded.conversion}
        `)
      : null,
    touches: Number(
      (
        await one<{ n: number }>(admin`
          SELECT count(*)::int AS n FROM awcms_crm_lead_source_touches WHERE lead_id = ${id}
        `)
      ).n
    )
  };
}

/** Everything the sweep must have erased from an ANONYMISED lead. */
function expectAnonymised(r: Awaited<ReturnType<typeof remains>>): void {
  expect(r.lead.status).toBe("anonymized");
  expect(r.lead.display_name).toBeNull();
  expect(r.lead.anonymized_at).not.toBeNull();
  expect(r.point.value_encrypted).toBeNull();
  expect(r.point.value_hash).toBeNull();
  expect(r.point.value_masked).toBeNull();
  expect(r.point.erased_at).not.toBeNull();
  expect(r.transition.reason).toBeNull();
  expect(r.note?.body).toBeNull();
  expect(r.note?.erase_reason).toBe("lead_anonymized");
  expect(r.milestone.evidence_ref).toBeNull();
  expect(r.link.contact_ref).toBeNull();
  expect(r.link.erased_at).not.toBeNull();
  expect(r.link.revoked_at).not.toBeNull();
  expect(r.link.revoke_reason).toBe("lead_anonymized");
  expect(r.extension.value_number).toBeNull();
  // The funnel facts stay.
  expect(r.transition.to_category).toBe(r.lead.stage_category);
  expect(r.touches).toBe(1);
}

/** A lead nothing was erased from. */
function expectUntouched(r: Awaited<ReturnType<typeof remains>>): void {
  expect(r.lead.status).toBe("open");
  expect(r.lead.display_name).toStartWith("Prospect");
  expect(r.lead.anonymized_at).toBeNull();
  expect(r.point.value_encrypted).not.toBeNull();
  expect(r.point.erased_at).toBeNull();
  expect(r.transition.reason).not.toBeNull();
  expect(r.note?.body).not.toBeNull();
  expect(r.milestone.evidence_ref).not.toBeNull();
  expect(r.link.contact_ref).not.toBeNull();
  expect(r.extension.value_number).not.toBeNull();
}

async function runAsWorker(
  tenant: string,
  limit = 100
): Promise<{ leads: number; texts: number }> {
  const done = await withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => sweepLeadRetention(tx, tenant, limit),
    { workClass: "maintenance" }
  );

  return { leads: done.leadsAnonymized, texts: done.convertedTextsErased };
}

async function runAsWorkerFull(tenant: string, limit = 100) {
  return withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => sweepLeadRetention(tx, tenant, limit),
    { workClass: "maintenance" }
  );
}

async function dueAsWorker(tenant: string) {
  return withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => countDueLeadRetention(tx, tenant, 1000),
    { workClass: "maintenance" }
  );
}

/** Runs `work` as the NOLOGIN owner role of the functions, inside a rolled-back tenant transaction. */
async function asOwnerRole(
  tenant: string,
  work: (tx: Bun.TransactionSQL) => Promise<void>
): Promise<void> {
  const sentinel = new Error("rollback");

  try {
    await getAdminSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);
      await work(tx);
      throw sentinel;
    });
  } catch (error) {
    if (error !== sentinel) throw error;
  }
}

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error(
      "awcms_worker is not activated in the CI integration database; the lead retention tests would silently pass."
    );
  }

  return false;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads autonomous retention sweep (#1682)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenants();
  });

  describe("a restriction of processing (#2463)", () => {
    test("a lead linked to a restricted person, and a lead merged into it, stay; the others go; all go after", async () => {
      if (!workerReady()) return;

      const admin = getAdminSql();
      const held = await lead({
        category: "working",
        age: ago("12 months", "3 days")
      });
      const absorbed = await lead({
        category: "working",
        age: ago("12 months", "2 days"),
        status: "merged",
        mergedInto: held.id,
        updatedDaysAgo: 400
      });
      const other = await lead({
        category: "working",
        age: ago("12 months", "1 day")
      });
      const [profile] = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${T1}, 'person', 'Held') RETURNING id
      `) as { id: string }[];

      await admin`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id,
           method, provenance_ref, linked_by)
        VALUES (${T1}, ${profile!.id}, 'crm_leads', 'lead', ${held.id},
                'first_party_form', 'prov-1', ${users[T1]!})
      `;
      await admin`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${T1}, ${profile!.id}, now(), 'Asked by letter.', ${users[T1]!})
      `;

      expect((await dueAsWorker(T1)).leadsAnonymized).toBe(1);
      // A batch of one: the older held leads take no place in it.
      expect(await runAsWorker(T1, 1)).toEqual({ leads: 1, texts: 0 });
      expectAnonymised(await remains(other));
      expectUntouched(await remains(held));
      expect((await leadRow(absorbed.id)).status).toBe("merged");
      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 0 });

      await admin.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`DELETE FROM awcms_processing_restrictions WHERE tenant_id = ${T1}`;
      });

      expect((await runAsWorker(T1)).leads).toBe(2);
      expectAnonymised(await remains(held));
    });

    test("the survivor of a live merge is held by the link of the lead merged into it; a reverted merge holds nothing", async () => {
      if (!workerReady()) return;

      const admin = getAdminSql();
      const survivor = await lead({
        category: "working",
        age: ago("12 months", "3 days")
      });
      const absorbed = await lead({
        category: "working",
        age: ago("12 months", "2 days"),
        status: "merged",
        mergedInto: survivor.id,
        updatedDaysAgo: 400
      });
      const afterRevert = await lead({
        category: "working",
        age: ago("12 months", "1 day")
      });
      // Young, so it is never due itself.
      const former = await lead({ category: "working", age: ago("1 month") });

      await mergeNote(T1, survivor.id, absorbed.id);
      const reverted = await mergeNote(T1, afterRevert.id, former.id);
      await admin.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          UPDATE awcms_crm_lead_merges
          SET reverted_at = now(), reverted_by = ${users[T1]!}
          WHERE id = ${reverted}
        `;
      });
      const [profile] = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${T1}, 'person', 'Held') RETURNING id
      `) as { id: string }[];

      for (const linked of [absorbed.id, former.id]) {
        await admin`
          INSERT INTO awcms_profile_entity_links
            (tenant_id, profile_id, module_key, entity_type, entity_id,
             method, provenance_ref, linked_by)
          VALUES (${T1}, ${profile!.id}, 'crm_leads', 'lead', ${linked},
                  'first_party_form', 'prov-1', ${users[T1]!})
        `;
      }

      await admin`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${T1}, ${profile!.id}, now(), 'Asked by letter.', ${users[T1]!})
      `;

      expect((await dueAsWorker(T1)).leadsAnonymized).toBe(1);
      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
      expectAnonymised(await remains(afterRevert));
      expectUntouched(await remains(survivor));
      expect((await leadRow(absorbed.id)).status).toBe("merged");

      await admin.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`DELETE FROM awcms_processing_restrictions WHERE tenant_id = ${T1}`;
      });

      expect((await runAsWorker(T1)).leads).toBe(2);
      expectAnonymised(await remains(survivor));
    });
  });

  describe("the windows, on the database clock, one day either side", () => {
    test("an unconverted lead 11 months and 29 days old is not due, 12 months and 1 day is", async () => {
      if (!workerReady()) return;

      for (const category of ["new", "working", "qualified"] as const) {
        const young = await lead({ category, age: ago("12 months", "-1 day") });
        const old = await lead({ category, age: ago("12 months", "1 day") });

        expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
        expectUntouched(await remains(young));
        expectAnonymised(await remains(old));
      }
    });

    test("a lost or disqualified lead 5 months and 29 days old is not due, 6 months and 1 day is", async () => {
      if (!workerReady()) return;

      for (const category of ["lost", "disqualified"] as const) {
        const young = await lead({ category, age: ago("6 months", "-1 day") });
        const old = await lead({ category, age: ago("6 months", "1 day") });

        expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
        expectUntouched(await remains(young));
        expectAnonymised(await remains(old));
      }
    });

    test("a lost lead is NOT held to the 12-month window of an unconverted one", async () => {
      if (!workerReady()) return;

      // 7 months: past the closed window, far from the unconverted one.
      const closed = await lead({ category: "lost", age: ago("7 months") });
      const open = await lead({ category: "working", age: ago("7 months") });

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
      expectAnonymised(await remains(closed));
      expectUntouched(await remains(open));
    });

    test("the free text of a converted lead goes 90 days after conversion, not 89", async () => {
      if (!workerReady()) return;

      const young = await lead({
        category: "converted",
        age: ago("90 days", "-1 day")
      });
      const old = await lead({
        category: "converted",
        age: ago("90 days", "1 day")
      });

      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 1 });

      const keptYoung = await remains(young);

      expect(keptYoung.transition.reason).not.toBeNull();
      expect(keptYoung.note?.body).not.toBeNull();
      expect(keptYoung.conversion?.note).not.toBeNull();

      const cleaned = await remains(old);

      expect(cleaned.transition.reason).toBeNull();
      expect(cleaned.note?.body).toBeNull();
      expect(cleaned.note?.erase_reason).toBe("retention_sweep");
      expect(cleaned.conversion?.note).toBeNull();
    });
  });

  describe("a converted lead is never anonymised or deleted", () => {
    test("its row, contact points, extension values, milestone evidence and conversion facts survive any age", async () => {
      if (!workerReady()) return;

      const ancient = await lead({
        category: "converted",
        age: ago("60 months")
      });
      const before = await remains(ancient);

      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 1 });

      const after = await remains(ancient);

      expect(after.lead.status).toBe("open");
      expect(after.lead.display_name).toBe(before.lead.display_name);
      expect(after.lead.version).toBe(before.lead.version);
      expect(after.lead.anonymized_at).toBeNull();
      expect(after.lead.stage_category).toBe("converted");
      expect(after.point.value_encrypted).toBe(before.point.value_encrypted);
      expect(after.extension.value_number).toBe("5000000");
      expect(after.milestone.evidence_ref).toBe("081234567890");
      expect(after.link.contact_ref).not.toBeNull();
      expect(after.conversion?.evidence_ref).toBe(
        before.conversion?.evidence_ref
      );
      expect(after.touches).toBe(1);
      // Only the free text went.
      expect(after.transition.reason).toBeNull();
      expect(after.conversion?.note).toBeNull();
      expect(after.note?.body).toBeNull();
    });

    test("a converted lead with no text left is not counted again, and one written later is caught", async () => {
      if (!workerReady()) return;

      const converted = await lead({
        category: "converted",
        age: ago("5 months")
      });

      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 1 });
      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 0 });

      await getAdminSql()`
        INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
        VALUES (${T1}, ${converted.id}, 'a late note', ${users[T1]!})
      `;

      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 1 });
      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 0 });
    });

    test("a clean converted lead does not starve a dirty one above the batch limit", async () => {
      if (!workerReady()) return;

      // Ten OLD, already-clean converted leads sit ahead (oldest first) of
      // three dirty ones; with a limit of 2 the dirty ones must still be reached.
      for (let i = 0; i < 10; i += 1) {
        await lead({
          category: "converted",
          age: ago("30 months"),
          withText: false
        });
      }

      const dirty = [];

      for (let i = 0; i < 3; i += 1) {
        dirty.push(await lead({ category: "converted", age: ago("4 months") }));
      }

      let total = 0;

      for (let pass = 0; pass < 6; pass += 1) {
        total += (await runAsWorker(T1, 2)).texts;
      }

      expect(total).toBe(3);

      for (const one of dirty) {
        expect((await remains(one)).transition.reason).toBeNull();
      }
    });

    test("a merged lead is anonymised only once its undo window is closed AND its clock is past, and is counted apart", async () => {
      if (!workerReady()) return;

      const survivor = await lead({ category: "working", age: ago("1 month") });
      const inWindow = await lead({
        category: "working",
        age: ago("30 months"),
        status: "merged",
        mergedInto: survivor.id,
        updatedDaysAgo: 29
      });
      const young = await lead({
        category: "working",
        age: ago("2 months"),
        status: "merged",
        mergedInto: survivor.id,
        updatedDaysAgo: 40
      });
      const old = await lead({
        category: "working",
        age: ago("13 months"),
        status: "merged",
        mergedInto: survivor.id,
        updatedDaysAgo: 31
      });
      const closed = await lead({
        category: "lost",
        age: ago("7 months"),
        status: "merged",
        mergedInto: survivor.id,
        updatedDaysAgo: 31
      });

      expect((await dueAsWorker(T1)).mergedAnonymized).toBe(2);

      const done = await runAsWorkerFull(T1);

      expect(done).toEqual({
        leadsAnonymized: 2,
        convertedTextsErased: 0,
        mergedAnonymized: 2,
        convertedIdentitiesErased: 0
      });
      expect((await leadRow(old.id)).status).toBe("anonymized");
      expect((await leadRow(closed.id)).status).toBe("anonymized");
      expect((await leadRow(old.id)).display_name).toBeNull();
      expect((await remains(old)).point.value_encrypted).toBeNull();
      expect((await leadRow(inWindow.id)).status).toBe("merged");
      expect((await leadRow(young.id)).status).toBe("merged");
      expectUntouched({ ...(await remains(survivor)) });
      expect(await runAsWorkerFull(T1)).toEqual({
        leadsAnonymized: 0,
        convertedTextsErased: 0,
        mergedAnonymized: 0,
        convertedIdentitiesErased: 0
      });
    });

    test("merging a stale lead into a fresh one does not extend its retention: the absorbed lead is swept on its own clock", async () => {
      if (!workerReady()) return;

      const fresh = await lead({ category: "working", age: ago("1 day") });
      const stale = await lead({
        category: "working",
        age: ago("14 months"),
        status: "merged",
        mergedInto: fresh.id,
        updatedDaysAgo: 45
      });

      await runAsWorker(T1);

      expectAnonymised(
        await remains(stale).then((r) => ({
          ...r,
          lead: { ...r.lead, status: r.lead.status }
        }))
      );
    });
  });

  describe("what the anonymisation erases and what it keeps", () => {
    test("everything anonymizeLead erases, and the merge notes of either side", async () => {
      if (!workerReady()) return;

      const due = await lead({
        category: "disqualified",
        age: ago("8 months")
      });
      const other = await lead({ category: "working", age: ago("1 month") });
      const merge = await mergeNote(T1, other.id, due.id);

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
      expectAnonymised(await remains(due));
      expectUntouched(await remains(other));

      const rows = (await getAdminSql()`
        SELECT note FROM awcms_crm_lead_merges WHERE id = ${merge}
      `) as { note: string | null }[];

      expect(rows[0]!.note).toBeNull();
    });

    test("a second pass changes nothing, and an anonymised lead is not counted again", async () => {
      if (!workerReady()) return;

      await lead({ category: "lost", age: ago("7 months") });

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 0 });
      expect(await dueAsWorker(T1)).toEqual({
        leadsAnonymized: 0,
        convertedTextsErased: 0,
        mergedAnonymized: 0,
        convertedIdentitiesErased: 0
      });
    });

    test("a lead a person already anonymised is not counted", async () => {
      if (!workerReady()) return;

      await lead({
        category: "lost",
        age: ago("20 months"),
        status: "anonymized"
      });

      expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 0 });
    });

    test("a soft-deleted lead is still swept (its personal data is not exempt)", async () => {
      if (!workerReady()) return;

      const gone = await lead({ category: "new", age: ago("13 months") });

      // The deferred consistency guard runs under RLS as its own role (sql/721):
      // a writer outside the application sets the tenant, as the application does.
      await getAdminSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
        await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${gone.id}`;
      });

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
      expectAnonymised(await remains(gone));
    });
  });

  describe("tenants are isolated", () => {
    test("a sweep of one tenant never touches another's due leads", async () => {
      if (!workerReady()) return;

      const mine = await lead({
        tenant: T1,
        category: "lost",
        age: ago("7 months")
      });
      const theirs = await lead({
        tenant: T2,
        category: "lost",
        age: ago("7 months")
      });

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
      expectAnonymised(await remains(mine));
      expectUntouched(await remains(theirs));
      expect(await runAsWorker(T2)).toEqual({ leads: 1, texts: 0 });
    });

    test("a tenant other than the transaction's is refused, by both functions", async () => {
      if (!workerReady()) return;

      await lead({ tenant: T2, category: "lost", age: ago("7 months") });

      for (const query of [
        (tx: Bun.SQL) =>
          tx`SELECT * FROM awcms_crm_lead_retention_due(${T2}, 10)`,
        (tx: Bun.SQL) =>
          tx`SELECT * FROM awcms_crm_lead_retention_sweep(${T2}, 10)`
      ]) {
        const error = await assertRejected(
          withTenantOrThrow(getWorkerRoleSql(), T1, query as never),
          "a lead function for another tenant"
        );

        expect(error.message).toContain("transaction tenant");
      }

      expect((await dueAsWorker(T2)).leadsAnonymized).toBe(1);
    });
  });

  describe("legal hold", () => {
    test("a tenant-wide hold, or a hold on a crm_leads descriptor, pauses the sweep and its dry run", async () => {
      if (!workerReady()) return;

      const due = await lead({ category: "lost", age: ago("7 months") });
      const converted = await lead({
        category: "converted",
        age: ago("5 months")
      });

      for (const key of [
        null,
        "crm_leads.leads",
        "crm_leads.contact_link_evidence"
      ]) {
        await hold(T1, key);
        expect(await runAsWorker(T1)).toEqual({ leads: 0, texts: 0 });
        expect(await dueAsWorker(T1)).toEqual({
          leadsAnonymized: 0,
          convertedTextsErased: 0,
          mergedAnonymized: 0,
          convertedIdentitiesErased: 0
        });
        expectUntouched(await remains(due));
        expect((await remains(converted)).transition.reason).not.toBeNull();
        await releaseHolds(T1);
      }

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 1 });
    });

    test("a hold on another module's descriptor does not pause it, and another tenant's hold neither", async () => {
      if (!workerReady()) return;

      await lead({ category: "lost", age: ago("7 months") });
      await hold(T1, "profile_identity.profiles");
      await hold(T2, null);

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });
    });

    test("the floors carry the hold too: the owner role cannot write while one is active", async () => {
      if (!workerReady()) return;

      const due = await lead({ category: "lost", age: ago("7 months") });

      await hold(T1, "crm_leads.leads");

      await asOwnerRole(T1, async (tx) => {
        const rows = (await tx`
          UPDATE awcms_crm_lead_transitions SET reason = NULL
          WHERE lead_id = ${due.id} RETURNING id
        `) as unknown[];

        expect(rows).toHaveLength(0);

        const leads = (await tx`
          UPDATE awcms_crm_leads
          SET display_name = NULL, status = 'anonymized', anonymized_at = now(),
              updated_at = now(), version = version + 1
          WHERE id = ${due.id} RETURNING id
        `) as unknown[];

        expect(leads).toHaveLength(0);
      });
    });
  });

  describe("tenant windows: shorter only", () => {
    test("a tenant that shortened its windows is swept sooner", async () => {
      if (!workerReady()) return;

      await getAdminSql()`
        INSERT INTO awcms_crm_leads_settings
          (tenant_id, retention_unconverted_months, retention_closed_months,
           retention_converted_text_days)
        VALUES (${T1}, 6, 3, 30)
      `;

      const unconverted = await lead({
        category: "working",
        age: ago("7 months")
      });
      const closed = await lead({ category: "lost", age: ago("4 months") });
      const converted = await lead({
        category: "converted",
        age: ago("31 days")
      });
      const youngUnconverted = await lead({
        category: "working",
        age: ago("5 months")
      });

      expect(await runAsWorker(T1)).toEqual({ leads: 2, texts: 1 });
      expectAnonymised(await remains(unconverted));
      expectAnonymised(await remains(closed));
      expect((await remains(converted)).transition.reason).toBeNull();
      expectUntouched(await remains(youngUnconverted));
    });

    test("the other tenant keeps the platform windows", async () => {
      if (!workerReady()) return;

      await getAdminSql()`
        INSERT INTO awcms_crm_leads_settings (tenant_id, retention_unconverted_months)
        VALUES (${T1}, 1)
      `;

      const other = await lead({
        tenant: T2,
        category: "working",
        age: ago("7 months")
      });

      expect(await runAsWorker(T2)).toEqual({ leads: 0, texts: 0 });
      expectUntouched(await remains(other));
    });

    test("a tenant cannot lengthen a window: the CHECKs refuse it, below the platform limit and below the minimum", async () => {
      for (const [column, value] of [
        ["retention_unconverted_months", 13],
        ["retention_unconverted_months", 0],
        ["retention_closed_months", 7],
        ["retention_closed_months", 0],
        ["retention_converted_text_days", 91],
        ["retention_converted_text_days", 6]
      ] as const) {
        await assertRejected(
          getAdminSql().unsafe(
            `INSERT INTO awcms_crm_leads_settings (tenant_id, ${column}) VALUES ('${T1}', ${value})`
          ),
          `${column} = ${value}`
        );
      }
    });

    test("a tenant cannot lengthen a window even if the CHECK were dropped: the sweep caps what it reads", async () => {
      if (!workerReady()) return;

      const old = await lead({ category: "working", age: ago("13 months") });
      const closed = await lead({ category: "lost", age: ago("7 months") });
      const sentinel = new Error("rollback");

      try {
        await getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            "ALTER TABLE awcms_crm_leads_settings DROP CONSTRAINT awcms_crm_leads_settings_retention_unconverted_check"
          );
          await tx.unsafe(
            "ALTER TABLE awcms_crm_leads_settings DROP CONSTRAINT awcms_crm_leads_settings_retention_closed_check"
          );
          await tx`
            INSERT INTO awcms_crm_leads_settings
              (tenant_id, retention_unconverted_months, retention_closed_months)
            VALUES (${T1}, 60, 60)
          `;
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;

          const rows = (await tx`
            SELECT lead_id FROM awcms_crm_lead_retention_due(${T1}, 100)
          `) as { lead_id: string }[];

          expect(rows.map((row) => row.lead_id).sort()).toEqual(
            [old.id, closed.id].sort()
          );

          // The floor says the same to the owner role.
          await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);

          const seen = (await tx`SELECT id FROM awcms_crm_leads`) as {
            id: string;
          }[];

          expect(seen.map((row) => row.id).sort()).toEqual(
            [old.id, closed.id].sort()
          );

          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) throw error;
      }
    });
  });

  describe("a backlog above the batch limit drains", () => {
    test("25 due leads, limit 10: every one is reached over the passes, oldest first", async () => {
      if (!workerReady()) return;

      const ids: string[] = [];

      for (let i = 0; i < 25; i += 1) {
        ids.push(
          (
            await lead({
              category: i % 2 === 0 ? "lost" : "working",
              age: ago(i % 2 === 0 ? "8 months" : "14 months", `${i} hours`),
              withText: false
            })
          ).id
        );
      }

      const first = await runAsWorker(T1, 10);

      expect(first.leads).toBe(10);

      let total = first.leads;

      for (let pass = 0; pass < 5 && total < 25; pass += 1) {
        total += (await runAsWorker(T1, 10)).leads;
      }

      expect(total).toBe(25);

      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_crm_leads WHERE status = 'anonymized'
      `) as { n: number }[];

      expect(rows[0]!.n).toBe(25);
    });

    test("the job drains a tenant past its batch size, writes ONE audit row per pass with counts only, and never a name", async () => {
      if (!workerReady()) return;

      for (let i = 0; i < 7; i += 1) {
        await lead({ category: "lost", age: ago("9 months", `${i} hours`) });
      }

      const controller = new AbortController();
      const result = await runLeadRetention(
        getWorkerRoleSql(),
        { dryRun: false, signal: controller.signal } as never,
        { batchLimit: 3 }
      );

      expect(result.leadsAnonymized).toBe(7);
      expect(result.failedTenants).toEqual([]);
      expect(result.tenantsHitPassLimit).toEqual([]);

      const audits = (await getAdminSql()`
        SELECT severity, message, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE tenant_id = ${T1} AND action = 'crm_leads.lead.retention_swept'
        ORDER BY created_at
      `) as { severity: string; message: string; attributes: string }[];

      expect(audits.length).toBe(3);
      expect(audits.every((row) => row.severity === "warning")).toBe(true);
      expect(
        audits.map((row) => JSON.parse(row.attributes).leadsAnonymized)
      ).toEqual([3, 3, 1]);

      for (const row of audits) {
        expect(row.message + row.attributes).not.toContain("Prospect");
      }
    });

    test("a dry run counts and writes nothing", async () => {
      if (!workerReady()) return;

      const due = await lead({ category: "lost", age: ago("7 months") });
      const controller = new AbortController();
      const result = await runLeadRetention(getWorkerRoleSql(), {
        dryRun: true,
        signal: controller.signal
      } as never);

      expect(result.leadsAnonymized).toBe(1);
      expectUntouched(await remains(due));

      const audits = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_audit_events
        WHERE action = 'crm_leads.lead.retention_swept'
      `) as { n: number }[];

      expect(audits[0]!.n).toBe(0);
    });
  });

  describe("the owner role is bounded in the database, whatever the function says", () => {
    test("it sees only the leads past their window", async () => {
      const due = await lead({ category: "lost", age: ago("7 months") });
      const young = await lead({ category: "lost", age: ago("5 months") });
      const converted = await lead({
        category: "converted",
        age: ago("5 months")
      });
      const youngConverted = await lead({
        category: "converted",
        age: ago("1 month")
      });
      const otherTenant = await lead({
        tenant: T2,
        category: "lost",
        age: ago("7 months")
      });
      const merged = await lead({ category: "lost", age: ago("7 months") });

      await getAdminSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
        await tx`UPDATE awcms_crm_leads SET status = 'merged', merged_into_lead_id = ${due.id} WHERE id = ${merged.id}`;
      });

      await asOwnerRole(T1, async (tx) => {
        const seen = (
          (await tx`SELECT id FROM awcms_crm_leads`) as { id: string }[]
        ).map((row) => row.id);

        expect(seen.sort()).toEqual([due.id, converted.id].sort());
        expect(seen).not.toContain(young.id);
        expect(seen).not.toContain(youngConverted.id);
        expect(seen).not.toContain(otherTenant.id);
        expect(seen).not.toContain(merged.id);

        // The children follow their lead.
        const points = (await tx`
          SELECT lead_id FROM awcms_crm_lead_contact_points
        `) as { lead_id: string }[];

        expect(points.map((row) => row.lead_id).sort()).toEqual(
          [due.id, converted.id].sort()
        );
      });
    });

    test("it cannot move the clock, the stage, the windows or a hold", async () => {
      const due = await lead({ category: "lost", age: ago("7 months") });

      await hold(T1, "profile_identity.profiles");

      await asOwnerRole(T1, async (tx) => {
        for (const statement of [
          `UPDATE awcms_crm_leads SET stage_entered_at = now() WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads SET stage_category = 'converted' WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads_settings SET retention_closed_months = 6`,
          `INSERT INTO awcms_crm_leads_settings (tenant_id, retention_closed_months) VALUES ('${T2}', 6)`,
          `UPDATE awcms_data_lifecycle_legal_holds SET status = 'released'`,
          `DELETE FROM awcms_crm_leads WHERE id = '${due.id}'`,
          `DELETE FROM awcms_crm_lead_notes`,
          `UPDATE awcms_crm_lead_source_touches SET landing_path = '/x'`,
          `UPDATE awcms_crm_lead_assignments SET assigned_by = assigned_by`
        ]) {
          await assertRejected(
            tx.savepoint((sp) => sp.unsafe(statement)),
            statement
          );
        }
      });
    });

    test("it cannot write any value but the erasure values", async () => {
      const due = await lead({ category: "lost", age: ago("7 months") });
      const converted = await lead({
        category: "converted",
        age: ago("5 months")
      });

      await asOwnerRole(T1, async (tx) => {
        const reject = (statement: string) =>
          assertRejected(
            tx.savepoint((sp) => sp.unsafe(statement)),
            statement
          );

        // The lead row: a name, a status other than `anonymized`, a stage.
        await reject(
          `UPDATE awcms_crm_leads SET display_name = 'rewritten', status = 'anonymized', anonymized_at = now(), updated_at = now() WHERE id = '${due.id}'`
        );
        await reject(
          `UPDATE awcms_crm_leads SET updated_at = now() WHERE id = '${due.id}'`
        );
        // A converted lead's own row is never changed.
        await reject(
          `UPDATE awcms_crm_leads SET display_name = NULL, status = 'anonymized', anonymized_at = now(), updated_at = now() WHERE id = '${converted.id}'`
        );
        // Child values: any text, a partial erasure, an unstamped erasure.
        await reject(
          `UPDATE awcms_crm_lead_transitions SET reason = 'rewritten' WHERE lead_id = '${due.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_conversions SET note = 'rewritten' WHERE lead_id = '${converted.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_contact_points SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL, erased_at = now() - interval '1 day' WHERE lead_id = '${due.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_notes SET body = 'rewritten', erased_at = NULL WHERE lead_id = '${due.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_notes SET body = NULL, erased_at = now(), erase_reason = 'retention_sweep' WHERE lead_id = '${due.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_extensions SET value_number = 7, updated_at = now() WHERE lead_id = '${due.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_milestones SET evidence_ref = 'rewritten' WHERE lead_id = '${due.id}'`
        );
        // The contact data of a CONVERTED lead is not the sweep's to erase.
        await reject(
          `UPDATE awcms_crm_lead_contact_points SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL, erased_at = now() WHERE lead_id = '${converted.id}'`
        );
        await reject(
          `UPDATE awcms_contact_link_evidence SET contact_ref = NULL, erased_at = now(), revoked_at = now(), revoke_reason = 'lead_anonymized' WHERE lead_id = '${converted.id}'`
        );
        // Nor its typed values, nor its notes under the erasure reason.
        await reject(
          `UPDATE awcms_crm_lead_extensions SET value_number = NULL, updated_at = now() WHERE lead_id = '${converted.id}'`
        );
        await reject(
          `UPDATE awcms_crm_lead_notes SET body = NULL, erased_at = now(), erase_reason = 'lead_anonymized' WHERE lead_id = '${converted.id}'`
        );
        // A note of an UNCONVERTED lead is erased under `lead_anonymized` only
        // once the lead says so: the sweep orders it after the lead's update.
        await reject(
          `UPDATE awcms_crm_lead_notes SET body = NULL, erased_at = now(), erase_reason = 'lead_anonymized' WHERE lead_id = '${due.id}'`
        );
      });
    });

    test("an erasure of the right values IS accepted for a due lead (the positive control of the abuse tests)", async () => {
      const due = await lead({ category: "lost", age: ago("7 months") });

      await asOwnerRole(T1, async (tx) => {
        const rows = (await tx`
          UPDATE awcms_crm_lead_transitions SET reason = NULL
          WHERE lead_id = ${due.id} RETURNING id
        `) as unknown[];

        expect(rows).toHaveLength(1);
      });
    });

    test("a young lead's children cannot be reached, even by id", async () => {
      const young = await lead({ category: "lost", age: ago("2 months") });

      await asOwnerRole(T1, async (tx) => {
        for (const statement of [
          `UPDATE awcms_crm_lead_transitions SET reason = NULL WHERE id = '${young.transition}'`,
          `UPDATE awcms_crm_lead_notes SET body = NULL, erased_at = now(), erase_reason = 'lead_anonymized' WHERE id = '${young.note}'`,
          `UPDATE awcms_crm_lead_milestones SET evidence_ref = NULL WHERE id = '${young.milestone}'`,
          `UPDATE awcms_crm_lead_extensions SET value_number = NULL, updated_at = now() WHERE id = '${young.extension}'`
        ]) {
          expect(
            await tx.savepoint((sp) => sp.unsafe(`${statement} RETURNING 1`))
          ).toHaveLength(0);
        }

        expect(
          (await tx`SELECT body FROM awcms_crm_lead_notes WHERE id = ${young.note}`) as unknown[]
        ).toHaveLength(0);
      });
    });
  });

  describe("the name and the contact points of a converted lead, once the relationship ended (Issue #2338)", () => {
    /** The tenant's period, switched on `changedAgo` ago (the trigger is off, so the stamp is ours). */
    async function period(
      months: number,
      changedAgo = "31 days",
      tenant = T1
    ): Promise<void> {
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_crm_leads_settings
            (tenant_id, retention_converted_identity_months,
             retention_converted_identity_changed_at)
          VALUES (${tenant}, ${months}, now() - ${changedAgo}::interval)
          ON CONFLICT (tenant_id) DO UPDATE
            SET retention_converted_identity_months = EXCLUDED.retention_converted_identity_months,
                retention_converted_identity_changed_at = EXCLUDED.retention_converted_identity_changed_at
        `;
      });
    }

    /** A reported end, stored `recordedAgo` ago. */
    async function ended(
      seeded: Seeded,
      endedAgo: string,
      recordedAgo = "31 days"
    ): Promise<Seeded> {
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_crm_leads
          SET relationship_ended_at = now() - ${endedAgo}::interval,
              relationship_end_recorded_at = now() - ${recordedAgo}::interval,
              relationship_end_change_ref = 'end-1',
              relationship_end_occurred_at = now() - ${endedAgo}::interval
          WHERE id = ${seeded.id}
        `;
      });

      return seeded;
    }

    /** A write by a superuser with every trigger ON, inside the tenant. */
    const asAdmin = <T>(
      work: (tx: Bun.TransactionSQL) => Promise<T>
    ): Promise<T> =>
      getAdminSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;

        return work(tx);
      }) as Promise<T>;

    const converted = (age = ago("24 months"), withText = false) =>
      lead({ category: "converted", age, withText });

    const identity = async (seeded: Seeded) =>
      (
        (await getAdminSql()`
          SELECT l.display_name AS name, l.identity_erased_at AS erased,
                 (SELECT count(*)::int FROM awcms_crm_lead_contact_points c
                  WHERE c.lead_id = l.id AND c.value_encrypted IS NOT NULL) AS contacts
          FROM awcms_crm_leads l WHERE l.id = ${seeded.id}
        `) as { name: string | null; erased: Date | null; contacts: number }[]
      )[0]!;

    async function expectKept(seeded: Seeded): Promise<void> {
      const now = await identity(seeded);

      expect(now.name).toStartWith("Prospect");
      expect(now.erased).toBeNull();
      expect(now.contacts).toBe(1);
    }

    async function expectErased(seeded: Seeded): Promise<void> {
      const now = await identity(seeded);

      expect(now.name).toBeNull();
      expect(now.erased).not.toBeNull();
      expect(now.contacts).toBe(0);
    }

    test("the name and every contact point go, and nothing else of the lead does", async () => {
      if (!workerReady()) return;

      await period(12);

      const due = await ended(await converted(), "13 months");
      const before = await remains(due);

      expect(await dueAsWorker(T1)).toMatchObject({
        leadsAnonymized: 0,
        convertedTextsErased: 0,
        convertedIdentitiesErased: 1
      });
      expect(await runAsWorkerFull(T1)).toEqual({
        leadsAnonymized: 0,
        convertedTextsErased: 0,
        mergedAnonymized: 0,
        convertedIdentitiesErased: 1
      });

      const after = await remains(due);

      await expectErased(due);
      expect(after.point.value_hash).toBeNull();
      expect(after.point.value_masked).toBeNull();
      expect(after.point.erased_at).not.toBeNull();
      expect(after.lead.status).toBe("open");
      expect(after.lead.stage_category).toBe("converted");
      expect(after.lead.anonymized_at).toBeNull();
      expect(after.lead.version).toBe(before.lead.version + 1);
      expect(after.extension).toEqual(before.extension);
      expect(after.milestone).toEqual(before.milestone);
      expect(after.link).toEqual(before.link);
      expect(after.conversion).toEqual(before.conversion);
      expect(after.touches).toBe(1);

      // Nothing is left to do, so the next pass is empty.
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(0);
    });

    test("the funnel report is the same before and after", async () => {
      if (!workerReady()) return;

      await period(12);

      const due = await ended(await converted(), "13 months");
      const facts = async () => {
        await withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => refreshLeadFunnel(tx, T1, { rebuild: true }),
          { workClass: "maintenance" }
        );

        return {
          funnel: [
            ...((await getAdminSql()`
              SELECT revision_id, bucket_day, kind, to_category,
                     transitions::int AS transitions
              FROM awcms_crm_lead_funnel_daily WHERE tenant_id = ${T1}
              ORDER BY 1, 2, 3, 4
            `) as Record<string, unknown>[])
          ],
          transitions: [
            ...((await getAdminSql()`
              SELECT to_jsonb(t) AS row FROM awcms_crm_lead_transitions t
              WHERE lead_id = ${due.id} ORDER BY sequence
            `) as Record<string, unknown>[])
          ]
        };
      };
      const before = await facts();

      expect(before.funnel.length).toBeGreaterThan(0);
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
      expect(await facts()).toEqual(before);
    });

    test("such a lead can still be anonymised on request, and is then marked as that only", async () => {
      if (!workerReady()) return;

      await period(12);

      const due = await ended(await converted(), "13 months");

      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
      expect(
        (
          await asAdmin((tx) =>
            anonymizeLead(tx, T1, users[T1]!, due.id, legalHoldGuardPortAdapter)
          )
        ).outcome
      ).toBe("anonymized");

      const [row] = (await getAdminSql()`
        SELECT status, display_name, identity_erased_at, relationship_ended_at,
               relationship_end_change_ref
        FROM awcms_crm_leads WHERE id = ${due.id}
      `) as Record<string, unknown>[];

      expect(row).toMatchObject({
        status: "anonymized",
        display_name: null,
        identity_erased_at: null,
        relationship_ended_at: null,
        relationship_end_change_ref: null
      });
    });

    test("a change of another setting at the same time does not switch the period off", async () => {
      const first = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const switchOn = asAdmin(async (tx) => {
        await updateSettings(
          tx,
          T1,
          users[T1]!,
          { retentionConvertedIdentityMonths: 24 },
          false
        );
        first.resolve();
        await release.promise;
      });

      await first.promise;

      // It reads no row yet, then waits for the first one to commit.
      const other = asAdmin((tx) =>
        updateSettings(tx, T1, users[T1]!, { mergeUndoHours: 90 }, true)
      );

      await Bun.sleep(300);
      release.resolve();
      await switchOn;

      expect(await other).toMatchObject({
        outcome: "updated",
        current: { mergeUndoHours: 90, retentionConvertedIdentityMonths: 24 }
      });
    });

    test("nobody is reached without a reported end, before the period, or on a report younger than 30 days", async () => {
      if (!workerReady()) return;

      await period(12);

      const control = await ended(await converted(), "13 months");
      const neverReported = await converted(ago("100 months"));
      const early = await ended(await converted(), "12 months -1 hour");
      const freshReport = await ended(
        await converted(),
        "60 months",
        "30 days -1 hour"
      );
      const youngConversion = await ended(
        await converted(ago("89 days")),
        "60 months"
      );

      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
      await expectErased(control);

      for (const kept of [neverReported, early, freshReport, youngConversion]) {
        await expectKept(kept);
      }
    });

    test("the last hour before each limit is kept, the first hour after it is not", async () => {
      if (!workerReady()) return;

      await period(12, "30 days 1 hour");

      const past = await ended(
        await converted(),
        "12 months 1 hour",
        "30 days 1 hour"
      );

      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
      await expectErased(past);

      const next = await ended(await converted(), "13 months");

      await period(12, "30 days -1 hour");
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(0);
      await expectKept(next);
    });

    test("it is off until the tenant sets a period: no row, a row without one, and another tenant's period", async () => {
      if (!workerReady()) return;

      const kept = await ended(await converted(), "119 months");

      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(0);

      await getAdminSql()`
        INSERT INTO awcms_crm_leads_settings (tenant_id, enabled)
        VALUES (${T1}, true)
        ON CONFLICT (tenant_id) DO UPDATE
          SET retention_converted_identity_months = NULL
      `;
      await period(1, "31 days", T2);

      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(0);
      await expectKept(kept);

      await period(1);
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
    });

    test("a revoked contact point still holds its value, so it goes too, and one stored later is caught", async () => {
      if (!workerReady()) return;

      await period(12);

      const due = await ended(await converted(), "13 months");
      const admin = getAdminSql();

      await admin`
        UPDATE awcms_crm_lead_contact_points SET revoked_at = now()
        WHERE id = ${due.contactPoint}
      `;
      await runAsWorkerFull(T1);
      await expectErased(due);

      await admin`
        INSERT INTO awcms_crm_lead_contact_points
          (tenant_id, lead_id, kind, value_encrypted, value_hash, value_masked,
           created_by, revoked_at)
        VALUES (${T1}, ${due.id}, 'email', 'enc-late', ${`h1:${"b".repeat(64)}`},
                'p***@e***', ${users[T1]!}, now())
      `;
      expect((await identity(due)).contacts).toBe(1);
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
      expect((await identity(due)).contacts).toBe(0);
    });

    test("a legal hold pauses it, and a deleted lead is not left out", async () => {
      if (!workerReady()) return;

      await period(12);

      const due = await ended(await converted(), "13 months");

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${due.id}`;
      });
      await hold(T1, "crm_leads.leads");
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(0);
      await expectKept(due);

      await releaseHolds(T1);
      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(1);
      await expectErased(due);
    });

    test("leads with nothing left do not starve the others above the batch limit", async () => {
      if (!workerReady()) return;

      await period(12);

      for (let i = 0; i < 4; i += 1) {
        await ended(await converted(), "40 months");
      }

      expect((await runAsWorkerFull(T1)).convertedIdentitiesErased).toBe(4);

      const late = await ended(await converted(), "13 months");

      expect((await runAsWorkerFull(T1, 1)).convertedIdentitiesErased).toBe(1);
      await expectErased(late);
    });

    test("a relationship reported active again while the sweep waits for the lead is skipped, not failed", async () => {
      if (!workerReady()) return;

      await period(12);

      const back = await ended(await converted(), "14 months");
      const control = await ended(await converted(), "13 months");
      let sweep: Promise<Awaited<ReturnType<typeof runAsWorkerFull>>>;

      await asAdmin(async (tx) => {
        await tx`
          UPDATE awcms_crm_leads
          SET relationship_ended_at = NULL, relationship_end_change_ref = 'end-2'
          WHERE id = ${back.id}
        `;
        sweep = runAsWorkerFull(T1);

        // Wait until the sweep really is blocked behind this transaction.
        for (let i = 0; i < 100; i += 1) {
          const waiting = (await tx`
            SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND datname = current_database()
          `) as unknown[];

          if (waiting.length > 0) return;

          await Bun.sleep(50);
        }

        throw new Error("the sweep never waited for the lead");
      });

      expect((await sweep!).convertedIdentitiesErased).toBe(1);
      await expectKept(back);
      await expectErased(control);
    });

    test("the job counts it, audits it with counts only, and the dry run changes nothing", async () => {
      if (!workerReady()) return;

      await period(12);

      const due = await ended(await converted(), "13 months");
      const ctx = (dryRun: boolean) =>
        ({
          dryRun,
          signal: new AbortController().signal
        }) as unknown as Parameters<typeof runLeadRetention>[1];

      expect(
        (await runLeadRetention(getWorkerRoleSql(), ctx(true)))
          .convertedIdentitiesErased
      ).toBe(1);
      await expectKept(due);
      expect(
        (await runLeadRetention(getWorkerRoleSql(), ctx(false)))
          .convertedIdentitiesErased
      ).toBe(1);

      const audit = (await getAdminSql()`
        SELECT message, attributes FROM awcms_audit_events
        WHERE tenant_id = ${T1} AND action = 'crm_leads.lead.retention_swept'
      `) as { message: string; attributes: Record<string, unknown> }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.attributes).toEqual({
        leadsAnonymized: 0,
        convertedTextsErased: 0,
        mergedAnonymized: 0,
        convertedIdentitiesErased: 1
      });
      expect(JSON.stringify(audit[0])).not.toContain(due.id);
    });

    test("the database refuses the owner role on every lead that is not due, whatever the statement", async () => {
      await period(12);

      const due = await ended(await converted(), "13 months");
      const neverReported = await converted();
      const early = await ended(await converted(), "11 months");
      const fresh = await ended(await converted(), "60 months", "29 days");
      const eraseLead = (id: string, set = "") =>
        `UPDATE awcms_crm_leads SET display_name = NULL, identity_erased_at = now(), version = version + 1, updated_at = now(), updated_by = NULL${set} WHERE id = '${id}' RETURNING 1`;
      const erasePoints = (id: string) =>
        `UPDATE awcms_crm_lead_contact_points SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL, erased_at = now() WHERE lead_id = '${id}' RETURNING 1`;
      const refuse = (tx: Bun.TransactionSQL, statement: string) =>
        assertRejected(
          tx.savepoint((sp) => sp.unsafe(statement)),
          statement
        );

      await asOwnerRole(T1, async (tx) => {
        for (const kept of [neverReported, early, fresh]) {
          await refuse(tx, eraseLead(kept.id));
          await refuse(tx, erasePoints(kept.id));
        }

        // A due lead: only the erasure itself, and never the clock behind it.
        for (const statement of [
          `UPDATE awcms_crm_leads SET display_name = 'rewritten', identity_erased_at = now(), updated_at = now(), updated_by = NULL WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads SET display_name = NULL, updated_at = now(), updated_by = NULL WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads SET display_name = NULL, identity_erased_at = now() - interval '1 day', updated_at = now(), updated_by = NULL WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads SET relationship_ended_at = NULL WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads SET relationship_end_recorded_at = now() WHERE id = '${due.id}'`,
          `UPDATE awcms_crm_leads_settings SET retention_converted_identity_months = 1`,
          `UPDATE awcms_crm_leads_settings SET retention_converted_identity_changed_at = now()`
        ]) {
          await refuse(tx, statement);
        }

        // The positive control: the same two statements, on the lead that is due.
        expect(await tx.unsafe(erasePoints(due.id))).toHaveLength(1);
        expect(await tx.unsafe(eraseLead(due.id))).toHaveLength(1);
      });

      // The setting off, or on for less than 30 days: no lead at all.
      for (const change of [
        () => period(12, "29 days"),
        () =>
          getAdminSql()`
            UPDATE awcms_crm_leads_settings
            SET retention_converted_identity_months = NULL WHERE tenant_id = ${T1}
          `
      ]) {
        await change();
        await asOwnerRole(T1, async (tx) => {
          await refuse(tx, eraseLead(due.id));
          await refuse(tx, erasePoints(due.id));
        });
      }
    });

    test("whoever writes, the two 30-day clocks are the database's own", async () => {
      const admin = getAdminSql();
      const settings = async (statement: string) =>
        (
          (await admin.unsafe(
            `${statement} RETURNING retention_converted_identity_changed_at AS at,
               retention_converted_identity_changed_at > now() - interval '1 minute' AS fresh`
          )) as { at: Date | null; fresh: boolean | null }[]
        )[0]!;
      const set = (months: string) =>
        settings(
          `UPDATE awcms_crm_leads_settings SET retention_converted_identity_months = ${months}, retention_converted_identity_changed_at = now() - interval '5 years' WHERE tenant_id = '${T1}'`
        );

      await admin`DELETE FROM awcms_crm_leads_settings WHERE tenant_id = ${T1}`;
      expect(
        (
          await settings(
            `INSERT INTO awcms_crm_leads_settings (tenant_id, retention_converted_identity_months, retention_converted_identity_changed_at) VALUES ('${T1}', 24, now() - interval '5 years')`
          )
        ).fresh
      ).toBe(true);

      await period(24, "90 days");
      expect((await set("36")).fresh).toBe(false);
      expect((await set("36")).fresh).toBe(false);
      expect((await set("35")).fresh).toBe(true);
      expect((await set("NULL")).at).toBeNull();
      expect((await set("120")).fresh).toBe(true);

      for (const months of ["0", "121", "-1"]) {
        await assertRejected(set(months), `a period of ${months} months`);
      }

      const one = await converted();
      const end = async (value: string) =>
        (
          (await asAdmin((tx) =>
            tx.unsafe(`
            UPDATE awcms_crm_leads
            SET relationship_ended_at = ${value}, relationship_end_change_ref = 'e',
                relationship_end_occurred_at = now(),
                relationship_end_recorded_at = now() - interval '5 years'
            WHERE id = '${one.id}'
            RETURNING relationship_end_recorded_at AS at,
              relationship_end_recorded_at > now() - interval '1 minute' AS fresh
          `)
          )) as { at: Date | null; fresh: boolean | null }[]
        )[0]!;

      expect((await end("'2020-01-01Z'")).fresh).toBe(true);
      await ended(one, "13 months", "40 days");
      // The same date again keeps its clock; another date restarts it.
      expect((await end("relationship_ended_at")).fresh).toBe(false);
      expect((await end("'2020-01-02Z'")).fresh).toBe(true);
      expect((await end("NULL")).at).toBeNull();
    });

    test("the report leaves with the conversion and with the anonymisation, and only a converted lead can hold one", async () => {
      const nothing = {
        relationship_ended_at: null,
        relationship_end_recorded_at: null,
        relationship_end_change_ref: null,
        relationship_end_occurred_at: null,
        identity_erased_at: null
      };
      const sentinel = new Error("rollback");
      /** What the row holds right after `set`; rolled back, so the deferred conversion check stays out of it. */
      const after = async (id: string, set: string) => {
        let row: Record<string, unknown> | undefined;

        try {
          await asAdmin(async (tx) => {
            row = (
              (await tx.unsafe(`
                UPDATE awcms_crm_leads SET ${set} WHERE id = '${id}'
                RETURNING relationship_ended_at, relationship_end_recorded_at,
                  relationship_end_change_ref, relationship_end_occurred_at,
                  identity_erased_at
              `)) as Record<string, unknown>[]
            )[0];
            throw sentinel;
          });
        } catch (error) {
          if (error !== sentinel) throw error;
        }

        return { ...row };
      };
      const one = await ended(await converted(), "13 months");

      // The control: another change of the same row keeps the report.
      expect(
        (await after(one.id, "updated_at = now()")).relationship_end_change_ref
      ).toBe("end-1");
      expect(
        await after(
          one.id,
          "stage_category = 'qualified', stage_key = 'qualified'"
        )
      ).toEqual(nothing);
      expect(
        await after(
          one.id,
          "status = 'anonymized', display_name = NULL, anonymized_at = now()"
        )
      ).toEqual(nothing);

      const lost = await lead({ category: "lost", age: ago("1 month") });

      expect(
        await after(
          lost.id,
          "relationship_ended_at = now(), relationship_end_change_ref = 'e', relationship_end_occurred_at = now()"
        )
      ).toEqual(nothing);

      const shape = await converted();

      for (const set of [
        "relationship_ended_at = now()",
        "relationship_end_change_ref = 'a b', relationship_end_occurred_at = now()",
        "relationship_end_change_ref = 'a'"
      ]) {
        expect(
          (await assertRejected(after(shape.id, set), set)) as Error & {
            errno?: string;
          }
        ).toMatchObject({ errno: "23514" });
      }
    });
  });

  describe("the worker is a caller, not a writer", () => {
    test("awcms_worker has no table privilege and no write on any lead table, reads exactly its central column grants, and executes only the sweep functions", async () => {
      if (!workerReady()) return;

      // Exactly the central grants (WORKER_COLUMN_GRANTS, ADR-0187 O2), derived
      // from that source: nothing wider, nothing written.
      expect(await checkCrmLeadWorkerGrants(getAdminSql())).toEqual([]);

      // Behaviour AS the role, in one rolled-back transaction (SET LOCAL ROLE
      // keeps the permission errors off the runtime connection's circuit breaker).
      const sentinel = new Error("rollback");

      try {
        await getAdminSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          await tx.unsafe("SET LOCAL ROLE awcms_worker");

          const refused = (statement: string) =>
            assertRejected(
              tx.savepoint((sp) => sp.unsafe(statement)),
              statement
            );

          for (const table of [
            "awcms_crm_leads",
            "awcms_crm_lead_contact_points",
            "awcms_crm_lead_notes",
            "awcms_crm_lead_transitions",
            "awcms_crm_lead_conversions",
            "awcms_crm_lead_milestones",
            "awcms_crm_lead_extensions",
            "awcms_crm_lead_merges",
            "awcms_contact_link_evidence"
          ]) {
            const readable = WORKER_COLUMN_GRANTS[table]?.SELECT ?? [];

            if (readable.length === 0) {
              await refused(`SELECT 1 FROM ${table} LIMIT 1`);
            } else {
              await tx.savepoint((sp) =>
                sp.unsafe(`SELECT ${readable[0]} FROM ${table} LIMIT 1`)
              );
              await refused(
                `SELECT ${table === "awcms_crm_leads" ? "display_name" : "method"} FROM ${table} LIMIT 1`
              );
            }

            await refused(`UPDATE ${table} SET tenant_id = tenant_id`);
            await refused(`DELETE FROM ${table}`);
          }

          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) throw error;
      }

      const rows = (await getAdminSql()`
        SELECT p.oid::regprocedure::text AS signature,
               has_function_privilege('awcms_app', p.oid, 'EXECUTE') AS app,
               has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
               has_function_privilege('awcms_worker', p.oid, 'EXECUTE') AS worker,
               pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer
        FROM pg_proc p
        WHERE p.proname IN ('awcms_crm_lead_retention_due', 'awcms_crm_lead_retention_sweep')
        ORDER BY 1
      `) as {
        signature: string;
        app: boolean;
        pub: boolean;
        worker: boolean;
        owner: string;
        definer: boolean;
      }[];

      expect(rows).toHaveLength(2);

      for (const row of rows) {
        expect(row.owner).toBe(ROLE);
        expect(row.definer).toBe(true);
        expect(row.worker).toBe(true);
        expect(row.app).toBe(false);
        expect(row.pub).toBe(false);
      }
    });

    test("a worker grant beyond the central ones is a finding: an extra read column, a write, a table-level read", async () => {
      for (const grant of [
        "GRANT SELECT (display_name) ON awcms_crm_leads TO awcms_worker",
        "GRANT UPDATE (status) ON awcms_crm_leads TO awcms_worker",
        "GRANT INSERT ON awcms_crm_lead_notes TO awcms_worker",
        "GRANT SELECT ON awcms_crm_lead_notes TO awcms_worker"
      ]) {
        const sentinel = new Error("rollback");
        let findings: string[] = [];

        try {
          await getAdminSql().begin(async (tx) => {
            await tx.unsafe(grant);
            findings = await checkCrmLeadWorkerGrants(tx);
            throw sentinel;
          });
        } catch (error) {
          if (error !== sentinel) throw error;
        }

        expect(findings.length).toBeGreaterThan(0);
      }
    });

    test("the owner role is NOLOGIN, memberless, not bypassing, and owns exactly the two functions", async () => {
      const role = (await getAdminSql()`
        SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb,
               (SELECT count(*)::int FROM pg_auth_members WHERE roleid = r.oid) AS members
        FROM pg_roles r WHERE rolname = ${ROLE}
      `) as {
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        members: number;
      }[];

      expect(role[0]).toEqual({
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
        members: 0
      });
      expect(await checkCrmLeadRetainerPrivileges(getAdminSql())).toEqual([]);
    });

    test("the readiness pins hold: both functions, the eighteen floors, and the behavioural probe with its positive control", async () => {
      for (const pin of [
        ...CRM_LEAD_RETENTION_FUNCTIONS,
        CRM_LEADS_LIFECYCLE_COUNT_FUNCTION
      ]) {
        expect(await pinDefinerFunction(getAdminSql(), pin)).toBeNull();
      }

      expect(CRM_LEAD_RETAINER_FLOOR_POLICIES).toHaveLength(18);

      for (const pin of CRM_LEAD_RETAINER_FLOOR_POLICIES) {
        expect(await pinPolicyExpression(getAdminSql(), pin)).toBeNull();
      }

      const probe = await probeCrmLeadRetention(getAdminSql());

      expect(probe.finding).toBeUndefined();
      expect(probe.ran).toBe(true);
    });
  });

  describe("the count-only dry-run read of the lifecycle descriptor (sql/982)", () => {
    test("the worker counts leads older than a cutoff through the function, and nothing else", async () => {
      if (!workerReady()) return;

      await lead({ category: "working", age: ago("3 months") });
      await lead({ category: "working", age: ago("1 day") });
      await lead({ tenant: T2, category: "working", age: ago("3 months") });

      const counted = await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) =>
          tx`SELECT awcms_crm_leads_lifecycle_eligible_count('awcms_crm_leads', ${T1}, now() - interval '2 months') AS n`
      );

      expect(Number((counted as { n: number }[])[0]!.n)).toBe(1);

      const error = await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) =>
            tx`SELECT awcms_crm_leads_lifecycle_eligible_count('awcms_profiles', ${T1}, now())`
        ),
        "a count of another table"
      );

      expect(error.message).toContain("lifecycle descriptors");
    });
  });

  describe("audit follow-ups of PR #1874", () => {
    test("a suspended tenant is swept too (the obligation does not depend on the tenant status), by the real run and counted by the dry run", async () => {
      if (!workerReady()) return;

      const due = await lead({ category: "lost", age: ago("7 months") });

      await getAdminSql()`UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${T1}`;

      const controller = new AbortController();
      const dry = await runLeadRetention(getWorkerRoleSql(), {
        dryRun: true,
        signal: controller.signal
      } as never);

      expect(dry.leadsAnonymized).toBe(1);
      expectUntouched(await remains(due));

      const real = await runLeadRetention(getWorkerRoleSql(), {
        dryRun: false,
        signal: controller.signal
      } as never);

      expect(real.leadsAnonymized).toBe(1);
      expect(real.failedTenants).toEqual([]);
      expectAnonymised(await remains(due));
    });

    test("the audit row of a pass carries mergedAnonymized", async () => {
      if (!workerReady()) return;

      const survivor = await lead({ category: "working", age: ago("1 day") });

      await lead({
        category: "working",
        age: ago("14 months"),
        status: "merged",
        mergedInto: survivor.id,
        updatedDaysAgo: 40
      });
      await lead({ category: "lost", age: ago("7 months") });

      const controller = new AbortController();

      await runLeadRetention(getWorkerRoleSql(), {
        dryRun: false,
        signal: controller.signal
      } as never);

      const audits = (await getAdminSql()`
        SELECT attributes::text AS attributes FROM awcms_audit_events
        WHERE tenant_id = ${T1} AND action = 'crm_leads.lead.retention_swept'
      `) as { attributes: string }[];
      const attributes = JSON.parse(audits[0]!.attributes);

      expect(attributes.leadsAnonymized).toBe(2);
      expect(attributes.mergedAnonymized).toBe(1);
    });

    test("a revocation with no person needs the erasure: the CHECK refuses it on a live contact reference", async () => {
      const seeded = await lead({ category: "working", age: ago("1 month") });

      await assertRejected(
        getAdminSql()`
          UPDATE awcms_contact_link_evidence
          SET revoked_at = now(), revoke_reason = 'lead_anonymized'
          WHERE id = ${seeded.link}
        `,
        "a person-less revocation that did not erase the contact reference"
      );
    });

    test("the owner role cannot back-date a person-less revocation (the floor binds revoked_at = now())", async () => {
      const due = await lead({ category: "lost", age: ago("7 months") });

      await asOwnerRole(T1, async (tx) => {
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_contact_link_evidence
                 SET contact_ref = NULL, erased_at = now(),
                     revoked_at = now() - interval '2 years',
                     revoke_reason = 'lead_anonymized'
                 WHERE lead_id = ${due.id}`
          ),
          "a back-dated revocation"
        );
      });
    });

    test("the sweep leaves no staff stamp on the rows it writes (updated_by is NULL), and the owner role cannot write one", async () => {
      if (!workerReady()) return;

      const due = await lead({ category: "lost", age: ago("7 months") });

      expect(await runAsWorker(T1)).toEqual({ leads: 1, texts: 0 });

      const stamps = (await getAdminSql()`
        SELECT l.updated_by AS lead_by, e.updated_by AS ext_by
        FROM awcms_crm_leads l, awcms_crm_lead_extensions e
        WHERE l.id = ${due.id} AND e.id = ${due.extension}
      `) as { lead_by: string | null; ext_by: string | null }[];

      expect(stamps[0]).toEqual({ lead_by: null, ext_by: null });

      const other = await lead({ category: "lost", age: ago("7 months") });

      await asOwnerRole(T1, async (tx) => {
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_crm_leads SET display_name = NULL, status = 'anonymized',
                   anonymized_at = now(), updated_at = now(), updated_by = ${users[T1]!}
                 WHERE id = ${other.id}`
          ),
          "a staff stamp written by the sweep role"
        );
      });
    });

    test("the lower bound of a window holds in both layers even with the CHECK dropped", async () => {
      if (!workerReady()) return;

      const fresh = await lead({ category: "working", age: ago("2 days") });
      const sentinel = new Error("rollback");

      try {
        await getAdminSql().begin(async (tx) => {
          for (const name of [
            "retention_unconverted_check",
            "retention_closed_check",
            "retention_converted_text_check"
          ]) {
            await tx.unsafe(
              `ALTER TABLE awcms_crm_leads_settings DROP CONSTRAINT awcms_crm_leads_settings_${name}`
            );
          }

          await tx`
            INSERT INTO awcms_crm_leads_settings
              (tenant_id, retention_unconverted_months, retention_closed_months,
               retention_converted_text_days)
            VALUES (${T1}, 0, 0, 0)
          `;
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;

          expect(
            (await tx`SELECT lead_id FROM awcms_crm_lead_retention_due(${T1}, 100)`) as unknown[]
          ).toHaveLength(0);

          await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);

          const seen = (await tx`SELECT id FROM awcms_crm_leads`) as {
            id: string;
          }[];

          expect(seen.map((row) => row.id)).not.toContain(fresh.id);

          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) throw error;
      }
    });

    test("a legal hold that appears mid-sweep rolls the whole pass back (40001), never a half erasure", async () => {
      if (!workerReady()) return;

      const due = await lead({ category: "lost", age: ago("7 months") });
      const sentinel = new Error("rollback");
      let failure: Error | undefined;

      try {
        await getAdminSql().begin(async (tx) => {
          // Simulates a hold placed by another session between the due list
          // and the last write: the first contact-point write inserts one.
          await tx.unsafe(`
            CREATE FUNCTION pg_temp.drop_hold() RETURNS trigger LANGUAGE plpgsql
            SECURITY DEFINER AS $f$
            BEGIN
              INSERT INTO awcms_data_lifecycle_legal_holds
                (tenant_id, descriptor_key, scope_description, reason,
                 authority_reference, requested_by)
              VALUES (NEW.tenant_id, 'crm_leads.leads', 'x', 'reason long enough', 'r-1',
                      '${users[T1]!}');
              RETURN NEW;
            END $f$
          `);
          await tx.unsafe(`
            CREATE TRIGGER zz_drop_hold AFTER UPDATE ON awcms_crm_lead_contact_points
            FOR EACH ROW EXECUTE FUNCTION pg_temp.drop_hold()
          `);
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          await tx.unsafe("SET LOCAL ROLE awcms_worker");

          failure = await assertRejected(
            tx.savepoint(
              (sp) =>
                sp`SELECT * FROM awcms_crm_lead_retention_sweep(${T1}, 10)`
            ),
            "a sweep that lost its legal hold race"
          );
          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) throw error;
      }

      expect((failure as { errno?: string }).errno).toBe("40001");
      expectUntouched(await remains(due));
    });

    test("the dry run reports the tenants a legal hold is pausing, so a 0 is not read as 'nothing due'", async () => {
      if (!workerReady()) return;

      await lead({ category: "lost", age: ago("7 months") });
      await hold(T1, "crm_leads.leads");

      const controller = new AbortController();
      const dry = await runLeadRetention(getWorkerRoleSql(), {
        dryRun: true,
        signal: controller.signal
      } as never);

      expect(dry.leadsAnonymized).toBe(0);
      expect(dry.tenantsHeld).toEqual([T1]);
    });

    test("a permissive policy that widens the tenant isolation on a table the role reaches is a finding", async () => {
      const sentinel = new Error("rollback");
      let findings: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            "CREATE POLICY zz_widen ON awcms_crm_lead_notes AS PERMISSIVE FOR SELECT USING (true)"
          );
          findings = await checkCrmLeadRetainerPrivileges(tx);
          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) throw error;
      }

      expect(findings.join(" ")).toContain("zz_widen");
    });
  });

  describe("the referrer registry", () => {
    test("every foreign key to awcms_crm_leads is a registered referrer", async () => {
      const fks = (await getAdminSql()`
        SELECT DISTINCT conrelid::regclass::text AS table_name
        FROM pg_constraint
        WHERE contype = 'f' AND confrelid = to_regclass('awcms_crm_leads')
      `) as { table_name: string }[];
      const known = new Set(LEAD_REFERRERS.map((row) => row.table));

      expect(
        fks.map((row) => row.table_name).filter((t) => !known.has(t))
      ).toEqual([]);

      for (const row of LEAD_REFERRERS) {
        const table =
          (await getAdminSql()`SELECT to_regclass(${row.table}) AS t`) as {
            t: string | null;
          }[];

        expect(table[0]!.t).not.toBeNull();
      }
    });

    test("every table the registry says is erased is named by the sweep body", async () => {
      const body = (await getAdminSql()`
        SELECT prosrc FROM pg_proc WHERE proname = 'awcms_crm_lead_retention_sweep'
      `) as { prosrc: string }[];

      for (const row of LEAD_REFERRERS) {
        if (row.disposition === "erased" || row.disposition === "text_erased") {
          expect(body[0]!.prosrc).toContain(row.table);
        } else if (row.disposition === "kept") {
          expect(body[0]!.prosrc).not.toContain(`UPDATE ${row.table}`);
        }
      }
    });
  });

  describe("the contact-link and note constraints the sweep needed", () => {
    test("a revocation with no person is admitted only for the erasure code", async () => {
      const seeded = await lead({ category: "working", age: ago("1 month") });

      await assertRejected(
        getAdminSql()`
          UPDATE awcms_contact_link_evidence
          SET revoked_at = now(), revoke_reason = 'wrong_person', erased_at = now(), contact_ref = NULL
          WHERE id = ${seeded.link}
        `,
        "a human revocation reason with no revoker"
      );

      await getAdminSql()`
        UPDATE awcms_contact_link_evidence
        SET revoked_at = now(), revoke_reason = 'lead_anonymized', erased_at = now(), contact_ref = NULL
        WHERE id = ${seeded.link}
      `;
    });
  });
});

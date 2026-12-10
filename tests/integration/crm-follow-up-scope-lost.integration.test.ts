/**
 * The dispatcher's `scope_lost` re-check, on the least-privilege roles (Issue
 * #1877, ADR-0183 section 2 and Owner decision 6): a staff notice is never
 * handed to the e-mail outbox for a recipient who no longer covers the business
 * scope of the task's pipeline; it is settled `suppressed` / `scope_lost`, and
 * the task stays open.
 *
 * Everything runs as the real `awcms_worker` role (never a superuser), through
 * `runFollowUpDispatchPass`, against the narrow definer function of `sql/768`
 * (`awcms_crm_follow_up_recipient_coverage`), the only way the worker can
 * read the pipeline catalogue, the office tree and the assignments together.
 *
 *   * covered: the holder of the office, the holder of an ancestor, a person
 *     with no confining assignment (tenant-wide) are mailed;
 *   * not covered: lost coverage (reassigned elsewhere), a holder of a sibling or
 *     of a CHILD office, a confined person on a tenant-wide pipeline or an
 *     unknown pipeline, an assignment that has not started, one that ended while
 *     the person is still confined elsewhere, a deleted or inactive office: no
 *     mail, `scope_lost`, task still open;
 *   * the rollback switch (`CRM_LEADS_SCOPE_ENFORCED=false`) turns the re-check
 *     off;
 *   * the function agrees with the REAL hierarchy adapter plus the assignment
 *     rule on every (person, pipeline) of several office trees, including a
 *     cycle and a deactivated parent (a drift test);
 *   * the worker cannot read the three tables directly, the app role cannot
 *     execute the function, and a tenant argument other than the session's is
 *     refused.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { createCrmFollowUpDispatchComposition } from "../../scripts/lib/crm-follow-up-dispatch-composition";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { DomainEventForHandler } from "../../src/modules/_shared/domain-event-consumer-contract";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";
import { runFollowUpDispatchPass } from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import { handleLeadSignal } from "../../src/modules/crm-follow-up/application/lead-event-consumer";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import {
  fetchGrantedPermissionKeys,
  holdsTenantWidePermissionKey
} from "../../src/modules/identity-access/application/auth-context";
import { officeScopeHierarchyPortAdapter } from "../../src/modules/tenant-admin/application/office-scope-hierarchy-port-adapter";

setDefaultTimeout(120_000);

const TENANT = "a1877000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a1877000-0000-4000-8000-00000000000b";
const FN = "awcms_crm_follow_up_recipient_coverage";
const port = createEmailWorkflowNotificationAdapter();

let counter = 0;
let savedEnabled: string | undefined;
let savedScope: string | undefined;

const app = () => getRuntimeSql();
const worker = () => getWorkerRoleSql();

const ALWAYS = {
  timeZone: "UTC",
  workingDays: [1, 2, 3, 4, 5, 6, 7],
  workStartMinute: 0,
  workEndMinute: 1440,
  holidays: [] as string[]
};

function definition(): RuleDefinition {
  return {
    trigger: {
      kind: "lead_created",
      pipelineId: null,
      stageCategory: null,
      stageKey: null
    },
    taskTitle: "Call the new lead",
    dueAfterMinutes: 0,
    escalation: null,
    assignee: { mode: "lead_owner", tenantUserId: null },
    notify: { onAssign: true, onDue: false },
    maxOpenPerLead: 1,
    calendar: ALWAYS
  };
}

async function seedUser(tenantId: string, tag: string): Promise<string> {
  counter += 1;
  const sql = getAdminSql();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Staff ${tag}-${counter}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`s${counter}-${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

async function seedTemplates(tenantId: string, by: string): Promise<void> {
  for (const template of DEFAULT_EMAIL_TEMPLATES.filter((entry) =>
    entry.templateKey.startsWith("crm.follow_up_")
  )) {
    await getAdminSql()`
      INSERT INTO awcms_email_templates
        (tenant_id, template_key, name, subject_template, text_body_template,
         created_by, updated_by)
      VALUES (${tenantId}, ${template.templateKey}, ${template.name},
              ${template.subjectTemplate}, ${template.textBodyTemplate},
              ${by}, ${by})
    `;
  }
}

async function office(
  parent: string | null,
  over: { status?: string; deleted?: boolean } = {}
): Promise<string> {
  counter += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_offices
      (tenant_id, office_code, office_name, parent_office_id, status, deleted_at)
    VALUES (${TENANT}, ${`o-${counter}`}, ${`Office ${counter}`}, ${parent},
            ${over.status ?? "active"}, ${over.deleted ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function assign(
  user: string,
  officeId: string,
  grantor: string,
  window: { from?: Date; to?: Date | null; revoked?: boolean } = {}
): Promise<void> {
  const from = window.from ?? new Date(Date.now() - 2 * 3_600_000);

  await getAdminSql()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
       effective_to, granted_by_tenant_user_id, status, revoked_at,
       revoked_by_tenant_user_id, revoke_reason)
    VALUES (${TENANT}, ${user}, 'office', ${officeId}, ${from},
            ${window.to ?? null}, ${grantor},
            ${window.revoked ? "revoked" : "active"},
            ${window.revoked ? new Date() : null},
            ${window.revoked ? grantor : null},
            ${window.revoked ? "test" : null})
  `;
}

const KEY = "crm_follow_up.tasks.read";
let keyRole = "";
let deletedKeyRole = "";
let updateOnlyRole = "";
let rulesReadOnlyRole = "";

/** A role carrying `crm_follow_up.tasks.read` (the key that opens a task), live and soft-deleted. */
async function seedKeyRoles(): Promise<void> {
  const sql = getAdminSql();
  const [moduleKey, activityCode, action] = KEY.split(".");

  for (const deleted of [false, true]) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name, deleted_at)
      VALUES (${TENANT}, ${deleted ? "key-deleted" : "key-live"}, 'Key', ${deleted ? new Date() : null})
      RETURNING id
    `) as { id: string }[];

    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${TENANT}, ${role[0]!.id}, id FROM awcms_permissions
      WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
        AND action = ${action!}
    `;

    if (deleted) deletedKeyRole = role[0]!.id;
    else keyRole = role[0]!.id;
  }

  const update = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, 'update-only', 'Update only') RETURNING id
  `) as { id: string }[];

  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${update[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'crm_follow_up' AND activity_code = 'tasks'
      AND action = 'update'
  `;
  updateOnlyRole = update[0]!.id;

  const rules = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, 'rules-read-only', 'Rules read only') RETURNING id
  `) as { id: string }[];

  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${rules[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'crm_follow_up' AND activity_code = 'rules'
      AND action = 'read'
  `;
  rulesReadOnlyRole = rules[0]!.id;
}

type KeyGrant =
  | { kind: "tenant" }
  | {
      kind: "defective";
      branch: "direct" | "group";
      variant: "revoked" | "expired" | "future";
    }
  | { kind: "deleted_group" }
  | { kind: "update_only" }
  | { kind: "rules_read_only" }
  | { kind: "office"; id: string }
  | { kind: "group" }
  | { kind: "deleted_role" }
  | { kind: "none" };

async function grantKey(user: string, grant: KeyGrant): Promise<void> {
  const sql = getAdminSql();

  if (grant.kind === "none") return;

  if (grant.kind === "update_only" || grant.kind === "rules_read_only") {
    await sql`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
         granted_by_tenant_user_id, effective_from)
      VALUES (${TENANT}, 'tenant_user', ${user},
              ${grant.kind === "update_only" ? updateOnlyRole : rulesReadOnlyRole}, 'tenant',
              ${TENANT}, ${user}, now() - interval '2 hours')
    `;

    return;
  }

  if (grant.kind === "defective" || grant.kind === "deleted_group") {
    const variant = grant.kind === "defective" ? grant.variant : "live";
    const status = variant === "revoked" ? "revoked" : "active";
    const from =
      variant === "future"
        ? "now() + interval '3 hours'"
        : "now() - interval '2 hours'";
    const to = variant === "expired" ? "now() - interval '1 hour'" : "NULL";
    const viaGroup = grant.kind === "deleted_group" || grant.branch === "group";
    let group: string | null = null;

    if (viaGroup) {
      const created = (await sql`
        INSERT INTO awcms_user_groups (tenant_id, group_code, group_name, deleted_at)
        VALUES (${TENANT}, ${`g-${(counter += 1)}`}, 'Group',
                ${grant.kind === "deleted_group" ? new Date() : null}) RETURNING id
      `) as { id: string }[];

      group = created[0]!.id;
      await sql`
        INSERT INTO awcms_user_group_members
          (tenant_id, user_group_id, tenant_user_id, added_by_tenant_user_id)
        VALUES (${TENANT}, ${group}, ${user}, ${user})
      `;
    }

    await sql.unsafe(
      `INSERT INTO awcms_access_policies
         (tenant_id, subject_type, tenant_user_id, user_group_id, role_id,
          scope_type, scope_id, granted_by_tenant_user_id, status,
          effective_from, effective_to, revoked_at, revoked_by_tenant_user_id,
          revoke_reason)
       VALUES ('${TENANT}', '${viaGroup ? "user_group" : "tenant_user"}',
               ${viaGroup ? "NULL" : `'${user}'`}, ${group ? `'${group}'` : "NULL"},
               '${keyRole}', 'tenant', '${TENANT}', '${user}', '${status}',
               ${from}, ${to},
               ${status === "revoked" ? "now()" : "NULL"},
               ${status === "revoked" ? `'${user}'` : "NULL"},
               ${status === "revoked" ? "'test'" : "NULL"})`
    );

    return;
  }

  if (grant.kind === "group") {
    const group = (await sql`
      INSERT INTO awcms_user_groups (tenant_id, group_code, group_name)
      VALUES (${TENANT}, ${`g-${(counter += 1)}`}, 'Group') RETURNING id
    `) as { id: string }[];

    await sql`
      INSERT INTO awcms_user_group_members
        (tenant_id, user_group_id, tenant_user_id, added_by_tenant_user_id)
      VALUES (${TENANT}, ${group[0]!.id}, ${user}, ${user})
    `;
    await sql`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id,
         granted_by_tenant_user_id, effective_from)
      VALUES (${TENANT}, 'user_group', ${group[0]!.id}, ${keyRole}, 'tenant',
              ${TENANT}, ${user}, now() - interval '2 hours')
    `;

    return;
  }

  await sql`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
       granted_by_tenant_user_id, effective_from)
    VALUES (${TENANT}, 'tenant_user', ${user},
            ${grant.kind === "deleted_role" ? deletedKeyRole : keyRole},
            ${grant.kind === "office" ? "office" : "tenant"},
            ${grant.kind === "office" ? grant.id : TENANT}, ${user},
            now() - interval '2 hours')
  `;
}

/** A staff member who can open follow-up tasks: the key through a tenant-wide grant, unless said otherwise. */
async function seedRecipient(
  tag: string,
  grant: KeyGrant = { kind: "tenant" }
): Promise<string> {
  const user = await seedUser(TENANT, tag);

  await grantKey(user, grant);

  return user;
}

type Pipeline = { pipelineId: string; revisionId: string };

async function seedPipeline(
  actor: string,
  scope: { type: string; id: string } | null
): Promise<Pipeline> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    counter += 1;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines
        (tenant_id, code, name, current_revision_number, scope_type, scope_id)
      VALUES (${TENANT}, ${`pipe-${counter}`}, 'Pipeline', 1,
              ${scope?.type ?? null}, ${scope?.id ?? null})
      RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key,
         definition_hash, published_by)
      VALUES (${TENANT}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${actor})
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_pipeline_stages
        (tenant_id, revision_id, stage_key, name, position, category)
      VALUES (${TENANT}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
    `;

    return { pipelineId: pipeline[0]!.id, revisionId: revision[0]!.id };
  });
}

async function seedLead(pipe: Pipeline): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category, status)
      VALUES (${TENANT}, ${pipe.pipelineId}, ${pipe.revisionId}, 'new_lead', 'new', 'open')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

/** The cadence of a lead STARTS with `owner` as the assignee: a task and its pending 'assigned' notice. */
async function startCadence(lead: string, owner: string): Promise<void> {
  const created = await withTenantOrThrow(app(), TENANT, (tx) =>
    appendDomainEvent(tx, TENANT, {
      eventType: "awcms.crm_leads.lead.created",
      eventVersion: "1.0",
      aggregateType: "crm_leads.lead",
      aggregateId: lead,
      producerModule: "crm_leads",
      payload: {
        leadId: lead,
        pipelineId: crypto.randomUUID(),
        revisionId: crypto.randomUUID(),
        stageKey: "new",
        stageCategory: "new",
        ownerTenantUserId: owner,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString()
      }
    })
  );
  const stored = (await getAdminSql()`
    SELECT payload FROM awcms_domain_events WHERE id = ${created.eventId}
  `) as { payload: Record<string, unknown> }[];
  const event: DomainEventForHandler = {
    id: created.eventId,
    eventType: "awcms.crm_leads.lead.created",
    eventVersion: "1.0",
    aggregateType: "crm_leads.lead",
    aggregateId: lead,
    orderKey: `crm_leads.lead:${lead}`,
    correlationId: null,
    causationId: null,
    producerModule: "crm_leads",
    eventSequence: String(created.eventSequence),
    payload: stored[0]!.payload,
    occurredAt: new Date(),
    recordedAt: new Date()
  };

  await withTenantOrThrow(worker(), TENANT, (tx) =>
    handleLeadSignal(tx, TENANT, event)
  );
}

function pass() {
  return withTenantOrThrow(worker(), TENANT, (tx) =>
    runFollowUpDispatchPass(
      tx,
      TENANT,
      port,
      createCrmFollowUpDispatchComposition().contactStop,
      new Date(Date.now() + 60_000)
    )
  );
}

async function noticeOf(lead: string) {
  const rows = (await getAdminSql()`
    SELECT n.status, n.settle_reason, t.status AS task_status
    FROM awcms_crm_follow_up_notifications n
    JOIN awcms_crm_follow_up_tasks t ON t.id = n.task_id
    WHERE t.lead_id = ${lead}
  `) as { status: string; settle_reason: string | null; task_status: string }[];

  return rows[0]!;
}

async function mails() {
  return (await getAdminSql()`
    SELECT template_key FROM awcms_email_messages
    WHERE tenant_id = ${TENANT} AND template_key LIKE 'crm.follow_up_%'
  `) as { template_key: string }[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_follow_up dispatcher scope_lost re-check (#1877)", () => {
  let grantor = "";

  beforeAll(async () => {
    savedEnabled = process.env.CRM_FOLLOW_UP_ENABLED;
    savedScope = process.env.CRM_LEADS_SCOPE_ENFORCED;
    process.env.CRM_FOLLOW_UP_ENABLED = "true";
    delete process.env.CRM_LEADS_SCOPE_ENFORCED;
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    if (savedEnabled === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
    else process.env.CRM_FOLLOW_UP_ENABLED = savedEnabled;
    if (savedScope === undefined) delete process.env.CRM_LEADS_SCOPE_ENFORCED;
    else process.env.CRM_LEADS_SCOPE_ENFORCED = savedScope;
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    expect(
      workerRoleActivated,
      "awcms_worker must exist: the point of this suite is its grants"
    ).toBe(true);
    delete process.env.CRM_LEADS_SCOPE_ENFORCED;
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'scope-lost', 'Scope lost'),
             (${OTHER_TENANT}, 'scope-lost-b', 'Scope lost B')
    `;
    grantor = await seedUser(TENANT, "grantor");
    await seedKeyRoles();
    await getAdminSql()`
      INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
      VALUES (${TENANT}, true)
    `;
    await seedTemplates(TENANT, grantor);
    counter += 1;
    await withTenantOrThrow(app(), TENANT, (tx) =>
      createRule(tx, TENANT, grantor, {
        code: `rule-${counter}`,
        name: "Rule",
        definition: definition()
      })
    );
  });

  /** A task assigned to `recipient`, whose lead sits in a pipeline scoped to `scope`. */
  async function task(
    recipient: string,
    scope: { type: string; id: string } | null
  ): Promise<string> {
    const pipe = await seedPipeline(grantor, scope);
    const lead = await seedLead(pipe);

    await startCadence(lead, recipient);

    return lead;
  }

  describe("a recipient who covers the scope is mailed", () => {
    test("the holder of the pipeline's own office, the holder of an ANCESTOR and a person with no confining assignment", async () => {
      const hq = await office(null);
      const branch = await office(hq);
      const own = await seedRecipient("own");
      const parent = await seedRecipient("parent");
      const wide = await seedRecipient("wide");

      await assign(own, branch, grantor);
      await assign(parent, hq, grantor);

      const leads = [
        await task(own, { type: "office", id: branch }),
        await task(parent, { type: "office", id: branch }),
        await task(wide, { type: "office", id: branch })
      ];
      const done = await pass();

      expect(done.enqueued).toBe(3);
      expect(done.suppressed).toBe(0);
      expect(await mails()).toHaveLength(3);

      for (const lead of leads) {
        expect(await noticeOf(lead)).toMatchObject({
          status: "enqueued",
          settle_reason: null
        });
      }
    });

    test("a person with no confining assignment is mailed for a tenant-wide pipeline too", async () => {
      const wide = await seedRecipient("wide");
      const lead = await task(wide, null);

      await pass();

      expect(await noticeOf(lead)).toMatchObject({ status: "enqueued" });
      expect(await mails()).toHaveLength(1);
    });
  });

  describe("a recipient who does not cover it gets scope_lost, and the task stays open", () => {
    async function expectLost(
      lead: string,
      reason: "scope_lost" | "permission_missing" = "scope_lost"
    ): Promise<void> {
      const done = await pass();

      expect(done.suppressed).toBe(1);
      expect(done.enqueued).toBe(0);
      expect(await noticeOf(lead)).toEqual({
        status: "suppressed",
        settle_reason: reason,
        task_status: "open"
      });
      expect(await mails()).toHaveLength(0);
    }

    test("coverage LOST after the task was created: the person was moved to another office", async () => {
      const hq = await office(null);
      const a = await office(hq);
      const b = await office(hq);
      const person = await seedRecipient("moved");

      await assign(person, a, grantor);

      const lead = await task(person, { type: "office", id: a });

      // The person is reassigned: office A ends, office B begins.
      await getAdminSql()`
        UPDATE awcms_business_scope_assignments
        SET effective_from = now() - interval '3 hours',
            effective_to = now() - interval '1 hour'
        WHERE tenant_id = ${TENANT} AND tenant_user_id = ${person}
          AND scope_id = ${a}
      `;
      await assign(person, b, grantor);
      await expectLost(lead);
    });

    test("a holder of a SIBLING office", async () => {
      const hq = await office(null);
      const a = await office(hq);
      const b = await office(hq);
      const person = await seedRecipient("sibling");

      await assign(person, b, grantor);
      await expectLost(await task(person, { type: "office", id: a }));
    });

    test("a holder of a CHILD office does not cover the parent's pipeline (ancestor coverage never goes the other way)", async () => {
      const hq = await office(null);
      const child = await office(hq);
      const person = await seedRecipient("child");

      await assign(person, child, grantor);
      await expectLost(await task(person, { type: "office", id: hq }));
    });

    test("a confined person on a TENANT-WIDE pipeline", async () => {
      const hq = await office(null);
      const person = await seedRecipient("confined");

      await assign(person, hq, grantor);
      await expectLost(await task(person, null));
    });

    test("a confined person on a task whose pipeline is UNKNOWN (the lead is gone)", async () => {
      const hq = await office(null);
      const person = await seedRecipient("unknown");

      await assign(person, hq, grantor);

      const lead = await task(person, { type: "office", id: hq });

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE awcms_crm_follow_up_tasks SET pipeline_id = NULL WHERE lead_id = ${lead}`;
      });
      await expectLost(lead);
    });

    test("an assignment that has NOT STARTED yet", async () => {
      const hq = await office(null);
      const person = await seedRecipient("future");

      await assign(person, hq, grantor, {
        from: new Date(Date.now() + 3 * 3_600_000)
      });
      await expectLost(await task(person, { type: "office", id: hq }));
    });

    test("an assignment that has ENDED while the person is still confined elsewhere", async () => {
      const hq = await office(null);
      const a = await office(hq);
      const b = await office(hq);
      const person = await seedRecipient("ended");

      await assign(person, a, grantor, {
        from: new Date(Date.now() - 4 * 3_600_000),
        to: new Date(Date.now() - 3_600_000)
      });
      await assign(person, b, grantor);
      await expectLost(await task(person, { type: "office", id: a }));
    });

    test("(audit of #1912, MEDIUM-1) a person with NO confining assignment is mailed only if they hold the key TENANT-WIDE: no key, a SCOPED grant only and a soft-deleted role are not covered; a group grant is", async () => {
      const hq = await office(null);
      const bare = await seedRecipient("bare", { kind: "none" });
      const scoped = await seedRecipient("scoped", { kind: "office", id: hq });
      const deletedRole = await seedRecipient("deleted-role", {
        kind: "deleted_role"
      });
      const viaGroup = await seedRecipient("via-group", { kind: "group" });
      const lost = [
        await task(bare, { type: "office", id: hq }),
        await task(scoped, { type: "office", id: hq }),
        await task(deletedRole, null)
      ];
      const kept = await task(viaGroup, { type: "office", id: hq });
      const done = await pass();

      expect(done.suppressed).toBe(3);
      expect(done.enqueued).toBe(1);

      for (const lead of lost) {
        expect(await noticeOf(lead)).toMatchObject({
          status: "suppressed",
          settle_reason: "permission_missing",
          task_status: "open"
        });
      }

      expect((await noticeOf(kept)).status).toBe("enqueued");
    });

    test("a CONFINED person whose assignment covers the office but who holds NO key at all cannot open the task: permission_missing", async () => {
      const hq = await office(null);
      const person = await seedRecipient("confined-no-key", { kind: "none" });

      await assign(person, hq, grantor);
      await expectLost(
        await task(person, { type: "office", id: hq }),
        "permission_missing"
      );
    });

    test("(audit of #1912, MEDIUM-2) a REVOKED assignment (status, no end date) covers nothing: the person, confined elsewhere, gets scope_lost", async () => {
      const hq = await office(null);
      const a = await office(hq);
      const b = await office(hq);
      const person = await seedRecipient("revoked");

      await assign(person, a, grantor, { revoked: true });
      await assign(person, b, grantor);
      await expectLost(await task(person, { type: "office", id: a }));
    });

    test("a deleted office, an inactive office, and a scope of another type", async () => {
      const hq = await office(null);
      const dead = await office(hq, { deleted: true });
      const inactive = await office(hq, { status: "inactive" });
      const person = await seedRecipient("dead");

      await assign(person, hq, grantor);

      const leads = [
        await task(person, { type: "office", id: dead }),
        await task(person, { type: "office", id: inactive }),
        await task(person, { type: "region", id: crypto.randomUUID() })
      ];
      const done = await pass();

      expect(done.suppressed).toBe(3);
      expect(await mails()).toHaveLength(0);

      for (const lead of leads) {
        expect(await noticeOf(lead)).toMatchObject({
          status: "suppressed",
          settle_reason: "scope_lost",
          task_status: "open"
        });
      }
    });
  });

  test("the rollback switch (CRM_LEADS_SCOPE_ENFORCED=false) turns the re-check off: a recipient who lost coverage is mailed", async () => {
    const hq = await office(null);
    const a = await office(hq);
    const b = await office(hq);
    const person = await seedRecipient("switch");

    await assign(person, b, grantor);

    const lead = await task(person, { type: "office", id: a });

    process.env.CRM_LEADS_SCOPE_ENFORCED = "false";

    try {
      await pass();
    } finally {
      delete process.env.CRM_LEADS_SCOPE_ENFORCED;
    }

    expect(await noticeOf(lead)).toMatchObject({
      status: "enqueued",
      settle_reason: null
    });
    expect(await mails()).toHaveLength(1);
  });

  test("a notice for ONE recipient who lost coverage does not stop the notice of another who did not (per-notice)", async () => {
    const hq = await office(null);
    const a = await office(hq);
    const b = await office(hq);
    const lost = await seedRecipient("lost");
    const kept = await seedRecipient("kept");

    await assign(lost, b, grantor);
    await assign(kept, a, grantor);

    const lostLead = await task(lost, { type: "office", id: a });
    const keptLead = await task(kept, { type: "office", id: a });
    const done = await pass();

    expect(done.suppressed).toBe(1);
    expect(done.enqueued).toBe(1);
    expect((await noticeOf(lostLead)).settle_reason).toBe("scope_lost");
    expect((await noticeOf(keptLead)).status).toBe("enqueued");
  });

  describe("the function against the REAL hierarchy adapter (drift)", () => {
    type Tree = { name: string; build: () => Promise<string[]> };

    /** What the inbox's `assigneeEligibility` decides, written out with the adapter as the only hierarchy. */
    async function reference(
      tx: Bun.SQL,
      scope: { type: string; id: string } | null,
      user: string,
      now: Date
    ): Promise<boolean> {
      const confining = (await tx`
        SELECT 1 FROM awcms_business_scope_assignments
        WHERE tenant_id = ${TENANT} AND tenant_user_id = ${user}
          AND status = 'active' AND scope_type <> 'tenant'
          AND (effective_to IS NULL OR effective_to > ${now})
        LIMIT 1
      `) as unknown[];

      // The REAL readers of the key, as the leads' guard and the inbox use them.
      if (confining.length === 0) {
        return holdsTenantWidePermissionKey(tx, TENANT, user, KEY);
      }

      if (!(await fetchGrantedPermissionKeys(tx, TENANT, user)).has(KEY)) {
        return false;
      }

      if (!scope) return false;

      const resolution = await officeScopeHierarchyPortAdapter.resolveScope(
        tx,
        TENANT,
        scope.type,
        scope.id
      );

      if (!resolution.resolved) return false;

      const candidates = [
        scope.id,
        ...resolution.ancestorScopes.map((ancestor) => ancestor.scopeId)
      ];
      const held = (await tx`
        SELECT 1 FROM awcms_business_scope_assignments
        WHERE tenant_id = ${TENANT} AND tenant_user_id = ${user}
          AND status = 'active' AND scope_type = 'office'
          AND effective_from <= ${now}
          AND (effective_to IS NULL OR effective_to > ${now})
          AND scope_id = ANY(${app().array(candidates, "uuid")})
        LIMIT 1
      `) as unknown[];

      return held.length > 0;
    }

    const trees: Tree[] = [
      {
        name: "a chain of four with one holder per level",
        build: async () => {
          const l0 = await office(null);
          const l1 = await office(l0);
          const l2 = await office(l1);
          const l3 = await office(l2);

          return [l0, l1, l2, l3];
        }
      },
      {
        name: "a branch under a deactivated parent and under a deleted parent",
        build: async () => {
          const root = await office(null);
          const inactiveParent = await office(root, { status: "inactive" });
          const underInactive = await office(inactiveParent);
          const deletedParent = await office(root, { deleted: true });
          const underDeleted = await office(deletedParent);
          const healthy = await office(root);

          return [
            root,
            inactiveParent,
            underInactive,
            deletedParent,
            underDeleted,
            healthy
          ];
        }
      },
      {
        name: "a cycle",
        build: async () => {
          const a = await office(null);
          const b = await office(a);
          const c = await office(b);

          await getAdminSql().begin(async (tx) => {
            await tx`SET LOCAL session_replication_role = replica`;
            await tx`UPDATE awcms_offices SET parent_office_id = ${c} WHERE id = ${a}`;
          });

          return [a, b, c];
        }
      },
      {
        name: "a cycle only in the ANCESTORS of an office (X under A, A and B each other's parent)",
        build: async () => {
          const a = await office(null);
          const b = await office(a);
          const x = await office(a);

          await getAdminSql().begin(async (tx) => {
            await tx`SET LOCAL session_replication_role = replica`;
            await tx`UPDATE awcms_offices SET parent_office_id = ${b} WHERE id = ${a}`;
          });

          return [a, b, x];
        }
      },
      {
        name: "a chain deeper than the cap of 64",
        build: async () => {
          const chain: string[] = [await office(null)];

          for (let depth = 0; depth < 66; depth += 1) {
            chain.push(await office(chain[chain.length - 1]!));
          }

          return [chain[0]!, chain[30]!, chain[64]!, chain[65]!, chain[66]!];
        }
      }
    ];

    for (const tree of trees) {
      test(`${tree.name}: every (person, pipeline) answers as the adapter plus the assignment rule`, async () => {
        const offices = await tree.build();
        const now = new Date();
        const people: string[] = [];

        // One person holding each office, one holding two, one with no
        // assignment, one whose only assignment has not started.
        for (const held of offices) {
          const person = await seedRecipient("holder");

          await assign(person, held, grantor);
          people.push(person);
        }

        const two = await seedRecipient("two");

        await assign(two, offices[0]!, grantor);
        await assign(two, offices[offices.length - 1]!, grantor);
        people.push(two);
        people.push(await seedRecipient("none"));
        // The key in every other shape, with and without a confining assignment.
        people.push(await seedRecipient("no-key", { kind: "none" }));
        people.push(
          await seedRecipient("scoped-only", {
            kind: "office",
            id: offices[0]!
          })
        );
        people.push(await seedRecipient("group", { kind: "group" }));
        people.push(
          await seedRecipient("deleted-role", { kind: "deleted_role" })
        );
        // The key through a grant that is not in force, in BOTH branches of the
        // grants-in-force join, through a deleted group and through a role that
        // carries only tasks.update (audit of #1912, MEDIUM-A).
        for (const branch of ["direct", "group"] as const) {
          for (const variant of ["revoked", "expired", "future"] as const) {
            people.push(
              await seedRecipient(`${variant}-${branch}`, {
                kind: "defective",
                branch,
                variant
              })
            );
          }
        }

        people.push(
          await seedRecipient("deleted-group", { kind: "deleted_group" })
        );
        people.push(
          await seedRecipient("update-only", { kind: "update_only" })
        );
        people.push(
          await seedRecipient("rules-read-only", { kind: "rules_read_only" })
        );

        const confinedNoKey = await seedRecipient("confined-no-key", {
          kind: "none"
        });

        await assign(confinedNoKey, offices[0]!, grantor);
        people.push(confinedNoKey);

        // REVOKED (status, no end date) on the first office, confined elsewhere.
        const revoked = await seedRecipient("revoked");

        await assign(revoked, offices[0]!, grantor, { revoked: true });
        await assign(revoked, offices[offices.length - 1]!, grantor);
        people.push(revoked);

        const future = await seedRecipient("future");

        await assign(future, offices[0]!, grantor, {
          from: new Date(Date.now() + 3 * 3_600_000)
        });
        people.push(future);

        const scopes: ({ type: string; id: string } | null)[] = [
          null,
          ...offices.map((id) => ({ type: "office", id })),
          { type: "region", id: crypto.randomUUID() }
        ];
        let compared = 0;

        for (const scope of scopes) {
          const pipe = await seedPipeline(grantor, scope);

          for (const person of people) {
            const expected = await withTenantOrThrow(app(), TENANT, (tx) =>
              reference(tx, scope, person, now)
            );
            const actual = await withTenantOrThrow(
              worker(),
              TENANT,
              (tx) =>
                tx`SELECT awcms_crm_follow_up_recipient_coverage(
                     ${TENANT}::uuid, ${pipe.pipelineId}::uuid, ${person}::uuid,
                     ${now}::timestamptz) AS coverage`
            );

            expect(
              (actual as { coverage: string }[])[0]!.coverage === "covered",
              `person ${person} on ${scope ? `${scope.type}:${scope.id}` : "a tenant-wide pipeline"}`
            ).toBe(expected);
            compared += 1;
          }
        }

        expect(compared).toBe(scopes.length * people.length);
      });
    }
  });

  describe("the function's own boundary", () => {
    test("the worker reads none of the three tables directly (the function is the only way)", async () => {
      for (const table of [
        "awcms_crm_pipelines",
        "awcms_offices",
        "awcms_crm_leads"
      ]) {
        await assertRejected(
          withTenantOrThrow(
            worker(),
            TENANT,
            (tx) => tx.unsafe(`SELECT * FROM ${table}`) as Promise<unknown>
          ),
          `the worker must not read every column of ${table}`
        );
      }

      await assertRejected(
        withTenantOrThrow(
          worker(),
          TENANT,
          (tx) =>
            tx`SELECT scope_type, scope_id FROM awcms_crm_pipelines` as Promise<unknown>
        ),
        "the worker must not read the pipeline scope columns"
      );
    });

    test("the app role cannot execute it, and a tenant argument other than the session's is refused", async () => {
      const person = await seedRecipient("probe");
      const pipe = await seedPipeline(grantor, null);

      await assertRejected(
        withTenantOrThrow(
          app(),
          TENANT,
          (tx) =>
            tx.unsafe(
              `SELECT ${FN}('${TENANT}'::uuid, '${pipe.pipelineId}'::uuid, '${person}'::uuid, now())`
            ) as Promise<unknown>
        ),
        "the app role must not execute the scope reader"
      );

      const error = await assertRejected(
        withTenantOrThrow(
          worker(),
          TENANT,
          (tx) =>
            tx`SELECT awcms_crm_follow_up_recipient_coverage(
                 ${OTHER_TENANT}::uuid, ${pipe.pipelineId}::uuid, ${person}::uuid,
                 now()) AS coverage` as Promise<unknown>
        ),
        "a tenant argument that differs from the session context"
      );

      expect((error as { errno?: string }).errno).toBe("42501");
    });

    test("another tenant's pipeline answers 'not covered' for a confined person (no read across tenants)", async () => {
      const hq = await office(null);
      const person = await seedRecipient("foreign");

      await assign(person, hq, grantor);

      // A pipeline of the OTHER tenant, scoped to this tenant's office id.
      const foreign = await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        const rows = (await tx`
          INSERT INTO awcms_crm_pipelines
            (tenant_id, code, name, current_revision_number, scope_type, scope_id)
          VALUES (${OTHER_TENANT}, 'foreign', 'Foreign', 1, 'office', ${hq})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      });
      const answer = await withTenantOrThrow(
        worker(),
        TENANT,
        (tx) =>
          tx`SELECT awcms_crm_follow_up_recipient_coverage(
               ${TENANT}::uuid, ${foreign}::uuid, ${person}::uuid, now()) AS coverage`
      );

      expect((answer as { coverage: string }[])[0]!.coverage).toBe(
        "scope_lost"
      );
    });
  });
});

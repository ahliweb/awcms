/**
 * `POST /api/v1/crm-follow-up/leads/{leadId}/tasks` and the views of a staff task
 * (Issue #2337, ADR-0159 addendum of 26 December 2026), through the REAL route
 * handlers with real logins:
 *
 *   * its own permission, held by nobody else; a machine credential, a switched
 *     off deployment or tenant and every bad field are refused;
 *   * an unknown, a foreign and an uncovered lead are ONE answer;
 *   * the assignee must be able to open and close the task, the caller included,
 *     and whoever is accepted is mailed later;
 *   * the title is in the task and nowhere else.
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
  createCrmFixture,
  persistedText,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { recipientCoverage } from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import {
  MAX_LIVE_STAFF_TASKS_PER_LEAD,
  MAX_STAFF_TASK_DAYS_AHEAD
} from "../../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import { POST as createTaskRoute } from "../../src/pages/api/v1/crm-follow-up/leads/[leadId]/tasks";
import { POST as stopRoute } from "../../src/pages/api/v1/crm-follow-up/leads/[leadId]/stop-signals";
import { GET as listTasksRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/index";
import { GET as getTaskRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/[id]/index";
import { POST as completeRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/[id]/complete";

setDefaultTimeout(60_000);

const fx = createCrmFixture("staff-task-2337");
const { call, shape, admin } = fx;
const FU = "/api/v1/crm-follow-up";
const TITLE = "Phone Marigold about the loan";
const DAY = 24 * 60 * 60 * 1000;
const CREATE = "crm_follow_up.tasks.create";
const READ = "crm_follow_up.tasks.read";
const UPDATE = "crm_follow_up.tasks.update";
const ALL = [CREATE, READ, UPDATE];
const CORRELATION = "corr-staff-task-2337";

let world: Awaited<ReturnType<typeof fx.buildBase>>;
let person: Caller;
let confined: Caller;
let users = 0;
let leads = 0;
let savedEnabled: string | undefined;

const due = (days = 1) => new Date(Date.now() + days * DAY).toISOString();
const newPerson = (
  tenantWideKeys: readonly string[] = ALL,
  officeId?: string
): Promise<Caller> => {
  // The throwaway people log in from one address (the limit is CI's own).
  resetRateLimitForTests();

  return world.mk(`staff-${(users += 1)}`, {
    tenantWideKeys,
    ...(officeId ? { assignments: [{ officeId }] } : {})
  });
};

const newLead = async (pipelineId = world.pipe.wide): Promise<string> =>
  (await fx.lead(world.owner.token, pipelineId, `Lead ${(leads += 1)}`, null))
    .id;

const createTask = (
  token: string,
  leadId: string,
  body: unknown = { title: TITLE, dueAt: due() },
  idempotencyKey?: string | null
) =>
  call(createTaskRoute, {
    method: "POST",
    path: `${FU}/leads/${leadId}/tasks`,
    params: { leadId },
    body,
    token,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey })
  });

const taskCount = async (leadId?: string) =>
  (
    (await admin()`
      SELECT count(*)::int AS n FROM awcms_crm_follow_up_tasks
      WHERE (${leadId ?? null}::uuid IS NULL OR lead_id = ${leadId ?? null}::uuid)
    `) as { n: number }[]
  )[0]!.n;

/** A live lead of ANOTHER tenant, written past the guards. */
async function foreignLead(): Promise<string> {
  const tenant = crypto.randomUUID();

  await admin()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenant}, ${`other-${tenant.slice(0, 8)}`}, 'Other')
  `;

  return withTenantOrThrow(admin(), tenant, async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
      VALUES (${tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
              'new', 'new')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

const tenantSwitch = (enabled: boolean) => admin()`
  INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
  VALUES (${world.tenantId}, ${enabled})
  ON CONFLICT (tenant_id) DO UPDATE SET enabled = ${enabled}
`;

const suite = integrationEnabled ? describe : describe.skip;

suite("POST /crm-follow-up/leads/{leadId}/tasks (#2337)", () => {
  beforeAll(async () => {
    savedEnabled = process.env.CRM_FOLLOW_UP_ENABLED;
    process.env.CRM_FOLLOW_UP_ENABLED = "true";
    useCrmEnv();

    if (!(await ensureHandlerDatabaseReady())) {
      throw new Error("the handler database is not migrated");
    }

    await resetHandlerDatabase();
    world = await fx.buildBase("staff-task");
    await tenantSwitch(true);
    person = await newPerson();
    confined = await newPerson(ALL, world.office.a);
  });

  afterAll(async () => {
    restoreCrmEnv();
    if (savedEnabled === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
    else process.env.CRM_FOLLOW_UP_ENABLED = savedEnabled;
    await teardownHandlerDatabase();
  });

  beforeEach(() => {
    resetRateLimitForTests();
  });

  test("creates a task for the caller; the answer names no title, the task does", async () => {
    const lead = await newLead();
    const dueAt = due();
    const res = await createTask(person.token, lead, { title: TITLE, dueAt });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({
      id: expect.any(String),
      leadId: lead,
      source: "staff",
      dueAt,
      assigneeTenantUserId: person.tenantUserId,
      version: 1
    });

    const id = res.body.data.id as string;
    const detail = await call(getTaskRoute, {
      path: `${FU}/tasks/${id}`,
      params: { id },
      token: person.token
    });

    expect(detail.status).toBe(200);
    expect(detail.body.data.task ?? detail.body.data).toMatchObject({
      id,
      source: "staff",
      title: TITLE,
      titleErasedAt: null,
      createdBy: person.tenantUserId,
      ruleId: null,
      ruleRevisionId: null,
      triggerKind: null,
      escalateAt: null,
      assigneeMode: "fixed_user"
    });

    const listed = await call(listTasksRoute, {
      path: `${FU}/tasks`,
      query: `leadId=${lead}`,
      token: person.token
    });

    expect(listed.body.data.items).toMatchObject([
      { id, source: "staff", title: TITLE }
    ]);

    const audits = (await admin()`
      SELECT severity, resource_id::text AS resource_id, attributes
      FROM awcms_audit_events
      WHERE action = 'crm_follow_up.task.create' AND resource_id = ${id}
    `) as { severity: string; attributes: unknown }[];

    expect(audits).toHaveLength(1);

    const done = await call(completeRoute, {
      method: "POST",
      path: `${FU}/tasks/${id}/complete`,
      params: { id },
      body: { expectedVersion: 1, outcome: "reached" },
      token: person.token
    });

    expect(done.status).toBe(200);
    expect(JSON.stringify(done.body)).not.toContain("Marigold");
    expect(await persistedText()).not.toContain("Marigold");
  });

  test("the same key gives the same task; the same key with another title is a conflict", async () => {
    const lead = await newLead();
    const key = `staff-replay-${crypto.randomUUID()}`;
    const body = { title: TITLE, dueAt: due() };
    const first = await createTask(person.token, lead, body, key);
    const second = await createTask(person.token, lead, body, key);
    const other = await createTask(
      person.token,
      lead,
      { ...body, title: "Phone Petunia" },
      key
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data).toEqual(first.body.data);
    expect(other.status).toBe(409);
    expect(await taskCount(lead)).toBe(1);

    const notices = (await admin()`
      SELECT kind FROM awcms_crm_follow_up_notifications
      WHERE task_id = ${first.body.data.id}
    `) as { kind: string }[];

    expect(notices).toEqual([{ kind: "due" }]);

    const stored = await persistedText();

    expect(stored).not.toContain("Marigold");
    expect(stored).not.toContain("Petunia");
  });

  describe("who may", () => {
    test("each key alone is not enough, and holding everything else is refused too", async () => {
      const lead = await newLead();
      const others = await newPerson([
        READ,
        UPDATE,
        "crm_follow_up.rules.read",
        "crm_follow_up.rules.configure",
        "crm_follow_up.stop_signals.create"
      ]);
      const res = await createTask(others.token, lead);

      expect(res.status).toBe(403);
      expect(res.body.error!.code).toBe("ACCESS_DENIED");
      expect((await createTask("not-a-session", lead)).status).toBe(401);
      expect(await taskCount(lead)).toBe(0);
    });

    test("a machine credential is refused by the guard", async () => {
      const lead = await newLead();
      const issued = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        (tx) =>
          issueMachineCredential(
            tx,
            world.tenantId,
            world.owner.tenantUserId,
            {
              name: "staff task machine",
              tenantUserId: person.tenantUserId,
              allowedPermissionKeys: [CREATE],
              allowedWriteActions: ["create"],
              allowedIpCidrs: ["127.0.0.1/32"],
              expiresAt: new Date(Date.now() + DAY)
            },
            new Date()
          )
      );

      if (issued.outcome !== "issued") throw new Error(issued.outcome);

      const res = await createTask(issued.token, lead);

      expect(res.status).toBe(403);
      expect(res.body.error!.code).toBe("ACCESS_DENIED");
      expect(await taskCount(lead)).toBe(0);
    });

    test("a switched-off tenant and a switched-off deployment say so", async () => {
      const lead = await newLead();

      await tenantSwitch(false);

      try {
        const off = await createTask(person.token, lead);

        expect(off.status).toBe(409);
        expect(off.body.error!.code).toBe("CRM_FOLLOW_UP_TENANT_DISABLED");
      } finally {
        await tenantSwitch(true);
      }

      process.env.CRM_FOLLOW_UP_ENABLED = "false";

      try {
        const off = await createTask(person.token, lead);

        expect(off.status).toBe(503);
        expect(off.body.error!.code).toBe("CRM_FOLLOW_UP_DISABLED");
      } finally {
        process.env.CRM_FOLLOW_UP_ENABLED = "true";
      }

      expect(await taskCount(lead)).toBe(0);
    });
  });

  describe("the body", () => {
    test("every bad field is a 400 that names the field and repeats no value", async () => {
      const lead = await newLead();
      const good = { title: TITLE, dueAt: due() };
      const bad: [string, unknown, string][] = [
        ["no title", { dueAt: due() }, "title"],
        ["a blank title", { ...good, title: "   " }, "title"],
        [
          "a long title",
          { ...good, title: `Marigold${"x".repeat(120)}` },
          "title"
        ],
        ["a title that is not text", { ...good, title: 7 }, "title"],
        ["no due time", { title: TITLE }, "dueAt"],
        [
          "a due time without an offset",
          { ...good, dueAt: due().replace("Z", "") },
          "dueAt"
        ],
        [
          "a day that does not exist",
          { ...good, dueAt: "2027-02-30T09:00:00Z" },
          "dueAt"
        ],
        [
          "a past due time",
          { ...good, dueAt: new Date(Date.now() - 1000).toISOString() },
          "dueAt"
        ],
        [
          "a due time too far ahead",
          { ...good, dueAt: due(MAX_STAFF_TASK_DAYS_AHEAD + 1) },
          "dueAt"
        ],
        [
          "an assignee that is no id",
          { ...good, assigneeTenantUserId: "marigold" },
          "assigneeTenantUserId"
        ],
        ["an unknown field", { ...good, note: "Marigold" }, "note"],
        ["a source", { ...good, source: "rule" }, "source"],
        ["no object", [good], "body"]
      ];

      for (const [what, body, field] of bad) {
        const res = await createTask(person.token, lead, body);

        expect(res.status, what).toBe(400);
        expect(res.body.error!.code, what).toBe("VALIDATION_ERROR");
        expect(
          (res.body.error!.details as { field: string }[]).map(
            (entry) => entry.field
          ),
          what
        ).toContain(field);
        expect(JSON.stringify(res.body), what).not.toMatch(/marigold/i);
      }

      // What the form reads to say where the character is.
      const hidden = await createTask(person.token, lead, {
        ...good,
        title: `Marigold${String.fromCodePoint(0x200b)}`
      });

      expect(hidden.status).toBe(400);
      expect(hidden.body.error!.details).toEqual([
        {
          field: "title",
          message: "title has a control or invisible character.",
          code: "INVISIBLE_CHARACTER",
          position: 8
        }
      ]);

      expect((await createTask(person.token, "nope")).status).toBe(400);
      expect(
        (await createTask(person.token, lead, good, null)).body.error!.code
      ).toBe("IDEMPOTENCY_REQUIRED");
      expect(await taskCount(lead)).toBe(0);
    });

    test("the last allowed day is accepted, and spaces around the title are not kept", async () => {
      const lead = await newLead();
      const res = await createTask(person.token, lead, {
        title: "  Phone back  ",
        dueAt: new Date(
          Date.now() + MAX_STAFF_TASK_DAYS_AHEAD * DAY - 60_000
        ).toISOString()
      });

      expect(res.status).toBe(201);

      const rows = (await admin()`
        SELECT title FROM awcms_crm_follow_up_tasks WHERE id = ${res.body.data.id}
      `) as { title: string }[];

      expect(rows[0]!.title).toBe("Phone back");
    });
  });

  describe("the lead", () => {
    test("unknown, deleted, of another tenant, and out of scope: one answer, nothing written", async () => {
      const mine = await newLead(world.pipe.a);
      const other = await newLead(world.pipe.b);
      const wide = await newLead(world.pipe.wide);
      const deleted = await newLead(world.pipe.wide);

      await withTenantOrThrow(
        admin(),
        world.tenantId,
        (tx) =>
          tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${deleted}`
      );

      const foreign = await foreignLead();
      const before = await taskCount();
      const answers = [
        shape(await createTask(person.token, crypto.randomUUID())),
        shape(await createTask(person.token, foreign)),
        shape(await createTask(person.token, deleted)),
        shape(await createTask(confined.token, crypto.randomUUID())),
        shape(await createTask(confined.token, other)),
        shape(await createTask(confined.token, wide))
      ];

      expect(answers[0]!.status).toBe(404);

      for (const answer of answers) expect(answer).toEqual(answers[0]!);

      expect(await taskCount()).toBe(before);
      expect((await createTask(confined.token, mine)).status).toBe(201);
    });

    test("a stopped lead is refused with a reason a program can read, and a replay asks again", async () => {
      const lead = await newLead();
      const stop = (kind: string) =>
        call(stopRoute, {
          method: "POST",
          path: `${FU}/leads/${lead}/stop-signals`,
          params: { leadId: lead },
          body: { kind },
          token: world.owner.token
        });

      expect((await stop("reply_received")).status).toBe(201);
      expect((await createTask(person.token, lead)).status).toBe(201);
      expect((await stop("manual")).status).toBe(201);

      const res = await createTask(person.token, lead);

      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: "CRM_FOLLOW_UP_LEAD_STOPPED",
        details: { reason: "stopped" }
      });
      expect(JSON.stringify(res.body)).not.toContain("Marigold");
    });

    test("the limit per lead has its own answer", async () => {
      const lead = await newLead();

      await admin()`
        INSERT INTO awcms_crm_follow_up_tasks
          (tenant_id, lead_id, source, title, assignee_mode,
           assignee_tenant_user_id, created_by, due_at)
        SELECT ${world.tenantId}, ${lead}, 'staff', 'Call', 'fixed_user',
               ${person.tenantUserId}, ${person.tenantUserId},
               now() + interval '1 day'
        FROM generate_series(1, ${MAX_LIVE_STAFF_TASKS_PER_LEAD}::int)
      `;

      const res = await createTask(person.token, lead);

      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: "STAFF_TASK_LIMIT_REACHED",
        details: { limit: MAX_LIVE_STAFF_TASKS_PER_LEAD }
      });
    });
  });

  describe("the assignee can open and close the task", () => {
    test("somebody who cannot is one 422, whatever the cause", async () => {
      const lead = await newLead(world.pipe.a);
      const inactive = await newPerson([READ, UPDATE]);

      await admin()`
        UPDATE awcms_tenant_users SET status = 'inactive'
        WHERE id = ${inactive.tenantUserId}
      `;

      const cases: Record<string, string> = {
        unknown: crypto.randomUUID(),
        inactive: inactive.tenantUserId,
        "without tasks.update": (await newPerson([READ])).tenantUserId,
        "without tasks.read": (await newPerson([UPDATE])).tenantUserId,
        "confined to another office": (
          await newPerson([READ, UPDATE], world.office.b)
        ).tenantUserId
      };
      const answers: unknown[] = [];

      for (const [what, assigneeTenantUserId] of Object.entries(cases)) {
        const res = await createTask(person.token, lead, {
          title: TITLE,
          dueAt: due(),
          assigneeTenantUserId
        });

        expect(res.status, what).toBe(422);
        expect(res.body.error!.code, what).toBe("USER_NOT_FOUND");
        expect(JSON.stringify(res.body), what).not.toContain("Marigold");
        answers.push(shape(res));
      }

      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(await taskCount(lead)).toBe(0);
    });

    test("the caller is no exception: without tasks.read the task would be theirs and unreadable", async () => {
      const lead = await newLead();
      const blind = await newPerson([CREATE, UPDATE]);

      expect((await createTask(blind.token, lead)).status).toBe(422);
    });

    test("whoever is accepted is somebody the dispatcher will mail", async () => {
      const lead = await newLead(world.pipe.a);
      const colleagues = [
        await newPerson([READ, UPDATE]),
        await newPerson([READ, UPDATE], world.office.a)
      ];

      for (const colleague of [...colleagues, person, confined]) {
        const res = await createTask(person.token, lead, {
          title: TITLE,
          dueAt: due(),
          assigneeTenantUserId: colleague.tenantUserId
        });

        expect(res.status).toBe(201);

        const rows = (await admin()`
          SELECT pipeline_id FROM awcms_crm_follow_up_tasks
          WHERE id = ${res.body.data.id}
        `) as { pipeline_id: string }[];

        expect(rows[0]!.pipeline_id).toBe(world.pipe.a);
        expect(
          await withTenantOrThrow(
            getHandlerDatabaseClient(),
            world.tenantId,
            (tx) =>
              recipientCoverage(
                tx,
                world.tenantId,
                rows[0]!.pipeline_id,
                colleague.tenantUserId,
                new Date()
              )
          )
        ).toBe("covered");
      }
    });
  });

  test("the correlation id of a request reaches the audit row", async () => {
    const lead = await newLead();
    const res = await createTask(person.token, lead);
    const rows = (await getHandlerAdminSql()`
      SELECT attributes, correlation_id::text AS correlation
      FROM awcms_audit_events
      WHERE action = 'crm_follow_up.task.create'
        AND resource_id = ${res.body.data.id}
    `) as {
      attributes: Record<string, unknown> | string;
      correlation: string;
    }[];
    const attributes =
      typeof rows[0]!.attributes === "string"
        ? JSON.parse(rows[0]!.attributes)
        : rows[0]!.attributes;

    expect(rows[0]!.correlation).toBe(CORRELATION);
    expect(attributes).toEqual({
      leadId: lead,
      assigneeTenantUserId: person.tenantUserId
    });
  });
});

/**
 * The outbox read surface refuses a business-scope-CONFINED caller, through the
 * REAL route handlers against a real PostgreSQL (Issue #1820 L6, ADR-0183
 * section 5, Owner decision 4).
 *
 * `GET /api/v1/domain-events/events`, `.../events/{id}`, the deliveries listing
 * and `.../deliveries/{id}` (and the replay, which answers with a delivery) show
 * every module's events with their aggregate ids across brands. This file
 * proves:
 *
 *   * a confined caller (an active office assignment, one that has not started
 *     yet, or a key held only through a scoped grant) gets `403 SCOPE_CONFINED`
 *     on every route, and never an event, a delivery, a count or an id;
 *   * the refusal is the same whatever the caller named: a missing id, an
 *     existing id, a filter naming another brand's lead, a malformed cursor and
 *     an out-of-range limit all answer the identical status, body and headers
 *     (no 404-vs-403 and no 400-vs-403 difference to read);
 *   * a caller without the key still hears the ordinary `ACCESS_DENIED`, so the
 *     confinement itself is not disclosed to someone who may not read events;
 *   * a tenant-wide holder is unchanged;
 *   * a replay of an `Idempotency-Key` is refused before the idempotent runner;
 *   * the refusal writes a deny row to the decision log;
 *   * `CRM_LEADS_SCOPE_ENFORCED=false` is the one fail-open rollback switch;
 *   * the admin screen asks the same question (`isConfinedOutboxReader`).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { isConfinedOutboxReader } from "../../src/modules/domain-event-runtime/application/confined-caller-guard";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { GET as listEvents } from "../../src/pages/api/v1/domain-events/events/index";
import { GET as getEvent } from "../../src/pages/api/v1/domain-events/events/[id]";
import { GET as listDeliveries } from "../../src/pages/api/v1/domain-events/deliveries/index";
import { GET as getDelivery } from "../../src/pages/api/v1/domain-events/deliveries/[id]";
import { POST as replayDelivery } from "../../src/pages/api/v1/domain-events/deliveries/[id]/replay";
import { POST as pauseConsumer } from "../../src/pages/api/v1/domain-events/consumers/[name]/pause";
import { POST as resumeConsumer } from "../../src/pages/api/v1/domain-events/consumers/[name]/resume";
import { GET as listConsumers } from "../../src/pages/api/v1/domain-events/consumers/index";

setDefaultTimeout(120_000);

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/domain-events";
const KEYS = [
  "domain_event_runtime.events.read",
  "domain_event_runtime.deliveries.read",
  "domain_event_runtime.deliveries.replay"
];
const MANAGE_KEY = "domain_event_runtime.consumers.manage";
const CONSUMER = "crm_follow_up.lead_signals";

type Envelope = {
  success: boolean;
  data?: any;
  error?: { code: string; message: string };
};
type Caller = { token: string; tenantUserId: string };
type World = {
  tenantId: string;
  officeA: string;
  /** An event about a lead of ANOTHER brand than the confined callers', with its delivery. */
  eventB: { id: string; aggregateId: string; deliveryId: string };
  eventA: { id: string; aggregateId: string; deliveryId: string };
  wide: Caller;
  confA: Caller;
  confFuture: Caller;
  grantOnlyA: Caller;
  keyless: Caller;
  /** Holds only `consumers.manage`: tenant-wide, and confined by an office assignment. */
  wideManage: Caller;
  confManage: Caller;
  /** Confined, holds ONLY the replay permission (not the read keys). */
  confReplayOnly: Caller;
};

let world: World;
let activeTenant = "";
let counter = 0;
let keyCounter = 0;
let savedEnv: string | undefined;
const admin = () => getHandlerAdminSql();

function call(
  handler: Parameters<typeof invoke>[0],
  options: {
    method?: string;
    path: string;
    params?: Record<string, string>;
    token: string;
    query?: string;
    body?: unknown;
    idempotencyKey?: string;
  }
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": activeTenant,
    authorization: `Bearer ${options.token}`
  };

  if (options.idempotencyKey) {
    headers["idempotency-key"] = options.idempotencyKey;
  }

  return invoke<Envelope>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-de-scope-1820" }
  });
}

/** Status, body and every non-volatile header: what a caller can compare across refusals. */
function shape(res: { status: number; body: unknown; response: Response }) {
  const headers: [string, string][] = [];

  res.response.headers.forEach((value, name) => {
    if (
      !/date|request-id|correlation|server-timing|etag|set-cookie/i.test(name)
    ) {
      headers.push([name, value]);
    }
  });
  headers.sort(([a], [b]) => a.localeCompare(b));

  return { status: res.status, body: res.body, headers };
}

async function seedCaller(
  tenantId: string,
  ownerTenantUserId: string,
  label: string,
  spec: {
    keys?: readonly string[];
    scopedGrant?: { officeId: string };
    assignments?: { officeId: string; startsInFuture?: boolean }[];
  }
): Promise<Caller> {
  counter += 1;
  const sql = admin();
  const tag = `${label}-${counter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const tenantUserId = tenantUser[0]!.id;
  const token = `de-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  async function roleWith(keys: readonly string[], suffix: string) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}-${suffix}`}, ${`Role ${tag} ${suffix}`}) RETURNING id
    `) as { id: string }[];

    for (const key of keys) {
      const [moduleKey, activityCode, action] = key.split(".");
      const permission = (await sql`
        SELECT id FROM awcms_permissions
        WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
          AND action = ${action!}
      `) as { id: string }[];

      await sql`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${tenantId}, ${role[0]!.id}, ${permission[0]!.id})
      `;
    }

    return role[0]!.id;
  }

  if (spec.keys && spec.keys.length > 0) {
    const roleId = await roleWith(spec.keys, "wide");

    await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
      grantRolePolicy(tx, tenantId, {
        tenantUserId,
        roleId,
        grantedByTenantUserId: null,
        reason: "domain events scope fixture"
      })
    );
  }

  if (spec.scopedGrant) {
    const roleId = await roleWith(KEYS, "scoped");

    await sql`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${tenantId}, 'tenant_user', ${tenantUserId}, ${roleId},
              'office', ${spec.scopedGrant.officeId})
    `;
  }

  for (const assignment of spec.assignments ?? []) {
    await sql`
      INSERT INTO awcms_business_scope_assignments
        (tenant_id, tenant_user_id, scope_type, scope_id,
         granted_by_tenant_user_id, effective_from)
      VALUES (${tenantId}, ${tenantUserId}, 'office', ${assignment.officeId},
              ${ownerTenantUserId},
              ${
                assignment.startsInFuture
                  ? sql`now() + interval '2 days'`
                  : sql`now() - interval '1 minute'`
              })
    `;
  }

  return { token, tenantUserId };
}

async function seedEventWithDelivery(
  tenantId: string,
  aggregateId: string,
  pipelineId: string
): Promise<{ id: string; aggregateId: string; deliveryId: string }> {
  const sql = admin();
  const event = (await sql`
    INSERT INTO awcms_domain_events
      (tenant_id, event_type, event_version, aggregate_type, aggregate_id,
       order_key, producer_module, payload)
    VALUES (${tenantId}, 'awcms.crm-leads.lead.created', '1.0', 'crm_lead',
            ${aggregateId}, ${aggregateId}, 'crm_leads',
            ${JSON.stringify({ leadId: aggregateId, pipelineId })}::jsonb)
    RETURNING id
  `) as { id: string }[];
  const delivery = (await sql`
    INSERT INTO awcms_domain_event_deliveries
      (tenant_id, event_id, event_sequence, event_type, event_version, order_key,
       consumer_name, status)
    SELECT tenant_id, id, event_sequence, event_type, event_version, order_key,
           'crm_follow_up.lead_signals', 'dead_letter'
    FROM awcms_domain_events WHERE id = ${event[0]!.id}
    RETURNING id
  `) as { id: string }[];

  return {
    id: event[0]!.id,
    aggregateId,
    deliveryId: delivery[0]!.id
  };
}

async function buildWorld(): Promise<World> {
  const identifier = "de-scope-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Event Scope Co",
      tenantCode: "de-scope",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: identifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;

  activeTenant = tenantId;

  const login = await invoke<{ data: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier: identifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(login.status).toBe(200);

  const sql = admin();
  const ownerRow = (await sql`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];
  const owner = ownerRow[0]!.id;
  const office = (await sql`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${tenantId}, 'branch-a', 'Branch A') RETURNING id
  `) as { id: string }[];
  const officeA = office[0]!.id;

  return {
    tenantId,
    officeA,
    eventA: await seedEventWithDelivery(
      tenantId,
      crypto.randomUUID(),
      crypto.randomUUID()
    ),
    eventB: await seedEventWithDelivery(
      tenantId,
      crypto.randomUUID(),
      crypto.randomUUID()
    ),
    wide: await seedCaller(tenantId, owner, "wide", { keys: KEYS }),
    confA: await seedCaller(tenantId, owner, "conf-a", {
      keys: KEYS,
      assignments: [{ officeId: officeA }]
    }),
    confFuture: await seedCaller(tenantId, owner, "conf-future", {
      keys: KEYS,
      assignments: [{ officeId: officeA, startsInFuture: true }]
    }),
    grantOnlyA: await seedCaller(tenantId, owner, "grant-a", {
      scopedGrant: { officeId: officeA }
    }),
    keyless: await seedCaller(tenantId, owner, "keyless", {}),
    wideManage: await seedCaller(tenantId, owner, "wide-manage", {
      keys: [MANAGE_KEY]
    }),
    confManage: await seedCaller(tenantId, owner, "conf-manage", {
      keys: [MANAGE_KEY, "domain_event_runtime.consumers.read"],
      assignments: [{ officeId: officeA }]
    }),
    confReplayOnly: await seedCaller(tenantId, owner, "conf-replay", {
      keys: ["domain_event_runtime.deliveries.replay"],
      assignments: [{ officeId: officeA }]
    })
  };
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "domain events: confined callers are refused (#1820 L6, ADR-0183)",
  () => {
    beforeAll(async () => {
      savedEnv = process.env.CRM_LEADS_SCOPE_ENFORCED;
      delete process.env.CRM_LEADS_SCOPE_ENFORCED;
      expect(
        await ensureHandlerDatabaseReady(),
        "the handler database must be available"
      ).toBe(true);
      await resetHandlerDatabase();
      world = await buildWorld();
    });

    afterAll(async () => {
      if (savedEnv === undefined) delete process.env.CRM_LEADS_SCOPE_ENFORCED;
      else process.env.CRM_LEADS_SCOPE_ENFORCED = savedEnv;

      await teardownHandlerDatabase();
    });

    /** Every read route, with a way to name the other brand's event on it. */
    const reads = () => [
      {
        name: "events list",
        run: (token: string, query?: string) =>
          call(listEvents, { path: `${BASE}/events`, token, query })
      },
      {
        name: "event by id",
        run: (token: string, _query?: string, id = world.eventB.id) =>
          call(getEvent, {
            path: `${BASE}/events/${id}`,
            params: { id },
            token
          })
      },
      {
        name: "deliveries list",
        run: (token: string, query?: string) =>
          call(listDeliveries, { path: `${BASE}/deliveries`, token, query })
      },
      {
        name: "delivery by id",
        run: (token: string, _query?: string, id = world.eventB.deliveryId) =>
          call(getDelivery, {
            path: `${BASE}/deliveries/${id}`,
            params: { id },
            token
          })
      }
    ];

    describe("a tenant-wide holder is unchanged", () => {
      test("every read route answers 200 and shows the other brand's event", async () => {
        for (const route of reads()) {
          const res = await route.run(world.wide.token);

          expect(res.status, route.name).toBe(200);
        }

        const list = await call(listEvents, {
          path: `${BASE}/events`,
          token: world.wide.token
        });
        const ids = (list.body.data.events as { id: string }[]).map(
          (e) => e.id
        );

        expect(ids).toContain(world.eventB.id);
      });
    });

    describe("a confined caller gets 403 SCOPE_CONFINED and nothing else", () => {
      for (const who of ["confA", "confFuture", "grantOnlyA"] as const) {
        test(`${who}: every route refuses with the closed code, no event, no id`, async () => {
          for (const route of reads()) {
            const res = await route.run(world[who].token);

            expect(res.status, `${who} ${route.name}`).toBe(403);
            expect(res.body.error?.code).toBe("SCOPE_CONFINED");
            expect(res.body.data).toBeUndefined();

            const text = JSON.stringify(res.body);

            expect(text).not.toContain(world.eventB.id);
            expect(text).not.toContain(world.eventB.aggregateId);
            expect(text).not.toContain(world.eventB.deliveryId);
          }
        });
      }

      test("the replay is refused too, before the idempotent runner and before the delivery is looked at", async () => {
        const replay = (token: string, id: string, key: string) =>
          call(replayDelivery, {
            method: "POST",
            path: `${BASE}/deliveries/${id}/replay`,
            params: { id },
            token,
            idempotencyKey: key,
            body: { reason: "operator replay of a dead letter" }
          });
        const key = `de-replay-${(keyCounter += 1)}-${crypto.randomUUID()}`;
        const existing = await replay(
          world.confA.token,
          world.eventB.deliveryId,
          key
        );
        const missing = await replay(
          world.confA.token,
          crypto.randomUUID(),
          key
        );

        expect(existing.status).toBe(403);
        expect(existing.body.error?.code).toBe("SCOPE_CONFINED");
        expect(shape(existing)).toEqual(shape(missing));
      });
    });

    describe("the refusal does not depend on anything the caller named", () => {
      test("a missing id, an existing id, a filter naming the other brand's lead, a malformed cursor and a bad limit answer ONE shape", async () => {
        const token = world.confA.token;
        const shapes = [
          // events by id: existing, then missing
          await call(getEvent, {
            path: `${BASE}/events/${world.eventB.id}`,
            params: { id: world.eventB.id },
            token
          }),
          await call(getEvent, {
            path: `${BASE}/events/${crypto.randomUUID()}`,
            params: { id: crypto.randomUUID() },
            token
          }),
          await call(getEvent, {
            path: `${BASE}/events/not-a-uuid`,
            params: { id: "not-a-uuid" },
            token
          }),
          // events list: filter by the other brand's lead, a bad cursor, a bad limit, a search without a window
          await call(listEvents, {
            path: `${BASE}/events`,
            token,
            query: `aggregateId=${world.eventB.aggregateId}`
          }),
          await call(listEvents, {
            path: `${BASE}/events`,
            token,
            query: "cursor=%%%"
          }),
          await call(listEvents, {
            path: `${BASE}/events`,
            token,
            query: "limit=99999"
          }),
          await call(listEvents, {
            path: `${BASE}/events`,
            token,
            query: `q=${world.eventB.aggregateId.slice(0, 8)}`
          }),
          // deliveries: by id (existing, missing), filters, cursor
          await call(getDelivery, {
            path: `${BASE}/deliveries/${world.eventB.deliveryId}`,
            params: { id: world.eventB.deliveryId },
            token
          }),
          await call(getDelivery, {
            path: `${BASE}/deliveries/${crypto.randomUUID()}`,
            params: { id: crypto.randomUUID() },
            token
          }),
          await call(listDeliveries, {
            path: `${BASE}/deliveries`,
            token,
            query: "eventType=awcms.crm-leads.lead.created&status=dead_letter"
          }),
          await call(listDeliveries, {
            path: `${BASE}/deliveries`,
            token,
            query: "cursor=%%%"
          }),
          // a status the route would reject as a 400 for a reader, a limit and a
          // search the route would reject, and an id that is not a uuid
          await call(listDeliveries, {
            path: `${BASE}/deliveries`,
            token,
            query: "status=bogus"
          }),
          await call(listDeliveries, {
            path: `${BASE}/deliveries`,
            token,
            query: "status=bogus&limit=0&q=%00"
          }),
          await call(getDelivery, {
            path: `${BASE}/deliveries/not-a-uuid`,
            params: { id: "not-a-uuid" },
            token
          })
        ].map(shape);

        for (const each of shapes.slice(0, 7)) {
          expect(each.status).toBe(403);
          expect(each.body).toEqual(shapes[0]!.body);
          expect(each.headers).toEqual(shapes[0]!.headers);
        }

        // The deliveries side answers the same code and the same body.
        for (const each of shapes.slice(7)) {
          expect(each.status).toBe(403);
          expect(each.body).toEqual(shapes[0]!.body);
          expect(each.headers).toEqual(shapes[0]!.headers);
        }
      });

      test("an invalid input answers the same as a valid one for a caller who may not read, and for no caller at all", async () => {
        const run = (token: string, query: string) =>
          call(listDeliveries, { path: `${BASE}/deliveries`, token, query });

        // Keyless: ACCESS_DENIED whatever the status says (no 400 oracle).
        const good = shape(await run(world.keyless.token, "status=pending"));
        const bad = shape(await run(world.keyless.token, "status=bogus"));

        expect(good.status).toBe(403);
        expect(bad).toEqual(good);

        // Not authenticated at all: the same 401 for a valid and an invalid status.
        const noneGood = shape(await run("not-a-session", "status=pending"));
        const noneBad = shape(await run("not-a-session", "status=bogus"));

        expect(noneGood.status).toBe(401);
        expect(noneBad).toEqual(noneGood);

        // A tenant-wide reader still hears the 400 (unchanged).
        const wide = await run(world.wide.token, "status=bogus");

        expect(wide.status).toBe(400);
        expect(wide.body.error?.code).toBe("VALIDATION_ERROR");
      });

      test("no total, no count and no cursor leaks: the body carries nothing but the error envelope", async () => {
        const res = await call(listEvents, {
          path: `${BASE}/events`,
          token: world.confA.token,
          query: "limit=1"
        });

        expect(Object.keys(res.body).sort()).toEqual([
          "error",
          "meta",
          "success"
        ]);
        expect(JSON.stringify(res.body)).not.toMatch(
          /nextCursor|prevCursor|total|count|events/
        );
      });
    });

    describe("a caller without the key hears the ordinary refusal", () => {
      test("ACCESS_DENIED, not SCOPE_CONFINED: the confinement is not disclosed to someone who may not read events", async () => {
        for (const route of reads()) {
          const res = await route.run(world.keyless.token);

          expect(res.status, route.name).toBe(403);
          expect(res.body.error?.code).toBe("ACCESS_DENIED");
        }
      });
    });

    describe("the decision log keeps the true reason", () => {
      for (const who of ["confA", "confFuture", "grantOnlyA"] as const) {
        test(`${who}: the refusal appends ONE deny row naming the scope reason (resource type domain_event) after the key's own allow`, async () => {
          await admin()`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;

          const res = await call(listEvents, {
            path: `${BASE}/events`,
            token: world[who].token
          });

          expect(res.status).toBe(403);
          expect(res.body.error?.code).toBe("SCOPE_CONFINED");

          const rows = (await admin()`
            SELECT decision, matched_policy, resource_type
            FROM awcms_abac_decision_logs
            WHERE tenant_id = ${world.tenantId}
              AND tenant_user_id = ${world[who].tenantUserId}
            ORDER BY created_at, id
          `) as {
            decision: string;
            matched_policy: string | null;
            resource_type: string | null;
          }[];
          const denies = rows.filter((row) => row.decision === "deny");

          expect(denies).toHaveLength(1);
          expect(denies[0]!.resource_type).toBe("domain_event");
          expect(denies[0]!.matched_policy).toBe("business_scope_unresolved");
          // The only other row is the ordinary decision of the route's own key.
          expect(rows.filter((row) => row.decision === "allow")).toHaveLength(
            1
          );
          expect(JSON.stringify(res.body)).not.toMatch(
            /scope_unresolved|policy/i
          );
        });
      }

      test("a keyless caller writes the one ordinary deny, and no confinement row", async () => {
        await admin()`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;
        await call(listEvents, {
          path: `${BASE}/events`,
          token: world.keyless.token
        });

        const rows = (await admin()`
          SELECT decision, resource_type FROM awcms_abac_decision_logs
          WHERE tenant_id = ${world.tenantId}
            AND tenant_user_id = ${world.keyless.tenantUserId}
        `) as { decision: string; resource_type: string | null }[];

        expect(rows).toHaveLength(1);
        expect(rows[0]!.decision).toBe("deny");
        expect(rows[0]!.resource_type).not.toBe("domain_event");
      });
    });

    describe("pause and resume (the same tenant-wide effect as a replay)", () => {
      const act = (
        handler: typeof pauseConsumer,
        action: "pause" | "resume",
        token: string,
        name = CONSUMER
      ) =>
        call(handler, {
          method: "POST",
          path: `${BASE}/consumers/${name}/${action}`,
          params: { name },
          token,
          body: { reason: "operator maintenance window" }
        });

      test("a confined caller holding consumers.manage is refused before anything is read or written", async () => {
        for (const who of ["confManage"] as const) {
          const pause = await act(pauseConsumer, "pause", world[who].token);
          const resume = await act(resumeConsumer, "resume", world[who].token);
          const unknown = await act(
            pauseConsumer,
            "pause",
            world[who].token,
            "no_such_consumer"
          );
          const noReason = await call(pauseConsumer, {
            method: "POST",
            path: `${BASE}/consumers/${CONSUMER}/pause`,
            params: { name: CONSUMER },
            token: world[who].token,
            body: {}
          });

          for (const res of [pause, resume, unknown, noReason]) {
            expect(res.status).toBe(403);
            expect(res.body.error?.code).toBe("SCOPE_CONFINED");
            expect(res.body.data).toBeUndefined();
          }

          expect(shape(unknown)).toEqual(shape(pause));
          expect(shape(noReason)).toEqual(shape(pause));
        }

        // Nothing was written: no row says the consumer is paused.
        const paused = (await admin()`
          SELECT is_paused FROM awcms_domain_event_consumer_state
          WHERE tenant_id = ${world.tenantId} AND consumer_name = ${CONSUMER}
        `) as { is_paused: boolean }[];

        expect(paused.every((row) => row.is_paused === false)).toBe(true);
      });

      test("a tenant-wide holder is unchanged: pause, then resume, answer 200", async () => {
        const pause = await act(pauseConsumer, "pause", world.wideManage.token);

        expect(pause.status).toBe(200);

        const resume = await act(
          resumeConsumer,
          "resume",
          world.wideManage.token
        );

        expect(resume.status).toBe(200);
      });

      test("a caller without consumers.manage hears ACCESS_DENIED, and GET /consumers stays open to a confined reader (counts only, by design)", async () => {
        const denied = await act(pauseConsumer, "pause", world.keyless.token);

        expect(denied.status).toBe(403);
        expect(denied.body.error?.code).toBe("ACCESS_DENIED");

        const list = await call(listConsumers, {
          path: `${BASE}/consumers`,
          token: world.confManage.token
        });

        expect(list.status).toBe(200);
      });
    });

    describe("a confined caller holding only the replay permission", () => {
      test("is refused SCOPE_CONFINED on the replay, and ACCESS_DENIED on a read it does not hold", async () => {
        const replay = await call(replayDelivery, {
          method: "POST",
          path: `${BASE}/deliveries/${world.eventB.deliveryId}/replay`,
          params: { id: world.eventB.deliveryId },
          token: world.confReplayOnly.token,
          idempotencyKey: `de-replay-only-${crypto.randomUUID()}`,
          body: { reason: "operator replay of a dead letter" }
        });

        expect(replay.status).toBe(403);
        expect(replay.body.error?.code).toBe("SCOPE_CONFINED");

        const read = await call(listDeliveries, {
          path: `${BASE}/deliveries`,
          token: world.confReplayOnly.token
        });

        expect(read.status).toBe(403);
        expect(read.body.error?.code).toBe("ACCESS_DENIED");

        const state = (await admin()`
          SELECT status FROM awcms_domain_event_deliveries
          WHERE id = ${world.eventB.deliveryId}
        `) as { status: string }[];

        expect(state[0]!.status).toBe("dead_letter");
      });
    });

    describe("the screen asks the same question", () => {
      test("isConfinedOutboxReader: tenant-wide false; confined, not-yet-started and grant-only true", async () => {
        const ask = (caller: Caller, key: string) =>
          withTenantOrThrow(getHandlerDatabaseClient(), world.tenantId, (tx) =>
            isConfinedOutboxReader(
              tx,
              world.tenantId,
              caller.tenantUserId,
              new Date(),
              key
            )
          );

        expect(await ask(world.wide, KEYS[0]!)).toBe(false);
        expect(await ask(world.confA, KEYS[0]!)).toBe(true);
        expect(await ask(world.confFuture, KEYS[0]!)).toBe(true);
        expect(await ask(world.grantOnlyA, KEYS[0]!)).toBe(true);
      });
    });

    describe("the rollback switch", () => {
      test("CRM_LEADS_SCOPE_ENFORCED=false turns the refusal off, fail-open, and back on restores it", async () => {
        process.env.CRM_LEADS_SCOPE_ENFORCED = "false";

        try {
          const open = await call(listEvents, {
            path: `${BASE}/events`,
            token: world.confA.token
          });

          expect(open.status).toBe(200);
        } finally {
          delete process.env.CRM_LEADS_SCOPE_ENFORCED;
        }

        const closed = await call(listEvents, {
          path: `${BASE}/events`,
          token: world.confA.token
        });

        expect(closed.status).toBe(403);
      });
    });
  }
);

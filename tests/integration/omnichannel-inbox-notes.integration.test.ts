/**
 * Internal notes with a CLOSED code (Issue #1668, ADR-0160 K19.13) against a
 * real PostgreSQL: the routes through the real route factory with real
 * sessions, the screen loader through the real `loadAdminScreen` chokepoint.
 *
 * Covers: a code outside the platform list is refused by the API AND by the
 * database CHECK (list and shape), and the CHECK is pinned equal to
 * `NOTE_CODES`; no field can carry text; the runtime role cannot UPDATE or
 * DELETE a note; another tenant, a caller without the permission and a
 * scope-confined caller outside the scope all fail closed with the same
 * answers; the per-conversation bound holds under concurrency; a withdrawn
 * customer takes no note; a note appears in no domain event and the audit row
 * holds the note id only; the conversation's version is untouched; a note goes
 * with its conversation.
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
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { dispatchDomainEventsForTenant } from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import {
  loadInboxDetail,
  type InboxCan
} from "../../src/modules/omnichannel-inbox/application/screen-loaders";
import {
  MAX_NOTES_PER_CONVERSATION,
  NOTE_CODES
} from "../../src/modules/omnichannel-inbox/domain/inbox-constants";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { GET as detailRoute } from "../../src/pages/api/v1/omnichannel-inbox/conversations/[id]/index";
import {
  GET as listNotesRoute,
  POST as addNoteRoute
} from "../../src/pages/api/v1/omnichannel-inbox/conversations/[id]/notes";

setDefaultTimeout(60_000);

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const READ = "omnichannel_inbox.conversations.read";
const NOTES_READ = "omnichannel_inbox.notes.read";
const NOTES_CREATE = "omnichannel_inbox.notes.create";

type Envelope<T = unknown> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
};
type Note = {
  id: string;
  code: string;
  authorTenantUserId: string | null;
  createdAt: string;
};

let tenantId = "";
let ownerTenantUserId = "";
let counter = 0;
let updateId = 1000;
const savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<void> {
  const loginIdentifier = "inbox-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Inbox Co",
      tenantCode: "inbox-one",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;

  const login = await invoke(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(login.status).toBe(200);

  const owner = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];

  ownerTenantUserId = owner[0]!.id;
}

async function seedUser(
  tenant: string,
  label: string,
  permissionKeys: readonly string[]
): Promise<{ token: string; tenantUserId: string }> {
  counter += 1;
  const sql = admin();
  const tag = `${label}-${counter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const token = `ib-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at)
    VALUES (${tenant}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id
  `) as { id: string }[];

  for (const key of permissionKeys) {
    const [moduleKey, activityCode, action] = key.split(".");
    const permission = (await sql`
      SELECT id FROM awcms_permissions
      WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
        AND action = ${action!}
    `) as { id: string }[];

    if (!permission[0]) {
      throw new Error(`fixture: permission ${key} is not in the catalogue`);
    }

    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      VALUES (${tenant}, ${role[0]!.id}, ${permission[0].id})
    `;
  }

  await withTenantOrThrow(getHandlerDatabaseClient(), tenant, (tx) =>
    grantRolePolicy(tx, tenant, {
      tenantUserId: tenantUser[0]!.id,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "inbox fixture"
    })
  );

  return { token, tenantUserId: tenantUser[0]!.id };
}

async function seedOffice(code: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${tenantId}, ${code}, ${`Office ${code}`}) RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function holdScope(
  tenantUserId: string,
  officeId: string,
  startsIn = "-1 minute"
) {
  await admin()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id,
       granted_by_tenant_user_id, effective_from)
    VALUES (${tenantId}, ${tenantUserId}, 'office', ${officeId},
            ${ownerTenantUserId}, now() + ${startsIn}::interval)
  `;
}

let botSerial = 7_000_000;

async function seedBot(tenant: string, officeId: string | null) {
  botSerial += 1;
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, business_scope_type, business_scope_id, provider,
       account_kind, external_id, display_name, auth_mode, status)
    VALUES (${tenant}, ${officeId ? "office" : null}, ${officeId},
            'telegram', 'bot', ${String(botSerial)}, ${`bot-${botSerial}`},
            'bot_token', 'connected')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

function telegramMessage(
  accountId: string,
  contactId: string,
  receivedAt: Date
): Record<string, unknown> {
  updateId += 1;
  return {
    contractVersion: "1",
    provider: "telegram",
    channelAccountId: accountId,
    eventKind: "message",
    providerEventId: String(updateId),
    conversationRef: contactId,
    senderRef: contactId,
    contentKinds: ["text"],
    forwarded: false,
    provenance: "secret_header",
    occurredAt: receivedAt.toISOString(),
    receivedAt: receivedAt.toISOString(),
    correlationId: `corr-${updateId}`,
    privacyClass: "customer_content"
  };
}

async function publish(
  tenant: string,
  eventType: string,
  aggregateType: string,
  aggregateId: string,
  payload: Record<string, unknown>
): Promise<{ id: string; sequence: number }> {
  const result = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    tenant,
    (tx) =>
      appendDomainEvent(tx, tenant, {
        eventType,
        eventVersion: "1.0",
        aggregateType,
        aggregateId,
        producerModule: eventType.includes("telegram")
          ? "telegram_engagement"
          : "website_engagement",
        payload
      })
  );

  return { id: result.eventId, sequence: Number(result.eventSequence) };
}

async function telegramInbound(
  tenant: string,
  accountId: string,
  contactId: string,
  receivedAt = new Date()
) {
  return publish(
    tenant,
    "awcms.telegram_engagement.interaction.received",
    "telegram_engagement_contact",
    contactId,
    telegramMessage(accountId, contactId, receivedAt)
  );
}

async function dispatch(tenant: string): Promise<void> {
  for (let pass = 0; pass < 5; pass += 1) {
    const result = await dispatchDomainEventsForTenant(
      getHandlerDatabaseClient(),
      tenant,
      { limit: 100 }
    );

    if (result.claimed === 0) return;
  }
}

function headers(token: string, tenant = tenantId) {
  return {
    "content-type": "application/json",
    "x-awcms-tenant-id": tenant,
    authorization: `Bearer ${token}`
  };
}

async function addNote(
  token: string,
  id: string,
  body: unknown,
  tenant = tenantId
) {
  return invoke<Envelope<{ note: Note }>>(addNoteRoute, {
    method: "POST",
    path: `/api/v1/omnichannel-inbox/conversations/${id}/notes`,
    params: { id },
    headers: headers(token, tenant),
    body
  });
}

async function listNotes(token: string, id: string, tenant = tenantId) {
  return invoke<Envelope<{ items: Note[] }>>(listNotesRoute, {
    path: `/api/v1/omnichannel-inbox/conversations/${id}/notes`,
    params: { id },
    headers: headers(token, tenant)
  });
}

/** A projected conversation (through the real dispatcher) and its row id. */
async function conversation(officeId: string | null = null) {
  const bot = await seedBot(tenantId, officeId);
  const contact = crypto.randomUUID();

  await telegramInbound(tenantId, bot, contact);
  await dispatch(tenantId);

  const rows = (await admin()`
    SELECT id, version FROM awcms_inbox_conversations
    WHERE source_ref = ${contact}
  `) as { id: string; version: number }[];

  return { id: rows[0]!.id, version: rows[0]!.version };
}

async function noteCount(id: string): Promise<number> {
  const rows = (await admin()`
    SELECT count(*)::int AS n FROM awcms_inbox_notes WHERE conversation_id = ${id}
  `) as { n: number }[];

  return rows[0]!.n;
}

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("omnichannel inbox internal notes (#1668, ADR-0160 K19.13)", () => {
  beforeAll(async () => {
    for (const name of [
      "OMNICHANNEL_INBOX_ENABLED",
      "CHANNEL_ACCOUNTS_ENABLED"
    ]) {
      savedEnv[name] = process.env[name];
    }
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    expect(handlerReady, "the handler database must be available").toBe(true);
    process.env.OMNICHANNEL_INBOX_ENABLED = "true";
    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    await resetHandlerDatabase();
    await bootstrap();
  });

  test("every platform code is accepted and listed newest first; the conversation's version never moves", async () => {
    const staff = await seedUser(tenantId, "staff", [
      READ,
      NOTES_READ,
      NOTES_CREATE
    ]);
    const { id, version } = await conversation();

    for (const code of NOTE_CODES) {
      const added = await addNote(staff.token, id, { code });

      expect(added.status).toBe(201);
      expect(added.body.data!.note.code).toBe(code);
      expect(added.body.data!.note.authorTenantUserId).toBe(staff.tenantUserId);
    }

    const listed = await listNotes(staff.token, id);

    expect(listed.status).toBe(200);
    expect(listed.body.data!.items.map((note) => note.code)).toEqual(
      [...NOTE_CODES].reverse()
    );

    const rows = (await admin()`
      SELECT version FROM awcms_inbox_conversations WHERE id = ${id}
    `) as { version: number }[];

    expect(rows[0]!.version).toBe(version);
  });

  test("a code outside the list, or any extra field, is refused and nothing is stored", async () => {
    const staff = await seedUser(tenantId, "staff", [READ, NOTES_CREATE]);
    const { id } = await conversation();
    const bad: unknown[] = [
      { code: "made_up_code" },
      { code: "NEEDS_FOLLOW_UP" },
      { code: "needs follow up" },
      { code: "customer called, wants a refund" },
      { code: "" },
      { code: 42 },
      { code: null },
      {},
      { code: "needs_follow_up", text: "free text" },
      { code: "needs_follow_up", note: "free text" },
      { text: "free text" },
      [],
      "needs_follow_up"
    ];

    for (const body of bad) {
      const refused = await addNote(staff.token, id, body);

      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(JSON.stringify(refused.body)).not.toContain("free text");
    }

    expect(await noteCount(id)).toBe(0);
  });

  test("the database itself refuses a code outside the list and a code of the wrong shape", async () => {
    const { id } = await conversation();
    const tryInsert = async (code: string) => {
      try {
        await admin()`
          INSERT INTO awcms_inbox_notes (tenant_id, conversation_id, code)
          VALUES (${tenantId}, ${id}, ${code})
        `;
        return "inserted";
      } catch (error) {
        return String((error as { errno?: string }).errno ?? error);
      }
    };

    // Right shape, not on the list: the list CHECK.
    expect(await tryInsert("some_new_code")).toBe("23514");
    // Wrong shape: the shape CHECK (free text cannot be stored in the column).
    for (const code of [
      "has space",
      "Capital",
      "1starts_with_digit",
      "ab",
      "x".repeat(65),
      "line\nbreak",
      ""
    ]) {
      expect(await tryInsert(code), JSON.stringify(code)).toBe("23514");
    }

    expect(await tryInsert("needs_follow_up")).toBe("inserted");
  });

  test("the database CHECK holds exactly the platform list (the two cannot drift)", async () => {
    const rows = (await admin()`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname = 'awcms_inbox_notes_code_check'
        AND conrelid = 'awcms_inbox_notes'::regclass
    `) as { def: string }[];

    expect(rows).toHaveLength(1);

    const inDatabase = [...rows[0]!.def.matchAll(/'([a-z0-9_]+)'::text/g)]
      .map((match) => match[1]!)
      .sort();

    expect(inDatabase).toEqual([...NOTE_CODES].sort());
  });

  test("the runtime role can append but never UPDATE, DELETE or TRUNCATE a note, and the worker role can only count them", async () => {
    // Privileges are read from the catalogue (the handler connection may be a
    // superuser locally, where a statement would succeed whatever the grants).
    const rows = (await admin()`
      SELECT
        has_table_privilege('awcms_app', 'awcms_inbox_notes', 'SELECT') AS app_select,
        has_table_privilege('awcms_app', 'awcms_inbox_notes', 'INSERT') AS app_insert,
        has_table_privilege('awcms_app', 'awcms_inbox_notes', 'UPDATE') AS app_update,
        has_table_privilege('awcms_app', 'awcms_inbox_notes', 'DELETE') AS app_delete,
        has_table_privilege('awcms_app', 'awcms_inbox_notes', 'TRUNCATE') AS app_truncate,
        has_any_column_privilege('awcms_app', 'awcms_inbox_notes', 'UPDATE') AS app_update_column,
        has_table_privilege('awcms_worker', 'awcms_inbox_notes', 'INSERT') AS worker_insert,
        has_any_column_privilege('awcms_worker', 'awcms_inbox_notes', 'UPDATE') AS worker_update_column,
        has_table_privilege('awcms_worker', 'awcms_inbox_notes', 'DELETE') AS worker_delete,
        has_column_privilege('awcms_worker', 'awcms_inbox_notes', 'code', 'SELECT') AS worker_reads_code,
        has_column_privilege('awcms_worker', 'awcms_inbox_notes', 'created_at', 'SELECT') AS worker_reads_cursor
    `) as Record<string, boolean>[];

    expect(rows[0]).toEqual({
      app_select: true,
      app_insert: true,
      app_update: false,
      app_delete: false,
      app_truncate: false,
      app_update_column: false,
      worker_insert: false,
      worker_update_column: false,
      worker_delete: false,
      worker_reads_code: false,
      worker_reads_cursor: true
    });
  });

  test("without the permission the answer is 403, and holding the conversation permission alone is not enough", async () => {
    const reader = await seedUser(tenantId, "reader", [READ, NOTES_READ]);
    const writerOnly = await seedUser(tenantId, "writer", [READ, NOTES_CREATE]);
    const nothing = await seedUser(tenantId, "nothing", [READ]);
    const { id } = await conversation();

    expect(
      (await addNote(reader.token, id, { code: "needs_follow_up" })).status
    ).toBe(403);
    expect(
      (await addNote(nothing.token, id, { code: "needs_follow_up" })).status
    ).toBe(403);
    expect((await listNotes(writerOnly.token, id)).status).toBe(403);
    expect((await listNotes(nothing.token, id)).status).toBe(403);
    expect(
      (await addNote(writerOnly.token, id, { code: "needs_follow_up" })).status
    ).toBe(201);
    expect((await listNotes(reader.token, id)).body.data!.items).toHaveLength(
      1
    );
    expect(await noteCount(id)).toBe(1);
  });

  test("another tenant sees nothing and writes nothing: the same 404 as an unknown conversation", async () => {
    const tenant2 = crypto.randomUUID();

    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${tenant2}, 'inbox-two', 'Inbox Two')
    `;

    const staffA = await seedUser(tenantId, "a", [
      READ,
      NOTES_READ,
      NOTES_CREATE
    ]);
    const staffB = await seedUser(tenant2, "b", [
      READ,
      NOTES_READ,
      NOTES_CREATE
    ]);
    const { id } = await conversation();

    expect(
      (await addNote(staffA.token, id, { code: "needs_follow_up" })).status
    ).toBe(201);

    const foreignList = await listNotes(staffB.token, id, tenant2);
    const unknownList = await listNotes(
      staffB.token,
      crypto.randomUUID(),
      tenant2
    );

    expect(foreignList.status).toBe(404);
    expect(foreignList.status).toBe(unknownList.status);
    expect(foreignList.body.error!.code).toBe(unknownList.body.error!.code);
    expect(JSON.stringify(foreignList.body)).not.toContain("needs_follow_up");

    const foreignAdd = await addNote(
      staffB.token,
      id,
      { code: "suspected_spam" },
      tenant2
    );

    expect(foreignAdd.status).toBe(404);
    expect(await noteCount(id)).toBe(1);
  });

  test("a scope-confined caller reaches only the notes of their own brand; tenant-wide and other brands are the same 404", async () => {
    const brandA = await seedOffice("brand-a");
    const brandB = await seedOffice("brand-b");
    const mine = await conversation(brandA);
    const theirs = await conversation(brandB);
    const wide = await conversation(null);
    const confined = await seedUser(tenantId, "confined", [
      READ,
      NOTES_READ,
      NOTES_CREATE
    ]);
    const pending = await seedUser(tenantId, "pending", [
      READ,
      NOTES_READ,
      NOTES_CREATE
    ]);

    await holdScope(confined.tenantUserId, brandA);
    await holdScope(pending.tenantUserId, brandA, "1 hour");

    expect(
      (await addNote(confined.token, mine.id, { code: "callback_requested" }))
        .status
    ).toBe(201);
    expect((await listNotes(confined.token, mine.id)).status).toBe(200);

    for (const other of [theirs.id, wide.id, crypto.randomUUID()]) {
      expect(
        (await addNote(confined.token, other, { code: "callback_requested" }))
          .status
      ).toBe(404);
      expect((await listNotes(confined.token, other)).status).toBe(404);
    }

    // A confinement that has not started yet confines too (#1270).
    expect(
      (await addNote(pending.token, mine.id, { code: "callback_requested" }))
        .status
    ).toBe(404);
    expect((await listNotes(pending.token, mine.id)).status).toBe(404);
    expect(await noteCount(theirs.id)).toBe(0);
    expect(await noteCount(wide.id)).toBe(0);
  });

  test("a withdrawn customer takes no note", async () => {
    const staff = await seedUser(tenantId, "staff", [READ, NOTES_CREATE]);
    const { id } = await conversation();

    await admin()`
      UPDATE awcms_inbox_conversations
      SET customer_state = 'withdrawn', status = 'closed', awaiting_since = NULL,
          response_due_kind = NULL, response_due_at = NULL
      WHERE id = ${id}
    `;

    const refused = await addNote(staff.token, id, { code: "needs_follow_up" });

    expect(refused.status).toBe(409);
    expect(refused.body.error!.code).toBe("CUSTOMER_UNREACHABLE");
    expect(await noteCount(id)).toBe(0);
  });

  test("the per-conversation bound holds, also for concurrent writers", async () => {
    const staff = await seedUser(tenantId, "staff", [READ, NOTES_CREATE]);
    const { id } = await conversation();

    await admin()`
      INSERT INTO awcms_inbox_notes (tenant_id, conversation_id, code)
      SELECT ${tenantId}, ${id}, 'needs_follow_up'
      FROM generate_series(1, ${MAX_NOTES_PER_CONVERSATION - 2})
    `;

    const results = await Promise.all(
      [1, 2, 3, 4].map(() =>
        addNote(staff.token, id, { code: "suspected_spam" })
      )
    );
    const statuses = results.map((result) => result.status).sort();

    expect(statuses).toEqual([201, 201, 409, 409]);
    expect(
      results
        .filter((r) => r.status === 409)
        .every((r) => r.body.error!.code === "NOTE_LIMIT_REACHED")
    ).toBe(true);
    expect(await noteCount(id)).toBe(MAX_NOTES_PER_CONVERSATION);
  });

  test("a note appears in no domain event, and the audit row names the note id only", async () => {
    const staff = await seedUser(tenantId, "staff", [READ, NOTES_CREATE]);
    const { id } = await conversation();
    const eventsBefore = (await admin()`
      SELECT count(*)::int AS n FROM awcms_domain_events WHERE tenant_id = ${tenantId}
    `) as { n: number }[];
    const added = await addNote(staff.token, id, {
      code: "escalated_to_supervisor"
    });

    expect(added.status).toBe(201);

    const eventsAfter = (await admin()`
      SELECT count(*)::int AS n FROM awcms_domain_events WHERE tenant_id = ${tenantId}
    `) as { n: number }[];

    expect(eventsAfter[0]!.n).toBe(eventsBefore[0]!.n);

    const events = (await admin()`
      SELECT payload::text AS payload FROM awcms_domain_events WHERE tenant_id = ${tenantId}
    `) as { payload: string }[];

    expect(
      events.some((event) => event.payload.includes("escalated_to_supervisor"))
    ).toBe(false);

    const audit = (await admin()`
      SELECT resource_id, attributes::text AS attributes, message
      FROM awcms_audit_events
      WHERE action = 'omnichannel_inbox.conversation.note_added'
    `) as { resource_id: string; attributes: string; message: string }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.resource_id).toBe(id);
    expect(Object.keys(JSON.parse(audit[0]!.attributes) as object)).toEqual([
      "noteId"
    ]);
    expect(JSON.parse(audit[0]!.attributes).noteId).toBe(
      added.body.data!.note.id
    );
    expect(audit[0]!.attributes + audit[0]!.message).not.toContain(
      "escalated_to_supervisor"
    );
  });

  test("a note is not part of the conversation read, and goes with its conversation", async () => {
    const staff = await seedUser(tenantId, "staff", [READ, NOTES_CREATE]);
    const { id } = await conversation();

    expect(
      (await addNote(staff.token, id, { code: "needs_follow_up" })).status
    ).toBe(201);

    const read = await invoke<Envelope>(detailRoute, {
      path: `/api/v1/omnichannel-inbox/conversations/${id}`,
      params: { id },
      headers: headers(staff.token)
    });

    expect(JSON.stringify(read.body)).not.toContain("needs_follow_up");

    await admin()`DELETE FROM awcms_inbox_conversations WHERE id = ${id}`;
    expect(await noteCount(id)).toBe(0);
  });

  test("the screen loader shows the notes only to a holder of notes.read, and tells the form whether the caller may add one", async () => {
    const { id } = await conversation();
    const full = await seedUser(tenantId, "full", [
      READ,
      NOTES_READ,
      NOTES_CREATE
    ]);
    const noNotes = await seedUser(tenantId, "nonotes", [READ]);

    expect(
      (await addNote(full.token, id, { code: "identity_check_needed" })).status
    ).toBe(201);

    const load = async (token: string) => {
      const tokenHash = hashSessionToken(token);
      const outcome = await loadAdminScreen({
        ssr: { tenantId, tokenHash } as unknown as SsrContext,
        sql: getHandlerDatabaseClient(),
        workClass: "interactive",
        authorize: {
          moduleKey: "omnichannel_inbox",
          activityCode: "conversations",
          action: "read"
        },
        load: ({ tx, auth, can }: { tx: never; auth: never; can: InboxCan }) =>
          loadInboxDetail({
            context: {
              tx,
              tenantId,
              tokenHash,
              auth,
              now: new Date(),
              request: new Request("http://localhost/admin/omnichannel-inbox"),
              clientAddress: "127.0.0.1"
            },
            conversationId: id,
            readGuard: {
              moduleKey: "omnichannel_inbox",
              activityCode: "conversations",
              action: "read"
            },
            updateGuard: {
              moduleKey: "omnichannel_inbox",
              activityCode: "conversations",
              action: "update"
            },
            assignGuard: {
              moduleKey: "omnichannel_inbox",
              activityCode: "conversations",
              action: "assign"
            },
            readNotesGuard: {
              moduleKey: "omnichannel_inbox",
              activityCode: "notes",
              action: "read"
            },
            createNoteGuard: {
              moduleKey: "omnichannel_inbox",
              activityCode: "notes",
              action: "create"
            },
            can
          }),
        onError: () => {}
      } as never);

      return outcome.state === "allowed" ? outcome.data : outcome.state;
    };

    const asFull = (await load(full.token)) as {
      notes: Note[] | null;
      canAddNote: boolean;
    };
    const asNoNotes = (await load(noNotes.token)) as {
      notes: Note[] | null;
      canAddNote: boolean;
    };

    expect(asFull.notes!.map((note) => note.code)).toEqual([
      "identity_check_needed"
    ]);
    expect(asFull.canAddNote).toBe(true);
    expect(asNoNotes.notes).toBeNull();
    expect(asNoNotes.canAddNote).toBe(false);
  });
});

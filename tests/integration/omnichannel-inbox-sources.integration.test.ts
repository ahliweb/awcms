/**
 * Inbox conversation sources of other modules, slice 1 (Issue #2322,
 * ADR-0206): the outbox enforces the closed payload, and `sql/1232` holds the
 * shape of a neutral conversation. Nothing projects these events yet.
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
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { buildInboxSourceEvent } from "../../src/modules/_shared/inbox-source-contract";

setDefaultTimeout(60_000);

const TENANT = "a2322000-0000-4000-8000-00000000000a";
const PLANTED = "planted-2322-value";

function event() {
  return buildInboxSourceEvent("sample_chat_app", {
    kind: "interaction",
    sourceKey: "sample_chat",
    conversationRef: crypto.randomUUID(),
    contactRef: crypto.randomUUID(),
    channelAccountId: null,
    receivedAt: new Date()
  });
}

function insert(
  sourceKind: string,
  contactRef: string | null,
  sourceRef: string = crypto.randomUUID()
) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    await tx`
      INSERT INTO awcms_inbox_conversations
        (tenant_id, source_kind, source_ref, contact_ref,
         first_inbound_at, last_inbound_at)
      VALUES (${TENANT}, ${sourceKind}, ${sourceRef}, ${contactRef},
              now(), now())
    `;
  });
}

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return String(error instanceof Error ? error.message : error);
  }

  return "accepted";
}

const suite = integrationEnabled ? describe : describe.skip;

suite("inbox conversation sources, contract and schema (#2322)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'inbox-sources', 'Inbox Sources')
    `;
  });

  test("a neutral event is recorded, and projects and delivers nothing yet", async () => {
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      appendDomainEvent(tx, TENANT, event())
    );

    const counts = (await getAdminSql()`
      SELECT
        (SELECT count(*) FROM awcms_domain_events
          WHERE tenant_id = ${TENANT})::int AS events,
        (SELECT count(*) FROM awcms_domain_event_deliveries
          WHERE tenant_id = ${TENANT})::int AS deliveries,
        (SELECT count(*) FROM awcms_inbox_conversations
          WHERE tenant_id = ${TENANT})::int AS conversations
    `) as { events: number; deliveries: number; conversations: number }[];

    expect(counts[0]).toEqual({
      events: 1,
      deliveries: 0,
      conversations: 0
    });
  });

  test("the outbox refuses a hand-made payload that carries a text", async () => {
    const built = event();
    const message = await refusal(
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        appendDomainEvent(tx, TENANT, {
          ...built,
          payload: { ...built.payload, body: PLANTED }
        })
      )
    );

    expect(message).toContain("outside the contract");
    expect(message).not.toContain(PLANTED);

    const rows = (await getAdminSql()`
      SELECT count(*)::int AS n FROM awcms_domain_events
      WHERE tenant_id = ${TENANT}
    `) as { n: number }[];

    expect(rows[0]!.n).toBe(0);
  });

  test("one contact holds two conversations of a neutral source", async () => {
    const contact = crypto.randomUUID();

    await insert("sample_chat", contact);
    await insert("sample_chat", contact);

    const rows = (await getAdminSql()`
      SELECT count(*)::int AS n FROM awcms_inbox_conversations
      WHERE tenant_id = ${TENANT} AND contact_ref = ${contact}
    `) as { n: number }[];

    expect(rows[0]!.n).toBe(2);
  });

  test("the database refuses a malformed key and a wrong contact shape", async () => {
    expect(await refusal(insert("Not A Key", crypto.randomUUID()))).toContain(
      "source_kind_check"
    );
    expect(await refusal(insert("sample_chat", null))).toContain(
      "contact_shape_check"
    );
    expect(await refusal(insert("website", crypto.randomUUID()))).toContain(
      "contact_shape_check"
    );
    expect(await refusal(insert("website", null))).toBe("accepted");
  });

  test("the contact of a conversation cannot be changed", async () => {
    const ref = crypto.randomUUID();

    await insert("sample_chat", crypto.randomUUID(), ref);

    expect(
      await refusal(
        withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
          await tx`
            UPDATE awcms_inbox_conversations
            SET contact_ref = ${crypto.randomUUID()}
            WHERE tenant_id = ${TENANT} AND source_ref = ${ref}
          `;
        })
      )
    ).toContain("identity is immutable");
  });

  test("the customer state of a neutral conversation cannot change yet", async () => {
    const contact = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await insert("sample_chat", contact, ref);
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      appendDomainEvent(
        tx,
        TENANT,
        buildInboxSourceEvent("sample_chat_app", {
          kind: "consent",
          sourceKey: "sample_chat",
          contactRef: contact,
          action: "opt_out",
          occurredAt: new Date()
        })
      )
    );
    const [{ seq }] = (await getAdminSql()`
      SELECT event_sequence::text AS seq FROM awcms_domain_events
      WHERE tenant_id = ${TENANT} AND aggregate_id = ${contact}
    `) as [{ seq: string }];

    expect(
      await refusal(
        withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
          await tx`
            UPDATE awcms_inbox_conversations
            SET customer_state = 'opted_out',
                customer_state_sequence = ${seq}::bigint
            WHERE tenant_id = ${TENANT} AND source_ref = ${ref}
          `;
        })
      )
    ).toContain("must name the event that set it");
  });

  test("a channel account of another tenant is refused", async () => {
    const other = "a2322000-0000-4000-8000-00000000000b";
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${other}, 'inbox-sources-b', 'Inbox Sources B')
    `;
    const [account] = (await getAdminSql()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status)
      VALUES (${other}, 'telegram', 'bot', '9232200', 'bot-b', 'bot_token',
              'connected')
      RETURNING id
    `) as [{ id: string }];

    expect(
      await refusal(
        withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
          await tx`
            INSERT INTO awcms_inbox_conversations
              (tenant_id, source_kind, source_ref, contact_ref,
               channel_account_id, first_inbound_at, last_inbound_at)
            VALUES (${TENANT}, 'sample_chat', ${crypto.randomUUID()},
                    ${crypto.randomUUID()}, ${account.id}, now(), now())
          `;
        })
      )
    ).toContain("account_fk");
  });

  test("the projector's role has no access to contact_ref yet", async () => {
    expect(workerRoleActivated).toBe(true);

    expect(
      await refusal(
        getWorkerRoleSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
          await tx`
            SELECT contact_ref FROM awcms_inbox_conversations
            WHERE tenant_id = ${TENANT}
          `;
        })
      )
    ).toContain("permission denied");
  });
});

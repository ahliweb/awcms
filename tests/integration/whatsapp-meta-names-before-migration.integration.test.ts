/**
 * New code on a database without `sql/1060` (Issue #2254): the web app and the
 * jobs may start before the migration has run, and sends must go on with the
 * name each module declares. A file of its own: the process must start without
 * the table, and the tests build on each other in this order.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { resetTemplateIdentityTableSeenForTests } from "../../src/modules/whatsapp-delivery/application/whatsapp-meta-directory";
import { setMetaTemplateIdentity } from "../../src/modules/whatsapp-delivery/application/whatsapp-meta-template-identities";
import { registerWhatsappTemplate } from "../../src/modules/whatsapp-delivery/domain/whatsapp-templates";
import {
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  TENANT_A,
  dispatch,
  enqueue,
  fakeMeta,
  inTenant,
  messageId,
  messageRow,
  recordApproval,
  requireWorkerRole,
  seedMetaWorld,
  type MetaWorld
} from "./whatsapp-meta-world";

registerWhatsappTemplate({
  key: "itearly.code",
  version: 1,
  purpose: "security",
  body: "Your code is {{code}}",
  variables: ["code"],
  secretVariables: ["code"],
  providerTemplate: { name: "declared_code", language: "id" }
});

const suite = integrationEnabled ? describe : describe.skip;

suite("template names on a database without sql/1060 (#2254)", () => {
  let world: MetaWorld;

  const hideTable = () =>
    getAdminSql().unsafe(
      `ALTER TABLE awcms_whatsapp_meta_template_identities
         RENAME TO awcms_whatsapp_meta_template_identities_hidden`
    );
  const showTable = () =>
    getAdminSql().unsafe(
      `ALTER TABLE IF EXISTS awcms_whatsapp_meta_template_identities_hidden
         RENAME TO awcms_whatsapp_meta_template_identities`
    );

  beforeAll(async () => {
    await setupIntegrationDatabase();
    await requireWorkerRole();
  }, 60_000);

  afterAll(async () => {
    await showTable();
    await teardownIntegrationDatabase();
  }, 60_000);

  beforeEach(async () => {
    await showTable();
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    // Release runs every file in one process: an earlier file has seen the table.
    resetTemplateIdentityTableSeenForTests();
    world = await seedMetaWorld();
    await approve("declared_code");
    await hideTable();
  }, 30_000);

  const approve = (name: string) =>
    recordApproval(TENANT_A, world.a1.wabaId, {
      name,
      category: "AUTHENTICATION"
    });
  const enqueueCode = () =>
    enqueue(TENANT_A, {
      templateKey: "itearly.code",
      variables: { code: "493817" },
      senderAccountId: world.a1.id,
      expiresAt: new Date(Date.now() + 5 * 60_000)
    });
  const send = async () => {
    const id = messageId(await enqueueCode());
    const meta = fakeMeta();

    await dispatch(TENANT_A, meta.http);

    return {
      status: (await messageRow(id)).status,
      names: meta.calls.map(
        (call) => (call.body.template as { name: string }).name
      )
    };
  };

  test("a message is queued", async () => {
    expect((await enqueueCode()).status).toBe("queued");
  });

  test("the dispatcher sends the declared name", async () => {
    expect(await send()).toEqual({ status: "sent", names: ["declared_code"] });
  });

  test("once the migration has run, a set name counts without a restart", async () => {
    expect((await send()).names).toEqual(["declared_code"]);

    await showTable();
    await approve("own_code");
    await inTenant(TENANT_A, (tx) =>
      setMetaTemplateIdentity(tx, TENANT_A, world.actorA, {
        containerAccountId: world.a1.wabaAccountId,
        templateKey: "itearly.code",
        name: "own_code",
        language: "id"
      })
    );

    expect((await send()).names).toEqual(["own_code"]);
  });
});

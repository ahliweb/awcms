/**
 * The keyed recipient hash across the outbox, the suppression list and the
 * readiness evidence, against a real PostgreSQL (Issue #1663, ADR-0179 slice 2b).
 *
 * What a source-text test cannot show, and this does:
 *
 *   * the outbox row (announcement and direct-address paths) and the suppression
 *     row carry the KEYED hash (`keyId:hex`, tenant-bound), never the plain
 *     SHA-256 an earlier version wrote;
 *   * dual-read: a suppression written under the unkeyed value, or under an older
 *     ring key, still holds an enqueue back; once a key is DROPPED from the ring
 *     a row under it no longer matches (the behaviour the readiness pin guards);
 *   * upgrade on touch: a manual re-add finds the address under any form and
 *     rewrites that row under the active key, keeping its id, reason and source;
 *   * the cancel-on-suppress guard (ADR-0179 section 4.4): adding a suppression
 *     marks the address's queued messages `suppressed` under EVERY form, by the
 *     dispatcher's own purpose rule, inside the tenant, and the dispatcher then
 *     sends nothing to the address (and still sends to everyone else);
 *   * no ring: nothing is written, the enqueue paths throw the typed error and
 *     the auth/workflow ports queue nothing;
 *   * the readiness counts and the material probe over the four tables.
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
import { randomBytes } from "node:crypto";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { enqueueAnnouncement } from "../../src/modules/email/application/announcement-directory";
import { createEmailAuthNotificationAdapter } from "../../src/modules/email/application/auth-notification-port-adapter";
import { enqueueDirectAddressEmail } from "../../src/modules/email/application/direct-address-notification";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import {
  SECURITY_MAIL_GRANT,
  type SecurityMailGrant
} from "../../src/modules/email/application/security-mail-grant";
import { createSuppression } from "../../src/modules/email/application/suppression-directory";
import {
  EmailRecipientRingUnavailableError,
  emailRecipientHashesFor
} from "../../src/modules/email/domain/email-recipient-hash";
import { hashIdentifierValue } from "../../src/modules/profile-identity/domain/identifier";
import {
  countEmailRecipientHashesByKeyId,
  probeEmailRecipientHashMaterial
} from "../../scripts/lib/email-recipient-hash-readiness";
import { resolveEmailRecipientRing } from "../../src/modules/email/domain/email-recipient-ring-env";

const KEY_1 = randomBytes(32).toString("base64");
const KEY_2 = randomBytes(32).toString("base64");
const KEY_3 = randomBytes(32).toString("base64");
const RING_1 = `k1:${KEY_1}`;
const RING_21 = `k2:${KEY_2},k1:${KEY_1}`;
const RING_2 = `k2:${KEY_2}`;

const ALICE = "alice.reader@recipient.example";
const BOB = "bob.reader@recipient.example";

const DISPATCH_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "log",
  EMAIL_FROM_ADDRESS: "noreply@deployment.test",
  EMAIL_FROM_NAME: "Deployment"
} as unknown as NodeJS.ProcessEnv;

const admin = () => getHandlerAdminSql();
const db = () => getHandlerDatabaseClient();
let handlerReady = false;
let savedRing: string | undefined;
let tenantA: string;
let tenantB: string;

async function seedTenant(code: string): Promise<string> {
  const id = crypto.randomUUID();
  const actor = crypto.randomUUID();

  await admin()`
    INSERT INTO awcms_tenants
      (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
    VALUES (${id}, ${code}, ${code}, ${code}, 'active', 'en', 'light')
  `;

  for (const key of ["system.announcement", "auth.password_reset"]) {
    await admin()`
      INSERT INTO awcms_email_templates
        (tenant_id, template_key, name, subject_template, text_body_template,
         created_by, updated_by)
      VALUES (${id}, ${key}, ${key}, ${{ en: "Hello" }}::jsonb,
              ${{ en: "Body" }}::jsonb, ${actor}, ${actor})
    `;
  }

  return id;
}

async function seedUser(tenantId: string, address: string): Promise<string> {
  const sql = admin();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'Recipient') RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${address}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

const tenantTx = <T>(tenantId: string, work: (tx: Bun.SQL) => Promise<T>) =>
  withTenantOrThrow(db(), tenantId, (tx) => work(tx as unknown as Bun.SQL));

const announce = (
  tenantId: string,
  userIds: string[],
  templateKey = "system.announcement",
  grant?: SecurityMailGrant
) =>
  tenantTx(tenantId, (tx) =>
    enqueueAnnouncement(
      tx,
      tenantId,
      templateKey,
      {},
      { type: "users", userIds },
      crypto.randomUUID(),
      "en",
      undefined,
      grant
    )
  );

const direct = (tenantId: string, address: string) =>
  tenantTx(tenantId, (tx) =>
    enqueueDirectAddressEmail(
      tx,
      tenantId,
      "auth.password_reset",
      address,
      {},
      crypto.randomUUID(),
      "en",
      SECURITY_MAIL_GRANT
    )
  );

const suppress = (
  tenantId: string,
  address: string,
  reason: "manual" | "unsubscribed" | "bounced" | "complained" = "manual"
) =>
  tenantTx(tenantId, (tx) =>
    createSuppression(tx, tenantId, crypto.randomUUID(), address, reason)
  );

const primaryOf = (tenantId: string, address: string): string =>
  emailRecipientHashesFor(tenantId, address)!.primary;

async function messages(tenantId: string) {
  return (await admin()`
    SELECT to_address, to_address_hash, status, purpose FROM awcms_email_messages
    WHERE tenant_id = ${tenantId} ORDER BY created_at, id
  `) as {
    to_address: string;
    to_address_hash: string;
    status: string;
    purpose: string;
  }[];
}

async function suppressions(tenantId: string) {
  return (await admin()`
    SELECT id, recipient_hash, reason, source FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId} ORDER BY created_at, id
  `) as {
    id: string;
    recipient_hash: string;
    reason: string;
    source: string;
  }[];
}

/** A queue row with a chosen hash and purpose, as an earlier release (or another ring key) left it. */
async function queueRaw(
  tenantId: string,
  address: string,
  hash: string,
  purpose: "transactional" | "security" = "transactional",
  status = "queued"
): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_email_messages
      (tenant_id, category, template_key, to_address, to_address_hash,
       to_address_masked, subject, status, purpose)
    VALUES
      (${tenantId},
       ${purpose === "security" ? "auth.password_reset" : "system.announcement"},
       ${purpose === "security" ? "auth.password_reset" : "system.announcement"},
       ${address}, ${hash}, 'x***@recipient.example', 'Hello', ${status},
       ${purpose})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function statusOf(id: string): Promise<string> {
  const rows = (await admin()`
    SELECT status FROM awcms_email_messages WHERE id = ${id}
  `) as { status: string }[];

  return rows[0]!.status;
}

async function legacySuppression(
  tenantId: string,
  address: string,
  reason: "manual" | "unsubscribed" = "manual"
): Promise<void> {
  await admin()`
    INSERT INTO awcms_email_suppression_list
      (tenant_id, recipient_hash, recipient_masked, reason)
    VALUES (${tenantId}, ${hashIdentifierValue(address)}, 'a***', ${reason})
  `;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("keyed email recipient hash (Issue #1663, ADR-0179 slice 2b)", () => {
  beforeAll(async () => {
    savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    if (savedRing === undefined) delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
    else process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_1;
    await resetHandlerDatabase();
    tenantA = await seedTenant("kh-a");
    tenantB = await seedTenant("kh-b");
  });

  test("every writer stores the KEYED hash, tenant-bound, never the plain SHA-256", async () => {
    if (!handlerReady) return;

    const user = await seedUser(tenantA, ALICE);

    expect((await announce(tenantA, [user]))?.recipientCount).toBe(1);
    expect((await direct(tenantA, BOB)).enqueued).toBe(true);
    expect((await suppress(tenantA, "carol@recipient.example")).outcome).toBe(
      "created"
    );
    // The same address in ANOTHER tenant gives an unrelated value.
    expect((await suppress(tenantB, "carol@recipient.example")).outcome).toBe(
      "created"
    );

    const outbox = await messages(tenantA);

    expect(outbox.map((row) => row.to_address_hash).sort()).toEqual(
      [primaryOf(tenantA, ALICE), primaryOf(tenantA, BOB)].sort()
    );

    for (const row of outbox) {
      expect(row.to_address_hash).toMatch(/^k1:[0-9a-f]{64}$/);
      expect(row.to_address_hash).not.toBe(hashIdentifierValue(row.to_address));
    }

    const [a] = await suppressions(tenantA);
    const [b] = await suppressions(tenantB);

    expect(a!.recipient_hash).toBe(
      primaryOf(tenantA, "carol@recipient.example")
    );
    expect(a!.recipient_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(a!.recipient_hash).not.toBe(
      hashIdentifierValue("carol@recipient.example")
    );
    expect(b!.recipient_hash).not.toBe(a!.recipient_hash);
  });

  test("dual-read: an UNKEYED suppression (written before the ring) holds back both enqueue paths", async () => {
    if (!handlerReady) return;

    const user = await seedUser(tenantA, ALICE);

    await legacySuppression(tenantA, ALICE);

    expect((await announce(tenantA, [user]))?.recipientCount).toBe(0);
    expect((await direct(tenantA, ALICE)).enqueued).toBe(false);
    expect(await messages(tenantA)).toHaveLength(0);

    // Someone else is unaffected: the block is by address, not by tenant.
    const bob = await seedUser(tenantA, BOB);

    expect((await announce(tenantA, [bob]))?.recipientCount).toBe(1);
  });

  test("dual-read across a rotation, and the consequence of dropping a key: a k1 row is not matched by a ring without k1", async () => {
    if (!handlerReady) return;

    const user = await seedUser(tenantA, ALICE);

    expect((await suppress(tenantA, ALICE)).outcome).toBe("created");
    expect((await suppressions(tenantA))[0]!.recipient_hash).toStartWith("k1:");

    // k2 prepended, k1 kept: still suppressed.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_21;
    expect((await announce(tenantA, [user]))?.recipientCount).toBe(0);
    expect((await direct(tenantA, ALICE)).enqueued).toBe(false);

    // k1 dropped while a row still carries it: nothing can match that row any
    // more. This is what `security:readiness` refuses (a key id is retired only
    // at a count of zero), asserted so the guard has something real to guard.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_2;
    expect((await announce(tenantA, [user]))?.recipientCount).toBe(1);
  });

  test("upgrade on touch: a re-add finds the address under ANY form and rewrites that row under the active key, keeping its id, reason and source", async () => {
    if (!handlerReady) return;

    // An unkeyed row for ALICE, a k1 row for BOB.
    await legacySuppression(tenantA, ALICE, "unsubscribed");
    expect((await suppress(tenantA, BOB, "complained")).outcome).toBe(
      "created"
    );

    const before = await suppressions(tenantA);

    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_21;

    expect((await suppress(tenantA, ALICE)).outcome).toBe("already_suppressed");
    expect((await suppress(tenantA, BOB)).outcome).toBe("already_suppressed");

    const after = await suppressions(tenantA);

    expect(after).toHaveLength(2);
    expect(after.map((row) => row.id).sort()).toEqual(
      before.map((row) => row.id).sort()
    );

    const byId = new Map(after.map((row) => [row.id, row]));
    const hashes = new Set(after.map((row) => row.recipient_hash));

    expect(hashes).toEqual(
      new Set([primaryOf(tenantA, ALICE), primaryOf(tenantA, BOB)])
    );
    expect([...hashes].every((hash) => hash.startsWith("k2:"))).toBe(true);

    // The decision survives the rewrite: reason and source are NOT replaced by
    // the re-add's own.
    for (const old of before) {
      expect(byId.get(old.id)!.reason).toBe(old.reason);
      expect(byId.get(old.id)!.source).toBe(old.source);
    }

    // k1 and the unkeyed value are now retired for these rows.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_2;
    const bobUser = await seedUser(tenantA, BOB);

    expect((await announce(tenantA, [bobUser]))?.recipientCount).toBe(0);
  });

  test("an address already listed answers with every matching row", async () => {
    if (!handlerReady) return;

    const first = await suppress(tenantA, BOB, "unsubscribed");
    expect(first.outcome).toBe("created");
    await legacySuppression(tenantA, BOB, "manual");

    const again = await suppress(tenantA, BOB, "manual");

    expect(again.outcome).toBe("already_suppressed");
    if (again.outcome !== "already_suppressed") return;
    expect(again.matches.map((match) => match.reason).sort()).toEqual([
      "manual",
      "unsubscribed"
    ]);
    expect(again.matches.map((match) => match.id).sort()).toEqual(
      (await suppressions(tenantA)).map((row) => row.id).sort()
    );
    // Nothing of the address comes back, and nothing of another tenant.
    expect(Object.keys(again.matches[0]!).sort()).toEqual(["id", "reason"]);
    expect((await suppress(tenantB, BOB)).outcome).toBe("created");
  });

  test("cancel-on-suppress: queued messages under the unkeyed, an older-key and the active hash are all marked suppressed, by purpose, inside the tenant", async () => {
    if (!handlerReady) return;

    // Messages queued before the suppression, under three forms of ALICE's hash.
    const legacy = await queueRaw(tenantA, ALICE, hashIdentifierValue(ALICE));
    const underK1 = await queueRaw(
      tenantA,
      ALICE,
      emailRecipientHashesFor(tenantA, ALICE)!.primary
    );

    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_21;

    const underK2 = await queueRaw(tenantA, ALICE, primaryOf(tenantA, ALICE));
    const security = await queueRaw(
      tenantA,
      ALICE,
      primaryOf(tenantA, ALICE),
      "security"
    );
    const bobMessage = await queueRaw(tenantA, BOB, primaryOf(tenantA, BOB));
    const sending = await queueRaw(
      tenantA,
      ALICE,
      primaryOf(tenantA, ALICE),
      "transactional",
      "sending"
    );
    // ANOTHER tenant's message to the same address, under ITS own hash.
    const otherTenant = await queueRaw(
      tenantB,
      ALICE,
      emailRecipientHashesFor(tenantB, ALICE)!.primary
    );

    // An `unsubscribed` operator entry stops transactional mail, not security mail.
    const created = await suppress(tenantA, ALICE, "unsubscribed");

    expect(created.outcome).toBe("created");
    // #1829: the count the audit attribute carries is the three the guard
    // marked (the security mail, the other address and the `sending` row are not).
    expect(created.outcome === "created" && created.cancelledMessages).toBe(3);

    expect(await statusOf(legacy)).toBe("suppressed");
    expect(await statusOf(underK1)).toBe("suppressed");
    expect(await statusOf(underK2)).toBe("suppressed");
    expect(await statusOf(security)).toBe("queued");
    expect(await statusOf(bobMessage)).toBe("queued");
    expect(await statusOf(sending)).toBe("sending");
    expect(await statusOf(otherTenant)).toBe("queued");
  });

  test("cancel-on-suppress for a `manual` (operator) entry also stops the queued SECURITY mail, exactly as the dispatcher's rule says", async () => {
    if (!handlerReady) return;

    const security = await queueRaw(
      tenantA,
      ALICE,
      hashIdentifierValue(ALICE),
      "security"
    );

    expect((await suppress(tenantA, ALICE, "manual")).outcome).toBe("created");
    expect(await statusOf(security)).toBe("suppressed");
  });

  test("the dispatcher sends nothing to a suppressed address, whichever form its queued mail carried, and still sends to everyone else", async () => {
    if (!handlerReady) return;

    await queueRaw(tenantA, ALICE, hashIdentifierValue(ALICE));
    await queueRaw(tenantA, ALICE, primaryOf(tenantA, ALICE));
    await queueRaw(tenantA, BOB, primaryOf(tenantA, BOB));

    expect((await suppress(tenantA, ALICE)).outcome).toBe("created");

    const result = await dispatchEmailQueue(db(), tenantA, {
      env: DISPATCH_ENV
    });

    // BOB's message really goes out (so the run is not vacuous) and ALICE's two
    // were never handed to the provider.
    expect(result.sent).toBe(1);

    const states = (await messages(tenantA)).map(
      (row) => `${row.to_address}:${row.status}`
    );

    expect(states.sort()).toEqual(
      [`${ALICE}:suppressed`, `${ALICE}:suppressed`, `${BOB}:sent`].sort()
    );
  });

  test("an UNKEYED suppression row still holds a queued message on the DISPATCH path (Issue #2062)", async () => {
    if (!handlerReady) return;

    // The one above writes the suppression through `suppress()`, so the row is
    // keyed. This one is the row shape that predates the ring, inserted
    // directly so no cancel-on-suppress runs and the message is still `queued`
    // when the dispatcher picks it up -- which is the only way the dispatcher's
    // own read is what holds it.
    //
    // Issue #2062 narrowed that read to the claimed rows' hashes. The
    // dispatcher computes no hash and compares stored form with stored form,
    // so the narrowing must carry an unkeyed hash through untouched; if it did
    // not, every legacy suppression would quietly stop holding here.
    const legacy = await queueRaw(tenantA, ALICE, hashIdentifierValue(ALICE));
    const other = await queueRaw(tenantA, BOB, primaryOf(tenantA, BOB));

    await legacySuppression(tenantA, ALICE);

    expect(await statusOf(legacy)).toBe("queued");

    const result = await dispatchEmailQueue(db(), tenantA, {
      env: DISPATCH_ENV
    });

    // BOB really goes out, so the run is not vacuous.
    expect(result.sent).toBe(1);
    expect(result.suppressed).toBe(1);
    expect(await statusOf(legacy)).toBe("suppressed");
    expect(await statusOf(other)).toBe("sent");
  });

  test("with no usable ring nothing is written: the suppression is refused, the enqueue paths throw, the auth port queues nothing", async () => {
    if (!handlerReady) return;

    const user = await seedUser(tenantA, ALICE);

    delete process.env.EMAIL_RECIPIENT_HASH_KEYS;

    expect((await suppress(tenantA, ALICE)).outcome).toBe("ring_unavailable");
    await expect(announce(tenantA, [user])).rejects.toBeInstanceOf(
      EmailRecipientRingUnavailableError
    );
    await expect(direct(tenantA, ALICE)).rejects.toBeInstanceOf(
      EmailRecipientRingUnavailableError
    );

    // The port a password reset goes through answers "not enqueued" and the
    // requester learns nothing (no throw, no oracle).
    const port = createEmailAuthNotificationAdapter();
    const queued = await tenantTx(tenantA, (tx) =>
      port.enqueueAuthAddressNotification(tx, {
        tenantId: tenantA,
        templateKey: "auth.password_reset",
        recipientAddress: ALICE,
        variables: {}
      } as never)
    );

    expect(queued).toEqual({ enqueued: false });
    expect(await messages(tenantA)).toHaveLength(0);
    expect(await suppressions(tenantA)).toHaveLength(0);
  });

  test("readiness: rows per key id across the four tables, and the material probe", async () => {
    if (!handlerReady) return;

    await legacySuppression(tenantA, ALICE);
    expect((await suppress(tenantA, BOB)).outcome).toBe("created");

    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING_21;
    await queueRaw(tenantA, ALICE, primaryOf(tenantA, ALICE));
    await queueRaw(
      tenantA,
      "done@recipient.example",
      "k9:" + "a".repeat(64),
      "transactional",
      "sent"
    );
    await admin()`
      INSERT INTO awcms_email_test_recipients
        (tenant_id, recipient_hash, recipient_masked)
      VALUES (${tenantA}, ${primaryOf(tenantA, BOB)}, 'b***'),
             (${tenantA}, '[erased]-1', 'x***')
    `;

    const counts = await countEmailRecipientHashesByKeyId(db(), tenantA);

    // k9 is on a SENT message: history, not counted. The erased row is `other`.
    expect(counts).toEqual({ legacy: 1, k1: 1, k2: 2, other: 1 });
    // Another tenant sees none of it.
    expect(await countEmailRecipientHashesByKeyId(db(), tenantB)).toEqual({});

    // Material: the outbox row under k2 recomputes under the configured k2.
    const ring = resolveEmailRecipientRing({
      EMAIL_RECIPIENT_HASH_KEYS: RING_21
    } as NodeJS.ProcessEnv);

    if (!ring.ok) throw new Error("ring");

    expect(await probeEmailRecipientHashMaterial(db(), tenantA, ring)).toEqual(
      []
    );

    // The id k2 reused for DIFFERENT material: the same stored hash no longer
    // recomputes, and the probe names the id (and only the id).
    const reused = resolveEmailRecipientRing({
      EMAIL_RECIPIENT_HASH_KEYS: `k2:${KEY_3},k1:${KEY_1}`
    } as NodeJS.ProcessEnv);

    if (!reused.ok) throw new Error("ring");

    expect(
      await probeEmailRecipientHashMaterial(db(), tenantA, reused)
    ).toEqual(["k2"]);
  });
});

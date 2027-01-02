/**
 * Confirm and unsubscribe for comment reply subscriptions (Issue #2592) on a
 * real PostgreSQL, through the public routes: what is mailed, what is stored,
 * what the links do, and what a restore cannot undo (ADR-0210).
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

import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { purgeUnconfirmedReplySubscriptions } from "../../src/modules/comments/application/comment-retention";
import { replayReplySubscriptionEnd } from "../../src/modules/comments/application/reply-subscription-replay";
import { COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY } from "../../src/modules/comments/domain/subscription-link";
import { POST as postComment } from "../../src/pages/api/v1/comments/index";
import { POST as postConfirm } from "../../src/pages/api/v1/comments/subscriptions/confirm";
import { POST as postUnsubscribe } from "../../src/pages/api/v1/comments/subscriptions/unsubscribe";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { createDirectAddressMailAdapter } from "../../src/modules/email/application/direct-address-mail-adapter";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const ADDRESS = "reader@example.test";
const TENANT_CODE = "news-2592";
const ORIGIN = "https://site.example.test";
const OTHER_TENANT_CODE = "other-2592";

const key = () => randomBytes(32).toString("base64");
const OWNER_SIGN_IN = randomBytes(24).toString("base64url");
const ENV: Record<string, string> = {
  APP_URL: ORIGIN,
  COMMENTS_EMAIL_HASH_KEYS: `k1:${key()}`,
  COMMENTS_SUBSCRIBER_ENCRYPTION_KEY: key(),
  EMAIL_RECIPIENT_HASH_KEYS: `k1:${key()}`
};
const saved: Record<string, string | undefined> = {};

let tenantId = "";
let postId = "";
let comments = 0;

const admin = () => getHandlerAdminSql();

type Row = {
  id: string;
  confirmed: boolean;
  ended: boolean;
  address: string;
  confirmation_token_hash: string | null;
};

// Each helper copies the result into a plain array: `toMatchObject` does not
// match the extra properties of a Bun.SQL result array.
async function rows(): Promise<Row[]> {
  return [
    ...((await admin()`
      SELECT id, confirmed, ended_at IS NOT NULL AS ended,
             subscriber_email_encrypted AS address, confirmation_token_hash
      FROM awcms_comments_reply_subscriptions WHERE tenant_id = ${tenantId}
    `) as Row[])
  ];
}

type Mail = {
  to_address: string;
  status: string;
  variables: Record<string, string>;
};

async function mails(): Promise<Mail[]> {
  return [
    ...((await admin()`
      SELECT to_address, status, variables FROM awcms_email_messages
      WHERE tenant_id = ${tenantId} ORDER BY created_at
    `) as Mail[])
  ];
}

function tokenOf(url: string): string {
  return new URLSearchParams(new URL(url).hash.slice(1)).get("token")!;
}

/** A published post; each has its own comment thread. */
async function seedPost(slug: string): Promise<string> {
  const id = crypto.randomUUID();
  await admin()`
    INSERT INTO awcms_blog_posts
      (id, tenant_id, author_tenant_user_id, title, slug, content_json,
       content_text, status, visibility, locale, published_at)
    VALUES (${id}, ${tenantId}, ${crypto.randomUUID()}, 'Post', ${slug},
            '{}'::jsonb, 'body', 'published', 'public', 'en',
            now() - interval '1 hour')
  `;

  return id;
}

/** A comment through the public route, with the subscribe box ticked. */
async function subscribe(address = ADDRESS, resourceId = postId) {
  comments += 1;

  return invoke<{ data: Record<string, unknown> }>(postComment, {
    method: "POST",
    path: "/api/v1/comments",
    headers: {
      "content-type": "application/json",
      "idempotency-key": crypto.randomUUID(),
      // Never read for the link: the declared APP_URL is.
      "x-forwarded-host": "attacker.example.test"
    },
    locals: { correlationId: crypto.randomUUID() },
    body: {
      resourceType: "blog_post",
      resourceId,
      locale: "en",
      body: `Comment number ${comments}`,
      authorEmail: address,
      subscribeToReplies: true
    }
  });
}

const act = (handler: typeof postConfirm, token: string, code = TENANT_CODE) =>
  invoke<{ data: { message: string } }>(handler, {
    method: "POST",
    path: "/api/v1/comments/subscriptions",
    headers: { "content-type": "application/json" },
    locals: { correlationId: crypto.randomUUID() },
    body: { tenantCode: code, token }
  });

const ledger = async () => [
  ...((await admin()`
    SELECT target_id FROM awcms_executed_erasures
    WHERE tenant_id = ${tenantId} AND kind = 'comment_reply_unsubscribed'
  `) as { target_id: string }[])
];

async function seedTemplate(): Promise<void> {
  const [owner] = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId}
  `) as { id: string }[];

  await admin()`
    INSERT INTO awcms_email_templates
      (tenant_id, template_key, name, subject_template, text_body_template,
       created_by, updated_by)
    VALUES (${tenantId}, ${COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY}, 'c',
            ${{ en: "s", id: "s" }}::jsonb,
            ${{ en: "{{confirmUrl}} {{unsubscribeUrl}}", id: "{{confirmUrl}}" }}::jsonb,
            ${owner!.id}, ${owner!.id})
  `;
}

suite(
  "a reply subscription is confirmed and ended by its links (#2592)",
  () => {
    beforeAll(async () => {
      for (const name of [...Object.keys(ENV), "PUBLIC_DEFAULT_TENANT_ID"]) {
        saved[name] = process.env[name];
      }

      Object.assign(process.env, ENV);
      await ensureHandlerDatabaseReady();
    }, 120000);

    afterAll(async () => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }

      await teardownHandlerDatabase();
    }, 60000);

    beforeEach(async () => {
      await resetHandlerDatabase();

      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "News",
            tenantCode: TENANT_CODE,
            officeCode: "hq",
            officeName: "HQ",
            ownerLoginIdentifier: "owner@example.test",
            ownerPassword: OWNER_SIGN_IN,
            ownerDisplayName: "Owner"
          }
        }
      );
      tenantId = setup.body.data.tenantId;
      process.env.PUBLIC_DEFAULT_TENANT_ID = tenantId;

      await admin()`
      INSERT INTO awcms_comments_settings
        (tenant_id, notify_on_reply, min_submit_seconds)
      VALUES (${tenantId}, true, 0)
    `;
      postId = await seedPost("post");
      await seedTemplate();
    }, 60000);

    test("one confirmation mail goes out, and the row starts unconfirmed", async () => {
      await subscribe();
      await subscribe();

      const sent = await mails();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to_address).toBe(ADDRESS);
      expect(Object.keys(sent[0]!.variables).sort()).toEqual([
        "confirmUrl",
        "siteName",
        "unsubscribeUrl"
      ]);
      expect(new URL(sent[0]!.variables.confirmUrl!).origin).toBe(ORIGIN);
      expect(await rows()).toMatchObject([{ confirmed: false, ended: false }]);

      // Neither token is stored: only hashes.
      const stored = JSON.stringify(
        await admin()`SELECT * FROM awcms_comments_reply_subscriptions`
      );
      expect(stored).not.toContain(tokenOf(sent[0]!.variables.confirmUrl!));
      expect(stored).not.toContain(tokenOf(sent[0]!.variables.unsubscribeUrl!));
      expect(stored).not.toContain(ADDRESS);
    });

    test("the confirm link confirms once; a wrong or foreign one does nothing and answers the same", async () => {
      await subscribe();
      const token = tokenOf((await mails())[0]!.variables.confirmUrl!);

      const wrong = await act(
        postConfirm,
        randomBytes(32).toString("base64url")
      );
      const unknownTenant = await act(postConfirm, token, "no-such-tenant");
      expect(await rows()).toMatchObject([{ confirmed: false }]);

      const right = await act(postConfirm, token);
      expect(await rows()).toMatchObject([
        { confirmed: true, confirmation_token_hash: null }
      ]);

      for (const answer of [wrong, unknownTenant, right]) {
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual(right.body);
      }

      await subscribe();
      expect(await mails()).toHaveLength(1);
    });

    test("an expired link confirms nothing, and asking again sends new links", async () => {
      await subscribe();
      const token = tokenOf((await mails())[0]!.variables.confirmUrl!);
      await admin()`
      UPDATE awcms_comments_reply_subscriptions
      SET confirmation_expires_at = now() - interval '1 second'
    `;

      await act(postConfirm, token);
      expect(await rows()).toMatchObject([{ confirmed: false }]);

      await subscribe();
      const sent = await mails();
      // The renewal cancels the older mail that still waited.
      expect(sent.map((mail) => mail.status)).toEqual(["cancelled", "queued"]);

      await act(postConfirm, tokenOf(sent[1]!.variables.confirmUrl!));
      expect(await rows()).toMatchObject([{ confirmed: true }]);
    });

    test("unsubscribe removes the address, is recorded, and no further mail goes out", async () => {
      await subscribe();
      const sent = (await mails())[0]!;
      await act(postConfirm, tokenOf(sent.variables.confirmUrl!));

      // A confirm token does not unsubscribe.
      await act(postUnsubscribe, tokenOf(sent.variables.confirmUrl!));
      expect(await rows()).toMatchObject([{ ended: false }]);

      await act(postUnsubscribe, tokenOf(sent.variables.unsubscribeUrl!));
      const [row] = await rows();
      expect(row).toMatchObject({
        confirmed: false,
        ended: true,
        address: "unresolvable"
      });
      expect(await ledger()).toEqual([{ target_id: row!.id }]);
      // The mail that still waited for this address never leaves.
      expect((await mails()).map((mail) => mail.status)).toEqual(["cancelled"]);

      await subscribe();
      await act(postConfirm, tokenOf(sent.variables.confirmUrl!));
      expect(await mails()).toHaveLength(1);
      expect(await rows()).toMatchObject([{ confirmed: false, ended: true }]);

      // The unconfirmed purge keeps the ended row: it blocks new mail.
      const purged = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        tenantId,
        (tx) =>
          purgeUnconfirmedReplySubscriptions(tx, tenantId, {
            now: new Date(Date.now() + 30 * 86_400_000)
          })
      );
      expect(purged.purgedCount).toBe(0);
    });

    test("a replay ends the subscription again and cancels its mail after a restore", async () => {
      await subscribe();
      const sent = (await mails())[0]!;
      const [before] = (await admin()`
        SELECT confirmation_mail_id AS "mailId"
        FROM awcms_comments_reply_subscriptions
      `) as { mailId: string }[];
      await act(postUnsubscribe, tokenOf(sent.variables.unsubscribeUrl!));
      const [row] = await rows();

      // As a backup taken before the click holds both: the row, and the mail.
      await admin()`
        UPDATE awcms_comments_reply_subscriptions
        SET ended_at = NULL, confirmed = true, confirmed_at = now(),
            subscriber_email_encrypted = 'ciphertext',
            confirmation_mail_id = ${before!.mailId}
      `;
      await admin()`
        UPDATE awcms_email_messages SET status = 'queued'
        WHERE id = ${before!.mailId}
      `;

      const replay = (id: string) =>
        withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
          replayReplySubscriptionEnd(
            tx,
            tenantId,
            id,
            "2027-01-01T00:00:00.000000Z",
            createDirectAddressMailAdapter()
          )
        );

      expect(await replay(row!.id)).toBe("stopped");
      expect((await mails()).map((mail) => mail.status)).toEqual(["cancelled"]);
      expect(await replay(row!.id)).toBe("already");
      expect(await replay(crypto.randomUUID())).toBe("missing");
      expect(await rows()).toMatchObject([
        { confirmed: false, ended: true, address: "unresolvable" }
      ]);
    });

    test("ending one subscription cancels its mail only, without the encryption key", async () => {
      await subscribe();
      await subscribe(ADDRESS, await seedPost("second-post"));
      const [first, second] = await mails();
      expect(second!.to_address).toBe(first!.to_address);

      // Another tenant's waiting mail to the same address.
      const otherTenant = crypto.randomUUID();
      await admin()`
        INSERT INTO awcms_tenants
          (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
        VALUES (${otherTenant}, ${OTHER_TENANT_CODE}, 'Other', 'Other',
                'active', 'en', 'light')
      `;
      await admin()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject)
        VALUES (${otherTenant}, ${COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY},
                ${COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY}, ${ADDRESS}, 'h', 'm', 's')
      `;

      delete process.env.COMMENTS_SUBSCRIBER_ENCRYPTION_KEY;

      try {
        await act(postUnsubscribe, tokenOf(first!.variables.unsubscribeUrl!));
      } finally {
        process.env.COMMENTS_SUBSCRIBER_ENCRYPTION_KEY =
          ENV.COMMENTS_SUBSCRIBER_ENCRYPTION_KEY;
      }

      expect((await mails()).map((mail) => mail.status)).toEqual([
        "cancelled",
        "queued"
      ]);
      expect(
        [
          ...((await admin()`
            SELECT status FROM awcms_email_messages
            WHERE tenant_id = ${otherTenant}
          `) as { status: string }[])
        ].map((mail) => mail.status)
      ).toEqual(["queued"]);
    });

    test("a token of one tenant does nothing under another tenant's code", async () => {
      await admin()`
        INSERT INTO awcms_tenants
          (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
        VALUES (${crypto.randomUUID()}, ${OTHER_TENANT_CODE}, 'Other', 'Other',
                'active', 'en', 'light')
      `;
      await subscribe();
      const sent = (await mails())[0]!;
      const confirmToken = tokenOf(sent.variables.confirmUrl!);
      const unsubscribeToken = tokenOf(sent.variables.unsubscribeUrl!);

      const foreignConfirm = await act(
        postConfirm,
        confirmToken,
        OTHER_TENANT_CODE
      );
      const foreignUnsubscribe = await act(
        postUnsubscribe,
        unsubscribeToken,
        OTHER_TENANT_CODE
      );

      expect(await rows()).toMatchObject([{ confirmed: false, ended: false }]);
      expect((await mails()).map((mail) => mail.status)).toEqual(["queued"]);
      expect(await ledger()).toEqual([]);

      const ownConfirm = await act(postConfirm, confirmToken);
      const ownUnsubscribe = await act(postUnsubscribe, unsubscribeToken);

      expect(foreignConfirm.status).toBe(ownConfirm.status);
      expect(foreignConfirm.body).toEqual(ownConfirm.body);
      expect(foreignUnsubscribe.status).toBe(ownUnsubscribe.status);
      expect(foreignUnsubscribe.body).toEqual(ownUnsubscribe.body);
      expect(await rows()).toMatchObject([{ ended: true }]);
    });

    test("after a renewal the link of the older mail still unsubscribes, and only waiting mail is cancelled", async () => {
      await subscribe();
      await admin()`
        UPDATE awcms_comments_reply_subscriptions
        SET confirmation_expires_at = now() - interval '1 second'
      `;
      await admin()`
        UPDATE awcms_email_messages
        SET status = 'sent', sent_at = now(), next_attempt_at = NULL
      `;
      await subscribe();
      const [older, newer] = await mails();
      expect(tokenOf(newer!.variables.unsubscribeUrl!)).not.toBe(
        tokenOf(older!.variables.unsubscribeUrl!)
      );

      await act(postUnsubscribe, tokenOf(older!.variables.unsubscribeUrl!));

      expect(await rows()).toMatchObject([
        { ended: true, address: "unresolvable" }
      ]);
      expect((await mails()).map((mail) => mail.status)).toEqual([
        "sent",
        "cancelled"
      ]);
    });

    test("attempts that queue nothing leave the mailbox budget alone", async () => {
      await admin()`DELETE FROM awcms_email_templates`;

      for (let attempt = 0; attempt < 3; attempt++) {
        await subscribe(`reader+${attempt}@example.test`);
      }

      await seedTemplate();
      await subscribe();

      expect(await mails()).toHaveLength(1);
    });

    test("without a template, a declared APP_URL or a deliverable address nothing is stored, and the answer is the same", async () => {
      const usual = await subscribe("somebody@example.test");
      await admin()`DELETE FROM awcms_comments_reply_subscriptions`;
      await admin()`DELETE FROM awcms_email_messages`;

      const invalid = await subscribe("not an address");

      delete process.env.APP_URL;
      const noBase = await subscribe();
      process.env.APP_URL = ORIGIN;

      await admin()`DELETE FROM awcms_email_templates`;
      const noTemplate = await subscribe();

      expect(await rows()).toEqual([]);
      expect(await mails()).toEqual([]);

      for (const answer of [invalid, noBase, noTemplate]) {
        expect(answer.status).toBe(usual.status);
        expect(answer.body).toEqual(usual.body);
      }
    });

    test("one mailbox gets at most three mails a day, whatever the source does", async () => {
      // Five new subscriptions, as far as the database knows, for one mailbox.
      for (let attempt = 0; attempt < 5; attempt++) {
        await subscribe(`reader+${attempt}@example.test`);
      }

      expect(await mails()).toHaveLength(3);
    });
  }
);

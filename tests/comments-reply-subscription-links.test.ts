/**
 * Confirm and unsubscribe for comment reply subscriptions (Issue #2592): the
 * pure rules, the public routes up to the first database statement, the page,
 * the migration text and the replay list. The behavior against PostgreSQL is
 * `tests/integration/comments-reply-subscription.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Glob } from "bun";

import { confirmationRateLimitKey } from "../src/modules/comments/application/reply-subscription";
import {
  buildSubscriptionLink,
  COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY,
  isDeliverableSubscriberAddress,
  isWellFormedSubscriptionLinkToken,
  parseSubscriptionActionBody,
  resolveTrustedLinkOrigin
} from "../src/modules/comments/domain/subscription-link";
import { DEFAULT_EMAIL_TEMPLATES } from "../src/modules/email/domain/email-default-templates";
import {
  BASE_EMAIL_TEMPLATE_CATEGORIES,
  getAllowedVariablesForCategory
} from "../src/modules/email/domain/email-template-categories";
import * as confirmRoute from "../src/pages/api/v1/comments/subscriptions/confirm";
import * as unsubscribeRoute from "../src/pages/api/v1/comments/subscriptions/unsubscribe";
import {
  parseErasureList,
  isStopKind
} from "../src/lib/retention/erasure-list";
import { stripComments } from "../scripts/lib/source-text";

const TOKEN = randomBytes(32).toString("base64url");
const env = (values: Record<string, string>): NodeJS.ProcessEnv => values;
const read = (file: string) => readFileSync(file, "utf8");

describe("the link is built from the declared base URL only", () => {
  test("no declared APP_URL means no link, never the localhost default", () => {
    for (const value of ["", "   ", "not a url", "ftp://example.test"]) {
      expect(resolveTrustedLinkOrigin(env({ APP_URL: value }))).toBeNull();
    }

    expect(resolveTrustedLinkOrigin(env({}))).toBeNull();
  });

  test("only the origin of APP_URL is used", () => {
    expect(
      resolveTrustedLinkOrigin(
        env({ APP_URL: "https://site.example.test/base/?x=1" })
      )
    ).toBe("https://site.example.test");
  });

  test("the token is in the fragment, so no server or proxy log receives it", () => {
    const url = new URL(
      buildSubscriptionLink(
        "https://site.example.test",
        "unsubscribe",
        "tenant a&b",
        TOKEN
      )
    );

    expect(url.origin).toBe("https://site.example.test");
    expect(url.pathname).toBe("/comment-subscription");
    expect(url.searchParams.get("action")).toBe("unsubscribe");
    expect(url.searchParams.get("tenant")).toBe("tenant a&b");
    expect(url.search).not.toContain(TOKEN);
    expect(url.hash).toBe(`#token=${TOKEN}`);
  });

  test("the subscribe path never reads the request for the link", () => {
    const route = stripComments(read("src/pages/api/v1/comments/index.ts"));

    expect(route).toContain("resolveTrustedLinkOrigin(");
    expect(route).not.toMatch(/url\.origin|resolveRequestOrigin|x-forwarded/i);
  });
});

describe("the confirmation template", () => {
  test("is a base category of email with a default that carries both links", () => {
    const template = DEFAULT_EMAIL_TEMPLATES.find(
      (entry) => entry.templateKey === COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY
    )!;

    expect(BASE_EMAIL_TEMPLATE_CATEGORIES as readonly string[]).toContain(
      COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY
    );
    // Nothing a stranger writes: no name and no comment text.
    expect(
      getAllowedVariablesForCategory(COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY)
    ).toEqual(["confirmUrl", "unsubscribeUrl", "siteName"]);

    for (const body of Object.values(template.textBodyTemplate)) {
      expect(body).toContain("{{confirmUrl}}");
      expect(body).toContain("{{unsubscribeUrl}}");
    }
  });
});

describe("what a link action accepts", () => {
  test("a token is exactly 32 random bytes in base64url", () => {
    expect(isWellFormedSubscriptionLinkToken(TOKEN)).toBe(true);

    for (const wrong of [
      "",
      TOKEN.slice(1),
      `${TOKEN}a`,
      `${TOKEN.slice(1)}=`,
      `${TOKEN.slice(1)}/`,
      null,
      42,
      [TOKEN]
    ]) {
      expect(isWellFormedSubscriptionLinkToken(wrong)).toBe(false);
    }
  });

  test("the body is an allow-list of tenantCode and token", () => {
    expect(
      parseSubscriptionActionBody({ tenantCode: "tenant-a", token: TOKEN })
    ).toEqual({ tenantCode: "tenant-a", token: TOKEN });

    for (const wrong of [
      null,
      [],
      "text",
      {},
      { token: TOKEN },
      { tenantCode: "tenant-a" },
      { tenantCode: "", token: TOKEN },
      { tenantCode: "x".repeat(101), token: TOKEN },
      { tenantCode: "tenant\u0000a", token: TOKEN },
      { tenantCode: 7, token: TOKEN },
      { tenantCode: "tenant-a", token: "short" },
      { tenantCode: "tenant-a", token: TOKEN, confirmed: true }
    ]) {
      expect(parseSubscriptionActionBody(wrong)).toBeNull();
    }
  });

  test("an address that cannot get mail is refused", () => {
    expect(isDeliverableSubscriberAddress("visitor@example.test")).toBe(true);

    for (const wrong of [
      "",
      "visitor",
      "a@b",
      "a b@example.test",
      "a@example.test,b@example.test",
      "a@example.test\r\nbcc:b@example.test",
      `${"x".repeat(250)}@example.test`
    ]) {
      expect(isDeliverableSubscriberAddress(wrong)).toBe(false);
    }
  });
});

describe("the per-address limit key", () => {
  const ring = env({
    COMMENTS_EMAIL_HASH_KEYS: `k1:${randomBytes(32).toString("base64")}`
  });

  test("holds no address and ignores a +tag", () => {
    const key = confirmationRateLimitKey("visitor@example.test", ring)!;

    expect(key).not.toContain("visitor");
    expect(key).not.toContain("example");
    expect(confirmationRateLimitKey("visitor+x@example.test", ring)).toBe(key);
    expect(confirmationRateLimitKey("other@example.test", ring)).not.toBe(key);
  });

  test("without a hash ring there is no key, so no mail", () => {
    expect(
      confirmationRateLimitKey("visitor@example.test", env({}))
    ).toBeNull();
  });
});

describe("the public routes", () => {
  for (const [name, route] of [
    ["confirm", confirmRoute],
    ["unsubscribe", unsubscribeRoute]
  ] as const) {
    test(`${name} has no GET: a mail scanner that fetches a URL changes nothing`, () => {
      expect(Object.keys(route)).toEqual(["POST"]);
    });

    test(`${name} answers a wrong body with 400 before any database statement`, async () => {
      for (const [index, body] of [
        "not json",
        "{}",
        JSON.stringify({ tenantCode: "tenant-a", token: "short" }),
        JSON.stringify({ tenantCode: "tenant-a", token: TOKEN, extra: 1 })
      ].entries()) {
        const response = await route.POST({
          request: new Request(`http://localhost/${name}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body
          }),
          clientAddress: `192.0.2.${index + (name === "confirm" ? 10 : 60)}`,
          locals: { correlationId: "test" }
        } as never);

        expect(response.status).toBe(400);
      }
    });

    test(`${name} is rate limited per source`, async () => {
      const call = () =>
        route.POST({
          request: new Request(`http://localhost/${name}`, {
            method: "POST",
            body: "{}"
          }),
          clientAddress: name === "confirm" ? "198.51.100.1" : "198.51.100.2",
          locals: { correlationId: "test" }
        } as never);

      let last = 0;

      for (let attempt = 0; attempt < 31; attempt++) {
        last = (await call()).status;
      }

      expect(last).toBe(429);
    });
  }
});

describe("the page", () => {
  const source = read("src/pages/comment-subscription.astro");

  test("rendering it does nothing: no application code and no token on the server", () => {
    expect(source).not.toMatch(/from "\.\.\/(modules|lib\/database)\//);
    expect(source).not.toContain('searchParams.get("token")');
    expect(source).toContain("location.hash");
  });

  test("it acts only on a button, and has no inline handler or form", () => {
    expect(source).toContain("onAction(");
    expect(source).not.toMatch(/<form|is:inline|\son[a-z]+=/);
    expect(source).toContain("noindex");
    expect(source).toContain("<noscript>");
  });
});

describe("the migration", () => {
  const sql = read(
    "sql/2100_awcms_comments_reply_subscriptions_confirm_unsubscribe.sql"
  );

  test("removes the rows stored before, past FORCE RLS", () => {
    // A DELETE by the owner without a tenant context matches no row.
    expect(sql).toMatch(/^TRUNCATE awcms_comments_reply_subscriptions;$/m);
    expect(sql).not.toMatch(/^DELETE FROM/m);
  });

  test("an ended row cannot be confirmed or keep an address", () => {
    expect(sql).toContain("ended_at IS NULL");
    expect(sql).toContain("subscriber_email_encrypted = 'unresolvable'");
  });

  test("records an ended subscription for the replay", () => {
    expect(sql).toContain(
      "awcms_record_stopped_processing('comment_reply_unsubscribed', 'id')"
    );
  });
});

describe("the replay list", () => {
  const list = (entry: Record<string, unknown>) =>
    [
      JSON.stringify({
        format: "awcms-erasures/1",
        source_database: "awcms",
        generated_at: "2027-01-02T00:00:00.000000Z",
        covers_from: "2027-01-01T00:00:00.000000Z"
      }),
      JSON.stringify(entry),
      JSON.stringify({ count: 1, manual_repeat: 0 })
    ].join("\n");
  const entry = {
    tenant_id: "11111111-1111-1111-1111-111111111111",
    kind: "comment_reply_unsubscribed",
    id: "22222222-2222-2222-2222-222222222222",
    scope: null,
    subject_tenant_user_id: null,
    recipient_hashes: null,
    executed_at: "2027-01-01T00:00:00.000000Z"
  };

  test("reads an ended reply subscription as a stop, by its record id only", () => {
    expect(isStopKind("comment_reply_unsubscribed")).toBe(true);
    expect(parseErasureList(list(entry)).entries).toHaveLength(1);

    for (const wrong of [
      { ...entry, id: null },
      { ...entry, recipient_hashes: `k1:${"a".repeat(64)}` }
    ]) {
      expect(() => parseErasureList(list(wrong))).toThrow("is not an entry");
    }
  });
});

describe("the send rule", () => {
  // No code sends a reply notification. The confirmation mail uses the typed
  // address. The stored one is read only when a subscription ends, to cancel
  // the mail that still waits for it. Any other reader must be a sender, and a
  // sender may mail only a row with `confirmed = true AND ended_at IS NULL`.
  const END = "src/modules/comments/application/reply-subscription-end.ts";

  test("only the end of a subscription reads its stored address", () => {
    const readers: string[] = [];

    for (const pattern of ["src/**/*.{ts,astro}", "scripts/**/*.ts"]) {
      for (const file of new Glob(pattern).scanSync(".")) {
        const source = stripComments(read(file));
        const selected = (source.match(/`[^`]*`/g) ?? []).some((statement) =>
          /\bSELECT\b[\s\S]*\bsubscriber_email_encrypted\b/.test(statement)
        );

        if (selected || /\bdecryptSubscriberEmail\(/.test(source)) {
          readers.push(file);
        }
      }
    }

    expect(readers.sort()).toEqual([
      END,
      "src/modules/comments/domain/subscriber-crypto.ts"
    ]);
  });

  test("that reader cancels mail and cannot queue it", () => {
    const source = stripComments(read(END));

    expect(source).toContain("cancelQueuedDirectAddressMail(");
    expect(source).not.toMatch(/enqueue/i);
  });
});

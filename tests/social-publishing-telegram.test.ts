/**
 * The Telegram channel connector (Issue #1157, ADR-0152 E3 and TG9), without a
 * database: request shape, the rights check before every post, error
 * classification, uncertainty (no dedupe key), token redaction, the shared Bot
 * API builder, the channel registration rules of `channel_accounts`, the
 * flag-gated registry and credential composition.
 */
import { describe, expect, test } from "bun:test";

import {
  composePublishCredentialPort,
  composeVerificationCredentialPort
} from "../scripts/social-publishing-dispatch";
import { validateEnv } from "../scripts/validate-env";
import type {
  SsrfDenyReason,
  SsrfGuardResult
} from "../src/lib/auth/ssrf-guard";
import {
  BOT_TOKEN_PATTERN,
  buildBotApiUrl,
  parseBotApiEnvelope,
  redactBotApiText
} from "../src/modules/_shared/telegram-bot-api";
import {
  externalIdShapeOk,
  getProviderRow,
  cellGrantability
} from "../src/modules/channel-accounts/domain/provider-matrix";
import { isPublisherShape } from "../src/modules/channel-accounts/application/channel-account-port-adapter";
import { noPublishCredentialPort } from "../src/modules/social-publishing/application/social-publish-dispatch";
import type {
  SocialPublishContent,
  SocialPublishHttp,
  SocialPublishRequest
} from "../src/modules/social-publishing/domain/social-publish-adapter";
import { checkAdapterSupport } from "../src/modules/social-publishing/domain/social-publish-content";
import {
  CHANNEL_RIGHTS_VERDICTS,
  TELEGRAM_CHANNEL_ID,
  botUserIdOfToken,
  classifyChat,
  classifyChatMember
} from "../src/modules/social-publishing/domain/telegram-channel-rights";
import {
  builtInAdapter,
  createSocialAdapterRegistry
} from "../src/modules/social-publishing/infrastructure/social-adapter-registry";
import {
  TELEGRAM_CAPABILITIES,
  TELEGRAM_ERROR_CODES,
  classifySendResponse,
  createTelegramChannelAdapter,
  telegramChannelAdapter
} from "../src/modules/social-publishing/infrastructure/telegram-channel-adapter";
import {
  checkBotMembership,
  verifyChannelRights
} from "../src/modules/social-publishing/infrastructure/telegram-channel-rights";

const BOT_ID = 7_100_000_001;
const TOKEN = `${BOT_ID}:AAHkq3wzXyZ-fake-token-for-tests-0123456789`;
const CHANNEL = "-1001234567890";
const PUBLIC_CHANNEL = "@kalteng_news";

type Recorded = { url: string; method?: string; body?: string };

type Answer = SsrfGuardResult | (() => SsrfGuardResult);

/** Answers each call in order; records every URL and body. */
function scriptedHttp(
  answers: Answer[]
): SocialPublishHttp & { calls: Recorded[] } {
  const calls: Recorded[] = [];
  const http = (async (url, init) => {
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined
    });

    const next = answers[Math.min(calls.length - 1, answers.length - 1)]!;

    return typeof next === "function" ? next() : next;
  }) as SocialPublishHttp & { calls: Recorded[] };

  http.calls = calls;

  return http;
}

const tg = (status: number, body: unknown): SsrfGuardResult => ({
  ok: true,
  response: new Response(JSON.stringify(body), { status })
});
// A fresh Response each time: a body can be read once.
const okMember = (): SsrfGuardResult =>
  tg(200, {
    ok: true,
    result: { status: "administrator", can_post_messages: true }
  });
const sent = (messageId = 42) =>
  tg(200, { ok: true, result: { message_id: messageId } });
const fail = (reason: SsrfDenyReason) =>
  ({ ok: false, reason }) as SsrfGuardResult;

const TEXT: SocialPublishContent = {
  variant: "text",
  title: "Headline",
  caption: "A caption for the channel.",
  linkUrl: "https://cms.example/blog/a/headline",
  media: null
};
const IMAGE: SocialPublishContent = {
  variant: "image",
  title: "Headline",
  caption: "Photo caption.",
  linkUrl: null,
  media: {
    publicUrl: "https://cdn.example/m/1.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 1_000_000,
    altText: "A photo",
    creditLine: null
  }
};

function request(
  http: SocialPublishHttp,
  over: Partial<SocialPublishRequest> = {}
): SocialPublishRequest {
  return {
    tenantId: "a1157000-0000-4000-8000-00000000000a",
    accountId: "a1157000-0000-4000-8000-0000000000a1",
    provider: "telegram",
    accountKind: "channel",
    externalId: CHANNEL,
    credential: TOKEN,
    content: TEXT,
    idempotencyKey: "b".repeat(64),
    http,
    signal: new AbortController().signal,
    ...over
  };
}

const adapter = createTelegramChannelAdapter();

describe("request shape: rights first, then one post", () => {
  test("a text post is getChatMember then sendMessage, plain text, to the channel", async () => {
    const http = scriptedHttp([okMember(), sent(42)]);
    const outcome = await adapter.publish(request(http));

    expect(outcome).toEqual({ outcome: "published", externalPostId: "42" });
    expect(http.calls.map((call) => call.url)).toEqual([
      `https://api.telegram.org/bot${TOKEN}/getChatMember`,
      `https://api.telegram.org/bot${TOKEN}/sendMessage`
    ]);
    expect(JSON.parse(http.calls[0]!.body!)).toEqual({
      chat_id: CHANNEL,
      user_id: BOT_ID
    });

    const body = JSON.parse(http.calls[1]!.body!);

    expect(body).toEqual({
      chat_id: CHANNEL,
      text: "A caption for the channel.\nhttps://cms.example/blog/a/headline"
    });
    // Plain text: no markup mode can be injected through a caption.
    expect(body.parse_mode).toBeUndefined();
    // The token is only ever in the URL path, never in a body.
    expect(http.calls.every((call) => !call.body!.includes(TOKEN))).toBe(true);
  });

  test("a public channel gets a t.me link; a numeric one does not", async () => {
    expect(
      await adapter.publish(
        request(scriptedHttp([okMember(), sent(7)]), {
          externalId: PUBLIC_CHANNEL
        })
      )
    ).toEqual({
      outcome: "published",
      externalPostId: "7",
      externalPostUrl: "https://t.me/kalteng_news/7"
    });
  });

  test("a photo post is sendPhoto with the https URL and the caption", async () => {
    const http = scriptedHttp([okMember(), sent(9)]);

    expect(
      await adapter.publish(request(http, { content: IMAGE }))
    ).toMatchObject({ outcome: "published", externalPostId: "9" });
    expect(http.calls[1]!.url).toEndWith("/sendPhoto");
    expect(JSON.parse(http.calls[1]!.body!)).toEqual({
      chat_id: CHANNEL,
      photo: "https://cdn.example/m/1.jpg",
      caption: "Photo caption."
    });
  });

  test("a bad media snapshot, a variant mismatch and an over-long text never reach Telegram", async () => {
    for (const content of [
      {
        ...IMAGE,
        media: { ...IMAGE.media!, mimeType: "image/webp" }
      },
      {
        ...IMAGE,
        media: { ...IMAGE.media!, sizeBytes: 6 * 1024 * 1024 }
      },
      {
        ...IMAGE,
        media: { ...IMAGE.media!, publicUrl: "http://cdn.example/m/1.jpg" }
      }
    ]) {
      const http = scriptedHttp([okMember(), sent()]);

      expect(await adapter.publish(request(http, { content }))).toEqual({
        outcome: "rejected",
        errorCode: "TG_MEDIA_INVALID"
      });
      expect(http.calls).toEqual([]);
    }

    const mismatch = scriptedHttp([okMember(), sent()]);

    expect(
      await adapter.publish(
        request(mismatch, { content: { ...TEXT, variant: "video" } })
      )
    ).toEqual({ outcome: "rejected", errorCode: "TG_VARIANT_UNSUPPORTED" });
    expect(mismatch.calls).toEqual([]);

    const long = scriptedHttp([okMember(), sent()]);

    expect(
      await adapter.publish(
        request(long, {
          content: { ...TEXT, caption: "x".repeat(1100), linkUrl: null }
        })
      )
    ).toEqual({ outcome: "rejected", errorCode: "TG_CONTENT_REJECTED" });
    expect(long.calls).toEqual([]);
  });

  test("a bot, a group, a private chat id or a malformed id is never a destination", async () => {
    for (const over of [
      { accountKind: "bot", externalId: String(BOT_ID) },
      { accountKind: "channel", externalId: "-4001234567" },
      { accountKind: "channel", externalId: "123456789" },
      { accountKind: "channel", externalId: "@a" },
      { accountKind: "channel", externalId: `${CHANNEL}/../x` },
      { accountKind: "group", externalId: CHANNEL }
    ]) {
      const http = scriptedHttp([okMember(), sent()]);

      expect(await adapter.publish(request(http, over))).toEqual({
        outcome: "rejected",
        errorCode: "TG_CHAT_ID_INVALID"
      });
      expect(http.calls).toEqual([]);
    }
  });
});

describe("rights are re-verified at delivery (ADR-0152 TG9)", () => {
  const cases: [string, unknown][] = [
    ["a member", { status: "member" }],
    ["restricted", { status: "restricted" }],
    ["left", { status: "left" }],
    ["kicked", { status: "kicked" }],
    // A bot cannot own a channel: `creator` is not trusted either.
    ["a creator answer", { status: "creator" }],
    ["an administrator without can_post_messages", { status: "administrator" }],
    [
      "can_post_messages false",
      { status: "administrator", can_post_messages: false }
    ],
    [
      "can_post_messages as a string",
      { status: "administrator", can_post_messages: "true" }
    ]
  ];

  for (const [label, result] of cases) {
    test(`${label}: nothing is posted and the account must be re-verified`, async () => {
      const http = scriptedHttp([tg(200, { ok: true, result }), sent()]);

      expect(await adapter.publish(request(http))).toEqual({
        outcome: "needs_reauth",
        errorCode: "TG_ADMIN_RIGHTS_MISSING"
      });
      expect(http.calls).toHaveLength(1);
      expect(http.calls[0]!.url).toEndWith("/getChatMember");
    });
  }

  test("a channel Telegram will not show the bot (kicked, deleted, foreign id) is not posted to", async () => {
    for (const status of [400, 403]) {
      const http = scriptedHttp([
        tg(status, {
          ok: false,
          error_code: status,
          description: "Bad Request: chat not found"
        }),
        sent()
      ]);

      expect(await adapter.publish(request(http))).toEqual({
        outcome: "needs_reauth",
        errorCode: "TG_ADMIN_RIGHTS_MISSING"
      });
      expect(http.calls).toHaveLength(1);
    }
  });

  test("a revoked token (401, 404) needs re-authorisation, and nothing is posted", async () => {
    for (const status of [401, 404]) {
      const http = scriptedHttp([
        tg(status, {
          ok: false,
          error_code: status,
          description: "Unauthorized"
        }),
        sent()
      ]);

      expect(await adapter.publish(request(http))).toEqual({
        outcome: "needs_reauth",
        errorCode: "TG_TOKEN_INVALID"
      });
      expect(http.calls).toHaveLength(1);
    }
  });

  test("a token that is not token-shaped builds no URL and sends nothing", async () => {
    const http = scriptedHttp([okMember(), sent()]);

    expect(
      await adapter.publish(
        request(http, { credential: "../../evil/path:AAAA" })
      )
    ).toEqual({ outcome: "needs_reauth", errorCode: "TG_TOKEN_INVALID" });
    expect(http.calls).toEqual([]);
  });

  test("throttled or unreachable while ASKING backs off without posting, and is not an unknown outcome", async () => {
    const throttled = scriptedHttp([
      tg(429, {
        ok: false,
        error_code: 429,
        description: "Too Many Requests: retry after 31",
        parameters: { retry_after: 31 }
      }),
      sent()
    ]);

    expect(await adapter.publish(request(throttled))).toEqual({
      outcome: "rate_limited",
      errorCode: "TG_RIGHTS_CHECK_UNAVAILABLE",
      retryAfterSeconds: 31
    });
    expect(throttled.calls).toHaveLength(1);

    for (const answer of [
      fail("request_failed"),
      tg(502, { ok: false, error_code: 502, description: "Bad Gateway" })
    ]) {
      const http = scriptedHttp([answer, sent()]);
      const outcome = await adapter.publish(request(http));

      // `rate_limited`, not `retryable`: the dispatcher reads a `retryable`
      // after an ambiguous request as UNKNOWN, which would park a post that
      // was never sent.
      expect(outcome).toMatchObject({
        outcome: "rate_limited",
        errorCode: "TG_RIGHTS_CHECK_UNAVAILABLE"
      });
      expect(http.calls).toHaveLength(1);
    }
  });
});

describe("the post answer, classified (closed codes, never provider text)", () => {
  const parse = (status: number, body: unknown) =>
    parseBotApiEnvelope(status, JSON.stringify(body), (text) =>
      redactBotApiText(text, TOKEN)
    );

  test("ok with a message id is published; ok without one is UNKNOWN (the post may exist)", () => {
    expect(
      classifySendResponse(
        parse(200, { ok: true, result: { message_id: 5 } }),
        CHANNEL
      )
    ).toEqual({ outcome: "published", externalPostId: "5" });

    for (const result of [{}, { message_id: 0 }, { message_id: "5" }, null]) {
      expect(
        classifySendResponse(parse(200, { ok: true, result }), CHANNEL)
      ).toEqual({ outcome: "unknown", errorCode: "TG_RESPONSE_UNREADABLE" });
    }

    expect(
      classifySendResponse(
        parseBotApiEnvelope(200, "<html>proxy</html>", (t) => t),
        CHANNEL
      )
    ).toEqual({ outcome: "unknown", errorCode: "TG_RESPONSE_UNREADABLE" });
  });

  test("throttling carries retry_after, bounded; a 5xx is unknown, never a blind retry", () => {
    expect(
      classifySendResponse(
        parse(429, {
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 12 }
        }),
        CHANNEL
      )
    ).toEqual({
      outcome: "rate_limited",
      errorCode: "TG_RATE_LIMITED",
      retryAfterSeconds: 12
    });
    // An absurd retry_after is dropped by the parser, not honoured.
    expect(
      classifySendResponse(
        parse(429, {
          ok: false,
          error_code: 429,
          description: "x",
          parameters: { retry_after: 10_000_000 }
        }),
        CHANNEL
      )
    ).toEqual({ outcome: "rate_limited", errorCode: "TG_RATE_LIMITED" });

    for (const status of [500, 502, 503, 504]) {
      expect(
        classifySendResponse(
          parse(status, { ok: false, error_code: status, description: "x" }),
          CHANNEL
        )
      ).toEqual({ outcome: "unknown", errorCode: "TG_UPSTREAM_UNKNOWN" });
    }
  });

  test("a 400 is a rejection by what Telegram said about the content", () => {
    const rejected = (description: string, extra: object = {}) =>
      classifySendResponse(
        parse(400, { ok: false, error_code: 400, description, ...extra }),
        CHANNEL
      );

    expect(rejected("Bad Request: message is too long")).toEqual({
      outcome: "rejected",
      errorCode: "TG_CONTENT_REJECTED"
    });
    expect(rejected("Bad Request: failed to get HTTP URL content")).toEqual({
      outcome: "rejected",
      errorCode: "TG_MEDIA_REJECTED"
    });
    expect(
      rejected("Bad Request: group chat was upgraded to a supergroup chat", {
        parameters: { migrate_to_chat_id: -1009 }
      })
    ).toEqual({ outcome: "rejected", errorCode: "TG_CHAT_MIGRATED" });
    expect(rejected("Bad Request: anything else")).toEqual({
      outcome: "rejected",
      errorCode: "TG_REQUEST_REJECTED"
    });
    expect(rejected("Bad Request: chat not found")).toEqual({
      outcome: "needs_reauth",
      errorCode: "TG_ADMIN_RIGHTS_MISSING"
    });
  });

  test("403 and 401 are re-authorisation, not a rejection of the content", () => {
    expect(
      classifySendResponse(
        parse(403, {
          ok: false,
          error_code: 403,
          description: "Forbidden: bot was kicked from the channel chat"
        }),
        CHANNEL
      )
    ).toEqual({
      outcome: "needs_reauth",
      errorCode: "TG_ADMIN_RIGHTS_MISSING"
    });
    expect(
      classifySendResponse(
        parse(401, { ok: false, error_code: 401, description: "Unauthorized" }),
        CHANNEL
      )
    ).toEqual({ outcome: "needs_reauth", errorCode: "TG_TOKEN_INVALID" });
  });

  test("every code any path returns is in the adapter's closed list, and has the shape the dispatcher's sanitiser accepts", async () => {
    const outcomes = [
      ...[400, 401, 403, 404, 409, 429, 500].map((status) =>
        classifySendResponse(
          parse(status, { ok: false, error_code: status, description: "x" }),
          CHANNEL
        )
      ),
      await adapter.publish(request(scriptedHttp([fail("request_failed")]))),
      await adapter.publish(
        request(scriptedHttp([okMember(), fail("request_failed")]))
      ),
      await adapter.publish(
        request(scriptedHttp([okMember(), fail("blocked_address")]))
      ),
      await adapter.publish(
        request(scriptedHttp([okMember(), fail("too_many_redirects")]))
      )
    ];

    for (const outcome of outcomes) {
      if (outcome.outcome === "published") continue;

      expect(TELEGRAM_ERROR_CODES as readonly string[]).toContain(
        outcome.errorCode
      );
      // The shape the dispatcher's sanitiser accepts.
      expect(outcome.errorCode).toMatch(/^[A-Z][A-Z0-9_]{2,63}$/);
      expect(telegramChannelAdapter.errorCodes).toContain(outcome.errorCode);
    }
  });
});

describe("uncertainty: Telegram has no idempotency key", () => {
  test("the adapter declares no dedupe, so an unknown outcome waits for an operator", () => {
    expect(adapter.supportsIdempotencyKey).toBe(false);
  });

  test("a request that provably never left is retryable; one that may have been processed is unknown", async () => {
    for (const reason of [
      "invalid_url",
      "scheme_not_allowed",
      "credentials_in_url",
      "dns_resolution_failed",
      "blocked_address"
    ] as const) {
      expect(
        await adapter.publish(request(scriptedHttp([okMember(), fail(reason)])))
      ).toEqual({ outcome: "retryable", errorCode: "TG_NETWORK_NOT_SENT" });
    }

    for (const reason of [
      "request_failed",
      "response_too_large",
      "too_many_redirects"
    ] as const) {
      expect(
        await adapter.publish(request(scriptedHttp([okMember(), fail(reason)])))
      ).toEqual({ outcome: "unknown", errorCode: "TG_ANSWER_LOST" });
    }
  });

  test("an unreadable answer body after the request was sent is unknown", async () => {
    const broken = {
      ok: true,
      response: {
        status: 200,
        text: async () => {
          throw new Error("socket closed");
        }
      } as unknown as Response
    } as SsrfGuardResult;

    expect(
      await adapter.publish(request(scriptedHttp([okMember(), broken])))
    ).toEqual({ outcome: "unknown", errorCode: "TG_ANSWER_LOST" });
  });
});

describe("the token never leaves the client", () => {
  test("no outcome carries the token, the URL, the chat id or a provider sentence", async () => {
    const echo = tg(400, {
      ok: false,
      error_code: 400,
      description: `Bad Request: bot${TOKEN} cannot post to ${CHANNEL} (https://api.telegram.org/bot${TOKEN}/sendMessage)`
    });
    const outcomes = [
      await adapter.publish(request(scriptedHttp([okMember(), echo]))),
      await adapter.publish(request(scriptedHttp([echo]))),
      await adapter.publish(
        request(scriptedHttp([okMember(), fail("request_failed")]))
      )
    ];

    for (const outcome of outcomes) {
      const text = JSON.stringify(outcome);

      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("api.telegram.org");
      expect(text).not.toContain(CHANNEL);
      expect(text).not.toMatch(/\d{5,20}:[A-Za-z0-9_-]{30,}/);
    }
  });

  test("a description that echoes the URL is redacted before it is even classified", () => {
    const parsed = parseBotApiEnvelope(
      400,
      JSON.stringify({
        ok: false,
        error_code: 400,
        description: `failed: https://api.telegram.org/bot${TOKEN}/sendMessage chat ${CHANNEL}`
      }),
      (text) => redactBotApiText(text, TOKEN)
    );

    expect(parsed.kind).toBe("error");
    expect(JSON.stringify(parsed)).not.toContain(TOKEN);
    expect(JSON.stringify(parsed)).not.toContain(CHANNEL);
    // A token this process never held is stripped by its shape.
    expect(
      redactBotApiText("old 1234567:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA tail")
    ).not.toMatch(/AAAAAAAA/);
  });

  test("the URL is built only from a token of the exact shape, on the pinned host", () => {
    expect(buildBotApiUrl(TOKEN, "getMe")).toBe(
      `https://api.telegram.org/bot${TOKEN}/getMe`
    );

    for (const bad of [
      "",
      "abc",
      `${TOKEN}/../x`,
      `${TOKEN}@evil.example`,
      `evil.example/${TOKEN}`,
      `${TOKEN}\n`,
      "123:short"
    ]) {
      expect(buildBotApiUrl(bad, "getMe"), bad).toBeNull();
    }

    expect(BOT_TOKEN_PATTERN.test(TOKEN)).toBe(true);
    expect(botUserIdOfToken(TOKEN)).toBe(BOT_ID);
    expect(botUserIdOfToken("0:AAAA")).toBeNull();
  });
});

describe("the rights verdicts (E3)", () => {
  test("getChatMember: only an administrator that may post is OK", () => {
    expect(
      classifyChatMember({ status: "administrator", can_post_messages: true })
    ).toBe("OK");
    expect(classifyChatMember({ status: "administrator" })).toBe(
      "RIGHT_MISSING"
    );
    expect(classifyChatMember({ status: "member" })).toBe("NOT_ADMIN");
    expect(classifyChatMember(null)).toBe("NOT_ADMIN");
    expect(classifyChatMember("administrator")).toBe("NOT_ADMIN");
  });

  test("getChat: a channel only, and a numeric id must resolve to itself", () => {
    expect(classifyChat({ type: "channel", id: -1001234567890 }, CHANNEL)).toBe(
      "OK"
    );
    expect(classifyChat({ type: "channel", id: -1009999999999 }, CHANNEL)).toBe(
      "ID_MISMATCH"
    );
    expect(
      classifyChat({ type: "supergroup", id: -1001234567890 }, CHANNEL)
    ).toBe("NOT_A_CHANNEL");
    expect(classifyChat({ type: "private", id: 5 }, CHANNEL)).toBe(
      "NOT_A_CHANNEL"
    );
    expect(classifyChat({ type: "channel", id: -1005 }, PUBLIC_CHANNEL)).toBe(
      "OK"
    );
    expect(classifyChat(undefined, CHANNEL)).toBe("NOT_A_CHANNEL");
  });

  test("verifyChannelRights asks getChat then getChatMember, and stops at the first refusal", async () => {
    const ok = scriptedHttp([
      tg(200, { ok: true, result: { type: "channel", id: Number(CHANNEL) } }),
      okMember()
    ]);

    expect(await verifyChannelRights(ok, TOKEN, CHANNEL)).toEqual({
      kind: "verdict",
      verdict: "OK"
    });
    expect(ok.calls.map((call) => call.url.split("/").pop())).toEqual([
      "getChat",
      "getChatMember"
    ]);

    const group = scriptedHttp([
      tg(200, {
        ok: true,
        result: { type: "supergroup", id: Number(CHANNEL) }
      }),
      okMember()
    ]);

    expect(await verifyChannelRights(group, TOKEN, CHANNEL)).toEqual({
      kind: "verdict",
      verdict: "NOT_A_CHANNEL"
    });
    expect(group.calls).toHaveLength(1);

    const mismatch = scriptedHttp([
      tg(200, { ok: true, result: { type: "channel", id: -1009999999999 } }),
      okMember()
    ]);

    expect(await verifyChannelRights(mismatch, TOKEN, CHANNEL)).toEqual({
      kind: "verdict",
      verdict: "ID_MISMATCH"
    });

    const notAdmin = scriptedHttp([
      tg(200, { ok: true, result: { type: "channel", id: Number(CHANNEL) } }),
      tg(200, { ok: true, result: { status: "left" } })
    ]);

    expect(await verifyChannelRights(notAdmin, TOKEN, CHANNEL)).toEqual({
      kind: "verdict",
      verdict: "NOT_ADMIN"
    });
  });

  test("an unreachable chat, a rejected token and a malformed token are verdicts; an outage is not", async () => {
    expect(
      await verifyChannelRights(
        scriptedHttp([
          tg(400, { ok: false, error_code: 400, description: "chat not found" })
        ]),
        TOKEN,
        CHANNEL
      )
    ).toEqual({ kind: "verdict", verdict: "CHAT_UNREACHABLE" });
    expect(
      await verifyChannelRights(
        scriptedHttp([
          tg(401, { ok: false, error_code: 401, description: "Unauthorized" })
        ]),
        TOKEN,
        CHANNEL
      )
    ).toEqual({ kind: "verdict", verdict: "TOKEN_REJECTED" });

    const never = scriptedHttp([okMember()]);

    expect(await verifyChannelRights(never, "not-a-token", CHANNEL)).toEqual({
      kind: "verdict",
      verdict: "TOKEN_REJECTED"
    });
    expect(never.calls).toEqual([]);

    // An outage must never read as a verdict: a verdict degrades an account.
    for (const answer of [
      fail("request_failed"),
      tg(502, { ok: false, error_code: 502, description: "Bad Gateway" }),
      tg(500, { ok: false, error_code: 500, description: "x" }),
      tg(429, {
        ok: false,
        error_code: 429,
        description: "x",
        parameters: { retry_after: 9 }
      })
    ]) {
      const outage = await verifyChannelRights(
        scriptedHttp([answer]),
        TOKEN,
        CHANNEL
      );

      expect(outage.kind).toBe("unavailable");
    }
  });

  test("checkBotMembership is the single read the adapter makes", async () => {
    const http = scriptedHttp([okMember()]);

    expect(await checkBotMembership(http, TOKEN, CHANNEL)).toEqual({
      kind: "verdict",
      verdict: "OK"
    });
    expect(http.calls).toHaveLength(1);
  });

  test("the verdict vocabulary is the one the database function accepts", () => {
    const migration = Bun.file(
      "sql/570_awcms_social_dispatch_telegram_channel.sql"
    );

    return migration.text().then((sql) => {
      const listed = [
        ...sql
          .slice(
            sql.indexOf("p_verdict NOT IN ("),
            sql.indexOf(") THEN", sql.indexOf("p_verdict NOT IN ("))
          )
          .matchAll(/'([A-Z_]+)'/g)
      ].map((match) => match[1]);

      expect(listed).toEqual([...CHANNEL_RIGHTS_VERDICTS]);
    });
  });
});

describe("channel registration (channel_accounts)", () => {
  test("a Telegram channel is a child of a bot; a bot is not a publisher", () => {
    const row = getProviderRow("telegram")!;

    expect(row.kinds.channel).toEqual({ parentKind: "bot" });
    expect(row.kinds.bot!.denied).toEqual(["publish"]);
    expect(isPublisherShape("telegram", "channel")).toBe(true);
    expect(isPublisherShape("telegram", "bot")).toBe(false);
    expect(cellGrantability("telegram", "bot", "publish")).toEqual({
      grantable: false,
      code: "PROVIDER_NOT_OFFERED"
    });
    expect(cellGrantability("telegram", "channel", "publish")).toEqual({
      grantable: true,
      requiresContractEvidence: false
    });
    // The bot keeps what it had.
    expect(cellGrantability("telegram", "bot", "dm").grantable).toBe(true);
    expect(cellGrantability("telegram", "bot", "inbound").grantable).toBe(true);
  });

  test("the adapter's channel id shape is the registry's", () => {
    for (const id of [
      "-1001234567890",
      "@kalteng_news",
      "@a",
      "7100000001",
      "-4001234567",
      "@1abc",
      "-100123"
    ]) {
      expect(TELEGRAM_CHANNEL_ID.test(id), id).toBe(
        externalIdShapeOk("telegram", "channel", id)
      );
    }
  });

  test("the verification SQL's provider matrix version is the code's", async () => {
    const { PROVIDER_MATRIX_VERSION } =
      await import("../src/modules/channel-accounts/domain/provider-matrix");
    const sql = await Bun.file(
      "sql/570_awcms_social_dispatch_telegram_channel.sql"
    ).text();

    expect(sql).toContain(`         ${PROVIDER_MATRIX_VERSION}, now())`);
  });
});

describe("the switch: registry, capabilities and credential composition (default OFF)", () => {
  const ON = {
    SOCIAL_PUBLISHING_ENABLED: "true",
    SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "true"
  } as unknown as NodeJS.ProcessEnv;

  test("no Telegram adapter unless both switches are exactly true", () => {
    expect(builtInAdapter("telegram", {} as NodeJS.ProcessEnv)).toBeNull();
    expect(
      builtInAdapter("telegram", {
        SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "true"
      } as unknown as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(
      builtInAdapter("telegram", {
        ...ON,
        SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "1"
      } as unknown as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(builtInAdapter("telegram", ON)).toBe(telegramChannelAdapter);
    // Facebook's switch does not turn Telegram on, nor the reverse.
    expect(
      builtInAdapter("telegram", {
        SOCIAL_PUBLISHING_ENABLED: "true",
        SOCIAL_PUBLISHING_FACEBOOK_ENABLED: "true"
      } as unknown as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(builtInAdapter("facebook", ON)).toBeNull();
  });

  test("the adapter passes the registry's admission and a ceiling, never a grant", () => {
    expect(() =>
      createSocialAdapterRegistry([telegramChannelAdapter])
    ).not.toThrow();

    const base = {
      variant: "text" as const,
      caption: "ok",
      linkUrl: null,
      media: null
    };

    expect(checkAdapterSupport(TELEGRAM_CAPABILITIES, base)).toEqual({
      ok: true
    });
    expect(
      checkAdapterSupport(TELEGRAM_CAPABILITIES, {
        ...base,
        caption: "x".repeat(1025)
      })
    ).toEqual({ ok: false, code: "CONTENT_TOO_LONG" });
    expect(
      checkAdapterSupport(TELEGRAM_CAPABILITIES, { ...base, variant: "video" })
    ).toEqual({ ok: false, code: "VARIANT_UNSUPPORTED" });
    expect(
      checkAdapterSupport(TELEGRAM_CAPABILITIES, {
        ...base,
        variant: "image",
        media: {
          mimeType: "image/webp",
          sizeBytes: 10,
          publicUrl: "https://cdn.example/a.webp",
          altText: null,
          creditLine: null,
          rightsStatus: "verified"
        } as never
      })
    ).toEqual({ ok: false, code: "MEDIA_TYPE_UNSUPPORTED" });
  });

  test("the dispatcher is composed with the refusing credential ports unless the connector is on", async () => {
    expect(composePublishCredentialPort({} as NodeJS.ProcessEnv)).toBe(
      noPublishCredentialPort
    );
    expect(
      composePublishCredentialPort({
        SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "true"
      } as unknown as NodeJS.ProcessEnv)
    ).toBe(noPublishCredentialPort);
    expect(composePublishCredentialPort(ON)).not.toBe(noPublishCredentialPort);

    const off = composeVerificationCredentialPort({} as NodeJS.ProcessEnv);

    expect(
      await off.resolvePublishVerificationCredential({} as never, {
        tenantId: "t",
        accountId: "a"
      })
    ).toEqual({ ok: false, reason: "CREDENTIAL_UNAVAILABLE" });
    expect(Object.keys(composeVerificationCredentialPort(ON))).toEqual([
      "resolvePublishVerificationCredential"
    ]);
  });

  test("config:validate refuses the Telegram switch without the module switch", () => {
    const problems = validateEnv({
      DATABASE_URL: "postgres://awcms_app:s@db:5432/awcms",
      APP_URL: "https://cms.example",
      SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "true"
    });

    expect(
      problems.some((problem) =>
        problem.startsWith("SOCIAL_PUBLISHING_TELEGRAM_ENABLED=true")
      )
    ).toBe(true);
  });
});

describe("the verification pass has a wall-clock budget (audit LOW-3)", () => {
  const defaultBudget = 20_000;

  test("the budget reads a bounded integer and never falls back to unbounded", async () => {
    const { telegramVerifyBudgetMs } =
      await import("../src/modules/social-publishing/domain/social-publishing-constants");
    const env = (value?: string) =>
      ({
        SOCIAL_PUBLISHING_TELEGRAM_VERIFY_BUDGET_SECONDS: value
      }) as unknown as NodeJS.ProcessEnv;

    expect(telegramVerifyBudgetMs(env())).toBe(defaultBudget);
    expect(telegramVerifyBudgetMs(env("30"))).toBe(30_000);
    expect(telegramVerifyBudgetMs(env("5"))).toBe(5_000);
    expect(telegramVerifyBudgetMs(env("120"))).toBe(120_000);

    for (const bad of [
      "",
      " ",
      "0",
      "4",
      "121",
      "99999",
      "-5",
      "1e3",
      "abc",
      "20s"
    ]) {
      expect(telegramVerifyBudgetMs(env(bad)), bad).toBe(defaultBudget);
    }
  });

  test("config:validate refuses a budget under 5", () => {
    const problems = validateEnv({
      DATABASE_URL: "postgres://awcms_app:s@db:5432/awcms",
      APP_URL: "https://cms.example",
      SOCIAL_PUBLISHING_TELEGRAM_VERIFY_BUDGET_SECONDS: "1"
    });

    expect(
      problems.some((problem) =>
        problem.includes("SOCIAL_PUBLISHING_TELEGRAM_VERIFY_BUDGET_SECONDS")
      )
    ).toBe(true);
  });
});

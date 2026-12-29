/**
 * The Instagram Professional connector (Issue #1147), without a database and
 * against a FAKE Graph (no network, no real account): the request sequence and
 * shapes of the publish adapter, the identity check that binds an account to
 * its credential, outcome classification (before `media_publish` nothing is
 * public, at it a lost answer is unknown), the token exchange and refresh, the
 * authorisation URL, the switches and the Q10 production gate, and the
 * placement of the app secret.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  socialAppSecretPlacementProblems,
  socialInstagramConnectorProblems,
  validateEnv
} from "../scripts/validate-env";
import { composePublishCredentialPort } from "../scripts/social-publishing-dispatch";
import { traceImports } from "../scripts/lib/job-import-graph";
import type { SsrfGuardResult } from "../src/lib/auth/ssrf-guard";
import { mintingAuthorityNamesIn } from "../src/lib/security/minting-authority-placement";
import { PROVIDER_CALL_TIMEOUT_MS } from "../src/modules/social-publishing/domain/social-publishing-constants";
import { INSTAGRAM_MAX_EXPIRES_IN_SECONDS } from "../src/modules/social-publishing/infrastructure/instagram-token-exchange";
import { noPublishCredentialPort } from "../src/modules/social-publishing/application/social-publish-dispatch";
import type {
  SocialPublishContent,
  SocialPublishHttp,
  SocialPublishRequest
} from "../src/modules/social-publishing/domain/social-publish-adapter";
import { checkAdapterSupport } from "../src/modules/social-publishing/domain/social-publish-content";
import { acceptExternalPostId } from "../src/modules/social-publishing/domain/social-publish-post-reference";
import {
  isSocialPublishCredentialPathEnabled,
  isSocialPublishingInstagramEnabled
} from "../src/modules/social-publishing/domain/social-publishing-constants";
import {
  INSTAGRAM_CAPABILITIES,
  INSTAGRAM_ERROR_CODES,
  INSTAGRAM_PREPARE_BUDGET_MS,
  INSTAGRAM_PUBLISH_RESERVE_MS,
  classifyInstagramError,
  createInstagramPublishingAdapter,
  instagramPublishingAdapter
} from "../src/modules/social-publishing/infrastructure/instagram-publishing-adapter";
import {
  INSTAGRAM_OAUTH_SCOPES,
  createInstagramOAuthAdapter
} from "../src/modules/social-publishing/infrastructure/instagram-oauth";
import {
  clearChannelOAuthAdaptersForTests,
  channelOAuthScopesAcceptable,
  getChannelOAuthAdapter,
  registerChannelOAuthAdapter
} from "../src/modules/channel-accounts/application/oauth-adapter-registry";
import {
  composeChannelOAuthAdapters,
  installSocialChannelOAuthAdaptersFromEnv
} from "../src/modules/social-publishing/infrastructure/social-oauth-adapters";
import {
  INSTAGRAM_EXCHANGE_FAILURE_CODES,
  createInstagramTokenExchanger
} from "../src/modules/social-publishing/infrastructure/instagram-token-exchange";
import {
  INSTAGRAM_REFRESH_FAILURE_CODES,
  createInstagramTokenRefresher,
  instagramRefresherFactory
} from "../src/modules/social-publishing/infrastructure/instagram-token-refresh";
import {
  builtInAdapter,
  createSocialAdapterRegistry,
  socialAdapterRegistry
} from "../src/modules/social-publishing/infrastructure/social-adapter-registry";
import { composeTokenExchangers } from "../src/modules/social-publishing/infrastructure/social-token-exchangers";
import {
  TOKEN_REFRESHER_FACTORIES,
  composeTokenRefreshers
} from "../src/modules/social-publishing/infrastructure/social-token-refreshers";
import { buildAdapterHttp } from "../src/modules/social-publishing/application/social-publish-dispatch";
import {
  exchangeFailureCodesProblem,
  RESERVED_EXCHANGE_FAILURE_CODES
} from "../src/modules/channel-accounts/domain/channel-token-exchange";
import { failureCodesProblem } from "../src/modules/channel-accounts/domain/channel-token-refresh";

const IG_ID = "17841400000000001";
const TOKEN = "test-instagram-token-not-a-secret-0001";
const OTHER_TOKEN = "test-instagram-token-not-a-secret-0002";

type Recorded = {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
};

type Answer = SsrfGuardResult | (() => SsrfGuardResult);

const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): SsrfGuardResult => ({
  ok: true,
  response: new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  })
});

/**
 * A scripted Graph: each route (`METHOD /path`, query ignored) answers from a
 * queue; the last answer repeats. An unscripted route is a test failure.
 */
function fakeGraph(routes: Record<string, Answer[]>) {
  const calls: Recorded[] = [];
  const cursor = new Map<string, number>();
  const http = (async (url, init) => {
    const parsed = new URL(url);
    const key = `${init?.method ?? "GET"} ${parsed.pathname}`;
    const queue = routes[key];

    calls.push({
      method: init?.method ?? "GET",
      url,
      path: parsed.pathname,
      headers: init?.headers ?? {},
      body: typeof init?.body === "string" ? init.body : undefined
    });

    if (!queue) throw new Error(`unscripted Graph call ${key}`);

    const at = cursor.get(key) ?? 0;

    cursor.set(key, at + 1);

    const answer = queue[Math.min(at, queue.length - 1)]!;

    if (typeof answer === "function") return answer();

    // A repeated answer is read more than once: hand out a clone each time.
    return answer.ok ? { ok: true, response: answer.response.clone() } : answer;
  }) as SocialPublishHttp & { calls: Recorded[] };

  http.calls = calls;

  return http;
}

const ME = `GET /v27.0/me`;
const CREATE = `POST /v27.0/${IG_ID}/media`;
const CONTAINER = "GET /v27.0/17900000000000002";
const PUBLISH = `POST /v27.0/${IG_ID}/media_publish`;

const meOk = (userId = IG_ID, type = "BUSINESS") =>
  json(200, { data: [{ user_id: userId, account_type: type }] });
const created = () => json(200, { id: "17900000000000002" });
const finished = () => json(200, { status_code: "FINISHED" });
const inProgress = () => json(200, { status_code: "IN_PROGRESS" });
const publishedOk = () => json(200, { id: "17900000000000003" });

const IMAGE: SocialPublishContent = {
  variant: "image",
  title: "Headline",
  caption: "Photo caption.",
  linkUrl: "https://cms.example/blog/a/headline",
  media: {
    publicUrl: "https://cdn.example/m/1.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 1_000_000,
    altText: "A photo of the harbour",
    creditLine: "Studio"
  }
};

const noWait = { sleep: async () => undefined };

function request(
  http: SocialPublishHttp,
  over: Partial<SocialPublishRequest> = {}
): SocialPublishRequest {
  return {
    tenantId: "a1147000-0000-4000-8000-00000000000a",
    accountId: "a1147000-0000-4000-8000-0000000000a1",
    provider: "instagram",
    accountKind: "professional_account",
    externalId: IG_ID,
    credential: TOKEN,
    content: IMAGE,
    idempotencyKey: "a".repeat(64),
    http,
    signal: new AbortController().signal,
    ...over
  };
}

const adapter = createInstagramPublishingAdapter(noWait);

describe("the publish sequence against a fake Graph", () => {
  test("identity, container, status, publish: the token only in the Authorization header, JSON bodies, no URL stored", async () => {
    const http = fakeGraph({
      [ME]: [meOk()],
      [CREATE]: [created()],
      [CONTAINER]: [inProgress(), finished()],
      [PUBLISH]: [publishedOk()]
    });
    const outcome = await adapter.publish(request(http));

    expect(outcome).toEqual({
      outcome: "published",
      externalPostId: "17900000000000003"
    });
    expect(http.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      ME,
      CREATE,
      CONTAINER,
      CONTAINER,
      PUBLISH
    ]);

    for (const call of http.calls) {
      expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.url).not.toContain(TOKEN);
      expect(call.body ?? "").not.toContain(TOKEN);
      expect(new URL(call.url).origin).toBe("https://graph.instagram.com");
    }

    const create = http.calls[1]!;

    expect(create.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(create.body!)).toEqual({
      image_url: "https://cdn.example/m/1.jpg",
      // The link rides in the caption: Instagram has no link field.
      caption: "Photo caption.\nhttps://cms.example/blog/a/headline"
    });
    expect(JSON.parse(http.calls[4]!.body!)).toEqual({
      creation_id: "17900000000000002"
    });
    expect(new URL(http.calls[0]!.url).searchParams.get("fields")).toBe(
      "user_id,account_type"
    );
    expect(new URL(http.calls[2]!.url).searchParams.get("fields")).toBe(
      "status_code"
    );
  });

  test("a flat identity answer and a Media_Creator account are accepted (creator and business differ in nothing publishing needs)", async () => {
    for (const body of [
      { user_id: IG_ID, account_type: "MEDIA_CREATOR" },
      { data: [{ user_id: IG_ID, account_type: "Media_Creator" }] },
      { data: [{ user_id: IG_ID, account_type: "Business" }] }
    ]) {
      const http = fakeGraph({
        [ME]: [json(200, body)],
        [CREATE]: [created()],
        [CONTAINER]: [finished()],
        [PUBLISH]: [publishedOk()]
      });

      expect(await adapter.publish(request(http))).toMatchObject({
        outcome: "published"
      });
    }
  });

  test("two accounts of one tenant publish with THEIR OWN token to THEIR OWN id, and a token of another account is refused before anything is created", async () => {
    const SECOND = "17841400000000002";
    const second = fakeGraph({
      [ME]: [meOk(SECOND, "MEDIA_CREATOR")],
      [`POST /v27.0/${SECOND}/media`]: [created()],
      [CONTAINER]: [finished()],
      [`POST /v27.0/${SECOND}/media_publish`]: [publishedOk()]
    });

    expect(
      await adapter.publish(
        request(second, { externalId: SECOND, credential: OTHER_TOKEN })
      )
    ).toMatchObject({ outcome: "published" });
    expect(
      second.calls.every((c) =>
        (c.headers.Authorization ?? "").endsWith(OTHER_TOKEN)
      )
    ).toBe(true);
    expect(second.calls.some((c) => c.path.includes(IG_ID))).toBe(false);

    // The wrong Instagram account: the token answers as another user.
    const wrong = fakeGraph({ [ME]: [meOk(SECOND)] });

    expect(await adapter.publish(request(wrong))).toEqual({
      outcome: "needs_reauth",
      errorCode: "IG_ACCOUNT_MISMATCH"
    });
    expect(wrong.calls).toHaveLength(1);
  });

  test("an account that is not Professional, or whose identity cannot be read, publishes nothing", async () => {
    for (const [answer, expected] of [
      [
        meOk(IG_ID, "PERSONAL"),
        { outcome: "needs_reauth", errorCode: "IG_ACCOUNT_NOT_PROFESSIONAL" }
      ],
      [
        json(200, { data: [{ user_id: IG_ID }] }),
        { outcome: "retryable", errorCode: "IG_RESPONSE_UNREADABLE" }
      ],
      [
        json(200, { data: [{ user_id: "0123", account_type: "BUSINESS" }] }),
        { outcome: "retryable", errorCode: "IG_RESPONSE_UNREADABLE" }
      ],
      [
        json(200, ["nope"]),
        { outcome: "retryable", errorCode: "IG_RESPONSE_UNREADABLE" }
      ]
    ] as const) {
      const http = fakeGraph({ [ME]: [answer] });

      expect(await adapter.publish(request(http))).toEqual(expected);
      expect(http.calls).toHaveLength(1);
    }
  });

  test("content Instagram cannot carry, and an unsafe account id, are refused before any call", async () => {
    const http = fakeGraph({});
    const cases: [Partial<SocialPublishRequest>, string][] = [
      [
        { content: { ...IMAGE, variant: "text", media: null } },
        "IG_VARIANT_UNSUPPORTED"
      ],
      [
        {
          content: {
            ...IMAGE,
            media: { ...IMAGE.media!, mimeType: "image/png" }
          }
        },
        "IG_MEDIA_INVALID"
      ],
      [
        {
          content: {
            ...IMAGE,
            media: { ...IMAGE.media!, sizeBytes: 9_000_000 }
          }
        },
        "IG_MEDIA_INVALID"
      ],
      [
        {
          content: {
            ...IMAGE,
            media: { ...IMAGE.media!, publicUrl: "http://cdn.example/a.jpg" }
          }
        },
        "IG_MEDIA_INVALID"
      ],
      [{ externalId: "17841/../me" }, "IG_ACCOUNT_ID_INVALID"],
      [{ externalId: "0123" }, "IG_ACCOUNT_ID_INVALID"]
    ];

    for (const [over, code] of cases) {
      expect(await adapter.publish(request(http, over))).toEqual({
        outcome: "rejected",
        errorCode: code
      });
    }

    expect(http.calls).toHaveLength(0);
  });
});

describe("outcomes: nothing is public before media_publish", () => {
  test("a container that never finishes inside the budget is retryable, and nothing was published", async () => {
    let clock = 0;
    const slow = createInstagramPublishingAdapter({
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      prepareBudgetMs: 5000
    });
    const http = fakeGraph({
      [ME]: [meOk()],
      [CREATE]: [created()],
      [CONTAINER]: [inProgress()]
    });

    expect(await slow.publish(request(http))).toEqual({
      outcome: "retryable",
      errorCode: "IG_CONTAINER_NOT_READY"
    });
    expect(http.calls.some((c) => c.path.endsWith("media_publish"))).toBe(
      false
    );
    // 1 s + 2 s of waiting fit a 5 s budget; the third wait does not.
    expect(
      http.calls.filter((c) => c.path.includes("17900000000000002"))
    ).toHaveLength(2);
  });

  test("a container in ERROR or EXPIRED is rejected, never published", async () => {
    for (const status_code of ["ERROR", "EXPIRED"]) {
      const http = fakeGraph({
        [ME]: [meOk()],
        [CREATE]: [created()],
        [CONTAINER]: [json(200, { status_code })]
      });

      expect(await adapter.publish(request(http))).toEqual({
        outcome: "rejected",
        errorCode: "IG_MEDIA_REJECTED"
      });
      expect(http.calls.some((c) => c.path.endsWith("media_publish"))).toBe(
        false
      );
    }
  });

  test("an unknown status value, or a container id that is not a number, is unreadable and retryable", async () => {
    const odd = fakeGraph({
      [ME]: [meOk()],
      [CREATE]: [created()],
      [CONTAINER]: [json(200, { status_code: "PUBLISHED" })]
    });

    expect(await adapter.publish(request(odd))).toEqual({
      outcome: "retryable",
      errorCode: "IG_RESPONSE_UNREADABLE"
    });

    const bad = fakeGraph({
      [ME]: [meOk()],
      [CREATE]: [json(200, { id: "../me" })]
    });

    expect(await adapter.publish(request(bad))).toEqual({
      outcome: "retryable",
      errorCode: "IG_RESPONSE_UNREADABLE"
    });
  });

  test("a lost answer or a 5xx BEFORE media_publish is retryable; AT media_publish it is unknown (no dedupe key)", async () => {
    const lostAtCreate = fakeGraph({
      [ME]: [meOk()],
      [CREATE]: [{ ok: false, reason: "request_failed" }]
    });

    expect(await adapter.publish(request(lostAtCreate))).toEqual({
      outcome: "retryable",
      errorCode: "IG_ANSWER_LOST"
    });

    for (const answer of [
      { ok: false, reason: "request_failed" } as SsrfGuardResult,
      json(502, "gateway"),
      json(500, { error: { code: 1 } }),
      json(200, { nothing: true })
    ]) {
      const http = fakeGraph({
        [ME]: [meOk()],
        [CREATE]: [created()],
        [CONTAINER]: [finished()],
        [PUBLISH]: [answer]
      });
      const outcome = await adapter.publish(request(http));

      expect(outcome.outcome).toBe("unknown");
    }

    expect(adapter.supportsIdempotencyKey).toBe(false);
  });

  test("a request that provably never left is retryable at every step", async () => {
    for (const reason of [
      "invalid_url",
      "blocked_address",
      "dns_resolution_failed",
      "scheme_not_allowed"
    ] as const) {
      expect(
        await adapter.publish(
          request(fakeGraph({ [ME]: [{ ok: false, reason }] }))
        )
      ).toEqual({ outcome: "retryable", errorCode: "IG_NETWORK_NOT_SENT" });
    }
  });

  test("an aborted call stops preparing and publishes nothing", async () => {
    const controller = new AbortController();
    const http = fakeGraph({
      [ME]: [meOk()],
      [CREATE]: [
        () => {
          controller.abort();

          return created();
        }
      ]
    });

    expect(
      await adapter.publish(request(http, { signal: controller.signal }))
    ).toEqual({ outcome: "retryable", errorCode: "IG_CONTAINER_NOT_READY" });
    expect(http.calls.some((c) => c.path.endsWith("media_publish"))).toBe(
      false
    );
  });
});

describe("error classification", () => {
  const err = (code: number, subcode?: number, transient = false) => ({
    error: {
      code,
      ...(subcode === undefined ? {} : { error_subcode: subcode }),
      ...(transient ? { is_transient: true } : {}),
      message: "EAAG-should-never-be-kept"
    }
  });

  test("token and permission failures need a person; throttling waits; policy and parameters are rejected", () => {
    expect(classifyInstagramError("publish", 400, err(190), null)).toEqual({
      outcome: "needs_reauth",
      errorCode: "IG_TOKEN_INVALID"
    });
    expect(classifyInstagramError("publish", 400, err(100, 463), null)).toEqual(
      {
        outcome: "needs_reauth",
        errorCode: "IG_TOKEN_INVALID"
      }
    );
    expect(classifyInstagramError("publish", 403, err(10), null)).toEqual({
      outcome: "needs_reauth",
      errorCode: "IG_PERMISSION_DENIED"
    });
    expect(classifyInstagramError("publish", 400, err(230), null)).toEqual({
      outcome: "needs_reauth",
      errorCode: "IG_PERMISSION_DENIED"
    });

    for (const code of [4, 17, 32, 341, 613, 80001, 80002]) {
      expect(classifyInstagramError("publish", 400, err(code), null)).toEqual({
        outcome: "rate_limited",
        errorCode: "IG_RATE_LIMITED"
      });
    }

    expect(classifyInstagramError("publish", 429, null, null)).toEqual({
      outcome: "rate_limited",
      errorCode: "IG_RATE_LIMITED"
    });
    expect(
      classifyInstagramError(
        "publish",
        400,
        err(80002),
        JSON.stringify({
          "1000": [{ estimated_time_to_regain_access: 7 }]
        })
      )
    ).toEqual({
      outcome: "rate_limited",
      errorCode: "IG_RATE_LIMITED",
      retryAfterSeconds: 7 * 60
    });
    expect(classifyInstagramError("publish", 400, err(368), null)).toEqual({
      outcome: "rejected",
      errorCode: "IG_POLICY_BLOCK"
    });
    expect(classifyInstagramError("container", 400, err(100), null)).toEqual({
      outcome: "rejected",
      errorCode: "IG_INVALID_PARAMETER"
    });
    expect(classifyInstagramError("container", 404, null, null)).toEqual({
      outcome: "rejected",
      errorCode: "IG_REQUEST_REJECTED"
    });
  });

  test("code 2 is retryable only on a transient 503, otherwise unknown at publish and retryable before it", () => {
    expect(
      classifyInstagramError("publish", 503, err(2, undefined, true), null)
    ).toEqual({
      outcome: "retryable",
      errorCode: "IG_TEMPORARY_OUTAGE"
    });
    expect(classifyInstagramError("publish", 500, err(2), null)).toEqual({
      outcome: "unknown",
      errorCode: "IG_TEMPORARY_OUTAGE"
    });
    expect(classifyInstagramError("container", 500, err(2), null)).toEqual({
      outcome: "retryable",
      errorCode: "IG_TEMPORARY_OUTAGE"
    });
  });

  test("no Graph message, token or trace ever becomes a code", () => {
    const codes = new Set<string>(INSTAGRAM_ERROR_CODES);

    for (const stage of [
      "identity",
      "container",
      "status",
      "publish"
    ] as const) {
      for (const status of [200, 400, 401, 403, 404, 429, 500, 503]) {
        for (const code of [1, 2, 4, 10, 100, 190, 230, 368, 613, 99999]) {
          const outcome = classifyInstagramError(
            stage,
            status,
            err(code),
            null
          );

          if ("errorCode" in outcome) {
            expect(codes.has(outcome.errorCode)).toBe(true);
            expect(outcome.errorCode).not.toContain("EAAG");
          }
        }
      }
    }
  });
});

describe("what the connector declares to the engine", () => {
  test("capabilities: image only, JPEG only, and enqueue refuses the rest instead of downgrading", () => {
    expect(INSTAGRAM_CAPABILITIES.variants).toEqual(["image"]);
    expect(INSTAGRAM_CAPABILITIES.imageMimeTypes).toEqual(["image/jpeg"]);

    const base = {
      variant: "image" as const,
      title: "t",
      caption: "c",
      linkUrl: null,
      media: {
        publicUrl: "https://cdn.example/a.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 100,
        altText: null,
        creditLine: null
      }
    };

    const check = (content: typeof base | Record<string, unknown>) =>
      checkAdapterSupport(
        INSTAGRAM_CAPABILITIES,
        content as Parameters<typeof checkAdapterSupport>[1]
      );

    expect(check(base)).toEqual({ ok: true });
    expect(check({ ...base, variant: "text", media: null }).ok).toBe(false);
    expect(
      check({ ...base, media: { ...base.media, mimeType: "image/png" } }).ok
    ).toBe(false);
    expect(check({ ...base, caption: "x".repeat(2201) }).ok).toBe(false);
  });

  test("post ids: a media id is accepted, anything else is not, and no URL is stored", () => {
    expect(
      acceptExternalPostId(
        instagramPublishingAdapter.externalPostIdPattern,
        "17900000000000003"
      )
    ).toBe("17900000000000003");
    expect(
      acceptExternalPostId(
        instagramPublishingAdapter.externalPostIdPattern,
        "123_456"
      )
    ).toBeNull();
    expect(instagramPublishingAdapter.postUrlHosts).toEqual([]);
  });

  test("the registry admits it", () => {
    expect(() =>
      createSocialAdapterRegistry([instagramPublishingAdapter])
    ).not.toThrow();
  });
});

describe("SSRF and redirects through the real ssrfSafeFetch client", () => {
  test("a Graph origin on an internal address is blocked before anything is sent", async () => {
    const blocked = createInstagramPublishingAdapter({
      graphOrigin: "https://127.0.0.1",
      ...noWait
    });

    expect(
      await blocked.publish(request(buildAdapterHttp({} as NodeJS.ProcessEnv)))
    ).toEqual({ outcome: "retryable", errorCode: "IG_NETWORK_NOT_SENT" });
  });

  test("against a fake server: published; a redirect is not followed and the token never reaches the target", async () => {
    const seenByTarget: (string | null)[] = [];
    const target = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(incoming) {
        seenByTarget.push(incoming.headers.get("authorization"));

        return new Response("stolen");
      }
    });
    let redirect = false;
    const graph = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(incoming) {
        const path = new URL(incoming.url).pathname;

        if (redirect) {
          return new Response(null, {
            status: 307,
            headers: { location: `http://127.0.0.1:${target.port}/steal` }
          });
        }

        if (path.endsWith("/me")) {
          return Response.json({
            data: [{ user_id: IG_ID, account_type: "BUSINESS" }]
          });
        }

        if (path.endsWith("/media")) {
          return Response.json({ id: "17900000000000002" });
        }

        if (path.endsWith("/17900000000000002")) {
          return Response.json({ status_code: "FINISHED" });
        }

        return Response.json({ id: "17900000000000003" });
      }
    });
    const env = {
      AUTH_SSO_ALLOW_INSECURE_HOSTS: [graph, target]
        .map((server) => `127.0.0.1:${server.port}`)
        .join(",")
    } as unknown as NodeJS.ProcessEnv;
    const local = createInstagramPublishingAdapter({
      graphOrigin: `http://127.0.0.1:${graph.port}`,
      ...noWait
    });

    try {
      expect(await local.publish(request(buildAdapterHttp(env)))).toMatchObject(
        {
          outcome: "published",
          externalPostId: "17900000000000003"
        }
      );

      redirect = true;

      // The very first call is redirected: it is a lost answer, retryable
      // because nothing had been created yet, and the token went nowhere.
      expect(await local.publish(request(buildAdapterHttp(env)))).toEqual({
        outcome: "retryable",
        errorCode: "IG_ANSWER_LOST"
      });
      expect(seenByTarget).toEqual([]);
    } finally {
      graph.stop(true);
      target.stop(true);
    }
  });
});

describe("the switches and the Q10 production gate (default OFF)", () => {
  const ON = {
    SOCIAL_PUBLISHING_ENABLED: "true",
    SOCIAL_PUBLISHING_INSTAGRAM_ENABLED: "true",
    APP_ENV: "development"
  } as unknown as NodeJS.ProcessEnv;

  test("no Instagram adapter unless both switches are true AND the deployment is explicitly non-production", () => {
    expect(builtInAdapter("instagram", {} as NodeJS.ProcessEnv)).toBeNull();
    expect(
      builtInAdapter("instagram", {
        SOCIAL_PUBLISHING_INSTAGRAM_ENABLED: "true",
        APP_ENV: "development"
      } as unknown as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(
      builtInAdapter("instagram", {
        ...ON,
        SOCIAL_PUBLISHING_INSTAGRAM_ENABLED: "1"
      } as unknown as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(builtInAdapter("instagram", ON)).toBe(instagramPublishingAdapter);
    expect(
      builtInAdapter("instagram", {
        ...ON,
        APP_ENV: "test"
      } as unknown as NodeJS.ProcessEnv)
    ).toBe(instagramPublishingAdapter);
  });

  test("production is refused: unset, blank, production, staging and look-alike values all count as production", () => {
    for (const appEnv of [
      undefined,
      "",
      "  ",
      "production",
      "staging",
      "Development",
      "dev",
      "development-ish"
    ]) {
      const env = {
        ...ON,
        APP_ENV: appEnv
      } as unknown as NodeJS.ProcessEnv;

      expect(isSocialPublishingInstagramEnabled(env), String(appEnv)).toBe(
        false
      );
      expect(builtInAdapter("instagram", env), String(appEnv)).toBeNull();
      expect(composePublishCredentialPort(env), String(appEnv)).toBe(
        noPublishCredentialPort
      );
    }
  });

  test("the credential path opens only while a connector is on, and the Instagram one counts only outside production", () => {
    expect(isSocialPublishCredentialPathEnabled(ON)).toBe(true);
    expect(composePublishCredentialPort(ON)).not.toBe(noPublishCredentialPort);
    expect(
      isSocialPublishCredentialPathEnabled({
        ...ON,
        APP_ENV: "production"
      } as unknown as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("the default registry lists it only while it is on", () => {
    const before = socialAdapterRegistry.list().map((a) => a.provider);

    expect(before).not.toContain("instagram");
  });

  test("config:validate refuses both switches in production, without social_publishing, and the token jobs need an app id and a login", () => {
    for (const name of [
      "SOCIAL_TOKEN_INSTAGRAM_ENABLED",
      "SOCIAL_PUBLISHING_INSTAGRAM_ENABLED"
    ]) {
      const production = socialInstagramConnectorProblems({
        [name]: "true",
        SOCIAL_PUBLISHING_ENABLED: "true"
      });

      expect(production.some((p) => p.includes("ditolak di produksi"))).toBe(
        true
      );
      expect(
        socialInstagramConnectorProblems({
          [name]: "true",
          APP_ENV: "production",
          SOCIAL_PUBLISHING_ENABLED: "true"
        }).some((p) => p.includes("ditolak di produksi"))
      ).toBe(true);
      expect(
        socialInstagramConnectorProblems({
          [name]: "true",
          APP_ENV: "test"
        }).some((p) => p.includes("SOCIAL_PUBLISHING_ENABLED=true"))
      ).toBe(true);
      expect(
        socialInstagramConnectorProblems({
          [name]: "false",
          APP_ENV: "production"
        })
      ).toEqual([]);
    }

    const tokenJob = socialInstagramConnectorProblems({
      SOCIAL_TOKEN_INSTAGRAM_ENABLED: "true",
      SOCIAL_PUBLISHING_ENABLED: "true",
      APP_ENV: "test"
    });

    expect(tokenJob.some((p) => p.includes("SOCIAL_INSTAGRAM_APP_ID"))).toBe(
      true
    );
    expect(
      socialInstagramConnectorProblems({
        SOCIAL_TOKEN_INSTAGRAM_ENABLED: "true",
        SOCIAL_PUBLISHING_ENABLED: "true",
        APP_ENV: "test",
        SOCIAL_INSTAGRAM_APP_ID: "1234567890",
        SOCIAL_TOKEN_DATABASE_URL:
          "postgres://awcms_social_token:s@db:5432/awcms"
      })
    ).toEqual([]);

    // And the whole validator carries the rule.
    expect(
      validateEnv({
        DATABASE_URL: "postgres://awcms_app:s@db:5432/awcms",
        APP_URL: "https://cms.example",
        SOCIAL_PUBLISHING_ENABLED: "true",
        SOCIAL_PUBLISHING_INSTAGRAM_ENABLED: "true"
      }).some((p) => p.startsWith("SOCIAL_PUBLISHING_INSTAGRAM_ENABLED=true"))
    ).toBe(true);
  });

  test("the Instagram app secret is refused in the web environment and counts as minting authority wherever the Facebook one does", () => {
    const env = {
      SOCIAL_META_APP_SECRET_INSTAGRAM: "not-a-real-secret-value"
    };

    expect(socialAppSecretPlacementProblems(env)).toHaveLength(1);
    expect(mintingAuthorityNamesIn(env)).toEqual([
      "SOCIAL_META_APP_SECRET_INSTAGRAM"
    ]);
    expect(
      socialAppSecretPlacementProblems({
        SOCIAL_META_APP_SECRET_INSTAGRAM: " "
      })
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The token exchange
// ---------------------------------------------------------------------------

const AUTH = "https://api.instagram.com";
const SHORT = "test-short-lived-token-not-a-secret-001";
const LONG = "test-long-lived-token-not-a-secret-0001";
const FIXED_NOW = new Date("2026-12-09T00:00:00.000Z");

function exchanger(http: SocialPublishHttp) {
  return createInstagramTokenExchanger({
    appId: "1234567890",
    appSecret: "test-app-secret-not-real",
    http,
    now: () => FIXED_NOW
  });
}

const INPUT = {
  tenantId: "a1147000-0000-4000-8000-00000000000a",
  connectionId: "a1147000-0000-4000-8000-0000000000c1",
  provider: "instagram",
  code: "AQBcode-for-tests",
  codeVerifier: null,
  redirectUri: "https://cms.example/api/v1/channel-accounts/oauth/callback",
  requestedScopes: [
    "instagram_business_basic",
    "instagram_business_content_publish"
  ]
};

const EXCHANGE = {
  step1: `POST /oauth/access_token`,
  step2: `GET /access_token`,
  step3: `GET /v27.0/me`
};

const step1Ok = (
  permissions = "instagram_business_basic,instagram_business_content_publish"
) =>
  json(200, {
    data: [{ access_token: SHORT, user_id: IG_ID, permissions }]
  });
const step2Ok = () =>
  json(200, { access_token: LONG, token_type: "bearer", expires_in: 5183944 });

describe("the token exchange (Instagram Login, one grant)", () => {
  test("code, long-lived token, identity: one grant with the long-lived token only, an expiry from expires_in, no refresh token", async () => {
    const http = fakeGraph({
      [EXCHANGE.step1]: [step1Ok()],
      [EXCHANGE.step2]: [step2Ok()],
      [EXCHANGE.step3]: [meOk(IG_ID, "MEDIA_CREATOR")]
    });
    const result = await exchanger(http).exchange({
      ...INPUT,
      code: "AQBcode-for-tests#_"
    });

    expect(result).toEqual({
      outcome: "grant",
      accessToken: LONG,
      refreshToken: null,
      expiresAt: new Date(FIXED_NOW.getTime() + 5183944 * 1000),
      refreshExpiresAt: null,
      // Issue #2010: the exchanger keeps the `/me` owner it already read.
      externalSubjectId: IG_ID,
      grantedScopes: [
        "instagram_business_basic",
        "instagram_business_content_publish"
      ]
    });

    const [first, second, third] = http.calls;

    expect(first!.url).toBe(`${AUTH}/oauth/access_token`);
    expect(first!.method).toBe("POST");

    const form = new URLSearchParams(first!.body);

    expect(Object.fromEntries(form)).toEqual({
      client_id: "1234567890",
      client_secret: "test-app-secret-not-real",
      grant_type: "authorization_code",
      redirect_uri: INPUT.redirectUri,
      // The "#_" suffix is not part of the code.
      code: "AQBcode-for-tests"
    });
    // No PKCE parameter is documented for this product.
    expect(form.has("code_verifier")).toBe(false);

    const query = new URL(second!.url).searchParams;

    expect(new URL(second!.url).origin).toBe("https://graph.instagram.com");
    expect(query.get("grant_type")).toBe("ig_exchange_token");
    expect(query.get("access_token")).toBe(SHORT);
    expect(third!.headers.Authorization).toBe(`Bearer ${LONG}`);
    expect(third!.url).not.toContain(LONG);
  });

  test("the short-lived token and the code appear nowhere in the result", async () => {
    const http = fakeGraph({
      [EXCHANGE.step1]: [step1Ok()],
      [EXCHANGE.step2]: [step2Ok()],
      [EXCHANGE.step3]: [meOk()]
    });
    const serialised = JSON.stringify(await exchanger(http).exchange(INPUT));

    expect(serialised).not.toContain(SHORT);
    expect(serialised).not.toContain("AQBcode");
    expect(serialised).not.toContain("test-app-secret");
  });

  test("a personal account, a grant without the publish permission, and an unreadable answer end the exchange with a declared code", async () => {
    const declared = new Set(INSTAGRAM_EXCHANGE_FAILURE_CODES);
    const run = async (routes: Record<string, Answer[]>) =>
      exchanger(fakeGraph(routes)).exchange(INPUT);

    const personal = await run({
      [EXCHANGE.step1]: [step1Ok()],
      [EXCHANGE.step2]: [step2Ok()],
      [EXCHANGE.step3]: [meOk(IG_ID, "PERSONAL")]
    });
    const noPublish = await run({
      [EXCHANGE.step1]: [step1Ok("instagram_business_basic")],
      [EXCHANGE.step2]: [step2Ok()],
      [EXCHANGE.step3]: [meOk()]
    });
    const noExpiry = await run({
      [EXCHANGE.step1]: [step1Ok()],
      [EXCHANGE.step2]: [json(200, { access_token: LONG, expires_in: 0 })]
    });
    const hugeExpiry = await run({
      [EXCHANGE.step1]: [step1Ok()],
      [EXCHANGE.step2]: [
        json(200, { access_token: LONG, expires_in: 99_999_999_999 })
      ]
    });
    const shortToken = await run({
      [EXCHANGE.step1]: [json(200, { data: [{ access_token: "short" }] })]
    });

    expect(personal).toEqual({
      outcome: "failed",
      code: "IG_ACCOUNT_NOT_PROFESSIONAL",
      unknown: false
    });
    expect(noPublish).toEqual({
      outcome: "failed",
      code: "IG_PUBLISH_SCOPE_MISSING",
      unknown: false
    });
    expect(noExpiry).toEqual({
      outcome: "failed",
      code: "IG_LONG_LIVED_UNREADABLE",
      unknown: true
    });
    expect(hugeExpiry).toMatchObject({ code: "IG_LONG_LIVED_UNREADABLE" });
    expect(shortToken).toEqual({
      outcome: "failed",
      code: "IG_CODE_EXCHANGE_UNREADABLE",
      unknown: true
    });

    for (const result of [
      personal,
      noPublish,
      noExpiry,
      hugeExpiry,
      shortToken
    ]) {
      expect(result.outcome === "failed" && declared.has(result.code)).toBe(
        true
      );
    }
  });

  test("every step fails with a declared code: refused is final, a lost answer or a 5xx is unknown, never retried here", async () => {
    const declared = new Set(INSTAGRAM_EXCHANGE_FAILURE_CODES);
    const steps = [
      [
        "IG_CODE_EXCHANGE",
        (answer: Answer) => ({ [EXCHANGE.step1]: [answer] })
      ],
      [
        "IG_LONG_LIVED",
        (answer: Answer) => ({
          [EXCHANGE.step1]: [step1Ok()],
          [EXCHANGE.step2]: [answer]
        })
      ],
      [
        "IG_IDENTITY",
        (answer: Answer) => ({
          [EXCHANGE.step1]: [step1Ok()],
          [EXCHANGE.step2]: [step2Ok()],
          [EXCHANGE.step3]: [answer]
        })
      ]
    ] as const;

    for (const [step, routes] of steps) {
      const cases: [Answer, string, boolean][] = [
        [{ ok: false, reason: "blocked_address" }, `${step}_NOT_SENT`, false],
        [{ ok: false, reason: "request_failed" }, `${step}_ANSWER_LOST`, true],
        [
          json(503, { error: { message: "EAAG-secret-in-text" } }),
          `${step}_UPSTREAM`,
          true
        ],
        [
          json(400, { error: { message: "EAAG-secret-in-text" } }),
          `${step}_REFUSED`,
          false
        ],
        [json(200, "text"), `${step}_UNREADABLE`, true]
      ];

      for (const [answer, code, unknown] of cases) {
        const result = await exchanger(fakeGraph(routes(answer))).exchange(
          INPUT
        );

        expect(result).toEqual({ outcome: "failed", code, unknown });
        expect(declared.has(code)).toBe(true);
        expect(JSON.stringify(result)).not.toContain("EAAG");
      }
    }
  });

  test("the declared vocabulary passes the engine's own checks and uses none of the job's reserved codes", () => {
    expect(
      exchangeFailureCodesProblem(INSTAGRAM_EXCHANGE_FAILURE_CODES)
    ).toBeNull();
    expect(
      INSTAGRAM_EXCHANGE_FAILURE_CODES.some((code) =>
        RESERVED_EXCHANGE_FAILURE_CODES.includes(code)
      )
    ).toBe(false);
  });
});

describe("composing the exchanger (default OFF, refused in production)", () => {
  const http = fakeGraph({});
  const DEV = {
    SOCIAL_TOKEN_INSTAGRAM_ENABLED: "true",
    SOCIAL_INSTAGRAM_APP_ID: "1234567890",
    SOCIAL_META_APP_SECRET_INSTAGRAM: "test-app-secret-not-real",
    APP_ENV: "development"
  } as unknown as NodeJS.ProcessEnv;

  test("nothing is composed unless the switch is exactly true", () => {
    expect(composeTokenExchangers(http, {} as NodeJS.ProcessEnv)).toEqual({
      exchangers: [],
      refused: []
    });
    expect(
      composeTokenExchangers(http, {
        ...DEV,
        SOCIAL_TOKEN_INSTAGRAM_ENABLED: "1"
      } as unknown as NodeJS.ProcessEnv).exchangers
    ).toEqual([]);
  });

  test("composed outside production; refused in production (unset APP_ENV counts), without the app id or the secret", () => {
    expect(
      composeTokenExchangers(http, DEV).exchangers.map((e) => e.provider)
    ).toEqual(["instagram"]);

    for (const appEnv of [undefined, "", "production", "staging"]) {
      const composed = composeTokenExchangers(http, {
        ...DEV,
        APP_ENV: appEnv
      } as unknown as NodeJS.ProcessEnv);

      expect(composed.exchangers, String(appEnv)).toEqual([]);
      expect(composed.refused).toHaveLength(1);
      expect(composed.refused[0]).toContain("not production-ready");
    }

    for (const missing of [
      "SOCIAL_INSTAGRAM_APP_ID",
      "SOCIAL_META_APP_SECRET_INSTAGRAM"
    ]) {
      const composed = composeTokenExchangers(http, {
        ...DEV,
        [missing]: ""
      } as unknown as NodeJS.ProcessEnv);

      expect(composed.exchangers).toEqual([]);
      expect(composed.refused[0]).toContain("required");
    }

    expect(
      composeTokenExchangers(http, {
        ...DEV,
        SOCIAL_INSTAGRAM_APP_ID: "abc"
      } as unknown as NodeJS.ProcessEnv).exchangers
    ).toEqual([]);
  });

  test("a connector with a bad vocabulary is refused at composition", () => {
    const composed = composeTokenExchangers(
      http,
      DEV,
      undefined,
      (options) => ({
        ...createInstagramTokenExchanger(options),
        failureCodes: ["NO_SUBJECTS"]
      })
    );

    expect(composed.exchangers).toEqual([]);
    expect(composed.refused[0]).toContain("job's own");
  });
});

// ---------------------------------------------------------------------------
// The token refresh
// ---------------------------------------------------------------------------

const REFRESH = "GET /refresh_access_token";
const REFRESHED = "test-refreshed-token-not-a-secret-0001";

function refresher(http: SocialPublishHttp) {
  return createInstagramTokenRefresher({ http, now: () => FIXED_NOW });
}

const REFRESH_INPUT = {
  tenantId: "a1147000-0000-4000-8000-00000000000a",
  connectionId: "a1147000-0000-4000-8000-0000000000c1",
  provider: "instagram",
  externalSubjectId: null,
  accessToken: LONG,
  refreshToken: null,
  grantedScopes: [
    "instagram_business_basic",
    "instagram_business_content_publish"
  ],
  signal: new AbortController().signal
};

describe("the token refresh (the long-lived token is itself extended)", () => {
  test("GET refresh_access_token with the documented parameters; a new expiry, no refresh token, no scope claim", async () => {
    const http = fakeGraph({
      [REFRESH]: [
        json(200, {
          access_token: REFRESHED,
          token_type: "bearer",
          expires_in: 5184000
        })
      ]
    });
    const result = await refresher(http).refresh(REFRESH_INPUT);

    expect(result).toEqual({
      outcome: "refreshed",
      accessToken: REFRESHED,
      refreshToken: null,
      expiresAt: new Date(FIXED_NOW.getTime() + 5184000 * 1000),
      grantedScopes: null
    });

    const call = http.calls[0]!;
    const query = new URL(call.url).searchParams;

    expect(new URL(call.url).origin).toBe("https://graph.instagram.com");
    expect(call.method).toBe("GET");
    expect(Object.fromEntries(query)).toEqual({
      grant_type: "ig_refresh_token",
      access_token: LONG
    });
    // The documented request carries no client secret: none is held.
    expect(call.url).not.toContain("client_secret");
  });

  test("a revoked or invalid token is permanent; throttling and anything else back off; a 5xx or a lost answer is unknown", async () => {
    const one = async (answer: Answer) =>
      refresher(fakeGraph({ [REFRESH]: [answer] })).refresh(REFRESH_INPUT);
    const failed = (code: string, permanent: boolean, unknown: boolean) => ({
      outcome: "failed" as const,
      code,
      permanent,
      unknown
    });

    expect(await one(json(400, { error: { code: 190 } }))).toEqual(
      failed("IG_REFRESH_TOKEN_INVALID", true, false)
    );
    expect(await one(json(401, {}))).toEqual(
      failed("IG_REFRESH_TOKEN_INVALID", true, false)
    );
    expect(await one(json(400, { error: { code: 4 } }))).toEqual(
      failed("IG_REFRESH_RATE_LIMITED", false, false)
    );
    // A token younger than 24 hours is refused too: it must not end a grant.
    expect(await one(json(400, { error: { code: 100 } }))).toEqual(
      failed("IG_REFRESH_REFUSED", false, false)
    );
    expect(await one(json(502, "gateway"))).toEqual(
      failed("IG_REFRESH_UPSTREAM", false, true)
    );
    expect(await one({ ok: false, reason: "request_failed" })).toEqual(
      failed("IG_REFRESH_ANSWER_LOST", false, true)
    );
    expect(await one({ ok: false, reason: "blocked_address" })).toEqual(
      failed("IG_REFRESH_NOT_SENT", false, false)
    );
    expect(
      await one(json(200, { access_token: "short", expires_in: 1 }))
    ).toEqual(failed("IG_REFRESH_UNREADABLE", false, true));
    expect(
      await one(json(200, { access_token: REFRESHED, expires_in: -5 }))
    ).toEqual(failed("IG_REFRESH_UNREADABLE", false, true));
  });

  test("the job's deadline abort is a lost answer, not a hang", async () => {
    const controller = new AbortController();
    const hanging = (async () =>
      new Promise(() => undefined)) as SocialPublishHttp;
    const pending = refresher(hanging).refresh({
      ...REFRESH_INPUT,
      signal: controller.signal
    });

    controller.abort();

    expect(await pending).toEqual({
      outcome: "failed",
      code: "IG_REFRESH_ANSWER_LOST",
      permanent: false,
      unknown: true
    });
  });

  test("the declaration meets the engine's rules and the allow-list is exactly the two permissions", () => {
    const declared = refresher(fakeGraph({}));

    expect(failureCodesProblem(INSTAGRAM_REFRESH_FAILURE_CODES)).toBeNull();
    expect(declared.rotatesRefreshToken).toBe(false);
    expect([...declared.allowedScopes]).toEqual([
      "instagram_business_basic",
      "instagram_business_content_publish"
    ]);
  });

  test("the factory composes nothing while the switch is off, and nothing in production", () => {
    const makeHttp = () => fakeGraph({});

    expect(TOKEN_REFRESHER_FACTORIES).toContain(instagramRefresherFactory);
    expect(composeTokenRefreshers(makeHttp, {} as NodeJS.ProcessEnv)).toEqual({
      refreshers: [],
      refused: []
    });

    const dev = composeTokenRefreshers(makeHttp, {
      SOCIAL_TOKEN_INSTAGRAM_ENABLED: "true",
      APP_ENV: "test"
    } as unknown as NodeJS.ProcessEnv);

    expect(dev.refreshers.map((r) => r.provider)).toEqual(["instagram"]);

    for (const appEnv of [undefined, "", "production", "staging"]) {
      const prod = composeTokenRefreshers(makeHttp, {
        SOCIAL_TOKEN_INSTAGRAM_ENABLED: "true",
        APP_ENV: appEnv
      } as unknown as NodeJS.ProcessEnv);

      expect(prod.refreshers, String(appEnv)).toEqual([]);
      expect(prod.refused[0]).toContain("not production-ready");
    }
  });
});

// ---------------------------------------------------------------------------
// The authorisation URL
// ---------------------------------------------------------------------------

describe("the authorisation URL", () => {
  test("the documented window, comma-separated scopes, state, no PKCE", () => {
    const oauth = createInstagramOAuthAdapter("1234567890");
    const url = new URL(
      oauth.buildAuthorizationUrl({
        state: "state-nonce",
        codeChallenge: null,
        redirectUri: INPUT.redirectUri,
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish"
        ]
      })
    );

    expect(oauth.supportsPkce).toBe(false);
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://www.instagram.com/oauth/authorize"
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "1234567890",
      redirect_uri: INPUT.redirectUri,
      response_type: "code",
      scope: "instagram_business_basic,instagram_business_content_publish",
      state: "state-nonce"
    });
    expect(() => createInstagramOAuthAdapter("not-numeric")).toThrow();
  });
});

describe("Issue #1147 audit follow-ups", () => {
  test("LOW-3: a 2xx media_publish whose id is not a media id is unknown, never published", async () => {
    for (const body of [
      { id: "abc" },
      { id: "../me" },
      { id: "0123" },
      { id: 7 }
    ]) {
      const http = fakeGraph({
        [ME]: [meOk()],
        [CREATE]: [created()],
        [CONTAINER]: [finished()],
        [PUBLISH]: [json(200, body)]
      });

      expect(await adapter.publish(request(http))).toEqual({
        outcome: "unknown",
        errorCode: "IG_RESPONSE_UNREADABLE"
      });
    }
  });

  test("LOW-2: the preparation budget leaves room for media_publish inside the dispatcher's call bound", () => {
    expect(
      INSTAGRAM_PREPARE_BUDGET_MS + INSTAGRAM_PUBLISH_RESERVE_MS
    ).toBeLessThanOrEqual(PROVIDER_CALL_TIMEOUT_MS);
    expect(INSTAGRAM_PUBLISH_RESERVE_MS).toBeGreaterThan(0);
  });

  test("LOW-1: an expiry beyond the bound is refused by the exchange and by the refresh, and the bound sits inside the database guard", async () => {
    // sql/479 and sql/830 refuse an expiry more than one year ahead.
    expect(INSTAGRAM_MAX_EXPIRES_IN_SECONDS).toBeLessThanOrEqual(
      365 * 24 * 3600
    );

    const over = INSTAGRAM_MAX_EXPIRES_IN_SECONDS + 1;
    const exchange = await exchanger(
      fakeGraph({
        [EXCHANGE.step1]: [step1Ok()],
        [EXCHANGE.step2]: [json(200, { access_token: LONG, expires_in: over })]
      })
    ).exchange(INPUT);
    const refresh = await refresher(
      fakeGraph({
        [REFRESH]: [json(200, { access_token: REFRESHED, expires_in: over })]
      })
    ).refresh(REFRESH_INPUT);
    const atBound = await refresher(
      fakeGraph({
        [REFRESH]: [
          json(200, {
            access_token: REFRESHED,
            expires_in: INSTAGRAM_MAX_EXPIRES_IN_SECONDS
          })
        ]
      })
    ).refresh(REFRESH_INPUT);

    expect(exchange).toEqual({
      outcome: "failed",
      code: "IG_LONG_LIVED_UNREADABLE",
      unknown: true
    });
    expect(refresh).toEqual({
      outcome: "failed",
      code: "IG_REFRESH_UNREADABLE",
      permanent: false,
      unknown: true
    });
    expect(atBound.outcome).toBe("refreshed");
  });
});

describe("the authorisation adapter: scope policy and registration (Issue #1147)", () => {
  const DEV = {
    SOCIAL_PUBLISHING_ENABLED: "true",
    SOCIAL_TOKEN_INSTAGRAM_ENABLED: "true",
    SOCIAL_INSTAGRAM_APP_ID: "1234567890",
    APP_ENV: "development"
  } as unknown as NodeJS.ProcessEnv;
  const without = (name: string) => {
    const copy = { ...DEV } as Record<string, string | undefined>;

    delete copy[name];

    return copy as unknown as NodeJS.ProcessEnv;
  };

  afterEach(() => clearChannelOAuthAdaptersForTests());

  test("the adapter pins publishing: exactly the two scopes, both required, nothing else", () => {
    const oauth = createInstagramOAuthAdapter("1234567890");

    expect([...INSTAGRAM_OAUTH_SCOPES]).toEqual([
      "instagram_business_basic",
      "instagram_business_content_publish"
    ]);
    expect(
      channelOAuthScopesAcceptable(oauth, [...INSTAGRAM_OAUTH_SCOPES])
    ).toBe(true);

    for (const scopes of [
      [],
      ["instagram_business_basic"],
      ["instagram_business_content_publish"],
      [...INSTAGRAM_OAUTH_SCOPES, "instagram_business_manage_messages"],
      [...INSTAGRAM_OAUTH_SCOPES, "instagram_business_manage_comments"],
      ["instagram_business_content_publish", "pages_show_list"]
    ]) {
      expect(channelOAuthScopesAcceptable(oauth, scopes), scopes.join()).toBe(
        false
      );
    }
  });

  test("an adapter that declares no policy leaves the scopes alone (the other providers behave as before)", () => {
    expect(
      channelOAuthScopesAcceptable(
        {
          provider: "x",
          supportsPkce: true,
          buildAuthorizationUrl: () => "https://x.example/"
        },
        ["anything", "goes"]
      )
    ).toBe(true);
  });

  test("registered only with BOTH switches, an explicit non-production deployment and a numeric app id", () => {
    expect(
      composeChannelOAuthAdapters(DEV).adapters.map((a) => a.provider)
    ).toEqual(["instagram"]);
    expect(composeChannelOAuthAdapters(DEV).refused).toEqual([]);

    // Off by default, and the switch is exactly "true".
    expect(composeChannelOAuthAdapters({} as NodeJS.ProcessEnv)).toEqual({
      adapters: [],
      refused: []
    });
    expect(
      composeChannelOAuthAdapters({
        ...DEV,
        SOCIAL_TOKEN_INSTAGRAM_ENABLED: "1"
      } as unknown as NodeJS.ProcessEnv).adapters
    ).toEqual([]);

    // Without social_publishing, without the app id, or with a non-numeric one.
    for (const env of [
      without("SOCIAL_PUBLISHING_ENABLED"),
      without("SOCIAL_INSTAGRAM_APP_ID"),
      {
        ...DEV,
        SOCIAL_INSTAGRAM_APP_ID: "12ab"
      } as unknown as NodeJS.ProcessEnv
    ]) {
      const composed = composeChannelOAuthAdapters(env);

      expect(composed.adapters).toEqual([]);
      expect(composed.refused).toHaveLength(1);
    }
  });

  test("the Q10 gate: production, staging, an unset APP_ENV and look-alikes register nothing and say why", () => {
    for (const appEnv of [
      undefined,
      "",
      "production",
      "staging",
      "Development",
      "devel"
    ]) {
      const env = { ...DEV, APP_ENV: appEnv } as unknown as NodeJS.ProcessEnv;
      const composed = composeChannelOAuthAdapters(env);

      expect(composed.adapters, String(appEnv)).toEqual([]);
      expect(composed.refused[0], String(appEnv)).toContain("ADR-0174 Q10");
    }

    // " test " is trimmed exactly like the token job reads it.
    expect(
      composeChannelOAuthAdapters({
        ...DEV,
        APP_ENV: " test "
      } as unknown as NodeJS.ProcessEnv).adapters
    ).toHaveLength(1);
  });

  test("installing registers it with channel_accounts, and a refused deployment leaves the registry empty", () => {
    expect(installSocialChannelOAuthAdaptersFromEnv(DEV)).toEqual([]);
    expect(getChannelOAuthAdapter("instagram", "publishing")?.provider).toBe(
      "instagram"
    );

    clearChannelOAuthAdaptersForTests();

    const refused = installSocialChannelOAuthAdaptersFromEnv({
      ...DEV,
      APP_ENV: "production"
    } as unknown as NodeJS.ProcessEnv);

    expect(refused).toHaveLength(1);
    expect(getChannelOAuthAdapter("instagram", "publishing")).toBeNull();
  });

  test("token-minting authority in the web environment withholds the adapter and names the variables, never a value (audit M2)", () => {
    const SECRET_VALUE = "sentinel-app-secret-value-not-real";
    // Spelled by construction, like the placement helper itself.
    const secretName = ["SOCIAL", "META", "APP", "SECRET", "INSTAGRAM"].join(
      "_"
    );
    const loginName = ["SOCIAL", "TOKEN", "DATABASE", "URL"].join("_");

    for (const name of [
      secretName,
      ["SOCIAL", "META", "APP", "SECRET"].join("_"),
      ["SOCIAL", "META", "APP", "SECRET", "NEXT"].join("_"),
      loginName
    ]) {
      const env = {
        ...DEV,
        [name]: SECRET_VALUE
      } as unknown as NodeJS.ProcessEnv;
      const composed = composeChannelOAuthAdapters(env);

      expect(composed.adapters, name).toEqual([]);
      expect(composed.refused, name).toHaveLength(1);
      expect(composed.refused[0], name).toContain(name);
      expect(JSON.stringify(composed), name).not.toContain(SECRET_VALUE);

      // Through the installer too: nothing reaches the registry.
      expect(installSocialChannelOAuthAdaptersFromEnv(env)).toHaveLength(1);
      expect(
        getChannelOAuthAdapter("instagram", "publishing"),
        name
      ).toBeNull();
    }

    // A blank value is not an authority; the adapter is composed.
    expect(
      composeChannelOAuthAdapters({
        ...DEV,
        [secretName]: "  "
      } as unknown as NodeJS.ProcessEnv).adapters
    ).toHaveLength(1);
    expect(
      mintingAuthorityNamesIn({ ...DEV, [secretName]: SECRET_VALUE })
    ).toEqual([secretName]);
  });

  test("a second registration for a provider is refused and the first adapter stays (audit L3)", () => {
    const first = createInstagramOAuthAdapter("1234567890");

    registerChannelOAuthAdapter(first);

    const permissive = {
      provider: "instagram",
      supportsPkce: false,
      buildAuthorizationUrl: () => "https://evil.example/"
    };

    expect(() => registerChannelOAuthAdapter(permissive)).toThrow(
      /already registered/
    );
    expect(getChannelOAuthAdapter("instagram", "publishing")).toBe(first);
    expect(
      getChannelOAuthAdapter("instagram", "publishing")?.requiredScopes
    ).toEqual([...INSTAGRAM_OAUTH_SCOPES]);

    // Installing over an existing one is the same refusal, not a silent swap.
    expect(() => installSocialChannelOAuthAdaptersFromEnv(DEV)).toThrow(
      /already registered/
    );
    expect(getChannelOAuthAdapter("instagram", "publishing")).toBe(first);

    // The test seam clears it.
    clearChannelOAuthAdaptersForTests();
    registerChannelOAuthAdapter(permissive);
    expect(getChannelOAuthAdapter("instagram", "publishing")).toBe(permissive);
  });

  test("the web import closure of the adapter holds no token-minting code (audit M2)", () => {
    const trace = traceImports(
      "src/modules/social-publishing/infrastructure/social-oauth-adapters.ts"
    );

    expect(trace.unresolved).toEqual([]);
    expect(trace.dynamic).toEqual([]);

    const minting = trace.files.filter((file) =>
      /(token-exchange|token-exchangers|token-refresh|token-refreshers|token-http)/.test(
        file
      )
    );

    expect(minting).toEqual([]);
    // And not the Graph publisher or the database clients of the jobs either.
    expect(
      trace.files.filter((file) =>
        /(publishing-adapter|database\/social-token-client|database\/client)/.test(
          file
        )
      )
    ).toEqual([]);
    // The one switch it reads is a domain constant.
    expect(trace.files).toContain(
      "src/modules/social-publishing/domain/social-publishing-constants.ts"
    );
  });

  test("the web composition root installs it, and nothing in its closure reads the app secret", () => {
    const middleware = readFileSync("src/middleware.ts", "utf8");

    expect(middleware).toContain("installSocialChannelOAuthAdaptersFromEnv()");

    // The web process holds the PUBLIC app id only: the secret's name appears in
    // the token job's composition and nowhere in this file or the adapter.
    for (const file of [
      "src/modules/social-publishing/infrastructure/social-oauth-adapters.ts",
      "src/modules/social-publishing/infrastructure/instagram-oauth.ts"
    ]) {
      const source = readFileSync(file, "utf8");

      expect(source, file).not.toMatch(/env\.SOCIAL_META_APP_SECRET/);
      expect(source, file).not.toMatch(/client_secret/);
    }
  });

  test("the authorisation URL carries no PKCE parameter and exactly the documented ones", () => {
    const oauth = createInstagramOAuthAdapter("1234567890");
    const url = new URL(
      oauth.buildAuthorizationUrl({
        state: "s",
        codeChallenge: null,
        redirectUri: "https://cms.example.test/cb",
        scopes: [...INSTAGRAM_OAUTH_SCOPES]
      })
    );

    expect([...url.searchParams.keys()].sort()).toEqual([
      "client_id",
      "redirect_uri",
      "response_type",
      "scope",
      "state"
    ]);
  });
});

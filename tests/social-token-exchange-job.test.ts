/**
 * ADR-0174 slice S2 (Issue #1473), the parts that need no database:
 *
 *   - the token job refuses every broader login in its environment, and the
 *     publish dispatcher refuses the app secret and the token job's login
 *     (separation of authority, owner decisions Q5 and Q6);
 *   - `config:validate` refuses the app secret in the application environment,
 *     a token login shared with any other login, and the Facebook exchange
 *     switch in production (owner decision Q10);
 *   - the composition keeps every connector off by default;
 *   - the Facebook exchanger, against a fake Graph: one token per publishable
 *     Page, the user token never in its result, the secret only in a form
 *     body, no `appsecret_proof`, closed failure codes, the unknown/not-sent
 *     split, bounded paging;
 *   - the exit code.
 */
import { describe, expect, test } from "bun:test";

import {
  BROADER_LOGIN_ENV_NAMES,
  assertNoBroaderLogins
} from "../src/lib/database/social-token-client";
import { assertNoMintingAuthority } from "../src/lib/database/social-publishing-dispatch-client";
import {
  socialAppSecretPlacementProblems,
  socialTokenExchangeProblems,
  validateEnv
} from "../scripts/validate-env";
import {
  FACEBOOK_EXCHANGE_FAILURE_CODES,
  createFacebookTokenExchanger
} from "../src/modules/social-publishing/infrastructure/facebook-token-exchange";
import {
  MAX_DECLARED_EXCHANGE_FAILURE_CODES,
  RESERVED_EXCHANGE_FAILURE_CODES,
  auditedExchangeFailureCode,
  exchangeFailureCodesProblem
} from "../src/modules/channel-accounts/domain/channel-token-exchange";
import { composeTokenExchangers } from "../src/modules/social-publishing/infrastructure/social-token-exchangers";
import { tokenExchangeExitCode } from "../scripts/social-publishing-token-exchange";
import { assertStartupConfig } from "../src/lib/server/standalone-entry";
import {
  FAKE_LONG_USER_TOKEN,
  FAKE_SHORT_USER_TOKEN,
  fakeFacebookGraph
} from "./support/fake-facebook-graph";

const TOKEN_LOGIN = "postgres://awcms_social_token:t@db:5432/awcms";
const PAGE_TOKEN_A = "EAApageTOKENaaaaaaaaaaaaaaaaaaaa1";
const PAGE_TOKEN_B = "EAApageTOKENbbbbbbbbbbbbbbbbbbbb2";
const APP_SECRET = "fixture-app-secret-0000000000000";

const input = {
  tenantId: "a1473c00-0000-4000-8000-00000000000a",
  connectionId: "a1473c00-0000-4000-8000-0000000000c1",
  provider: "facebook",
  code: "AQ-fixture-authorisation-code",
  codeVerifier: "fixture-verifier",
  redirectUri:
    "https://budget.example/api/v1/channel-accounts/connections/oauth/callback",
  requestedScopes: ["pages_manage_posts", "pages_read_engagement"]
};

describe("the token job holds no broader login", () => {
  test("names the shared logins and the publish dispatcher's", () => {
    expect([...BROADER_LOGIN_ENV_NAMES].sort()).toEqual(
      [
        "DATABASE_URL",
        "SETUP_DATABASE_URL",
        "SOCIAL_PUBLISHING_DATABASE_URL",
        "TELEGRAM_ENGAGEMENT_DATABASE_URL",
        "WORKER_DATABASE_URL"
      ].sort()
    );
  });

  test("any one of them present refuses; blank passes", () => {
    for (const name of BROADER_LOGIN_ENV_NAMES) {
      expect(() =>
        assertNoBroaderLogins({
          SOCIAL_TOKEN_DATABASE_URL: TOKEN_LOGIN,
          [name]: "postgres://someone:x@db/awcms"
        })
      ).toThrow(name);
    }

    expect(() =>
      assertNoBroaderLogins({
        SOCIAL_TOKEN_DATABASE_URL: TOKEN_LOGIN,
        WORKER_DATABASE_URL: "  "
      })
    ).not.toThrow();
  });
});

describe("the publish dispatcher holds no minting authority (Q5, Q6)", () => {
  test("the app secret, its rotation value, or the token login refuses", () => {
    for (const name of [
      "SOCIAL_META_APP_SECRET",
      "SOCIAL_META_APP_SECRET_NEXT",
      "SOCIAL_TOKEN_DATABASE_URL"
    ]) {
      expect(() => assertNoMintingAuthority({ [name]: "x" })).toThrow(name);
    }
  });

  test("absent or blank passes, and the value is never echoed", () => {
    expect(() =>
      assertNoMintingAuthority({ SOCIAL_META_APP_SECRET: " " })
    ).not.toThrow();

    try {
      assertNoMintingAuthority({ SOCIAL_META_APP_SECRET: APP_SECRET });
    } catch (error) {
      expect(String(error)).not.toContain(APP_SECRET);
    }
  });
});

describe("config:validate keeps the app secret out of the application", () => {
  test("any SOCIAL_META_APP_SECRET... variable here is refused, without echoing it", () => {
    const problems = socialAppSecretPlacementProblems({
      SOCIAL_META_APP_SECRET: APP_SECRET,
      SOCIAL_META_APP_SECRET_NEXT: APP_SECRET
    });

    expect(problems).toHaveLength(2);
    expect(problems.join(" ")).not.toContain(APP_SECRET);
    expect(
      socialAppSecretPlacementProblems({ SOCIAL_META_APP_ID: "1" })
    ).toEqual([]);
    // Wired into validateEnv, not only exported.
    expect(
      validateEnv({ SOCIAL_META_APP_SECRET: APP_SECRET }).some((problem) =>
        problem.startsWith("SOCIAL_META_APP_SECRET ")
      )
    ).toBe(true);
  });

  test("the token login is its own: not shared with app, worker, setup or the dispatcher", () => {
    for (const shared of [
      "DATABASE_URL",
      "WORKER_DATABASE_URL",
      "SETUP_DATABASE_URL",
      "SOCIAL_PUBLISHING_DATABASE_URL"
    ]) {
      expect(
        socialTokenExchangeProblems({
          SOCIAL_TOKEN_DATABASE_URL: "postgres://same:a@db/awcms",
          [shared]: "postgres://same:b@other/awcms"
        }),
        shared
      ).toHaveLength(1);
    }

    expect(
      socialTokenExchangeProblems({
        SOCIAL_TOKEN_DATABASE_URL: TOKEN_LOGIN,
        SOCIAL_PUBLISHING_DATABASE_URL:
          "postgres://awcms_social_dispatch:d@db/awcms"
      })
    ).toEqual([]);
  });

  test("the Facebook exchange switch is refused in production (Q10) and needs its prerequisites", () => {
    const ready = {
      SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED: "true",
      SOCIAL_PUBLISHING_ENABLED: "true",
      SOCIAL_TOKEN_DATABASE_URL: TOKEN_LOGIN,
      SOCIAL_META_APP_ID: "123456",
      APP_ENV: "development"
    };

    expect(socialTokenExchangeProblems(ready)).toEqual([]);
    expect(
      socialTokenExchangeProblems({ ...ready, APP_ENV: "production" })
    ).toHaveLength(1);
    // Security audit L5 of PR #1638: unset counts as production.
    expect(
      socialTokenExchangeProblems({ ...ready, APP_ENV: undefined })
    ).toHaveLength(1);
    expect(
      socialTokenExchangeProblems({ ...ready, SOCIAL_TOKEN_DATABASE_URL: "" })
    ).toHaveLength(1);
    expect(
      socialTokenExchangeProblems({ ...ready, SOCIAL_META_APP_ID: "abc" })
    ).toHaveLength(1);
    expect(
      socialTokenExchangeProblems({ ...ready, SOCIAL_PUBLISHING_ENABLED: "" })
    ).toHaveLength(1);
  });
});

describe("composition: every connector off by default", () => {
  const { http } = fakeFacebookGraph({ pages: [] });

  test("nothing switched on composes nothing", () => {
    expect(composeTokenExchangers(http, {})).toEqual({
      exchangers: [],
      refused: []
    });
  });

  test("switched on in production is refused (Q10), and without its app credentials too", () => {
    const on = {
      SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED: "true",
      SOCIAL_META_APP_ID: "123456",
      SOCIAL_META_APP_SECRET: APP_SECRET,
      APP_ENV: "development"
    };

    expect(
      composeTokenExchangers(http, { ...on, APP_ENV: "production" }).exchangers
    ).toEqual([]);
    // Security audit L5 of PR #1638: an unset or unknown APP_ENV is production.
    for (const appEnv of [undefined, "", "staging"]) {
      const refused = composeTokenExchangers(http, { ...on, APP_ENV: appEnv });

      expect(refused.exchangers, String(appEnv)).toEqual([]);
      expect(refused.refused, String(appEnv)).toHaveLength(1);
    }
    expect(
      composeTokenExchangers(http, { ...on, SOCIAL_META_APP_SECRET: "" })
        .refused
    ).toHaveLength(1);

    const composed = composeTokenExchangers(http, on);

    expect(composed.refused).toEqual([]);
    expect(composed.exchangers.map((e) => e.provider)).toEqual(["facebook"]);
  });
});

describe("the Facebook exchanger against a fake Graph (needs verification upstream)", () => {
  test("one token per publishable Page; the user token never leaves the exchanger", async () => {
    const graph = fakeFacebookGraph({
      pages: [
        { id: "1001", accessToken: PAGE_TOKEN_A },
        { id: "1002", accessToken: PAGE_TOKEN_B },
        // No CREATE_CONTENT: cannot publish, not derived.
        {
          id: "1003",
          accessToken: "EAApageTOKENcccccccccccccccccccc3",
          tasks: ["ANALYZE"]
        },
        // Not a Page id: never sent anywhere, not derived.
        { id: "../me", accessToken: "EAApageTOKENdddddddddddddddddddd4" }
      ],
      permissions: ["pages_manage_posts", "ads_management"]
    });
    const exchanger = createFacebookTokenExchanger({
      appId: "123456",
      appSecret: APP_SECRET,
      http: graph.http
    });
    const result = await exchanger.exchange(input);

    expect(result.outcome).toBe("subjects");
    if (result.outcome !== "subjects") return;
    expect(result.subjects).toEqual([
      { externalSubjectId: "1001", accessToken: PAGE_TOKEN_A, expiresAt: null },
      { externalSubjectId: "1002", accessToken: PAGE_TOKEN_B, expiresAt: null }
    ]);
    expect(result.grantedScopes).toEqual([
      "pages_manage_posts",
      "ads_management"
    ]);

    const serialised = JSON.stringify(result);

    expect(serialised).not.toContain(FAKE_SHORT_USER_TOKEN);
    expect(serialised).not.toContain(FAKE_LONG_USER_TOKEN);

    // The secret and the code travel in a form body, never in a URL; tokens
    // in a bearer header; no appsecret_proof anywhere (Q6).
    for (const request of graph.requests) {
      expect(request.url).not.toContain(APP_SECRET);
      expect(request.url).not.toContain(input.code);
      expect(request.url).not.toContain("access_token=");
      expect(request.url).not.toContain("appsecret_proof");
      expect(request.body).not.toContain("appsecret_proof");
    }

    const codeCalls = graph.requests.filter((r) =>
      r.body.includes(`code=${input.code}`)
    );

    expect(codeCalls).toHaveLength(1);
    expect(codeCalls[0]!.body).toContain("code_verifier=fixture-verifier");
    expect(
      graph.requests
        .filter((r) => r.method === "GET")
        .every(
          (r) => r.headers.Authorization === `Bearer ${FAKE_LONG_USER_TOKEN}`
        )
    ).toBe(true);
  });

  test("a refused code is a failure, a lost answer is unknown, a request that never left is not", async () => {
    const run = async (
      codeExchange: NonNullable<
        Parameters<typeof fakeFacebookGraph>[0]["codeExchange"]
      >
    ) =>
      createFacebookTokenExchanger({
        appId: "123456",
        appSecret: APP_SECRET,
        http: fakeFacebookGraph({ pages: [], codeExchange }).http
      }).exchange(input);

    expect(await run({ status: 400 })).toEqual({
      outcome: "failed",
      code: "FB_CODE_EXCHANGE_REFUSED",
      unknown: false
    });
    expect(await run({ status: 502 })).toEqual({
      outcome: "failed",
      code: "FB_CODE_EXCHANGE_UPSTREAM",
      unknown: true
    });
    expect(await run({ reason: "request_failed" })).toEqual({
      outcome: "failed",
      code: "FB_CODE_EXCHANGE_ANSWER_LOST",
      unknown: true
    });
    expect(await run({ reason: "blocked_address" })).toEqual({
      outcome: "failed",
      code: "FB_CODE_EXCHANGE_NOT_SENT",
      unknown: false
    });

    // The provider's own text (which quotes the code) never reaches the result.
    expect(JSON.stringify(await run({ status: 400 }))).not.toContain(
      input.code
    );

    // Issue #1825 (audit L-d): every code it returns is one it DECLARED.
    for (const answer of [
      await run({ status: 400 }),
      await run({ status: 502 }),
      await run({ reason: "request_failed" }),
      await run({ reason: "blocked_address" })
    ]) {
      expect(answer.outcome).toBe("failed");
      expect(FACEBOOK_EXCHANGE_FAILURE_CODES).toContain(
        (answer as { code: string }).code
      );
    }
  });

  test("paging follows our own cursor, never the provider's URL, and stops at the bound", async () => {
    const pages = Array.from({ length: 12 }, (_, i) => ({
      id: String(2000 + i),
      accessToken: `EAApageTOKEN${String(i).padStart(20, "0")}`
    }));
    const paged = fakeFacebookGraph({ pages, pageSize: 5 });
    const ok = await createFacebookTokenExchanger({
      appId: "123456",
      appSecret: APP_SECRET,
      http: paged.http
    }).exchange(input);

    expect(ok.outcome === "subjects" ? ok.subjects.length : -1).toBe(12);
    expect(
      paged.requests.some((r) => r.url.includes(FAKE_LONG_USER_TOKEN))
    ).toBe(false);

    // More than five pages of accounts: bounded, refused with a closed code.
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: String(3000 + i),
      accessToken: `EAApageTOKEN${String(i).padStart(20, "1")}`
    }));
    const tooMany = await createFacebookTokenExchanger({
      appId: "123456",
      appSecret: APP_SECRET,
      http: fakeFacebookGraph({ pages: many, pageSize: 5 }).http
    }).exchange(input);

    expect(tooMany).toEqual({
      outcome: "failed",
      code: "FB_TOO_MANY_PAGES",
      unknown: false
    });
  });
});

describe("security audit follow-ups of PR #1638", () => {
  test("I4: a Page token equal to a user token is refused, never stored as a Page", async () => {
    for (const userToken of [FAKE_SHORT_USER_TOKEN, FAKE_LONG_USER_TOKEN]) {
      const result = await createFacebookTokenExchanger({
        appId: "123456",
        appSecret: APP_SECRET,
        http: fakeFacebookGraph({
          pages: [
            { id: "1001", accessToken: PAGE_TOKEN_A },
            { id: "1002", accessToken: userToken }
          ]
        }).http
      }).exchange(input);

      expect(result).toEqual({
        outcome: "failed",
        code: "FB_PAGE_TOKEN_IS_USER_TOKEN",
        unknown: false
      });
    }
  });

  test("L5: the web process refuses to start with token-minting authority, in every APP_ENV", () => {
    for (const name of [
      "SOCIAL_META_APP_SECRET",
      "SOCIAL_META_APP_SECRET_NEXT",
      "SOCIAL_TOKEN_DATABASE_URL"
    ]) {
      for (const appEnv of ["development", "test"]) {
        expect(() =>
          assertStartupConfig({ APP_ENV: appEnv, [name]: APP_SECRET })
        ).toThrow(name);
      }
    }

    try {
      assertStartupConfig({
        APP_ENV: "development",
        SOCIAL_META_APP_SECRET: APP_SECRET
      });
    } catch (error) {
      expect(String(error)).not.toContain(APP_SECRET);
    }

    expect(() =>
      assertStartupConfig({ APP_ENV: "development", SOCIAL_META_APP_ID: "1" })
    ).not.toThrow();
  });
});

describe("the exit code", () => {
  const summary = (failedTenants: number, errors: number) => ({
    tenants: 3,
    failedTenants,
    totals: {
      orphansFailed: 0,
      claimed: 1,
      derivedConnections: 0,
      activated: 0,
      failed: 1,
      connectionsRevoked: 0,
      endedGrantsErased: 0,
      errors
    }
  });

  test("a provider refusal is not a job failure; a tenant, a connection or a refused connector is", () => {
    expect(tokenExchangeExitCode(summary(0, 0), 0)).toBe(0);
    expect(tokenExchangeExitCode(summary(1, 0), 0)).toBe(1);
    expect(tokenExchangeExitCode(summary(0, 1), 0)).toBe(1);
    expect(tokenExchangeExitCode(summary(0, 0), 1)).toBe(1);
  });
});

describe("the declared exchange failure vocabulary (issue #1825, audit L-d)", () => {
  test("the Facebook exchanger declares a sound vocabulary", () => {
    expect(
      exchangeFailureCodesProblem(FACEBOOK_EXCHANGE_FAILURE_CODES)
    ).toBeNull();
    expect(
      createFacebookTokenExchanger({
        appId: "123456",
        appSecret: APP_SECRET,
        http: fakeFacebookGraph({ pages: [] }).http
      }).failureCodes
    ).toBe(FACEBOOK_EXCHANGE_FAILURE_CODES);
    // Its call failures are the product of the four calls and five outcomes.
    expect(FACEBOOK_EXCHANGE_FAILURE_CODES).toContain("FB_PAGES_ANSWER_LOST");
    expect(new Set(FACEBOOK_EXCHANGE_FAILURE_CODES).size).toBe(
      FACEBOOK_EXCHANGE_FAILURE_CODES.length
    );
  });

  test("an empty, malformed, oversized or reserved vocabulary is refused", () => {
    expect(exchangeFailureCodesProblem(["FB_X_REFUSED"])).toBeNull();
    expect(exchangeFailureCodesProblem(undefined)).not.toBeNull();
    expect(exchangeFailureCodesProblem([])).not.toBeNull();

    for (const bad of ["lower", "A", "1ABC", "HAS SPACE", "A".repeat(65), ""]) {
      expect(exchangeFailureCodesProblem([bad]), bad).not.toBeNull();
    }

    expect(
      exchangeFailureCodesProblem(
        Array.from(
          { length: MAX_DECLARED_EXCHANGE_FAILURE_CODES + 1 },
          (_, i) => `CODE_${i}`
        )
      )
    ).not.toBeNull();

    for (const reserved of RESERVED_EXCHANGE_FAILURE_CODES) {
      expect(exchangeFailureCodesProblem([reserved]), reserved).toContain(
        reserved
      );
    }
  });

  test("only a declared code is audited; anything else, a token-shaped one included, becomes EXCHANGE_CODE_UNDECLARED", () => {
    const declared = ["FB_CODE_EXCHANGE_REFUSED"];

    expect(
      auditedExchangeFailureCode(declared, "FB_CODE_EXCHANGE_REFUSED")
    ).toBe("FB_CODE_EXCHANGE_REFUSED");

    for (const other of [
      "EAAGTOKENFRAGMENT0123", // shaped like a code: the old check let it through
      "fb_code_exchange_refused",
      "NO_SUBJECTS", // the job's own code, passed off by a connector
      "",
      42,
      null
    ]) {
      expect(auditedExchangeFailureCode(declared, other), String(other)).toBe(
        "EXCHANGE_CODE_UNDECLARED"
      );
    }

    expect(auditedExchangeFailureCode([], "FB_CODE_EXCHANGE_REFUSED")).toBe(
      "EXCHANGE_CODE_UNDECLARED"
    );
  });

  test("a connector that declares nothing, or a job code, is refused at composition, never composed", () => {
    const http = fakeFacebookGraph({ pages: [] }).http;
    const on = {
      SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED: "true",
      SOCIAL_META_APP_ID: "123456",
      SOCIAL_META_APP_SECRET: APP_SECRET,
      APP_ENV: "development"
    };
    const declaring = (failureCodes: readonly string[]) =>
      ((options) => ({
        ...createFacebookTokenExchanger(options),
        failureCodes
      })) as typeof createFacebookTokenExchanger;

    for (const bad of [[], ["NO_SUBJECTS"], ["lower"]]) {
      const composed = composeTokenExchangers(http, on, declaring(bad));

      expect(composed.exchangers, JSON.stringify(bad)).toEqual([]);
      expect(composed.refused, JSON.stringify(bad)).toHaveLength(1);
    }

    expect(
      composeTokenExchangers(http, on, declaring(["FB_X_REFUSED"])).exchangers
    ).toHaveLength(1);
  });
});

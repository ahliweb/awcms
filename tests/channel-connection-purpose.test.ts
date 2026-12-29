/**
 * Issue #2358, slice 1 (ADR-0205): what a connection was authorized FOR, and
 * which scopes a conversation capability needs. Pure rules, no database.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";

import {
  CHANNEL_CONNECTION_PURPOSE_TRIGGERS,
  CHANNEL_REPLY_PINNED_POLICIES
} from "../scripts/security-readiness";
import {
  clearChannelOAuthAdaptersForTests,
  getChannelOAuthAdapter,
  registerChannelOAuthAdapter,
  type ChannelOAuthAdapter
} from "../src/modules/channel-accounts/application/oauth-adapter-registry";
import { validateOAuthStart } from "../src/modules/channel-accounts/domain/channel-accounts-validation";
import {
  CONVERSATION_CAPABILITY_SCOPES,
  SOCIAL_TOKEN_PROVIDERS,
  connectionServesCapability,
  conversationCapabilityCovered,
  conversationScopesOf,
  holdsUnrequestedAuthority
} from "../src/modules/channel-accounts/domain/connection-purpose";
import {
  PROVIDER_MATRIX_VERSION,
  evaluateCapability,
  type AccountFacts,
  type ChannelCapability
} from "../src/modules/channel-accounts/domain/provider-matrix";

const IG_MESSAGES = "instagram_business_manage_messages";
const IG_COMMENTS = "instagram_business_manage_comments";

const adapter = (over: Partial<ChannelOAuthAdapter>): ChannelOAuthAdapter => ({
  provider: "instagram",
  supportsPkce: false,
  permittedScopes: ["instagram_business_basic"],
  buildAuthorizationUrl: () => "https://provider.example.test/authorize",
  ...over
});

describe("the scope table of the conversation capabilities", () => {
  test("holds exactly the reviewed scopes of the providers whose pages were read", () => {
    expect(CONVERSATION_CAPABILITY_SCOPES).toEqual({
      instagram: {
        dm: [[IG_MESSAGES]],
        comments: [[IG_COMMENTS]],
        reply: [[IG_MESSAGES], [IG_COMMENTS]],
        inbound: [[IG_MESSAGES], [IG_COMMENTS]]
      },
      facebook: {
        dm: [["pages_messaging", "pages_manage_metadata"]],
        comments: [["pages_manage_engagement", "pages_read_user_content"]],
        reply: [
          ["pages_messaging", "pages_manage_metadata"],
          ["pages_manage_engagement", "pages_read_user_content"]
        ],
        inbound: [
          ["pages_messaging", "pages_manage_metadata"],
          ["pages_manage_engagement", "pages_read_user_content"]
        ]
      },
      youtube: {
        comments: [["https://www.googleapis.com/auth/youtube.force-ssl"]],
        reply: [["https://www.googleapis.com/auth/youtube.force-ssl"]]
      }
    });
  });

  test("a capability needs EVERY scope of one set, and a declined permission costs only its own capability", () => {
    const comments = ["instagram_business_basic", IG_COMMENTS];

    expect(
      conversationCapabilityCovered("instagram", "comments", comments)
    ).toBe(true);
    expect(conversationCapabilityCovered("instagram", "reply", comments)).toBe(
      true
    );
    expect(conversationCapabilityCovered("instagram", "dm", comments)).toBe(
      false
    );
    // Half of a Facebook set is not the set.
    expect(
      conversationCapabilityCovered("facebook", "dm", ["pages_messaging"])
    ).toBe(false);
    expect(
      conversationCapabilityCovered("facebook", "reply", [
        "pages_messaging",
        "pages_read_user_content"
      ])
    ).toBe(false);
  });

  test("a provider or capability outside the table is never covered", () => {
    const everything = [
      IG_MESSAGES,
      IG_COMMENTS,
      ...conversationScopesOf("facebook"),
      ...conversationScopesOf("youtube")
    ];

    for (const [provider, capability] of [
      ["instagram", "publish"],
      ["instagram", "analytics"],
      ["youtube", "dm"],
      ["youtube", "inbound"],
      ["tiktok", "dm"],
      ["threads", "reply"],
      ["constructor", "reply"]
    ] as [string, ChannelCapability][]) {
      expect(
        conversationCapabilityCovered(provider, capability, everything),
        `${provider}.${capability}`
      ).toBe(false);
    }
  });
});

describe("a publishing connection of every social provider", () => {
  test("refuses each capability that reads or answers people, also where no scope list was reviewed", () => {
    for (const provider of SOCIAL_TOKEN_PROVIDERS) {
      for (const capability of [
        "reply",
        "dm",
        "comments",
        "inbound"
      ] as const) {
        expect(
          connectionServesCapability({
            provider,
            capability,
            purpose: "publishing",
            grantedScopes: null
          }),
          `${provider}.${capability}`
        ).toBe(false);
      }

      expect(
        connectionServesCapability({
          provider,
          capability: "publish",
          purpose: "publishing",
          grantedScopes: null
        }),
        provider
      ).toBe(true);
    }
  });
});

describe("the token policy of the reply role and the scope table", () => {
  test("name the same providers, except the ones that wait for their admission", () => {
    const policy = CHANNEL_REPLY_PINNED_POLICIES.find(
      (pin) => pin.policy === "awcms_channel_secrets_channel_reply_token"
    );
    const readable = [
      ...policy!.expression!.matchAll(/provider = '([a-z_]+)'/g)
    ].map((match) => match[1]!);

    expect(readable.length).toBeGreaterThan(0);

    // A provider the role may read a token of has a reviewed scope list for
    // `reply`, or no scope would stand between a grant and the token.
    for (const provider of readable) {
      expect(
        CONVERSATION_CAPABILITY_SCOPES[provider]?.reply?.length ?? 0,
        provider
      ).toBeGreaterThan(0);
    }

    // The other direction: the list may run ahead of the policy only by name.
    // The pull request that admits YouTube widens the policy and empties this.
    expect(
      Object.keys(CONVERSATION_CAPABILITY_SCOPES).filter(
        (provider) => !readable.includes(provider)
      )
    ).toEqual(["youtube"]);
  });
});

describe("a provider answer wider than the request", () => {
  const requested = ["instagram_business_basic", IG_COMMENTS];

  test("ends a conversation grant whatever the extra scope is", () => {
    for (const extra of [
      IG_MESSAGES,
      "instagram_business_content_publish",
      "something_new"
    ]) {
      expect(
        holdsUnrequestedAuthority("instagram", "conversation", requested, [
          ...requested,
          extra
        ]),
        extra
      ).toBe(true);
    }

    expect(
      holdsUnrequestedAuthority("instagram", "conversation", requested, [
        IG_COMMENTS
      ])
    ).toBe(false);
  });

  test("ends a publishing grant only when it could read or answer people", () => {
    const publish = ["pages_manage_posts", "pages_read_engagement"];

    expect(
      holdsUnrequestedAuthority("facebook", "publishing", publish, [
        ...publish,
        "pages_show_list"
      ])
    ).toBe(false);

    for (const scope of conversationScopesOf("facebook")) {
      expect(
        holdsUnrequestedAuthority("facebook", "publishing", publish, [
          ...publish,
          scope
        ]),
        scope
      ).toBe(true);
    }
  });
});

describe("evaluateCapability reads the purpose and the scopes of the connection", () => {
  const facts = (over: Partial<AccountFacts>): AccountFacts => ({
    provider: "instagram",
    accountKind: "professional_account",
    status: "connected",
    connectionGrantState: "active",
    connectionPurpose: "conversation",
    connectionScopes: ["instagram_business_basic", IG_COMMENTS],
    ...over
  });
  const verdict = (account: AccountFacts, capability: ChannelCapability) =>
    evaluateCapability({
      account,
      capability,
      row: {
        state: "granted",
        evidenceKind: "scope_list_hash",
        evidenceRef: "sha256:x",
        matrixVersion: PROVIDER_MATRIX_VERSION
      }
    });
  const refused = { allowed: false, code: "SCOPE_NOT_GRANTED" } as const;

  test("a conversation connection allows what its scopes cover and nothing else", () => {
    expect(verdict(facts({}), "comments")).toEqual({ allowed: true });
    expect(verdict(facts({}), "reply")).toEqual({ allowed: true });
    expect(verdict(facts({}), "dm")).toEqual(refused);
    expect(verdict(facts({}), "publish")).toEqual(refused);
    expect(verdict(facts({}), "analytics")).toEqual(refused);
  });

  test("a publishing connection publishes and never answers people", () => {
    const publishing = facts({
      connectionPurpose: "publishing",
      connectionScopes: null
    });

    expect(verdict(publishing, "publish")).toEqual({ allowed: true });

    for (const capability of ["reply", "dm", "comments", "inbound"] as const) {
      expect(verdict(publishing, capability), capability).toEqual(refused);
    }
  });

  test("an unread purpose or unread scopes are a refusal", () => {
    expect(verdict(facts({ connectionPurpose: null }), "publish")).toEqual(
      refused
    );
    expect(verdict(facts({ connectionScopes: null }), "comments")).toEqual(
      refused
    );
  });

  test("a provider outside social publishing is judged as before", () => {
    expect(
      verdict(
        facts({
          provider: "whatsapp_cloud",
          accountKind: "waba_phone_number",
          connectionPurpose: null,
          connectionScopes: null
        }),
        "dm"
      )
    ).toEqual({ allowed: true });
  });
});

describe("one adapter per provider AND purpose", () => {
  afterEach(clearChannelOAuthAdaptersForTests);

  test("an adapter without a purpose serves publishing; the pair cannot be registered twice", () => {
    const publishing = adapter({});
    const conversation = adapter({ purpose: "conversation" });

    registerChannelOAuthAdapter(publishing);
    expect(getChannelOAuthAdapter("instagram", "publishing")).toBe(publishing);
    expect(getChannelOAuthAdapter("instagram", "conversation")).toBeNull();

    registerChannelOAuthAdapter(conversation);
    expect(getChannelOAuthAdapter("instagram", "conversation")).toBe(
      conversation
    );
    expect(getChannelOAuthAdapter("instagram", "publishing")).toBe(publishing);
    expect(() => registerChannelOAuthAdapter(adapter({}))).toThrow();
    expect(() =>
      registerChannelOAuthAdapter(adapter({ purpose: "conversation" }))
    ).toThrow();
  });

  test("a conversation adapter must name the closed set of scopes it may ask for", () => {
    expect(() =>
      registerChannelOAuthAdapter(
        adapter({ purpose: "conversation", permittedScopes: undefined })
      )
    ).toThrow();
  });
});

describe("readiness pins the triggers of sql/1110", () => {
  const migration = readFileSync(
    new URL(
      "../sql/1110_awcms_channel_connection_purpose.sql",
      import.meta.url
    ),
    "utf8"
  );

  test("each pin is the text the migration creates, for every writer, and fires on exactly those columns", () => {
    expect(CHANNEL_CONNECTION_PURPOSE_TRIGGERS).toHaveLength(3);

    for (const pin of CHANNEL_CONNECTION_PURPOSE_TRIGGERS) {
      const body = new RegExp(
        `FUNCTION ${pin.fn}\\(\\)[\\s\\S]*?AS \\$function\\$\\n([\\s\\S]*?)\\n\\$function\\$;`
      ).exec(migration);

      expect(body?.[1]?.replace(/\s+/g, " ").trim(), pin.fn).toBe(pin.body);
      expect(pin.body, pin.fn).not.toContain("current_user");
      expect(migration.replace(/\s+/g, " "), pin.trigger).toContain(
        `CREATE TRIGGER ${pin.trigger} BEFORE ${
          pin.events === "insert"
            ? "INSERT"
            : `UPDATE OF ${pin.columns!.join(", ")}`
        } ON ${pin.table} FOR EACH ROW EXECUTE FUNCTION ${pin.fn}();`
      );
    }

    expect(migration).not.toContain("SECURITY DEFINER");
  });
});

describe("the start request", () => {
  const body = { provider: "instagram", scopes: ["a_scope"] };

  test("without `purpose` it is a publishing request", () => {
    expect(validateOAuthStart(body)).toMatchObject({
      valid: true,
      value: { purpose: "publishing" }
    });
  });

  test("`purpose` is one of the two values, or the request is refused", () => {
    expect(
      validateOAuthStart({ ...body, purpose: "conversation" })
    ).toMatchObject({ valid: true, value: { purpose: "conversation" } });

    for (const purpose of [null, "", "Publishing", "both", 1, ["publishing"]]) {
      expect(
        validateOAuthStart({ ...body, purpose }),
        String(purpose)
      ).toMatchObject({ valid: false, errors: [{ field: "purpose" }] });
    }
  });
});

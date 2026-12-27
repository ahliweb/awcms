/**
 * Pure rules of the Meta Cloud API multi-WABA sender binding (Issue #1143).
 * The database half is `tests/integration/whatsapp-meta-senders.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import { requiresAuthenticatedCallerBeforeBody } from "../src/lib/security/api-body-auth-boundary";
import {
  hashChannelCallbackToken,
  mintChannelCallbackToken,
  parseChannelCallbackToken
} from "../src/modules/_shared/channel-webhook-token";
import { computeMetaSignature } from "../src/modules/channel-accounts/application/webhook-subscription-directory";
import { validateCreateWebhookSubscription } from "../src/modules/channel-accounts/domain/channel-accounts-validation";
import {
  META_WEBHOOK_MAX_ACTIONS,
  META_ENTRY_MAX_AGE_MS,
  classifyMetaAccountUpdate,
  decideMetaSend,
  isServiceWindowOpen,
  metaCategoryForPurpose,
  nextProviderStatus,
  parseMetaWebhook,
  templateChangeWins
} from "../src/modules/whatsapp-delivery/domain/meta-cloud-policy";
import { validateMetaTemplateRecord } from "../src/modules/whatsapp-delivery/domain/whatsapp-validation";
import { createMetaCloudWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/meta-cloud-provider";
import { WHATSAPP_WEBHOOK_RECEIPT_RETENTION_DAYS } from "../src/modules/whatsapp-delivery/application/whatsapp-queue-purge";
import {
  WORKER_PURGE_POLICIES,
  evaluateWorkerPurgePolicies
} from "../scripts/security-readiness";

const TENANT = "a1143000-0000-4000-8000-00000000000a";
const SUB = "b1143000-0000-4000-8000-00000000000b";

describe("the callback token", () => {
  test("is minted with 256 random bits, parses back to its tenant and subscription, and only its hash is stored", () => {
    const token = mintChannelCallbackToken(TENANT, SUB);
    const parsed = parseChannelCallbackToken(token);

    expect(parsed).toEqual({
      tenantId: TENANT,
      subscriptionId: SUB,
      raw: token
    });
    expect(token).not.toBe(mintChannelCallbackToken(TENANT, SUB));
    expect(hashChannelCallbackToken(token)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hashChannelCallbackToken(token)).not.toContain(token);
  });

  test("anything that is not exactly the shape is refused", () => {
    const token = mintChannelCallbackToken(TENANT, SUB);

    for (const bad of [
      "",
      token.toUpperCase(),
      `${token}x`,
      token.replace("wcb1.", "wcb2."),
      token.slice(0, -1),
      `${TENANT}.${SUB}`,
      null,
      42,
      "x".repeat(500)
    ]) {
      expect(parseChannelCallbackToken(bad)).toBeNull();
    }
  });
});

describe("the public route is declared, and only it", () => {
  test("the middleware lets the Meta webhook reach its own verification; neighbouring paths still need a session", () => {
    const token = mintChannelCallbackToken(TENANT, SUB);

    expect(
      requiresAuthenticatedCallerBeforeBody(
        "POST",
        `/api/v1/whatsapp/webhooks/meta/${token}`
      )
    ).toBe(false);
    expect(
      requiresAuthenticatedCallerBeforeBody(
        "POST",
        `/api/v1/whatsapp/webhooks/meta/${token}/`
      )
    ).toBe(false);

    for (const path of [
      "/api/v1/whatsapp/webhooks/meta",
      `/api/v1/whatsapp/webhooks/meta/${token}/extra`,
      `/api/v1/whatsapp/webhooks/starsender/${token}`,
      "/api/v1/whatsapp/meta-templates"
    ]) {
      expect(requiresAuthenticatedCallerBeforeBody("POST", path), path).toBe(
        true
      );
    }

    expect(
      requiresAuthenticatedCallerBeforeBody(
        "PUT",
        `/api/v1/whatsapp/webhooks/meta/${token}`
      )
    ).toBe(true);
  });
});

describe("Meta send rules", () => {
  const approved = {
    status: "APPROVED" as const,
    category: "UTILITY" as const
  };

  test("a template message needs a sendable approval of the purpose's category", () => {
    expect(
      decideMetaSend({
        purpose: "transactional",
        hasProviderTemplate: true,
        approval: approved,
        windowOpen: false
      })
    ).toEqual({ ok: true, mode: "template" });

    for (const approval of [
      null,
      { status: "PENDING" as const, category: "UTILITY" as const },
      { status: "PAUSED" as const, category: "UTILITY" as const },
      { status: "FLAGGED" as const, category: "UTILITY" as const },
      { status: "REJECTED" as const, category: "UTILITY" as const },
      { status: "APPROVED" as const, category: "MARKETING" as const }
    ]) {
      expect(
        decideMetaSend({
          purpose: "transactional",
          hasProviderTemplate: true,
          approval,
          windowOpen: true
        })
      ).toEqual({ ok: false, reason: "TEMPLATE_NOT_APPROVED" });
    }

    expect(metaCategoryForPurpose("marketing")).toBe("MARKETING");
    expect(metaCategoryForPurpose("security")).toBe("AUTHENTICATION");
  });

  test("free text only inside the window, and never for marketing or a one-time code", () => {
    const base = {
      hasProviderTemplate: false,
      approval: null
    } as const;

    expect(
      decideMetaSend({ ...base, purpose: "transactional", windowOpen: true })
    ).toEqual({ ok: true, mode: "session" });
    expect(
      decideMetaSend({ ...base, purpose: "transactional", windowOpen: false })
    ).toEqual({ ok: false, reason: "OUTSIDE_SERVICE_WINDOW" });
    expect(
      decideMetaSend({ ...base, purpose: "marketing", windowOpen: true })
    ).toEqual({ ok: false, reason: "TEMPLATE_NOT_APPROVED" });
    // Issue #2254.
    expect(
      decideMetaSend({ ...base, purpose: "security", windowOpen: true })
    ).toEqual({ ok: false, reason: "TEMPLATE_NOT_APPROVED" });
  });

  test("the window is 24 hours from the last inbound message, and a future timestamp opens nothing", () => {
    const now = new Date("2026-11-11T12:00:00Z");

    expect(isServiceWindowOpen(null, now)).toBe(false);
    expect(isServiceWindowOpen(new Date("2026-11-10T12:00:01Z"), now)).toBe(
      true
    );
    expect(isServiceWindowOpen(new Date("2026-11-10T12:00:00Z"), now)).toBe(
      false
    );
    expect(isServiceWindowOpen(new Date("2026-11-11T13:00:00Z"), now)).toBe(
      false
    );
  });

  test("a template status change wins only when newer; on a tie the not-sendable one wins", () => {
    const t = new Date("2026-11-11T00:00:00Z");
    const later = new Date("2026-11-11T00:00:01Z");

    expect(
      templateChangeWins({
        current: { status: "APPROVED", eventAt: later },
        incoming: { status: "PAUSED", eventAt: t }
      })
    ).toBe(false);
    expect(
      templateChangeWins({
        current: { status: "APPROVED", eventAt: t },
        incoming: { status: "PAUSED", eventAt: t }
      })
    ).toBe(true);
    expect(
      templateChangeWins({
        current: { status: "PAUSED", eventAt: t },
        incoming: { status: "APPROVED", eventAt: t }
      })
    ).toBe(false);
  });
});

describe("provider status is forward-only", () => {
  test("repeats, late older statuses and anything after failed change nothing", () => {
    expect(nextProviderStatus(null, "sent")).toBe("sent");
    expect(nextProviderStatus("sent", "delivered")).toBe("delivered");
    expect(nextProviderStatus("delivered", "delivered")).toBeNull();
    expect(nextProviderStatus("read", "delivered")).toBeNull();
    expect(nextProviderStatus("sent", "failed")).toBe("failed");
    expect(nextProviderStatus("delivered", "failed")).toBeNull();
    expect(nextProviderStatus("failed", "read")).toBeNull();
  });
});

describe("WABA account events", () => {
  test("restrictive events restrict, the documented reversals clear only their own reason, unknown ban states restrict", () => {
    expect(classifyMetaAccountUpdate({ event: "ACCOUNT_DELETED" })).toEqual({
      kind: "restrict",
      reason: "ACCOUNT_DELETED"
    });
    expect(
      classifyMetaAccountUpdate({
        event: "DISABLED_UPDATE",
        ban_info: { waba_ban_state: "REINSTATE" }
      })
    ).toEqual({ kind: "clear", reason: "DISABLED" });
    expect(
      classifyMetaAccountUpdate({
        event: "DISABLED_UPDATE",
        ban_info: { waba_ban_state: "SOMETHING_NEW" }
      })
    ).toEqual({ kind: "restrict", reason: "DISABLED" });
    expect(classifyMetaAccountUpdate({ event: "ACCOUNT_RECONNECTED" })).toEqual(
      { kind: "clear", reason: "OFFBOARDED" }
    );
    expect(
      classifyMetaAccountUpdate({ event: "VOLUME_BASED_PRICING_TIER_UPDATE" })
    ).toEqual({ kind: "ignore" });
  });
});

describe("the webhook payload is read within the token's binding", () => {
  const binding = { wabaId: "222", phoneNumberId: "111" };
  const now = new Date("2026-11-11T12:00:00Z");

  test("another WABA or phone number id is dropped and counted, never applied", () => {
    const parsed = parseMetaWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "999",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "111" },
                  statuses: [{ id: "w1", status: "read" }]
                }
              }
            ]
          },
          {
            id: "222",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "333" },
                  statuses: [{ id: "w2", status: "read" }]
                }
              },
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "111" },
                  statuses: [
                    { id: "w3", status: "read", recipient_id: "6281234567890" }
                  ]
                }
              }
            ]
          }
        ]
      },
      binding,
      now
    );

    expect(parsed.bindingMismatches).toBe(2);
    expect(parsed.actions).toEqual([
      {
        kind: "status",
        providerMessageId: "w3",
        messageId: null,
        status: "read",
        recipientDigits: "6281234567890",
        recipientUserId: null,
        failureCode: null
      }
    ]);
  });

  test("inbound messages carry only the sender's digits and a clamped time, never content", () => {
    const parsed = parseMetaWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "222",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "111" },
                  messages: [
                    {
                      from: "6281234567890",
                      timestamp: "9999999999",
                      text: { body: "secret words" }
                    }
                  ]
                }
              }
            ]
          }
        ]
      },
      binding,
      now
    );

    expect(parsed.actions).toEqual([
      { kind: "inbound", fromDigits: "6281234567890", at: now }
    ]);
    expect(JSON.stringify(parsed.actions)).not.toContain("secret words");
  });

  test("a payload that is not a WhatsApp business account object is ignored", () => {
    expect(
      parseMetaWebhook({ object: "page", entry: [] }, binding, now)
    ).toMatchObject({ actions: [], bindingMismatches: 0, ignored: 1 });
  });

  // #1267 audit M3: `entry.time` orders template, limit and account events.
  // A future one would win against every genuine later event (state frozen
  // until 2100); a finite but out-of-range one was an `Invalid Date`, a 503,
  // and Meta retrying the delivery for a week.
  // An inbound message timestamp past the Date range is unreadable: the
  // message is ignored, never an `Invalid Date` window.
  test.each([
    ["the year 2100", 4102444800, ["account", "inbound", "template"]],
    // #1298 L2: an unreadable time is no stated time, so the WABA-level changes
    // are refused (they used to be applied as "now"); the unreadable inbound
    // timestamp is ignored as before.
    ["1e300", 1e300, []],
    [
      "a twelve-digit string far in the future",
      "999999999999",
      ["account", "inbound", "template"]
    ]
  ] as const)(
    "an entry.time of %s is clamped to the moment the webhook arrived",
    (_label, time, kinds) => {
      const parsed = parseMetaWebhook(
        {
          object: "whatsapp_business_account",
          entry: [
            {
              id: "222",
              time,
              changes: [
                {
                  field: "message_template_status_update",
                  value: {
                    event: "APPROVED",
                    message_template_category: "MARKETING",
                    message_template_name: "promo",
                    message_template_language: "en_US"
                  }
                },
                {
                  field: "account_update",
                  value: { event: "DISABLED_UPDATE" }
                },
                {
                  field: "messages",
                  value: {
                    metadata: { phone_number_id: "111" },
                    messages: [{ from: "6281234567890", timestamp: time }]
                  }
                }
              ]
            }
          ]
        },
        binding,
        now
      );
      const stamped = parsed.actions.flatMap((action) =>
        "eventAt" in action
          ? [action.eventAt]
          : action.kind === "inbound"
            ? [action.at]
            : []
      );

      expect(parsed.actions.map((action) => action.kind).sort()).toEqual([
        ...kinds
      ]);
      for (const at of stamped) expect(at.getTime()).toBe(now.getTime());
    }
  );

  test("a past entry.time is kept as Meta stated it", () => {
    const parsed = parseMetaWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "222",
            time: Math.floor(now.getTime() / 1000) - 3600,
            changes: [
              {
                field: "account_update",
                value: { event: "DISABLED_UPDATE" }
              }
            ]
          }
        ]
      },
      binding,
      now
    );
    const account = parsed.actions[0] as { eventAt: Date };

    expect(account.eventAt.getTime()).toBe(now.getTime() - 3_600_000);
  });
});

// #1298 L2: a captured signed body must not apply again once its receipt is
// gone (purged after eight days, or recorded under a rotated token's older
// subscription). The WABA-level changes need a STATED entry.time inside the
// horizon, which sits strictly below the receipt retention.
// Issue #2323: Meta never repeats a delivery that was answered 200, so an item
// the parser drops WITHOUT counting it is lost and nobody can see it.
describe("nothing leaves the webhook parser uncounted (#2323)", () => {
  const binding = { wabaId: "222", phoneNumberId: "111" };
  const now = new Date("2026-11-11T12:00:00Z");
  const statuses = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: `w${i}`, status: "read" }));
  const messages = (count: number) =>
    Array.from({ length: count }, () => ({
      from: "6281234567890",
      timestamp: "1700000000"
    }));
  const ofTheNumber = (value: Record<string, unknown>) => ({
    field: "messages",
    value: { metadata: { phone_number_id: "111" }, ...value }
  });
  const parse = (entry: unknown) =>
    parseMetaWebhook(
      { object: "whatsapp_business_account", entry },
      binding,
      now
    );

  test("no list in a delivery is cut short", () => {
    const parsed = parse([
      {
        id: "222",
        changes: [
          ofTheNumber({ statuses: statuses(501), messages: messages(502) })
        ]
      },
      {
        id: "222",
        changes: Array.from({ length: 101 }, () =>
          ofTheNumber({ statuses: statuses(1) })
        )
      },
      ...Array.from({ length: 101 }, () => ({
        id: "222",
        changes: [ofTheNumber({ messages: messages(1) })]
      }))
    ]);

    expect(parsed.actions).toHaveLength(501 + 502 + 101 + 101);
    expect(parsed.ignored).toBe(0);
    expect(parsed.bindingMismatches).toBe(0);
  });

  const inBoundEntry = (changes: unknown) => [{ id: "222", changes }];

  test.each([
    ["an entry list that is not a list", { id: "222" }],
    ["an empty entry list", []],
    ["an entry that is not an object", ["x"]],
    ["a change list that is not a list", inBoundEntry({ field: "messages" })],
    ["a missing change list", [{ id: "222" }]],
    ["a change that is not an object", inBoundEntry(["x"])],
    ["a change without a value", inBoundEntry([{ field: "messages" }])],
    [
      "a change of a field that is not handled",
      inBoundEntry([{ field: "security", value: {} }])
    ],
    [
      "a status list that is not a list",
      inBoundEntry([ofTheNumber({ statuses: { id: "w1", status: "read" } })])
    ],
    [
      "a message list that is not a list",
      inBoundEntry([ofTheNumber({ messages: "x" })])
    ],
    [
      "a change with neither statuses nor messages",
      inBoundEntry([ofTheNumber({ errors: [{ code: 1 }] })])
    ],
    [
      "a status without a message id",
      inBoundEntry([ofTheNumber({ statuses: [{ status: "read" }] })])
    ],
    [
      "a message that names nobody",
      inBoundEntry([ofTheNumber({ messages: [{ timestamp: "1700000000" }] })])
    ],
    [
      "a notice from WhatsApp itself, which nobody wrote",
      inBoundEntry([
        ofTheNumber({ messages: [{ ...messages(1)[0], type: "system" }] })
      ])
    ]
  ])("%s is counted once as ignored", (_what, entry) => {
    expect(parse(entry)).toMatchObject({
      actions: [],
      bindingMismatches: 0,
      ignored: 1
    });
  });

  test("an unreadable list beside a good one is counted, and the good one is read", () => {
    const parsed = parse(
      inBoundEntry([ofTheNumber({ statuses: "x", messages: messages(2) })])
    );

    expect(parsed.actions).toHaveLength(2);
    expect(parsed.ignored).toBe(1);
  });

  test("an entry of another WABA counts what it held", () => {
    const parsed = parse([
      { id: "999", changes: [ofTheNumber({}), ofTheNumber({})] },
      { id: "999" }
    ]);

    expect(parsed).toMatchObject({
      actions: [],
      bindingMismatches: 3,
      ignored: 0
    });
  });
});

describe("a sender without a phone number (#2323)", () => {
  const binding = { wabaId: "222", phoneNumberId: "111" };
  const now = new Date("2026-11-11T12:00:00Z");
  const at = new Date(1_700_000_000_000);
  const parseMessage = (message: Record<string, unknown>) =>
    parseMetaWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "222",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "111" },
                  messages: [{ timestamp: "1700000000", ...message }]
                }
              }
            ]
          }
        ]
      },
      binding,
      now
    );

  test("is named by the business-scoped user id Meta sends instead", () => {
    expect(
      parseMessage({ from_user_id: "ID.13491208655302741918" }).actions
    ).toEqual([
      { kind: "inbound", fromUserId: "ID.13491208655302741918", at }
    ] as never);
  });

  test("a phone number wins when both are there: one message, one window", () => {
    expect(
      parseMessage({
        from: "6281234567890",
        from_user_id: "ID.13491208655302741918"
      }).actions
    ).toEqual([{ kind: "inbound", fromDigits: "6281234567890", at }]);
  });

  test.each([
    ["no country", "13491208655302741918"],
    ["a lower-case country", "id.13491208655302741918"],
    ["nothing after the period", "ID."],
    ["more than 128 characters after the period", `ID.${"9".repeat(129)}`],
    ["another character", "ID.1349-1208"],
    ["a line break at the end", "ID.13491208\n"],
    ["an object in place of text", { id: "ID.13491208655302741918" }]
  ])("a user id with %s is ignored", (_what, id) => {
    expect(parseMessage({ from_user_id: id })).toMatchObject({
      actions: [],
      bindingMismatches: 0,
      ignored: 1,
      unreadableSenders: 1
    });
  });

  test("other things left out are not counted as unreadable senders", () => {
    const from = "6281234567890";

    for (const message of [
      { from, type: "system" },
      { type: "system" },
      { from, timestamp: "soon" }
    ]) {
      expect(parseMessage(message)).toMatchObject({
        ignored: 1,
        unreadableSenders: 0
      });
    }
  });
});

describe("the entry.time replay horizon (#1298 L2)", () => {
  const binding = { wabaId: "222", phoneNumberId: "111" };
  const now = new Date("2026-11-11T12:00:00Z");
  const payload = (entry: Record<string, unknown>) => ({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "222",
        ...entry,
        changes: [
          {
            field: "message_template_status_update",
            value: {
              event: "APPROVED",
              message_template_category: "MARKETING",
              message_template_name: "promo",
              message_template_language: "en_US"
            }
          },
          { field: "account_update", value: { event: "DISABLED_UPDATE" } },
          {
            field: "phone_number_quality_update",
            value: {
              display_phone_number: "1",
              event: "UPGRADE",
              current_limit: "TIER_1K"
            }
          },
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "111" },
              statuses: [{ id: "wamid.AAA", status: "read" }]
            }
          }
        ]
      }
    ]
  });
  const kinds = (entry: Record<string, unknown>) =>
    parseMetaWebhook(payload(entry), binding, now)
      .actions.map((action) => action.kind)
      .sort();
  const seconds = (ageMs: number) => Math.floor((now.getTime() - ageMs) / 1000);

  test("the horizon is strictly below the receipt retention, so the two overlap", () => {
    expect(META_ENTRY_MAX_AGE_MS).toBeLessThan(
      WHATSAPP_WEBHOOK_RECEIPT_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );
    // Meta retries for up to seven days: a genuine retry is never refused.
    expect(META_ENTRY_MAX_AGE_MS).toBeGreaterThanOrEqual(
      7 * 24 * 60 * 60 * 1000
    );
  });

  test("an entry inside the horizon applies all of its changes", () => {
    expect(kinds({ time: seconds(6 * 24 * 60 * 60 * 1000) })).toEqual([
      "account",
      "limit",
      "status",
      "template"
    ]);
  });

  test("an entry older than the horizon changes no WABA state; its status still reads (forward-only by rank)", () => {
    const parsed = parseMetaWebhook(
      payload({ time: seconds(META_ENTRY_MAX_AGE_MS + 60_000) }),
      binding,
      now
    );

    expect(parsed.actions.map((action) => action.kind)).toEqual(["status"]);
    expect(parsed.ignored).toBe(3);
  });

  test("an entry with no stated time (a captured body stripped of it) changes no WABA state either", () => {
    expect(kinds({})).toEqual(["status"]);
    expect(kinds({ time: "not-a-number" })).toEqual(["status"]);
    expect(kinds({ time: 0 })).toEqual(["status"]);
  });
});

describe("validation and the adapter", () => {
  test("an operator approval needs evidence; the app secret is shape-checked and never echoed", () => {
    const base = {
      containerAccountId: SUB,
      name: "order_update",
      language: "id",
      category: "UTILITY",
      status: "APPROVED"
    };

    expect(validateMetaTemplateRecord(base).valid).toBe(false);
    expect(
      validateMetaTemplateRecord({ ...base, evidenceRef: "WM-123" }).valid
    ).toBe(true);
    expect(
      validateMetaTemplateRecord({ ...base, status: "PAUSED" }).valid
    ).toBe(true);
    expect(
      validateMetaTemplateRecord({
        ...base,
        evidenceRef: "x",
        phoneNumberId: "1"
      }).valid
    ).toBe(false);

    const refused = validateCreateWebhookSubscription({ appSecret: "short" });

    expect(refused.valid).toBe(false);
    expect(JSON.stringify(refused)).not.toContain("short");
    expect(
      validateCreateWebhookSubscription({
        appSecret: "0123456789abcdef0123456789abcdef"
      }).valid
    ).toBe(true);
  });

  test("X-Hub-Signature-256 is the HMAC-SHA256 of the exact bytes", () => {
    expect(computeMetaSignature("secret", "{}")).toBe(
      new Bun.CryptoHasher("sha256", "secret").update("{}").digest("hex")
    );
    expect(computeMetaSignature("secret", "{ }")).not.toBe(
      computeMetaSignature("secret", "{}")
    );
  });

  test("the Meta adapter sends free text ONLY when the dispatcher verified the window, otherwise templates only", async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = createMetaCloudWhatsappProvider({
      accessToken: "token",
      phoneNumberId: "1110000000001",
      apiVersion: "v21.0",
      timeoutMs: 1000,
      breakerKey: "it1143-test",
      http: async (_url, request) => {
        bodies.push(JSON.parse(request.body));

        return {
          ok: true,
          status: 200,
          body: '{"messages":[{"id":"wamid.X"}]}'
        };
      }
    });
    const request = {
      to: "+6281234567890",
      toMasked: "masked",
      body: "Hello",
      templateKey: "x.y",
      parameters: []
    };

    expect(await provider.send(request)).toMatchObject({
      ok: false,
      failureCode: "template_not_approved"
    });
    expect(bodies).toHaveLength(0);
    expect(
      await provider.send({ ...request, serviceWindowOpen: true })
    ).toMatchObject({ ok: true, providerMessageId: "wamid.X" });
    expect(bodies[0]).toMatchObject({
      type: "text",
      text: { body: "Hello", preview_url: false }
    });
    // A provider template always wins: the window never turns a template into text.
    await provider.send({
      ...request,
      serviceWindowOpen: true,
      providerTemplate: { name: "t", language: "id" }
    });
    expect(bodies[1]).toMatchObject({ type: "template" });
  });
});

describe("security:readiness pins the worker's purge-only DELETE (review L-2)", () => {
  const exact = Object.entries(WORKER_PURGE_POLICIES).map(
    ([name, expression]) => ({
      name,
      restrictive: true,
      command: "d",
      worker_only: true,
      expression
    })
  );

  test("the exact policies pass", () => {
    expect(evaluateWorkerPurgePolicies(exact)).toEqual([]);
  });

  test("every widening, weakening or loss is a finding (mutations go red)", () => {
    // Mutates ONE policy (by index) and keeps the others, so each case yields
    // exactly one finding.
    const change =
      (index: number, patch: Partial<(typeof exact)[number]>) =>
      (rows: typeof exact) =>
        rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
    const drop = (index: number) => (rows: typeof exact) =>
      rows.filter((_, i) => i !== index);
    const mutations: ((rows: typeof exact) => typeof exact)[] = [
      drop(0),
      drop(2),
      change(0, { restrictive: false }),
      change(0, { command: "*" }),
      change(0, { worker_only: false }),
      change(0, {
        expression: "(last_inbound_at < (now() - '00:00:00'::interval))"
      }),
      change(1, { expression: "true" }),
      // sql/394 (audit LOW-1): the queue policy loses its status or its age half,
      // is made permissive, or is widened.
      change(2, { expression: "(updated_at < (now() - '7 days'::interval))" }),
      change(2, {
        expression:
          "(status = ANY (ARRAY['sent'::text, 'failed'::text, 'cancelled'::text, 'expired'::text]))"
      }),
      change(2, { restrictive: false }),
      change(2, { expression: "true" })
    ];

    for (const mutate of mutations) {
      expect(evaluateWorkerPurgePolicies(mutate(exact)).length).toBe(1);
    }
  });
});

describe("what a module of the app is given of the messages (#2323)", () => {
  const now = new Date("2026-11-11T12:00:00Z");
  const messagesOf = (messages: unknown, contacts?: unknown) =>
    parseMetaWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "222",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "111" },
                  contacts,
                  messages
                }
              }
            ]
          }
        ]
      },
      { wabaId: "222", phoneNumberId: "111" },
      now
    ).messages;

  test("a message this module leaves out is handed over too, with null for what is not known", () => {
    const notice = {
      from: "6281234567890",
      id: "wamid.a",
      timestamp: "1700000000",
      type: "system"
    };
    const unknown = { from_user_id: "new-form-1", id: 7, type: 8 };

    expect(messagesOf([notice, unknown, "x"])).toEqual([
      {
        providerMessageId: "wamid.a",
        sender: { kind: "phone", e164: "+6281234567890" },
        at: new Date(1_700_000_000_000),
        type: "system",
        raw: notice,
        contacts: []
      },
      {
        providerMessageId: null,
        sender: null,
        at: null,
        type: null,
        raw: unknown,
        contacts: []
      },
      {
        providerMessageId: null,
        sender: null,
        at: null,
        type: null,
        raw: "x",
        contacts: []
      }
    ]);
  });

  test("one message more than a webhook may have is enough to refuse it, so no more are collected", () => {
    expect(messagesOf(Array.from({ length: 6_000 }, () => 0))).toHaveLength(
      META_WEBHOOK_MAX_ACTIONS + 1
    );
  });

  test("a time in the future is the time of arrival, as for the window", () => {
    expect(
      messagesOf([{ from: "6281234567890", timestamp: "4000000000" }])[0]!.at
    ).toEqual(now);
  });
});

/** Issue #2347: the parts of a message to a business-scoped user id that need no database. */
import { describe, expect, test } from "bun:test";

import {
  isBusinessScopedUserId,
  parseMetaWebhook
} from "../src/modules/whatsapp-delivery/domain/meta-cloud-policy";
import type { WhatsappSendRequest } from "../src/modules/whatsapp-delivery/domain/whatsapp-provider-contract";
import {
  buildRecipientHashes,
  buildUserIdHashes,
  maskRecipientValue,
  parseRecipientHashKeys,
  recipientHashes
} from "../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import { validateSuppressionCreateInput } from "../src/modules/whatsapp-delivery/domain/whatsapp-validation";
import { createFonnteWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/fonnte-provider";
import { createLogWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/log-whatsapp-provider";
import { createStarsenderWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/starsender-provider";
import { scrubProviderText } from "../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";

const USER_ID = "US.13491208655302741918";
const TENANT = "a2347000-0000-4000-8000-00000000000a";
const parsed = parseRecipientHashKeys({
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7)).toString("base64")}`
} as unknown as NodeJS.ProcessEnv);

if (!parsed.ok) throw new Error(parsed.reason);

const ring = parsed;

describe("the user id", () => {
  test("only Meta's plain form is one", () => {
    expect(isBusinessScopedUserId(USER_ID)).toBe(true);
    expect(isBusinessScopedUserId(`ID.${"a".repeat(128)}`)).toBe(true);

    for (const value of [
      "US.ENT.11815799212886844830",
      "us.1",
      "US.",
      "USA.1",
      `US.${"1".repeat(129)}`,
      `${USER_ID}\n`,
      "US.1-2",
      6281234567890,
      null
    ]) {
      expect(isBusinessScopedUserId(value), String(value)).toBe(false);
    }
  });

  test("is hashed as what it is, never as a number", () => {
    expect(
      recipientHashes(TENANT, { kind: "user_id", value: USER_ID }, ring)
    ).toEqual(buildUserIdHashes(TENANT, USER_ID, ring));
    expect(
      recipientHashes(TENANT, { kind: "phone", value: "+6281234567890" }, ring)
    ).toEqual(buildRecipientHashes(TENANT, "+6281234567890", ring));
    expect(
      recipientHashes(TENANT, { kind: "user_id", value: USER_ID }, ring).primary
    ).not.toBe(
      recipientHashes(TENANT, { kind: "phone", value: USER_ID }, ring).primary
    );
  });

  test("shows its country and four last characters, and a short one none", () => {
    expect(maskRecipientValue({ kind: "user_id", value: USER_ID })).toBe(
      "US.****1918"
    );
    expect(maskRecipientValue({ kind: "user_id", value: "US.12345678" })).toBe(
      "US.****"
    );
    expect(maskRecipientValue({ kind: "phone", value: "+6281234567890" })).toBe(
      "+*********7890"
    );
  });

  test("leaves no trace in the text of a provider", () => {
    expect(
      scrubProviderText(`To ${USER_ID}, ID.abcDEF123xyz and US.ENT.118157992.`)
    ).toBe("To [user id], [user id] and [user id].");
    expect(scrubProviderText("Error in US. Try again. OK.")).toBe(
      "Error in US. Try again. OK."
    );
  });
});

describe("the other providers", () => {
  const request: WhatsappSendRequest = {
    to: USER_ID,
    recipientKind: "user_id",
    toMasked: "US.****1918",
    body: "Hello",
    templateKey: "ituser.reply",
    parameters: []
  };

  test("refuse a user id for good, without a call", async () => {
    let calls = 0;
    const http = async () => {
      calls += 1;

      return { ok: true as const, status: 200, body: "{}" };
    };

    for (const provider of [
      createLogWhatsappProvider(),
      createFonnteWhatsappProvider({
        token: "fixture-token",
        timeoutMs: 1000,
        http
      }),
      createStarsenderWhatsappProvider({
        deviceKey: "fixture-device-key-0001",
        timeoutMs: 1000,
        http
      })!
    ]) {
      expect(await provider.send(request)).toMatchObject({
        ok: false,
        retryable: false,
        failureCode: "recipient_not_supported",
        outcome: "not_sent"
      });
    }

    expect(calls).toBe(0);
  });
});

describe("the status webhook", () => {
  const parse = (status: Record<string, unknown>) =>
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
                  statuses: [{ id: "wamid.1", status: "sent", ...status }]
                }
              }
            ]
          }
        ]
      },
      { wabaId: "222", phoneNumberId: "111" },
      new Date()
    ).actions[0];

  test("keeps both names of the person apart", () => {
    expect(parse({ recipient_user_id: USER_ID })).toMatchObject({
      recipientDigits: null,
      recipientUserId: USER_ID
    });
    expect(
      parse({ recipient_user_id: USER_ID, recipient_id: "6281234567890" })
    ).toMatchObject({
      recipientDigits: "6281234567890",
      recipientUserId: USER_ID
    });
    expect(parse({ recipient_user_id: "US.ENT.1" })).toMatchObject({
      recipientDigits: null,
      recipientUserId: null
    });
  });
});

describe("the ban request", () => {
  const validate = (body: unknown) => validateSuppressionCreateInput(body);

  test("names one number or one user id", () => {
    expect(validate({ userId: USER_ID, reason: "manual" })).toEqual({
      valid: true,
      value: { userId: USER_ID, reason: "manual" }
    });
    expect(validate({ phone: "+6281234567890", reason: "manual" })).toEqual({
      valid: true,
      value: { phone: "+6281234567890", reason: "manual" }
    });

    for (const body of [
      { reason: "manual" },
      { userId: USER_ID, phone: "+6281234567890", reason: "manual" },
      { userId: "US.ENT.1", reason: "manual" },
      { userId: 7, reason: "manual" },
      { userId: null, phone: "+6281234567890", reason: "manual" },
      { userId: USER_ID, reason: "hard_failure" },
      { userId: USER_ID, reason: "manual", note: "x" }
    ]) {
      expect(validate(body).valid, JSON.stringify(body)).toBe(false);
    }
  });
});

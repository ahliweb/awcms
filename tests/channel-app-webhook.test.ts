/**
 * Issue #2332: the pure half of app-level webhooks. What needs the database
 * (whose account, whose token, what a refusal leaves behind) is in
 * `tests/integration/channel-app-webhook.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  computeAppSignature,
  isAppSecretShape,
  isAppWebhookProvider,
  readAppSignature,
  splitAppWebhookBody
} from "../src/modules/channel-accounts/domain/app-webhook";

const bytes = (text: string) => new TextEncoder().encode(text);
const HEX = "ab".repeat(32);

describe("app-level webhook signatures (Issue #2332)", () => {
  test("the HMAC is the published one (RFC 4231, test case 2)", () => {
    expect(
      computeAppSignature("Jefe", "", bytes("what do ya want for nothing?"))
    ).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    // The prefix is signed in front of the body, with nothing in between.
    expect(
      computeAppSignature("Jefe", "what do ya ", bytes("want for nothing?"))
    ).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });

  test("only the documented header forms are read", () => {
    expect(readAppSignature("facebook", `sha256=${HEX}`)).toEqual({
      wellFormed: true,
      digest: HEX,
      signedAt: null,
      prefix: ""
    });
    expect(readAppSignature("tiktok", `t=1766725200,s=${HEX}`)).toEqual({
      wellFormed: true,
      digest: HEX,
      signedAt: 1766725200,
      prefix: "1766725200."
    });

    for (const header of [
      null,
      "",
      HEX,
      `sha1=${HEX}`,
      `sha256=${HEX.toUpperCase()}`,
      `sha256=${HEX}0`,
      `t=1766725200,s=${HEX}`
    ]) {
      expect(readAppSignature("instagram", header).wellFormed).toBe(false);
    }

    for (const header of [
      null,
      `s=${HEX},t=1766725200`,
      `t=-1,s=${HEX}`,
      `t=1e3,s=${HEX}`,
      `t=1766725200,s=${HEX},s=${HEX}`,
      `sha256=${HEX}`
    ]) {
      const read = readAppSignature("tiktok", header);

      expect(read.wellFormed).toBe(false);
      expect(read.digest).toBe("0".repeat(64));
    }
  });

  test("a secret is checked for shape, a provider against the closed list", () => {
    expect(isAppSecretShape("facebook", "a".repeat(32))).toBe(true);
    expect(isAppSecretShape("facebook", `${"a".repeat(31)}-`)).toBe(false);
    expect(isAppSecretShape("tiktok", `${"a".repeat(31)}-`)).toBe(true);

    for (const provider of ["facebook", "tiktok"] as const) {
      expect(isAppSecretShape(provider, "a".repeat(15))).toBe(false);
      expect(isAppSecretShape(provider, "a".repeat(129))).toBe(false);
      expect(isAppSecretShape(provider, `${"a".repeat(20)}\n`)).toBe(false);
    }

    expect(isAppWebhookProvider("instagram")).toBe(true);
    expect(isAppWebhookProvider("whatsapp_cloud")).toBe(false);
    expect(isAppWebhookProvider("toString")).toBe(false);
  });

  test("a part that names no account keeps its place, so it can be counted", () => {
    expect(
      splitAppWebhookBody(
        "facebook",
        bytes('{"object":"page","entry":[{"id":"1"},{"id":2},null]}')
      )
    ).toEqual([
      { externalId: "1", payload: { id: "1" } },
      { externalId: null, payload: { id: 2 } },
      { externalId: null, payload: {} }
    ]);
    expect(
      splitAppWebhookBody("facebook", bytes('{"object":"page","entry":[]}'))
    ).toEqual([]);
    expect(splitAppWebhookBody("tiktok", bytes('{"event":"x"}'))).toBeNull();
  });
});

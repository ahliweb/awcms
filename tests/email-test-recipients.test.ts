/**
 * The pure rules of the test-recipient allowlist management (Issue #1627). The
 * database behaviour (isolation, idempotency, the bound, the grants) is
 * `tests/integration/email-test-recipients.integration.test.ts`; the screen is
 * `tests/admin-email-senders-page-contract.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT,
  validateEmailTestRecipientInput
} from "../src/modules/email/domain/email-test-recipients";
import { personOnlyRefusal } from "../src/modules/email/application/webhook-route-support";
import { isHighRiskAction } from "../src/modules/identity-access/domain/access-control";

describe("validateEmailTestRecipientInput", () => {
  test("a valid address passes, trimmed, case kept for the caller to normalise", () => {
    expect(
      validateEmailTestRecipientInput({ recipient: "  Person@Example.com " })
    ).toEqual({ valid: true, value: { recipient: "Person@Example.com" } });
  });

  test("a malformed, oversized or non-string address is refused without echoing it", () => {
    for (const recipient of [
      "",
      "nobody",
      "a@b",
      "two words@example.com",
      `${"a".repeat(250)}@example.com`,
      42,
      null,
      undefined
    ]) {
      const result = validateEmailTestRecipientInput({ recipient });

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain("nobody");
      expect(result.valid ? [] : result.errors.map((e) => e.field)).toEqual([
        "recipient"
      ]);
    }
  });

  test("a body that is not an object is refused", () => {
    for (const body of [null, undefined, "x@y.zz", ["x@y.zz"], 5]) {
      expect(validateEmailTestRecipientInput(body).valid).toBe(false);
    }
  });
});

describe("the allowlist's bounds and risk class", () => {
  test("the per-tenant limit is a small fixed number", () => {
    expect(EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT).toBe(25);
  });

  test("`manage` is a high-risk action", () => {
    expect(isHighRiskAction("manage")).toBe(true);
  });
});

/**
 * The routes call `personOnlyRefusal` after the chokepoint. A machine credential
 * is already refused there (`ACCESS_DENIED`, see the integration test), so this
 * check is a BACKUP layer; it is tested on its own so removing or breaking it is
 * not invisible.
 */
describe("personOnlyRefusal (backup layer behind the chokepoint)", () => {
  test("a machine credential is refused with 403 INTERACTIVE_SESSION_REQUIRED", async () => {
    const res = personOnlyRefusal({ context: { viaMachineCredential: true } });

    expect(res?.status).toBe(403);
    expect(
      ((await res!.json()) as { error: { code: string } }).error.code
    ).toBe("INTERACTIVE_SESSION_REQUIRED");
  });

  test("a person (or an unset flag) is not refused", () => {
    expect(
      personOnlyRefusal({ context: { viaMachineCredential: false } })
    ).toBeNull();
    expect(personOnlyRefusal({ context: {} })).toBeNull();
  });

  test("both mutating routes call it before doing any work", () => {
    for (const file of [
      "src/pages/api/v1/email/test-recipients/index.ts",
      "src/pages/api/v1/email/test-recipients/[id].ts"
    ]) {
      expect(readFileSync(file, "utf8")).toContain("personOnlyRefusal(");
    }
  });
});

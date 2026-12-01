/**
 * The pure rules of the test-recipient allowlist management (Issue #1627). The
 * database behaviour (isolation, idempotency, the bound, the grants) is
 * `tests/integration/email-test-recipients.integration.test.ts`; the screen is
 * `tests/admin-email-senders-page-contract.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT,
  validateEmailTestRecipientInput
} from "../src/modules/email/domain/email-test-recipients";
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

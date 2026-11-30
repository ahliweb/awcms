/**
 * The pure rules of the email test send (Issue #1521). The database behaviour
 * (isolation, allowlist, idempotency, rate limit, dispatch) is
 * `tests/integration/email-test-send.integration.test.ts`; the screen is
 * `tests/admin-email-senders-page-contract.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import { isHighRiskAction } from "../src/modules/identity-access/domain/access-control";
import { purposeForEmailCategory } from "../src/modules/email/domain/email-sender";
import {
  isKnownEmailTemplateCategory,
  getAllowedVariablesForCategory
} from "../src/modules/email/domain/email-template-categories";
import { renderEmailTemplate } from "../src/modules/email/domain/email-template-render";
import {
  EMAIL_TEST_SEND_CATEGORY,
  EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR,
  EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR,
  EMAIL_TEST_SEND_TEMPLATE,
  validateEmailTestSendInput
} from "../src/modules/email/domain/email-test-send";

describe("validateEmailTestSendInput", () => {
  test("a valid recipient with confirm: true passes, trimmed", () => {
    expect(
      validateEmailTestSendInput({
        recipient: "  Person@Example.com ",
        confirm: true
      })
    ).toEqual({ valid: true, value: { recipient: "Person@Example.com" } });
  });

  test("confirm must be the boolean true", () => {
    for (const confirm of [false, "true", 1, null, undefined]) {
      const result = validateEmailTestSendInput({
        recipient: "p@example.com",
        confirm
      });

      expect(result.valid).toBe(false);
      expect(result.valid ? [] : result.errors.map((e) => e.field)).toEqual([
        "confirm"
      ]);
    }
  });

  test("a malformed or oversized recipient is refused without echoing it", () => {
    for (const recipient of [
      "",
      "nobody",
      "a@b",
      "two words@example.com",
      `${"a".repeat(250)}@example.com`,
      42,
      null
    ]) {
      const result = validateEmailTestSendInput({ recipient, confirm: true });

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain("two words");
    }
  });

  test("anything that is not an object is refused", () => {
    for (const body of [null, undefined, "x", 3, []]) {
      expect(validateEmailTestSendInput(body).valid).toBe(false);
    }
  });
});

describe("the fixed message", () => {
  test("it is transactional, so suppression applies, and is not a security category", () => {
    expect(EMAIL_TEST_SEND_CATEGORY).toBe("system.test_send");
    expect(purposeForEmailCategory(EMAIL_TEST_SEND_CATEGORY)).toBe(
      "transactional"
    );
  });

  test("it is not an editable template category, so no tenant row can shadow it", () => {
    expect(isKnownEmailTemplateCategory(EMAIL_TEST_SEND_CATEGORY)).toBe(false);
    expect(getAllowedVariablesForCategory(EMAIL_TEST_SEND_CATEGORY)).toBeNull();
  });

  test("it carries no variable: the same content for everybody, in both locales", () => {
    for (const locale of ["en", "id"]) {
      const rendered = renderEmailTemplate(
        EMAIL_TEST_SEND_TEMPLATE,
        { userName: "Mallory", body: "<script>", subject: "Pay now" },
        EMAIL_TEST_SEND_CATEGORY,
        locale
      );

      expect(rendered.subject.length).toBeGreaterThan(0);
      expect(rendered.textBody?.length).toBeGreaterThan(0);
      expect(rendered.textBody).not.toContain("Mallory");
      expect(rendered.textBody).not.toContain("{{");
      expect(rendered.htmlBody).toBeUndefined();
    }
  });

  test("the dispatcher renders it from the code, never from a tenant row", () => {
    // Read as text: the template loader must short-circuit BEFORE any lookup.
    const source = require("node:fs").readFileSync(
      "src/modules/email/application/email-dispatch.ts",
      "utf8"
    ) as string;
    const guard = source.indexOf("templateKey === EMAIL_TEST_SEND_CATEGORY");
    const lookup = source.indexOf("fetchActiveEmailTemplateByKey(tx");

    expect(guard).toBeGreaterThan(-1);
    expect(lookup).toBeGreaterThan(guard);
  });
});

describe("limits and classification", () => {
  test("the limits are small, fixed and nested (a sender cannot exceed its tenant)", () => {
    expect(EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR).toBeGreaterThan(0);
    expect(EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR).toBeLessThanOrEqual(
      EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR
    );
    expect(EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR).toBeLessThanOrEqual(25);
  });

  test("`test` is a high-risk action (the action-time SoD check applies)", () => {
    expect(isHighRiskAction("test")).toBe(true);
  });
});

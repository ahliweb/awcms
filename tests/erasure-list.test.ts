/**
 * Issue #2404: the list of executed erasures is read with an allow-list. One
 * unexpected field or form refuses the whole list.
 */
import { describe, expect, test } from "bun:test";

import {
  ErasureListError,
  parseErasureList
} from "../src/lib/retention/erasure-list";

const ID = "11111111-1111-4111-8111-111111111111";
const AT = "2026-12-27T10:00:00.000000Z";
const header = {
  format: "awcms-erasures/1",
  source_database: "awcms",
  generated_at: AT,
  covers_from: AT
};
const lead = {
  tenant_id: ID,
  kind: "crm_lead",
  id: ID,
  scope: null,
  subject_tenant_user_id: null,
  recipient_hashes: null,
  executed_at: AT
};
const trailer = { count: 1, manual_repeat: 0 };

const list = (...lines: unknown[]) =>
  lines.map((line) => JSON.stringify(line)).join("\n") + "\n";

describe("parseErasureList", () => {
  test("reads a whole list", () => {
    expect(parseErasureList(list(header, lead, trailer)).entries).toEqual([
      {
        line: 2,
        tenantId: ID,
        kind: "crm_lead",
        id: ID,
        scope: null,
        subjectTenantUserId: null,
        recipientHashes: null,
        executedAt: AT
      }
    ]);
  });

  test("reads a change of a password or second factor, more than once", () => {
    const password = { ...lead, kind: "password_changed" };
    const again = { ...password, executed_at: "2026-12-31T00:00:00.000001Z" };
    const mfa = { ...lead, kind: "mfa_changed" };
    const parsed = parseErasureList(
      list(header, password, again, mfa, { count: 3, manual_repeat: 0 })
    );

    expect(parsed.entries.map((entry) => entry.kind)).toEqual([
      "password_changed",
      "password_changed",
      "mfa_changed"
    ]);
    expect(() =>
      parseErasureList(list(header, { ...mfa, id: null }, trailer))
    ).toThrow(ErasureListError);
  });

  test("reads an opt-out and a restriction, and only in their own form", () => {
    const stops = [
      "newsletter_unsubscribed",
      "newsletter_suppressed",
      "whatsapp_consent_withdrawn",
      "processing_restriction_requested",
      "processing_restriction_applied"
    ].map((kind) => ({ ...lead, kind }));
    const parsed = parseErasureList(
      list(header, ...stops, { count: 5, manual_repeat: 0 })
    );

    expect(parsed.entries.map((entry) => entry.kind as string)).toEqual(
      stops.map((entry) => entry.kind)
    );
    for (const wrong of [
      { ...stops[0]!, id: null },
      { ...stops[0]!, scope: "full" },
      { ...stops[0]!, kind: "newsletter_resubscribed" }
    ]) {
      expect(() => parseErasureList(list(header, wrong, trailer))).toThrow(
        "is not an entry"
      );
    }
  });

  test("reads a revocation of access, and only in its own form", () => {
    const revoked = { ...lead, kind: "access_policy_revoked" };

    expect(
      parseErasureList(list(header, revoked, trailer)).entries[0]!.kind
    ).toBe("access_policy_revoked");
    for (const wrong of [
      { ...revoked, id: null },
      { ...revoked, scope: "full" }
    ]) {
      expect(() => parseErasureList(list(header, wrong, trailer))).toThrow(
        "is not an entry"
      );
    }
  });

  test("reads a delivery stop only by its record id, without a hash", () => {
    const entry = (kind: string, extra: object = {}) => ({
      ...lead,
      kind,
      ...extra
    });
    const good = [
      entry("push_subscription_removed"),
      entry("crm_follow_up_stopped"),
      entry("crm_follow_up_reply_stopped"),
      entry("telegram_bot_endpoint_revoked")
    ];

    expect(
      parseErasureList(
        list(header, ...good, { count: 4, manual_repeat: 0 })
      ).entries.map((parsed) => parsed.kind as string)
    ).toEqual(good.map((row) => row.kind));

    for (const wrong of [
      entry("push_subscription_removed", {
        id: "https://push.example/invented"
      }),
      entry("push_subscription_removed", {
        recipient_hashes: `k1:${"a".repeat(64)}`
      }),
      entry("crm_follow_up_stopped", { id: null }),
      entry("telegram_bot_endpoint_revoked", { scope: "full" }),
      // Only a stop is listed.
      entry("push_subscription_registered")
    ]) {
      expect(() => parseErasureList(list(header, wrong, trailer))).toThrow(
        "is not an entry"
      );
    }
  });

  test("reads a Telegram stop only by its record id, without a hash", () => {
    const entry = (kind: string, extra: object = {}) => ({
      ...lead,
      kind,
      ...extra
    });
    const good = [
      entry("telegram_support_consent_withdrawn"),
      entry("telegram_transactional_consent_withdrawn"),
      entry("telegram_marketing_consent_withdrawn"),
      entry("telegram_binding_ended")
    ];

    expect(
      parseErasureList(
        list(header, ...good, { count: 4, manual_repeat: 0 })
      ).entries.map((parsed) => parsed.kind as string)
    ).toEqual(good.map((row) => row.kind));

    for (const wrong of [
      entry("telegram_binding_ended", {
        recipient_hashes: `k1:${"a".repeat(64)}`
      }),
      entry("telegram_support_consent_withdrawn", { id: null }),
      entry("telegram_support_consent_withdrawn", { id: "123456789" }),
      // Only a stop is listed.
      entry("telegram_support_consent_granted")
    ]) {
      expect(() => parseErasureList(list(header, wrong, trailer))).toThrow(
        "is not an entry"
      );
    }
  });

  test("reads a suppression only with its one hash", () => {
    const keyed = `k1:${"a".repeat(64)}`;
    const entry = (kind: string, recipient_hashes: unknown) => ({
      ...lead,
      kind,
      recipient_hashes
    });
    const good = [
      entry("email_suppressed_all", keyed),
      entry("email_suppressed_except_security", keyed),
      entry("whatsapp_suppressed_all", keyed),
      entry("whatsapp_suppressed_except_security", keyed)
    ];

    expect(
      parseErasureList(
        list(header, ...good, { count: 4, manual_repeat: 0 })
      ).entries.map((parsed) => parsed.recipientHashes)
    ).toEqual(good.map((row) => row.recipient_hashes as string));

    for (const wrong of [
      entry("email_suppressed_all", null),
      entry("email_suppressed_all", "person@example.test"),
      entry("email_suppressed_all", `${keyed},${keyed}`),
      // An unkeyed hash can be guessed from a list of addresses.
      entry("email_suppressed_all", "b".repeat(64)),
      entry("email_suppressed_except_security", "b".repeat(64)),
      entry("whatsapp_suppressed_all", "b".repeat(64)),
      entry("whatsapp_suppressed_all", "+620000000000"),
      { ...good[0]!, id: null },
      { ...good[0]!, scope: "full" },
      entry("newsletter_unsubscribed", keyed),
      entry("email_unsuppressed", keyed)
    ]) {
      expect(() => parseErasureList(list(header, wrong, trailer))).toThrow(
        "is not an entry"
      );
    }
  });

  test.each([
    ["no trailer", list(header, lead)],
    ["a short count", list(header, trailer)],
    [
      "no source database",
      list({ ...header, source_database: "" }, lead, trailer)
    ],
    ["an unknown format", list({ ...header, format: "x" }, lead, trailer)],
    ["an extra field", list(header, { ...lead, name: "x" }, trailer)],
    ["an unknown kind", list(header, { ...lead, kind: "tenant" }, trailer)],
    ["a bad id", list(header, { ...lead, id: "1; DROP" }, trailer)],
    ["a bad tenant", list(header, { ...lead, tenant_id: null }, trailer)],
    ["a bad time", list(header, { ...lead, executed_at: "now" }, trailer)],
    ["a scope on a lead", list(header, { ...lead, scope: "full" }, trailer)],
    [
      "a request without a subject",
      list(header, { ...lead, kind: "subject_request", scope: "full" }, trailer)
    ],
    [
      "a malformed hash",
      list(
        header,
        {
          ...lead,
          kind: "whatsapp_recipient",
          id: null,
          recipient_hashes: "k1:zz"
        },
        trailer
      )
    ],
    ["a line that is not JSON", `${JSON.stringify(header)}\nnope\n`]
  ])("refuses %s", (_name, text) => {
    expect(() => parseErasureList(text)).toThrow(ErasureListError);
  });
});

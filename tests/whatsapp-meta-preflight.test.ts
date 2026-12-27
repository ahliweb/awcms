/**
 * Pure rules of the Meta enablement preflight (Issue #1298 L5). The database
 * half (read as the real `awcms_worker`) is in
 * `tests/integration/whatsapp-meta-audit-lows.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  evaluateMetaEnablement,
  type MetaPreflightGroup
} from "../src/modules/whatsapp-delivery/domain/meta-enablement-preflight";
import type { WhatsappTemplateDefinition } from "../src/modules/whatsapp-delivery/domain/whatsapp-templates";

const TEMPLATES: Record<string, WhatsappTemplateDefinition> = {
  "t.otp": {
    key: "t.otp",
    version: 1,
    purpose: "security",
    body: "{{code}}",
    variables: ["code"],
    secretVariables: ["code"],
    providerTemplate: { name: "otp", language: "id" }
  },
  "t.two_codes": {
    key: "t.two_codes",
    version: 1,
    purpose: "security",
    body: "{{code}} {{pin}}",
    variables: ["code", "pin"],
    secretVariables: ["code", "pin"],
    providerTemplate: { name: "otp", language: "id" }
  },
  "t.otp_text": {
    key: "t.otp_text",
    version: 1,
    purpose: "security",
    body: "{{code}}",
    variables: ["code"],
    secretVariables: ["code"]
  },
  "t.remind": {
    key: "t.remind",
    version: 1,
    purpose: "transactional",
    body: "hi",
    variables: [],
    providerTemplate: { name: "remind", language: "id" }
  },
  "t.free": {
    key: "t.free",
    version: 1,
    purpose: "transactional",
    body: "hi",
    variables: []
  }
};
const lookupTemplate = (key: string) => TEMPLATES[key];
const group = (over: Partial<MetaPreflightGroup>): MetaPreflightGroup => ({
  senderAccountId: "n1",
  templateKey: "t.remind",
  purpose: "transactional",
  windowOpen: false,
  rows: 3,
  ...over
});
const approval = (
  over: Partial<{
    wabaId: string;
    name: string;
    status: "APPROVED" | "PAUSED" | "REINSTATED";
    category: "UTILITY" | "MARKETING" | "AUTHENTICATION";
  }> = {}
) => ({
  wabaId: "w1",
  name: "remind",
  language: "id",
  status: "APPROVED" as const,
  category: "UTILITY" as const,
  ...over
});

describe("evaluateMetaEnablement", () => {
  const bound = [{ accountId: "n1", wabaId: "w1" }];

  test("a number whose template is approved on its own WABA in the right category is ready", () => {
    const report = evaluateMetaEnablement({
      numbers: bound,
      groups: [group({})],
      approvals: [approval()],
      lookupTemplate
    });

    expect(report.findings).toEqual([]);
    expect(report.blockedRows).toBe(0);
    expect(report.pendingRows).toBe(3);
  });

  test("an approval on ANOTHER WABA, a paused one, a wrong category and a missing one each block", () => {
    for (const approvals of [
      [approval({ wabaId: "w2" })],
      [approval({ status: "PAUSED" })],
      [approval({ category: "MARKETING" })],
      []
    ]) {
      const report = evaluateMetaEnablement({
        numbers: bound,
        groups: [group({})],
        approvals,
        lookupTemplate
      });

      expect(report.blockedRows).toBe(3);
      expect(report.findings).toEqual([
        expect.objectContaining({
          kind: "pending_blocked",
          reason: "TEMPLATE_NOT_APPROVED",
          wabaId: "w1",
          providerTemplate: { name: "remind", language: "id" }
        })
      ]);
    }
  });

  test("the OTP that will not arrive is counted on its own", () => {
    const report = evaluateMetaEnablement({
      numbers: bound,
      groups: [
        group({ templateKey: "t.otp", purpose: "security", rows: 2 }),
        group({ rows: 5 })
      ],
      approvals: [approval()],
      lookupTemplate
    });

    expect(report.blockedRows).toBe(2);
    expect(report.blockedSecurityRows).toBe(2);
  });

  test("a one-time code without one clear code variable, or without an identity, is blocked like at the dispatcher (#2254)", () => {
    const report = evaluateMetaEnablement({
      numbers: bound,
      groups: [
        group({ templateKey: "t.otp", purpose: "security", rows: 1 }),
        group({ templateKey: "t.two_codes", purpose: "security", rows: 2 }),
        group({
          templateKey: "t.otp_text",
          purpose: "security",
          rows: 4,
          windowOpen: true
        })
      ],
      approvals: [approval({ name: "otp", category: "AUTHENTICATION" })],
      lookupTemplate
    });

    expect(report.findings).toMatchObject([
      {
        templateKey: "t.two_codes",
        reason: "TEMPLATE_NOT_APPROVED",
        providerTemplate: null
      },
      { templateKey: "t.otp_text", reason: "TEMPLATE_NOT_APPROVED" }
    ]);
    expect(report.blockedSecurityRows).toBe(6);
  });

  test("a number with no live WABA parent blocks everything queued on it, even with an empty queue", () => {
    const unbound = [{ accountId: "n1", wabaId: null }];
    const withRows = evaluateMetaEnablement({
      numbers: unbound,
      groups: [
        group({ templateKey: "t.otp", purpose: "security", rows: 2 }),
        group({ rows: 4 })
      ],
      approvals: [approval()],
      lookupTemplate
    });

    expect(withRows.findings).toEqual([
      {
        kind: "number_without_waba",
        accountId: "n1",
        pendingRows: 6,
        pendingSecurityRows: 2
      }
    ]);
    expect(withRows.blockedRows).toBe(6);

    const empty = evaluateMetaEnablement({
      numbers: unbound,
      groups: [],
      approvals: [],
      lookupTemplate
    });

    expect(empty.findings).toHaveLength(1);
    expect(empty.blockedRows).toBe(0);
  });

  test("free text needs an open window; an unregistered template is reported, not guessed", () => {
    const closed = evaluateMetaEnablement({
      numbers: bound,
      groups: [group({ templateKey: "t.free", rows: 1 })],
      approvals: [],
      lookupTemplate
    });
    const open = evaluateMetaEnablement({
      numbers: bound,
      groups: [group({ templateKey: "t.free", windowOpen: true, rows: 1 })],
      approvals: [],
      lookupTemplate
    });
    const unknown = evaluateMetaEnablement({
      numbers: bound,
      groups: [group({ templateKey: "t.nope", rows: 1 })],
      approvals: [],
      lookupTemplate
    });

    expect(closed.findings).toEqual([
      expect.objectContaining({ reason: "OUTSIDE_SERVICE_WINDOW" })
    ]);
    expect(open.findings).toEqual([]);
    expect(unknown.findings).toEqual([
      expect.objectContaining({ reason: "TEMPLATE_UNREGISTERED" })
    ]);
  });

  test("rows of a sender that is not a connected Meta number of the tenant are outside the preflight", () => {
    const report = evaluateMetaEnablement({
      numbers: bound,
      groups: [group({ senderAccountId: "starsender-device", rows: 9 })],
      approvals: [],
      lookupTemplate
    });

    expect(report.pendingRows).toBe(0);
    expect(report.findings).toEqual([]);
  });
});

describe("the dispatcher's own binding verdict (audit LOW-2)", () => {
  const sender = (
    verdict: "usable" | "terminal" | "hold",
    reason = "ACCOUNT_REVOKED"
  ) =>
    verdict === "usable"
      ? ({ verdict } as const)
      : ({ verdict, reason } as const);

  test("a terminal verdict blocks the rows (OTP counted apart) and is a finding", () => {
    const report = evaluateMetaEnablement({
      numbers: [{ accountId: "n1", wabaId: "w1", sender: sender("terminal") }],
      groups: [
        {
          senderAccountId: "n1",
          templateKey: "t.otp",
          purpose: "security",
          windowOpen: false,
          rows: 2
        }
      ],
      approvals: [],
      lookupTemplate: () => undefined
    });

    expect(report.blockedRows).toBe(2);
    expect(report.blockedSecurityRows).toBe(2);
    expect(report.findings).toEqual([
      {
        kind: "number_unusable",
        accountId: "n1",
        verdict: "terminal",
        reason: "ACCOUNT_REVOKED",
        pendingRows: 2,
        pendingSecurityRows: 2
      }
    ]);
  });

  test("a hold is reported but its rows are not blocked; a usable number adds nothing", () => {
    const held = evaluateMetaEnablement({
      numbers: [
        {
          accountId: "n1",
          wabaId: "w1",
          sender: sender("hold", "ACCOUNT_DEGRADED")
        }
      ],
      groups: [],
      approvals: [],
      lookupTemplate: () => undefined
    });
    const usable = evaluateMetaEnablement({
      numbers: [{ accountId: "n1", wabaId: "w1", sender: sender("usable") }],
      groups: [],
      approvals: [],
      lookupTemplate: () => undefined
    });

    expect(held.blockedRows).toBe(0);
    expect(held.findings).toEqual([
      expect.objectContaining({ kind: "number_unusable", verdict: "hold" })
    ]);
    expect(usable.findings).toEqual([]);
  });
});

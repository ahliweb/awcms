/**
 * Pure rules of the social-publishing screens (Issue #1634, ADR-0157): which
 * control a publication or a job may show, the exact request body each control
 * sends (held against the API's OWN validators, so a body the endpoint would
 * refuse cannot pass), and the translated vocabularies. No database; the
 * behavioural side is
 * `tests/integration/social-publishing-screens.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import { getTranslator } from "../src/lib/i18n";
import {
  aggregateStatusLabel,
  aggregateStatusTone,
  jobStatusLabel,
  jobStatusTone,
  publicationStateLabel,
  sourceKindLabel,
  triggerLabel,
  variantLabel
} from "../src/lib/i18n/labels/social-publishing";
import {
  awaitsApproval,
  canCancelPublication,
  canRetryJob,
  canSchedulePublication,
  cancelBody,
  createBody,
  isOwnPublication,
  parseRefusedNotice,
  refusedCount,
  retryBody,
  retryNeedsConfirmation,
  ruleBody,
  ruleEnabledBody,
  scheduleBody,
  settingBody
} from "../src/lib/ui/social-publishing-screen";
import {
  AGGREGATE_STATUSES,
  JOB_STATUSES,
  PUBLICATION_STATES,
  PUBLISH_VARIANTS,
  SOCIAL_PUBLISH_TRIGGERS
} from "../src/modules/social-publishing/domain/social-publishing-constants";
import {
  validateCancel,
  validateCreatePublication,
  validateCreateRule,
  validateRulePatch,
  validateSettingsPatch
} from "../src/modules/social-publishing/domain/social-publishing-validation";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-01T00:00:00Z");

const publication = (
  state: string,
  createdBy: string | null = OTHER
): { state: string; createdBy: string | null } => ({ state, createdBy });

describe("which control a publication may show", () => {
  test("approve is for a publication that is waiting, and never for its own creator", () => {
    expect(awaitsApproval(publication("pending_approval"))).toBe(true);

    for (const state of ["ready", "cancelled", "refused"]) {
      expect(awaitsApproval(publication(state))).toBe(false);
    }

    expect(isOwnPublication(publication("pending_approval", ME), ME)).toBe(
      true
    );
    expect(isOwnPublication(publication("pending_approval", OTHER), ME)).toBe(
      false
    );
    // An article event has no human creator: anyone holding the permission may approve.
    expect(isOwnPublication(publication("pending_approval", null), ME)).toBe(
      false
    );
  });

  test("cancel is open only until a publication is cancelled or refused", () => {
    expect(canCancelPublication(publication("pending_approval"))).toBe(true);
    expect(canCancelPublication(publication("ready"))).toBe(true);
    expect(canCancelPublication(publication("cancelled"))).toBe(false);
    expect(canCancelPublication(publication("refused"))).toBe(false);
  });

  test("the schedule can change only while no account has left the queue", () => {
    const ready = publication("ready");

    expect(
      canSchedulePublication(ready, [
        { status: "queued" },
        { status: "cancelled" }
      ])
    ).toBe(true);

    for (const status of JOB_STATUSES.filter(
      (value) => value !== "queued" && value !== "cancelled"
    )) {
      expect(canSchedulePublication(ready, [{ status }])).toBe(false);
    }

    expect(canSchedulePublication(publication("cancelled"), [])).toBe(false);
  });

  test("retry is for a failed or unknown-outcome job of an APPROVED publication, never a published one", () => {
    const ready = publication("ready");

    for (const status of JOB_STATUSES) {
      expect(canRetryJob(ready, { status })).toBe(
        status === "failed" || status === "needs_reconciliation"
      );
    }

    expect(canRetryJob(ready, { status: "published" })).toBe(false);

    for (const state of ["pending_approval", "cancelled", "refused"]) {
      expect(canRetryJob(publication(state), { status: "failed" })).toBe(false);
    }
  });

  test("an unknown outcome needs the operator's own confirmation", () => {
    expect(retryNeedsConfirmation({ status: "needs_reconciliation" })).toBe(
      true
    );
    expect(retryNeedsConfirmation({ status: "failed" })).toBe(false);
  });
});

describe("the bodies are the ones the API's own validators accept", () => {
  test("create: required fields, optional ones left OUT when empty", () => {
    const body = createBody({
      title: "  Hello  ",
      caption: " World ",
      linkUrl: "",
      mediaObjectId: " ",
      accountIds: [ACCOUNT],
      notBefore: null
    });

    expect(body).toEqual({
      title: "Hello",
      caption: "World",
      accountIds: [ACCOUNT]
    });

    const checked = validateCreatePublication(body, NOW);

    expect(checked.valid).toBe(true);

    const full = createBody({
      title: "t",
      caption: "c",
      linkUrl: "https://example.com/a",
      mediaObjectId: ACCOUNT,
      accountIds: [ACCOUNT],
      notBefore: "2026-12-02T00:00:00.000Z"
    });

    expect(validateCreatePublication(full, NOW).valid).toBe(true);
  });

  test("create never carries a credential-shaped field", () => {
    const body = createBody({
      title: "t",
      caption: "c",
      linkUrl: "",
      mediaObjectId: "",
      accountIds: [ACCOUNT],
      notBefore: null
    });

    for (const key of Object.keys(body)) {
      expect(key).not.toMatch(/token|secret|provider|pageId|credential/i);
    }
  });

  test("cancel: an empty reason sends nothing, a reason is trimmed", () => {
    expect(cancelBody("   ")).toEqual({});
    expect(cancelBody(" no longer true ")).toEqual({
      reason: "no longer true"
    });
    expect(validateCancel(cancelBody("   ")).valid).toBe(true);
    expect(validateCancel(cancelBody("x")).valid).toBe(true);
  });

  test("schedule sets or clears; only a null clears", () => {
    expect(scheduleBody(null)).toEqual({ notBefore: null });
    expect(scheduleBody("2026-12-02T00:00:00.000Z")).toEqual({
      notBefore: "2026-12-02T00:00:00.000Z"
    });
  });

  test("retry confirms an unknown outcome and nothing else", () => {
    expect(retryBody(false)).toEqual({});
    expect(retryBody(true)).toEqual({ confirmPossiblyPublished: true });
  });

  test("rule and switch bodies pass the API's validators and flip exactly one thing", () => {
    for (const trigger of SOCIAL_PUBLISH_TRIGGERS) {
      expect(validateCreateRule(ruleBody(trigger, ACCOUNT)).valid).toBe(true);
    }

    expect(ruleEnabledBody(true)).toEqual({ enabled: false });
    expect(ruleEnabledBody(false)).toEqual({ enabled: true });
    expect(validateRulePatch(ruleEnabledBody(true)).valid).toBe(true);

    expect(settingBody("autoPublishEnabled", false)).toEqual({
      autoPublishEnabled: true
    });
    expect(settingBody("approvalRequired", true)).toEqual({
      approvalRequired: false
    });

    for (const body of [
      settingBody("autoPublishEnabled", true),
      settingBody("approvalRequired", false)
    ]) {
      expect(validateSettingsPatch(body).valid).toBe(true);
      // One switch never overwrites the other from a stale page.
      expect(Object.keys(body)).toHaveLength(1);
    }
  });
});

describe("the refused-accounts notice", () => {
  test("counts only refused outcomes, and tolerates a malformed answer", () => {
    expect(
      refusedCount([
        { outcome: "queued" },
        { outcome: "refused" },
        { outcome: "existing" },
        { outcome: "refused" },
        null,
        "x"
      ])
    ).toBe(2);
    expect(refusedCount(undefined)).toBe(0);
    expect(refusedCount({})).toBe(0);
  });

  test("the query value is a small integer or nothing at all", () => {
    expect(parseRefusedNotice("3")).toBe(3);
    expect(parseRefusedNotice(null)).toBe(0);

    for (const raw of ["", "-1", "1.5", "100", "<b>", "3; drop", "1e2"]) {
      expect(parseRefusedNotice(raw)).toBe(0);
    }
  });
});

describe("the labels", () => {
  const { t } = getTranslator("id");
  const english = getTranslator("en").t;

  test("every closed value has a label that is not the raw token, in both locales", () => {
    const groups: [
      readonly string[],
      (t: typeof english, v: string) => string
    ][] = [
      [PUBLICATION_STATES, publicationStateLabel],
      [AGGREGATE_STATUSES, aggregateStatusLabel],
      [JOB_STATUSES, jobStatusLabel],
      [SOCIAL_PUBLISH_TRIGGERS, triggerLabel],
      [PUBLISH_VARIANTS, variantLabel],
      [["article", "manual"], sourceKindLabel]
    ];

    for (const [values, label] of groups) {
      for (const value of values) {
        expect(label(english, value)).not.toBe(value);
        expect(label(english, value)).not.toContain("_");
        expect(label(t, value)).not.toBe(value);
      }
    }
  });

  test("an unknown token falls back to itself, never a blank", () => {
    expect(aggregateStatusLabel(english, "weird")).toBe("weird");
    expect(jobStatusLabel(english, "weird")).toBe("weird");
    expect(aggregateStatusTone("weird")).toBe("neutral");
    expect(jobStatusTone("weird")).toBe("neutral");
  });

  test("a job whose outcome is unknown reads as a warning, a failure as danger", () => {
    expect(jobStatusTone("needs_reconciliation")).toBe("warning");
    expect(jobStatusTone("failed")).toBe("danger");
    expect(jobStatusTone("published")).toBe("success");
    expect(aggregateStatusTone("partially_published")).toBe("warning");
  });
});

/**
 * A follow-up task that a member of staff makes (Issue #2337), the parts that
 * need no database: the closed body, the permission and its seed, the scheduled
 * title step and the words of the screens.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { eraseStaffTitlesForAllTenants } from "../scripts/crm-follow-up-retention-purge";
import { getTranslatorFor } from "../src/lib/i18n";
import {
  reasonLabel,
  taskOriginLabel,
  taskTitleText
} from "../src/lib/i18n/labels/crm-follow-up";
import {
  CRM_FOLLOW_UP_GUARDS,
  MAX_STAFF_TASK_DAYS_AHEAD,
  MAX_TITLE_LENGTH
} from "../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import { validateStaffTask } from "../src/modules/crm-follow-up/domain/crm-follow-up-validation";
import { crmFollowUpModule } from "../src/modules/crm-follow-up/module";

const NOW = new Date("2027-03-10T08:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const GOOD = { title: "Call back", dueAt: "2027-03-12T09:00:00+07:00" };
const PERSON = "0f3c7a52-6b1e-4d8a-9c2f-5e4d3b2a1908";

const fieldsOf = (raw: unknown): string[] => {
  const result = validateStaffTask(raw, NOW);

  return result.valid ? [] : result.errors.map((error) => error.field);
};

describe("the body of a staff task is a closed shape", () => {
  test("a title and a due time are enough; the assignee is optional", () => {
    expect(validateStaffTask(GOOD, NOW)).toEqual({
      valid: true,
      value: {
        title: "Call back",
        dueAt: new Date("2027-03-12T02:00:00.000Z"),
        assigneeTenantUserId: null
      }
    });
    expect(
      validateStaffTask(
        { ...GOOD, title: "  Call back ", assigneeTenantUserId: PERSON },
        NOW
      )
    ).toMatchObject({
      value: { title: "Call back", assigneeTenantUserId: PERSON }
    });
  });

  test.each([
    ["title", undefined],
    ["title", ""],
    ["title", "   "],
    ["title", "x".repeat(MAX_TITLE_LENGTH + 1)],
    ["title", 12],
    ["title", { text: "Call" }],
    ["title", "Call\u0000back"],
    ["title", "Call\nback"],
    ["dueAt", undefined],
    ["dueAt", "tomorrow"],
    ["dueAt", "2027-03-12"],
    ["dueAt", "2027-03-12T09:00:00"],
    ["dueAt", "2027-02-30T09:00:00Z"],
    ["dueAt", 1804834800000],
    ["dueAt", NOW.toISOString()],
    ["dueAt", new Date(NOW.getTime() - 1).toISOString()],
    [
      "dueAt",
      new Date(
        NOW.getTime() + MAX_STAFF_TASK_DAYS_AHEAD * DAY + 1
      ).toISOString()
    ],
    ["assigneeTenantUserId", "somebody"],
    ["assigneeTenantUserId", 7],
    ["source", "staff"],
    ["ruleId", PERSON],
    ["leadId", PERSON],
    ["note", "Call"]
  ])("refuses %s = %p and names the field only", (field, value) => {
    expect(fieldsOf({ ...GOOD, [field]: value })).toEqual([field]);
  });

  test("refuses anything that is not an object", () => {
    for (const raw of [null, undefined, [], "x", 1]) {
      expect(fieldsOf(raw)).toEqual(["body"]);
    }
  });

  test("the edges are allowed: one millisecond ahead and the last day", () => {
    for (const ahead of [1, MAX_STAFF_TASK_DAYS_AHEAD * DAY]) {
      expect(
        fieldsOf({
          ...GOOD,
          dueAt: new Date(NOW.getTime() + ahead).toISOString()
        })
      ).toEqual([]);
    }
  });
});

describe("the permission", () => {
  const seed = readFileSync(
    "sql/1024_awcms_crm_follow_up_task_create_permission.sql",
    "utf8"
  );
  const described = (activityCode: string) =>
    crmFollowUpModule.permissions!.find(
      (entry) =>
        entry.activityCode === activityCode && entry.action === "create"
    )!.description;

  test("is its own key, declared and seeded with the same words", () => {
    expect(CRM_FOLLOW_UP_GUARDS.createTasks).toEqual({
      moduleKey: "crm_follow_up",
      activityCode: "tasks",
      action: "create"
    });
    expect(seed).toContain("('crm_follow_up', 'tasks', 'create',");
    expect(seed).toContain(`'${described("tasks")}'`);
  });

  test("the catalogue says that a reply blocks the tasks of rules only", () => {
    expect(described("stop_signals")).toContain("tasks of rules only");
    expect(seed).toContain(`SET description = '${described("stop_signals")}'`);
  });
});

describe("the scheduled title step", () => {
  const sql = (() =>
    Promise.resolve([{ id: "t1" }, { id: "t2" }, { id: "t3" }])) as never;

  test("a tenant that throws is counted and logged, and the others still run", async () => {
    const seen: string[] = [];
    // `logScriptFailure` sets process.exitCode for the scheduler; restored so
    // that this test does not fail the whole run.
    const previous = process.exitCode;

    try {
      const totals = await eraseStaffTitlesForAllTenants(
        sql,
        "corr",
        async (_sql, tenantId) => {
          seen.push(tenantId);

          if (tenantId === "t1") throw new Error("boom");

          return tenantId === "t2"
            ? { erased: 0, held: true }
            : { erased: 4, held: false };
        }
      );

      expect(process.exitCode).toBe(1);
      expect(totals).toEqual({
        tenants: 3,
        titles: 4,
        heldTenants: 1,
        failedTenants: 1
      });
    } finally {
      process.exitCode = previous ?? 0;
    }

    expect(seen).toEqual(["t1", "t2", "t3"]);
  });
});

describe("what a screen says about a staff task", () => {
  test.each(["en", "id"] as const)(
    "%s: the origin, the reason and an emptied title",
    (locale) => {
      const { t } = getTranslatorFor(locale);
      const texts = [
        taskOriginLabel(t, { source: "staff", triggerKind: null }),
        reasonLabel(t, "staff_created"),
        taskTitleText(t, null)
      ];

      for (const text of texts) {
        expect(text.length).toBeGreaterThan(0);
        expect(text).not.toMatch(/staff_created|null/);
      }

      expect(taskTitleText(t, "Call back")).toBe("Call back");
      expect(
        taskOriginLabel(t, { source: "rule", triggerKind: "lead_created" })
      ).toBe(t("Lead created"));
    }
  );

  test("Indonesian is not the English text", () => {
    const en = getTranslatorFor("en").t;
    const id = getTranslatorFor("id").t;

    expect(taskTitleText(id, null)).not.toBe(taskTitleText(en, null));
    expect(reasonLabel(id, "staff_created")).not.toBe(
      reasonLabel(en, "staff_created")
    );
  });
});

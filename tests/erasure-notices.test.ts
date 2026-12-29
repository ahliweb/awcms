/**
 * The notices about an automatic erasure (Issue #2405): what the text says, that a
 * tenant cannot change it, the warning of the jobs, and the inventory in the
 * documentation. What the database does is in
 * `tests/integration/profile-erasure-notices.integration.test.ts` and
 * `tests/integration/account-erasure-notices.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { emailOffWarning } from "../scripts/lib/erasure-notice-dependencies";
import {
  collectScheduledJobs,
  renderCrontab,
  validateSchedules
} from "../scripts/jobs-crontab";
import { listModules } from "../src/modules";
import {
  ACCOUNT_ERASURE_NOTICE_AFTER_CATEGORY,
  ACCOUNT_ERASURE_NOTICE_BEFORE_CATEGORY,
  ERASURE_NOTICE_AFTER_CATEGORY,
  ERASURE_NOTICE_BEFORE_CATEGORY,
  ERASURE_NOTICE_CATEGORIES,
  erasureNoticeTemplate
} from "../src/modules/email/domain/email-erasure-notice";
import { purposeForEmailCategory } from "../src/modules/email/domain/email-sender";
import { isKnownEmailTemplateCategory } from "../src/modules/email/domain/email-template-categories";
import { renderEmailTemplate } from "../src/modules/email/domain/email-template-render";

const VARIABLES = {
  organizationName: "Example Org",
  contact: "Example Org, privacy@example.test",
  reference: "1a2b3c4d",
  date: "3 March 2027",
  subjectName: "Sample Person"
};

const render = (category: string, locale: string) =>
  renderEmailTemplate(
    erasureNoticeTemplate(category)!,
    VARIABLES,
    category,
    locale
  );

describe("the text of the erasure notices", () => {
  // PP 33/2026, article 87(2), as the project reads it: the person, the erasure, the
  // kind of data, the reason, the date and the contact.
  test.each([
    [
      ERASURE_NOTICE_BEFORE_CATEGORY,
      "en",
      [
        "Hello,",
        "1a2b3c4d",
        "then erased",
        "your name, and the contact details and identification numbers",
        "the 90 days end",
        "not before 3 March 2027 (UTC)",
        "Contact: Example Org, privacy@example.test"
      ]
    ],
    [
      ERASURE_NOTICE_BEFORE_CATEGORY,
      "id",
      [
        "Halo,",
        "1a2b3c4d",
        "dihapus permanen",
        "nama Anda, serta data kontak dan nomor identitas",
        "masa 90 hari itu berakhir",
        "tidak sebelum 3 March 2027 (UTC)",
        "Kontak: Example Org, privacy@example.test"
      ]
    ],
    [
      ERASURE_NOTICE_AFTER_CATEGORY,
      "en",
      [
        "1a2b3c4d",
        "erased the personal data",
        "the name, and the contact details and identification numbers",
        "the 90 days for which we keep the data ended",
        "On 3 March 2027 (UTC)",
        "removes this e-mail address within 7 days after it sent this message",
        "Contact: Example Org, privacy@example.test"
      ]
    ],
    [
      ERASURE_NOTICE_AFTER_CATEGORY,
      "id",
      [
        "1a2b3c4d",
        "menghapus data pribadi",
        "nama, serta data kontak dan nomor identitas",
        "masa simpan 90 hari datanya berakhir",
        "Pada 3 March 2027 (UTC)",
        "menghapus alamat email ini paling lambat 7 hari setelah mengirim pesan ini",
        "Kontak: Example Org, privacy@example.test"
      ]
    ],
    [
      ACCOUNT_ERASURE_NOTICE_BEFORE_CATEGORY,
      "en",
      [
        "Hello,",
        "1a2b3c4d",
        "then erase it",
        "your sign-in name and your name, your contact details and identification numbers, your sign-in sessions, and your linked sign-in accounts",
        "your account is inactive and the 90 days end",
        "not before 3 March 2027 (UTC), and only after a person at Example Org confirms it",
        "Contact: Example Org, privacy@example.test"
      ]
    ],
    [
      ACCOUNT_ERASURE_NOTICE_BEFORE_CATEGORY,
      "id",
      [
        "Halo,",
        "1a2b3c4d",
        "menghapusnya secara permanen",
        "nama masuk (login) dan nama Anda, data kontak dan nomor identitas Anda, sesi masuk Anda, serta akun masuk lain yang Anda tautkan",
        "akun Anda tidak aktif dan masa 90 hari itu berakhir",
        "tidak sebelum 3 March 2027 (UTC), dan hanya setelah seseorang di Example Org menyetujuinya",
        "Kontak: Example Org, privacy@example.test"
      ]
    ],
    [
      ACCOUNT_ERASURE_NOTICE_AFTER_CATEGORY,
      "en",
      [
        "1a2b3c4d",
        "erased the personal data of your inactive account",
        "the sign-in name and the name, the contact details and identification numbers, the sign-in sessions, and the linked sign-in accounts",
        "the 90 days for which we keep the data ended",
        "On 3 March 2027 (UTC)",
        "removes this e-mail address within 7 days after it sent this message",
        "Contact: Example Org, privacy@example.test"
      ]
    ],
    [
      ACCOUNT_ERASURE_NOTICE_AFTER_CATEGORY,
      "id",
      [
        "1a2b3c4d",
        "menghapus data pribadi di akun Anda yang tidak aktif",
        "nama masuk (login) dan nama, data kontak dan nomor identitas, sesi masuk, serta akun masuk lain yang ditautkan",
        "masa simpan 90 hari datanya berakhir",
        "Pada 3 March 2027 (UTC)",
        "menghapus alamat email ini paling lambat 7 hari setelah mengirim pesan ini",
        "Kontak: Example Org, privacy@example.test"
      ]
    ]
  ])("%s in %s holds the six items", (category, locale, items) => {
    const { textBody, subject } = render(category, locale);

    for (const item of items) expect(textBody).toContain(item);
    expect(subject).toContain("Example Org");
    expect(`${subject}${textBody}`).not.toContain("{{");
    // Nothing to click: an e-mail that asks for a click trains people for phishing.
    expect(textBody).not.toMatch(/https?:/);
  });

  test("no notice names the person, even when a name is passed", () => {
    for (const category of ERASURE_NOTICE_CATEGORIES) {
      for (const locale of ["en", "id"]) {
        expect(render(category, locale).textBody).not.toContain(
          "Sample Person"
        );
      }
    }
  });

  test("braces in the name of an organization are text, not a variable", () => {
    const { textBody } = renderEmailTemplate(
      erasureNoticeTemplate(ERASURE_NOTICE_BEFORE_CATEGORY)!,
      { ...VARIABLES, organizationName: "{{date}} {{{{contact}}}} $& Org" },
      ERASURE_NOTICE_BEFORE_CATEGORY,
      "en"
    );

    expect(textBody).toContain(
      "{{date}} {{{{contact}}}} $& Org deleted a record"
    );
  });

  test("a tenant cannot write a template for it, and it is security mail", () => {
    expect(ERASURE_NOTICE_CATEGORIES).toHaveLength(4);

    for (const category of ERASURE_NOTICE_CATEGORIES) {
      expect(isKnownEmailTemplateCategory(category)).toBe(false);
      expect(purposeForEmailCategory(category)).toBe("security");
    }
  });
});

describe("a run in which nobody was told because e-mail is off", () => {
  test.each([
    [[{ email_off: 3 }], true],
    [[{}, { email_off: 1 }], true],
    [[{ email_off: 3, not_a_person: 2 }], true],
    [[{ email_off: 3, queued: 1 }], false],
    [[{ email_off: 3, already_queued: 1 }], false],
    [[{ no_address: 2 }], false],
    [[{}], false]
  ] as const)("%j warns: %p", (counts, warns) => {
    expect(emailOffWarning("some:job", counts) !== null).toBe(warns);
  });
});

describe("the inventory of automatic erasures", () => {
  const heading = {
    "docs/awcms/data-lifecycle.md": "## Automatic erasures and who is told",
    "docs/awcms/data-lifecycle.id.md":
      "## Penghapusan otomatis dan siapa yang diberi tahu"
  };

  test.each(Object.entries(heading))(
    "%s names every descriptor with its default period",
    (file, title) => {
      const text = readFileSync(file, "utf8");
      const start = text.indexOf(title);

      expect(start).toBeGreaterThan(-1);

      const section = text.slice(start, text.indexOf("\n## ", start + 1));
      const missing = listModules()
        .flatMap((module) => module.dataLifecycle ?? [])
        .map((entry) => `\`${entry.key}\` ${entry.defaultRetentionDays}`)
        .filter((item) => !new RegExp(`${item}(?!\\d)`).test(section));

      // A new automatic erasure needs a decision: is the person told, or does the
      // privacy policy name it? Then add it to the section, in both languages.
      expect(missing).toEqual([]);
    }
  );
});

describe("the schedule of the account notice job", () => {
  const TARGET = "data-lifecycle:account-erasure-notices:queue";
  const PROPOSE = "data-lifecycle:retention-anonymization:propose";
  const { jobs } = collectScheduledJobs(listModules());
  const job = jobs.find((entry) => entry.target === TARGET)!;

  test("says that the first run has a backlog, and ships switched on", () => {
    expect(job.schedule).toMatchObject({ backlog: "active-with-backlog" });

    const lines = renderCrontab(jobs).split("\n");
    const line = lines.find((entry) =>
      entry.includes(`$AWCMS_RUN_JOB ${TARGET} `)
    );

    expect(line?.startsWith("35 3 ")).toBe(true);
  });

  test("a schedule with a backlog needs a note", () => {
    const silent = {
      ...job,
      schedule: {
        mode: "cron" as const,
        expression: "35 3 * * *",
        backlog: "active-with-backlog" as const
      }
    };

    expect(validateSchedules([silent]).join(" ")).toContain("backlogNote");
  });

  test("the deployment crontab proposes the erasure it announces", () => {
    const manifest = readFileSync("deploy/cron/awcms.crontab", "utf8");
    const active = manifest
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"));

    for (const target of [TARGET, PROPOSE]) {
      expect(active.some((line) => line.includes(` ${target} `))).toBe(true);
    }
  });
});

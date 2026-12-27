/**
 * The notices about an automatic erasure (Issue #2405): what the text says, that a
 * tenant cannot change it, the switch, and the inventory in the documentation. What the
 * database does is in `tests/integration/profile-erasure-notices.integration.test.ts`
 * and `tests/integration/account-erasure-notices.integration.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { listModules } from "../src/modules";
import { resolveDataLifecycleConfig } from "../src/modules/data-lifecycle/domain/data-lifecycle-config";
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
        "Sample Person",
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
        "Sample Person",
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
        "Kontak: Example Org, privacy@example.test"
      ]
    ],
    [
      ACCOUNT_ERASURE_NOTICE_BEFORE_CATEGORY,
      "en",
      [
        "Sample Person",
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
        "Sample Person",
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

  test("the notice after does not name the person, even when a name is passed", () => {
    for (const category of [
      ERASURE_NOTICE_AFTER_CATEGORY,
      ACCOUNT_ERASURE_NOTICE_AFTER_CATEGORY
    ]) {
      for (const locale of ["en", "id"]) {
        expect(render(category, locale).textBody).not.toContain(
          "Sample Person"
        );
      }
    }
  });

  test("a tenant cannot write a template for it, and it is security mail", () => {
    expect(ERASURE_NOTICE_CATEGORIES).toHaveLength(4);

    for (const category of ERASURE_NOTICE_CATEGORIES) {
      expect(isKnownEmailTemplateCategory(category)).toBe(false);
      expect(purposeForEmailCategory(category)).toBe("security");
    }
  });
});

describe("ERASURE_NOTICES_ENABLED", () => {
  const saved = process.env.ERASURE_NOTICES_ENABLED;

  afterEach(() => {
    if (saved === undefined) delete process.env.ERASURE_NOTICES_ENABLED;
    else process.env.ERASURE_NOTICES_ENABLED = saved;
  });

  test("is on unless it says false", () => {
    for (const [value, enabled] of [
      [undefined, true],
      ["", true],
      ["true", true],
      ["false", false],
      [" False ", false]
    ] as const) {
      if (value === undefined) delete process.env.ERASURE_NOTICES_ENABLED;
      else process.env.ERASURE_NOTICES_ENABLED = value;

      expect(resolveDataLifecycleConfig().erasureNoticesEnabled).toBe(enabled);
    }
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

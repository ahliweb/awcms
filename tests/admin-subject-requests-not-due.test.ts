/**
 * The subject-requests screen has its own text for `409 SUBJECT_NOT_DUE`, in
 * both catalogs. The click handler is a client script, so the source is read.
 */
import { describe, expect, test } from "bun:test";

const SCREEN = "src/pages/admin/subject-requests.astro";
const MESSAGE =
  "This account is no longer due for anonymization: it was reactivated, is the last administrator, is under a legal hold, or has not been inactive for 90 days. Nothing was erased. Reject this request.";

describe("subject requests screen, SUBJECT_NOT_DUE", () => {
  test("the error code has its own message", async () => {
    const source = await Bun.file(SCREEN).text();

    expect(source).toContain("data-msg-subject-not-due={t(");
    expect(source).toContain(MESSAGE);
    expect(source).toMatch(
      /"SUBJECT_NOT_DUE"\s*\?\s*\(button\.dataset\.msgSubjectNotDue/
    );
  });

  test("both catalogs carry the message", async () => {
    for (const locale of ["en", "id"]) {
      expect(await Bun.file(`locales/${locale}.po`).text()).toContain(
        `msgid "${MESSAGE}"`
      );
    }
  });
});

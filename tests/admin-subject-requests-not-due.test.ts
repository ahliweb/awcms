/**
 * The subject-requests screen has its own text for `409 SUBJECT_NOT_DUE`, in
 * both catalogs. The click handler is a client script, so the source is read.
 */
import { describe, expect, test } from "bun:test";

const SCREEN = "src/pages/admin/subject-requests.astro";
const MESSAGE =
  "This account is no longer due for anonymization. It was reactivated, is the last administrator, is under a legal hold, has an open restriction of processing, was already erased through another request, or has not been inactive for 90 days. This approval erased nothing. If a legal hold or a restriction is the cause, leave this request pending and approve it after the hold or the restriction has ended. Otherwise, reject it.";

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

  test("the API answer gives the same advice", async () => {
    const source = await Bun.file(
      "src/pages/api/v1/data-lifecycle/subject-requests/[id]/decide.ts"
    ).text();

    expect(source).toContain("was already erased through another request");
    expect(source).toContain(
      "If a legal hold or a restriction is the cause, leave this request pending and approve it after the hold or the restriction has ended. Otherwise, reject it."
    );
  });
});

/** The wait of Issue #2405: the approval of a proposal comes 72 hours after the notice. */
describe("subject requests screen, ERASURE_NOTICE_PENDING", () => {
  const PENDING =
    "This proposal cannot be approved yet. Nothing was erased and the request stays pending. The person has to be told by e-mail at least 72 hours earlier. The list shows from when you can approve it.";
  const STATES = [
    "From {time}",
    "Not told yet. The daily run tells them, and the approval is possible 72 hours after that.",
    "Now. The person could not be told by e-mail."
  ];

  test("the refusal has its own message, and the table says from when", async () => {
    const source = await Bun.file(SCREEN).text();

    expect(source).toMatch(
      /"ERASURE_NOTICE_PENDING"\s*\?\s*\(button\.dataset\.msgNoticePending/
    );
    expect(source).toContain("readAccountErasureApprovals(tx, ssr.tenantId)");
    for (const text of [PENDING, ...STATES]) expect(source).toContain(text);
  });

  test("both catalogs carry the texts", async () => {
    for (const locale of ["en", "id"]) {
      const catalog = await Bun.file(`locales/${locale}.po`).text();

      for (const text of [PENDING, ...STATES]) {
        expect(catalog).toContain(`msgid "${text}"`);
      }
    }
  });
});

/** A restored database (Issue #2437): no proposal is approved under the outbound hold. */
describe("subject requests screen, OUTBOUND_HOLD_ACTIVE", () => {
  const HELD =
    "This proposal cannot be approved while the messages of a restored database are held. Nothing was erased and the request stays pending. Approve it after the operator has released the hold.";

  test("the refusal has its own message in both catalogs", async () => {
    expect(await Bun.file(SCREEN).text()).toMatch(
      /"OUTBOUND_HOLD_ACTIVE"\s*\?\s*\(button\.dataset\.msgOutboundHold/
    );
    for (const locale of ["en", "id"]) {
      expect(await Bun.file(`locales/${locale}.po`).text()).toContain(
        `msgid "${HELD}"`
      );
    }
  });
});

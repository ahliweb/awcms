/**
 * The pure rules of the internal notes (Issue #1668, ADR-0160 K19.13): the
 * code list is a closed PLATFORM list; the request body can carry nothing but
 * one code from it; every code has a translated label; and the SQL migration
 * holds the same list and no column that could carry text.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { getTranslatorFor } from "../src/lib/i18n";
import { noteCodeLabel } from "../src/lib/i18n/labels/omnichannel-inbox";
import {
  NOTE_CODE_PATTERN,
  NOTE_CODES
} from "../src/modules/omnichannel-inbox/domain/inbox-constants";
import { validateNoteBody } from "../src/modules/omnichannel-inbox/domain/inbox-validation";

const migration = readFileSync("sql/600_awcms_inbox_notes.sql", "utf8");

describe("the closed list", () => {
  test("every code has the required shape and none repeats", () => {
    for (const code of NOTE_CODES) expect(code).toMatch(NOTE_CODE_PATTERN);

    expect(new Set(NOTE_CODES).size).toBe(NOTE_CODES.length);
  });

  test("the migration's CHECK lists exactly these codes", () => {
    const check = migration.slice(
      migration.indexOf("CONSTRAINT awcms_inbox_notes_code_check")
    );
    const listed = [
      ...check.slice(0, check.indexOf(")\n  ),")).matchAll(/'([a-z0-9_]+)'/g)
    ].map((match) => match[1]!);

    expect(listed.sort()).toEqual([...NOTE_CODES].sort());
  });

  test("the table has no column that could carry text", () => {
    const create = migration.slice(
      migration.indexOf("CREATE TABLE IF NOT EXISTS awcms_inbox_notes"),
      migration.indexOf("CONSTRAINT awcms_inbox_notes_tenant_id_key")
    );
    const columns = [...create.matchAll(/^ {2}([a-z_]+) [a-z]+/gm)].map(
      (match) => match[1]!
    );

    expect(columns).toEqual([
      "id",
      "tenant_id",
      "conversation_id",
      "code",
      "author_tenant_user_id",
      "created_at"
    ]);
    expect(create).not.toMatch(/\b(jsonb?|bytea|varchar)\b/i);
  });
});

describe("validateNoteBody", () => {
  test("accepts exactly one platform code", () => {
    for (const code of NOTE_CODES) {
      expect(validateNoteBody({ code })).toEqual({
        valid: true,
        value: { code }
      });
    }
  });

  test("refuses everything else and never echoes a value", () => {
    const secret = "call me on 0812-secret";

    for (const body of [
      null,
      [],
      "needs_follow_up",
      {},
      { code: secret },
      { code: "Needs_follow_up" },
      { code: 1 },
      { code: "needs_follow_up", text: secret },
      { code: "needs_follow_up", expectedVersion: 1 }
    ]) {
      const result = validateNoteBody(body);

      expect(result.valid, JSON.stringify(body)).toBe(false);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });
});

describe("labels", () => {
  test("every code has a label in English and Indonesian, never the raw token", () => {
    for (const locale of ["en", "id"] as const) {
      const { t } = getTranslatorFor(locale);

      for (const code of NOTE_CODES) {
        expect(noteCodeLabel(t, code), `${locale}/${code}`).not.toBe(code);
      }
    }

    const id = getTranslatorFor("id").t;
    const en = getTranslatorFor("en").t;

    expect(noteCodeLabel(id, "suspected_spam")).not.toBe(
      noteCodeLabel(en, "suspected_spam")
    );
  });

  test("an unknown code is shown raw, never blank", () => {
    expect(noteCodeLabel(getTranslatorFor("en").t, "weird")).toBe("weird");
  });
});

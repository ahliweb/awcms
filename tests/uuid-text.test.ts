/**
 * `src/modules/_shared/uuid-text.ts`: ids are compared in normalized form. The
 * database column is a uuid, so PostgreSQL reads several spellings as one value.
 */
import { describe, expect, test } from "bun:test";

import { normalizeUuidText, sameUuid } from "../src/modules/_shared/uuid-text";

const ID = "abcdef01-2345-4678-9abc-def012345678";
const OTHER = "abcdef01-2345-4678-9abc-def012345679";

/** Every spelling `uuid_in` accepts for {@link ID}. */
const SPELLINGS = [
  ID,
  ID.toUpperCase(),
  ID.replaceAll("-", ""),
  `{${ID}}`,
  `{${ID.replaceAll("-", "").toUpperCase()}}`,
  "abcd-ef01-2345-4678-9abc-def0-1234-5678"
];

describe("uuid text", () => {
  test("every accepted spelling has one normalized form", () => {
    for (const spelling of SPELLINGS) {
      expect(normalizeUuidText(spelling)).toBe(ID);
      expect(sameUuid(spelling, ID)).toBe(true);
      expect(sameUuid(ID, spelling)).toBe(true);
      expect(sameUuid(spelling, OTHER)).toBe(false);
    }
  });

  test("text that is not a uuid is returned unchanged and equals only itself", () => {
    for (const text of ["", "Office-1", ID.slice(1), `${ID}0`, `{${ID}`]) {
      expect(normalizeUuidText(text)).toBe(text);
      expect(sameUuid(text, ID)).toBe(false);
      expect(sameUuid(text, text)).toBe(true);
    }
  });
});

/**
 * What the catalogue says in each language, for specs that check text a browser
 * script writes (Issue #2223).
 *
 * The expected words come from the catalogue and not from a copy in the spec,
 * so rewording a translation does not break a spec that is about something
 * else.
 */
import { expect } from "@playwright/test";

import {
  getTranslator,
  type Locale,
  type TranslationValues
} from "../../../src/lib/i18n";

export const LOCALES: readonly Locale[] = ["en", "id"];

/**
 * The sentence for `msgid` in `locale`.
 *
 * A missing translation falls back to the English sentence and would then pass
 * as a match, so a sentence that reads the same in both languages fails here.
 */
export function say(
  locale: Locale,
  msgid: string,
  values?: TranslationValues
): string {
  const text = getTranslator(locale).t(msgid, values);

  if (locale !== "en") {
    expect(text, `"${msgid}" has no ${locale} translation`).not.toBe(
      getTranslator("en").t(msgid, values)
    );
  }

  return text;
}

/** Matches any one of `sentences` in full; a `#` in a sentence is any number. */
export function oneOf(...sentences: string[]): RegExp {
  const sources = sentences.map((sentence) =>
    sentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/#/g, "\\d+")
  );

  return new RegExp(`^(?:${sources.join("|")})$`);
}

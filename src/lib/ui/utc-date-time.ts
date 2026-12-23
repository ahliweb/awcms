/**
 * A stored time for a list that a page script redraws, in the words that
 * `AdminTime.astro` uses with `seconds`.
 *
 * It does not import `formatUtcDateTime()`: with its options and its cache that
 * would be twice the size, in every script that needs one line of it.
 * `tests/admin-time.test.ts` holds the two to the same text.
 */
import { LOCALE_INTL_TAG, type Locale } from "../i18n/locales";

export function utcDateTime(value: string): string {
  const language = document.documentElement.lang as Locale;
  const text = new Date(value).toLocaleString(LOCALE_INTL_TAG[language], {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC"
  });

  return `${text} UTC`;
}

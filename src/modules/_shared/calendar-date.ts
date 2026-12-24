/**
 * Whether `value` is a day that exists, written as `YYYY-MM-DD`. PostgreSQL can
 * store every such day as a `date`.
 *
 * `Date` alone cannot tell. It turns 30 February into 2 March, it knows a year 0
 * that PostgreSQL refuses, and for a month 13 its `toISOString()` throws.
 */
export function isRealDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !value.startsWith("0000") &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString().startsWith(value)
  );
}

/**
 * `new Date(text)`, except that a text whose leading `YYYY-MM-DD` is no real
 * date gives an invalid date, not a day of the next month. The day is checked as
 * written: in UTC it can be another one.
 *
 * Other spellings, such as `30 Feb 2027`, are not checked. A caller that must
 * refuse them checks the shape of the text first.
 */
export function parseRealInstant(text: string): Date {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(text)?.[0];

  return new Date(day && !isRealDate(day) ? NaN : text);
}

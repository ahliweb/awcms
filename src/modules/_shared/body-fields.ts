/**
 * What is wrong with the fields of a JSON body, as one text: values of the wrong
 * type, and a field that is not in `fields`. Null when nothing is wrong. A field
 * that is `null` counts as not sent, and a missing one is for the caller to refuse.
 *
 * For a route that reads its body field by field. Without this, a value it
 * cannot use looks like a field that was not sent: an end date sent as a number
 * became "no end" (Issue #2305).
 */
export function bodyFieldProblem(
  body: unknown,
  fields: Readonly<Record<string, "string" | "boolean">>
): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "Request body must be a JSON object.";
  }

  const values = body as Record<string, unknown>;
  const problems: string[] = [];

  for (const [field, type] of Object.entries(fields)) {
    const value = values[field] ?? null;

    if (value !== null && typeof value !== type) {
      problems.push(`${field} must be a ${type}.`);
    }
  }

  // Only the first one: a body can hold thousands of them.
  const unknown = Object.keys(values).find(
    (field) => !Object.hasOwn(fields, field)
  );

  if (unknown !== undefined) problems.push(`Unknown field: ${unknown}.`);

  return problems.join(" ") || null;
}

/**
 * What is wrong with the optional text fields of a JSON body, as one text. Null
 * when nothing is wrong. `fields` are those that the contract takes as a string
 * or not at all, so `null` is refused too. `nullable` are those that may also be
 * `null`. It does not look at any other field.
 */
export function textFieldProblem(
  body: unknown,
  fields: readonly string[],
  nullable: readonly string[] = []
): string | null {
  if (typeof body !== "object" || body === null) return null;

  const values = body as Record<string, unknown>;
  const problems: string[] = [];

  for (const field of fields) {
    const value = values[field];

    if (value !== undefined && typeof value !== "string") {
      problems.push(`${field} must be a string.`);
    }
  }

  for (const field of nullable) {
    const value = values[field] ?? null;

    if (value !== null && typeof value !== "string") {
      problems.push(`${field} must be a string or null.`);
    }
  }

  return problems.join(" ") || null;
}

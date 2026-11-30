/**
 * Privacy assertion for audit `attributes` (Issue #1547).
 *
 * The earlier form searched the whole JSON text for the substring `1000`, which
 * fails a correct audit row whenever a UUID or fingerprint happens to contain
 * those four hex characters. This helper checks structure instead:
 *   1. the attribute KEY SET is exactly the allowed set (so an added nominal,
 *      base, rule or error-message field fails by name), and
 *   2. no VALUE equals (or, for non-numeric secrets, contains) a forbidden
 *      value, compared leaf by leaf, never against the serialised JSON.
 */
export type AuditPrivacyViolation = string;

function leaves(value: unknown, path: string, out: [string, unknown][]): void {
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      leaves(child, `${path}.${key}`, out);
    }
    return;
  }

  out.push([path, value]);
}

const NUMERIC = /^-?\d+(?:\.\d+)?$/;

function sameValue(leaf: unknown, forbidden: string): boolean {
  const text = String(leaf);

  if (text === forbidden) return true;

  // "1000.1" and "1000.10" are the same amount.
  return (
    NUMERIC.test(text) &&
    NUMERIC.test(forbidden) &&
    Number(text) === Number(forbidden)
  );
}

export function auditAttributesPrivacyViolations(
  attributesJson: string,
  allowedKeys: readonly string[],
  forbiddenValues: readonly string[]
): AuditPrivacyViolation[] {
  const parsed: unknown = JSON.parse(attributesJson);

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return ["attributes is not a JSON object"];
  }

  const violations: AuditPrivacyViolation[] = [];
  const actual = Object.keys(parsed).sort();
  const allowed = [...allowedKeys].sort();

  for (const key of actual) {
    if (!allowed.includes(key)) violations.push(`unexpected key: ${key}`);
  }

  for (const key of allowed) {
    if (!actual.includes(key)) violations.push(`missing key: ${key}`);
  }

  const flat: [string, unknown][] = [];
  leaves(parsed, "attributes", flat);

  for (const [path, leaf] of flat) {
    for (const forbidden of forbiddenValues) {
      const hit =
        sameValue(leaf, forbidden) ||
        (!NUMERIC.test(forbidden) && String(leaf).includes(forbidden));

      if (hit) violations.push(`forbidden value at ${path}`);
    }
  }

  return violations;
}

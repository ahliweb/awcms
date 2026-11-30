/**
 * `identity:principal-access:check` — the matcher behind the call-site gate
 * for the GLOBAL principal tables (ADR-0085/0087). Security audit M4 of PR
 * #1592: the clause matcher only knew `FROM|INTO|UPDATE|JOIN <bare name>`, so a
 * comma join, a double-quoted or `public.`-qualified name, `TABLE` and `COPY`
 * read a credential table from any file without a finding.
 *
 * MUTATION PROOFS (each applied, RED, reverted): drop `TABLE|COPY` from the
 * clause list; drop the quote/schema part of `qualifiedIdentifier`; make
 * `commaJoinOffsets` return nothing. One mutation SURVIVES, by design: the
 * "closed FROM" test inside `commaJoinOffsets` only reduces false accusations
 * (a comma-led name after a WHERE of an unrelated statement); no source in this
 * repository depends on it, so removing it makes the gate stricter, not weaker.
 */
import { describe, expect, test } from "bun:test";

import {
  findPrincipalAccessViolations,
  PRINCIPAL_ACCESS_PROBES
} from "../scripts/identity-principal-access-check";

const OUTSIDE = "src/pages/api/v1/whatever.ts";
const STORE = "src/modules/identity-access/application/principal-store.ts";

const caught = (file: string, source: string) =>
  findPrincipalAccessViolations(file, source).length > 0;

describe("identity:principal-access:check matcher", () => {
  test("every synthetic probe is rejected", () => {
    for (const probe of PRINCIPAL_ACCESS_PROBES) {
      expect([probe.name, caught(probe.file, probe.source)]).toEqual([
        probe.name,
        true
      ]);
    }
  });

  test.each([
    [
      "comma join",
      "SELECT p.id FROM awcms_identities i, awcms_principals p WHERE i.id = ${x}"
    ],
    ["quoted", 'SELECT * FROM "awcms_principals"'],
    ["schema-qualified", "SELECT * FROM public.awcms_principals"],
    ["quoted schema", 'SELECT * FROM "public"."awcms_principals"'],
    ["TABLE", "TABLE awcms_principal_mfa_factors"],
    ["COPY", "COPY awcms_principal_mfa_recovery_codes TO STDOUT"],
    ["ONLY", "SELECT * FROM ONLY awcms_principals"]
  ])("a %s read from an unlisted file is a finding", (_name, sql) => {
    expect(caught(OUTSIDE, `await tx\`${sql}\`;`)).toBe(true);
  });

  test("declarations and lists naming the table are not accused", () => {
    for (const source of [
      'export const MAP = { awcms_tenants: ["DELETE"], awcms_principals: ["DELETE"] };',
      'const TABLES = ["awcms_identities", "awcms_principals", "awcms_principal_mfa_factors"];',
      'const t = "awcms_principals"; const n = 2, m = 3;',
      "await tx`SELECT id FROM awcms_identities WHERE a = 1 AND b IN (1, 2)`; const x = { awcms_principals: 1 };"
    ]) {
      expect([source, caught(OUTSIDE, source)]).toEqual([source, false]);
    }
  });

  test("inside the store, a comma join must still be keyed", () => {
    expect(
      caught(
        STORE,
        "await tx`SELECT p.id FROM awcms_identities i, awcms_principals p WHERE i.tenant_id = ${t}`;"
      )
    ).toBe(true);
  });
});

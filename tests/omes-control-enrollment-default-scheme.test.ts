/**
 * ADR-0177 option C, step 2 (ahliweb/awcms#1664) — new enrollment challenges
 * are pinned to `omes-worker-sig-v2` unless an authorised operator names
 * another scheme. Pure unit coverage (no database); the database side
 * (column, pinned row, immutability) is
 * `tests/integration/omes-control-worker-schemes.integration.test.ts`.
 *
 * Owner decision (2026-12-06, #1664): the legacy scheme is NOT refused and has
 * no sunset date in this change; it still verifies and can still be chosen
 * explicitly. These tests pin that too, so a later "refuse legacy" edit is a
 * deliberate, test-visible change.
 *
 * Each control below was proven by a temporary mutation (default returned to
 * legacy; unknown scheme coerced to the default; scheme dropped from the
 * idempotency hash / audit; worker-supplied scheme) that turns it red.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { issueEnrollmentChallengeForServer } from "../src/modules/omes-control/application/enrollment-management";
import { validateEnrollmentChallengeRequest } from "../src/modules/omes-control/domain/server-registration";
import {
  DEFAULT_ENROLLMENT_SIGNATURE_SCHEME,
  LEGACY_WORKER_SIGNATURE_SCHEME,
  WORKER_SIGNATURE_SCHEMES
} from "../src/modules/omes-control/domain/worker-identity";

const ROOT = path.join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const ROUTE =
  "src/pages/api/v1/omes/servers/[id]/enrollment-challenges/index.ts";

/** A `tx` stand-in that records every tagged-template call. */
function fakeTx(serverStatus = "offline") {
  const calls: { sql: string; values: unknown[] }[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    calls.push({ sql: text, values });
    if (/FROM awcms_omes_servers/.test(text)) {
      return Promise.resolve([{ server_id: "srv-1", status: serverStatus }]);
    }
    return Promise.resolve([]);
  }) as unknown as Bun.SQL;
  return { tx, calls };
}

function insertedScheme(calls: { sql: string; values: unknown[] }[]) {
  const insert = calls.find((c) =>
    /INSERT INTO awcms_omes_enrollments/.test(c.sql)
  );
  expect(insert).toBeDefined();
  // The last bound value of the INSERT is `signature_scheme` (column order in
  // the statement: ..., challenge_expires_at, signature_scheme).
  expect(insert!.sql).toMatch(/challenge_expires_at, signature_scheme\)/);
  return insert!.values[insert!.values.length - 1];
}

describe("the default scheme for new enrollments", () => {
  test("is omes-worker-sig-v2, and is not the legacy scheme", () => {
    expect(DEFAULT_ENROLLMENT_SIGNATURE_SCHEME).toBe("omes-worker-sig-v2");
    expect(DEFAULT_ENROLLMENT_SIGNATURE_SCHEME).not.toBe(
      LEGACY_WORKER_SIGNATURE_SCHEME
    );
  });

  test("the legacy meaning of pre-sql/500 rows is unchanged (default is not the column default)", () => {
    expect(LEGACY_WORKER_SIGNATURE_SCHEME).toBe("omes-worker-legacy");
    const migration = read(
      "sql/500_awcms_omes_enrollments_signature_scheme.sql"
    );
    expect(migration).toContain("NOT NULL DEFAULT 'omes-worker-legacy'");
  });

  test("issuing a challenge with no scheme writes omes-worker-sig-v2", async () => {
    const { tx, calls } = fakeTx();
    const outcome = await issueEnrollmentChallengeForServer(
      tx,
      "t1",
      "row1",
      new Date()
    );
    expect(outcome.outcome).toBe("issued");
    if (outcome.outcome === "issued") {
      expect(outcome.signatureScheme).toBe("omes-worker-sig-v2");
    }
    expect(insertedScheme(calls)).toBe("omes-worker-sig-v2");
  });

  test("an explicit scheme is written as named: legacy and v1 are still honoured (no sunset in this change)", async () => {
    for (const scheme of WORKER_SIGNATURE_SCHEMES) {
      const { tx, calls } = fakeTx();
      const outcome = await issueEnrollmentChallengeForServer(
        tx,
        "t1",
        "row1",
        new Date(),
        scheme
      );
      expect(outcome.outcome).toBe("issued");
      expect(insertedScheme(calls)).toBe(scheme);
    }
  });

  test("an ineligible server issues nothing (no INSERT) whatever the scheme", async () => {
    const { tx, calls } = fakeTx("online");
    const outcome = await issueEnrollmentChallengeForServer(
      tx,
      "t1",
      "row1",
      new Date(),
      "omes-worker-legacy"
    );
    expect(outcome.outcome).toBe("server_not_eligible");
    expect(calls.some((c) => /INSERT/.test(c.sql))).toBe(false);
  });

  test("the only application INSERT into the enrollments table names the scheme explicitly", () => {
    const src = read(
      "src/modules/omes-control/application/enrollment-management.ts"
    );
    const inserts =
      src.match(/INSERT INTO awcms_omes_enrollments[\s\S]*?`/g) ?? [];
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toContain("signature_scheme");
    // The function default is the named constant, not a literal that could
    // drift from it, and not the legacy constant.
    expect(src).toMatch(
      /signatureScheme: WorkerSignatureScheme = DEFAULT_ENROLLMENT_SIGNATURE_SCHEME/
    );
    expect(src).not.toContain("LEGACY_WORKER_SIGNATURE_SCHEME");
  });
});

describe("validateEnrollmentChallengeRequest (the operator's choice)", () => {
  test("no body, null and {} are the default, and not explicit", () => {
    for (const body of [null, undefined, {}]) {
      expect(validateEnrollmentChallengeRequest(body)).toEqual({
        valid: true,
        signatureScheme: "omes-worker-sig-v2",
        explicit: false
      });
    }
  });

  test("each known scheme is accepted and marked explicit", () => {
    for (const scheme of WORKER_SIGNATURE_SCHEMES) {
      expect(
        validateEnrollmentChallengeRequest({ signatureScheme: scheme })
      ).toEqual({ valid: true, signatureScheme: scheme, explicit: true });
    }
  });

  test("an unknown or mistyped scheme is refused, never coerced to the default", () => {
    for (const bad of [
      "omes-worker-sig-v9",
      "OMES-WORKER-SIG-V2",
      " omes-worker-sig-v2",
      "",
      null,
      2,
      ["omes-worker-sig-v2"],
      { v: 2 }
    ]) {
      const result = validateEnrollmentChallengeRequest({
        signatureScheme: bad
      });
      expect(result.valid).toBe(false);
    }
  });

  test("any other key is refused (the worker-side names for the scheme are not accepted)", () => {
    for (const key of [
      "signature_scheme",
      "scheme",
      "workerId",
      "publicKey",
      "tenantId"
    ]) {
      expect(
        validateEnrollmentChallengeRequest({ [key]: "omes-worker-legacy" })
          .valid
      ).toBe(false);
    }
    expect(
      validateEnrollmentChallengeRequest({
        signatureScheme: "omes-worker-sig-v2",
        extra: 1
      }).valid
    ).toBe(false);
  });

  test("a non-object body is refused", () => {
    for (const body of ["omes-worker-legacy", 1, true, [], ["x"]]) {
      expect(validateEnrollmentChallengeRequest(body).valid).toBe(false);
    }
  });
});

describe("the issuance route (static pins; the DB path is the integration test)", () => {
  const route = read(ROUTE);

  test("the scheme comes from the validated operator body only", () => {
    expect(route).toContain(
      "validateEnrollmentChallengeRequest(prepared.body)"
    );
    // Passed to the issuer as the fifth argument.
    expect(route).toMatch(/now,\s*validation\.signatureScheme\s*\)/);
    // Never read from a header or from worker-controlled input.
    expect(route).not.toMatch(/headers\.get\(["'][^"']*scheme/i);
  });

  test("the scheme is part of the idempotency request hash", () => {
    expect(route).toMatch(
      /computeRequestHash\(\{[^}]*signatureScheme: validation\.signatureScheme[^}]*\}\)/s
    );
  });

  test("the audit event records the scheme and whether the operator chose it", () => {
    expect(route).toMatch(
      /attributes: \{[^}]*signatureScheme: outcome\.signatureScheme,[^}]*signatureSchemeSource/s
    );
    expect(route).toMatch(
      /signatureSchemeSource: validation\.explicit \? "operator" : "default"/
    );
  });

  test("the body is read under the capped reader before authorisation (prepare), and validated after it", () => {
    expect(route).toContain("readJsonBody(request)");
    expect(
      route.indexOf("validateEnrollmentChallengeRequest(")
    ).toBeGreaterThan(
      route.indexOf("authorize: OMES_GUARDS.enrollments.manage")
    );
  });

  test("the raw challenge is still absent from the persisted replay body", () => {
    expect(route).toContain("[REDACTED_ALREADY_SHOWN_ONCE]");
    const redacted = route.slice(route.indexOf("const redactedReplayBody"));
    expect(redacted.slice(0, 400)).not.toContain("outcome.rawChallenge");
  });
});

describe("the contract documents the choice", () => {
  const spec = read("openapi/modules/omes-control.openapi.yaml");
  const bundled = read("openapi/awcms-public-api.openapi.yaml");

  for (const [name, text] of [
    ["module fragment", spec],
    ["bundled spec", bundled]
  ] as const) {
    test(`${name}: optional body with the closed enum, default v2, and the scheme in the 201`, () => {
      const op = text.slice(
        text.indexOf("operationId: omesIssueEnrollmentChallenge")
      );
      const block = op.slice(
        0,
        op.indexOf("operationId: omesRevokeEnrollment")
      );
      expect(block).toContain("requestBody:");
      expect(block).toContain("required: false");
      expect(block).toContain("additionalProperties: false");
      expect(block).toContain("default: omes-worker-sig-v2");
      expect(block).toContain("omes-worker-legacy");
      expect(block).toContain("signatureScheme:");
    });
  }
});

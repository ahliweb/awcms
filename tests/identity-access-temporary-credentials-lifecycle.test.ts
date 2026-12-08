/**
 * Issue #1833 (epic #1397, owner decision of 6 December 2026, class "Kredensial
 * sementara": delete 30 days after expiry) — the four temporary-credential
 * tables carry a `generic` retention descriptor on `expires_at`, and the database
 * binds the purging role to the same 30 days (`sql/860`).
 *
 * Pure: reads the module registry, `sql/860` and the readiness matrices. The
 * behaviour against a real PostgreSQL is
 * `tests/integration/temporary-credentials-retention.integration.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import {
  TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES,
  TEMPORARY_CREDENTIAL_TABLES,
  WORKER_COLUMN_GRANTS,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";
import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";

const ROOT = join(import.meta.dir, "..");
const MIGRATION = readFileSync(
  join(ROOT, "sql/860_awcms_temporary_credentials_retention.sql"),
  "utf8"
);

const KEYS: Record<string, string> = {
  awcms_sessions: "identity_access.sessions",
  awcms_mfa_challenges: "identity_access.mfa_challenges",
  awcms_session_handoff_codes: "identity_access.session_handoff_codes",
  awcms_oidc_auth_requests: "identity_access.oidc_auth_requests"
};

const CREDENTIAL_COLUMNS: Record<string, string[]> = {
  awcms_sessions: ["token_hash"],
  awcms_mfa_challenges: ["challenge_token_hash"],
  awcms_session_handoff_codes: ["code_hash"],
  awcms_oidc_auth_requests: ["state_hash", "nonce", "code_verifier"]
};

describe("temporary credentials retention (Issue #1833)", () => {
  const descriptors = new Map(
    (
      listModules().find((module) => module.key === "identity_access")
        ?.dataLifecycle ?? []
    ).map((descriptor) => [descriptor.tableName, descriptor])
  );

  test("the four tables are exactly the ones the pins and the probe walk", () => {
    expect([...TEMPORARY_CREDENTIAL_TABLES].sort()).toEqual(
      Object.keys(KEYS).sort()
    );
  });

  for (const table of Object.keys(KEYS)) {
    test(`${table}: generic descriptor, expires_at cursor, 30-day floor and default`, () => {
      const descriptor = descriptors.get(table);

      expect(descriptor, table).toBeDefined();
      expect(descriptor!.key).toBe(KEYS[table]!);
      expect(descriptor!.scope).toBe("tenant");
      expect(descriptor!.executionMode).toBe("generic");
      expect(descriptor!.cursorColumn).toBe("expires_at");
      expect(descriptor!.defaultRetentionDays).toBe(30);
      expect(descriptor!.retentionMinDays).toBe(30);
      // #1837: the ceiling equals the floor — the SQL floor is 30 days and no
      // larger window is reachable, so a larger number would only mislead.
      expect(descriptor!.retentionMaxDays).toBe(30);
      expect(descriptor!.deletion.mode).toBe("hard_delete");
      expect(descriptor!.archive.archivable).toBe(false);
    });

    test(`${table}: no longer on the legacy ledger, and no reasoned refusal either`, () => {
      expect(TABLES_PREDATING_THE_RULE).not.toContain(table);

      const refused =
        listModules()
          .find((module) => module.key === "identity_access")
          ?.exemptions?.boundedByDesign?.map((entry) => entry.table) ?? [];

      expect(refused).not.toContain(table);
    });

    test(`${table}: sql/860 binds the worker to DELETE, a column-only SELECT and the same 30 days`, () => {
      // The worker's grant matrix: DELETE, and SELECT on exactly the key, the
      // tenant and the cursor, never a credential column.
      expect(WORKER_ROLE_GRANTS[table]).toEqual(["DELETE"]);
      expect(WORKER_COLUMN_GRANTS[table]).toEqual({
        SELECT: ["id", "tenant_id", "expires_at"]
      });

      for (const column of CREDENTIAL_COLUMNS[table]!) {
        expect(WORKER_COLUMN_GRANTS[table]!.SELECT).not.toContain(column);
      }

      expect(MIGRATION).toContain(
        `GRANT SELECT (id, tenant_id, expires_at)${table === "awcms_session_handoff_codes" || table === "awcms_oidc_auth_requests" ? "\n  " : " "}ON ${table} TO awcms_worker;`
      );
      expect(MIGRATION).toContain(`GRANT DELETE ON ${table} TO awcms_worker;`);

      const policy = new RegExp(
        `CREATE POLICY ${table}_worker_retention_floor\\s+ON ${table}\\s+AS RESTRICTIVE\\s+FOR DELETE\\s+TO awcms_worker\\s+USING \\(expires_at < now\\(\\) - interval '30 days'\\);`
      );

      expect(MIGRATION).toMatch(policy);
      // Nothing the worker could use to write or widen.
      expect(MIGRATION).not.toMatch(
        new RegExp(`GRANT[^;]*\\b(INSERT|UPDATE)\\b[^;]*ON ${table}`, "i")
      );
    });
  }

  test("the pins cover the same four floors, with the same 30 days as the descriptors", () => {
    expect(
      TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES.map((p) => p.table)
    ).toEqual([...TEMPORARY_CREDENTIAL_TABLES]);

    for (const pin of TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES) {
      expect(pin.command).toBe("d");
      expect(pin.role).toBe("awcms_worker");
      expect(pin.expression).toBe(
        "(expires_at < (now() - '30 days'::interval))"
      );
    }
  });

  test("sql/860 makes no table-wide grant and no PERMISSIVE policy for the worker", () => {
    expect(MIGRATION).not.toMatch(/GRANT\s+(ALL|SELECT)\s+ON/i);
    for (const match of MIGRATION.matchAll(/CREATE POLICY[\s\S]*?;/g)) {
      expect(match[0]).toMatch(/AS RESTRICTIVE/);
      expect(match[0]).toMatch(/FOR DELETE/);
    }
  });
});

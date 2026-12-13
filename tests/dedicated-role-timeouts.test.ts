/**
 * The session-timeout rule of the dedicated-role jobs (the re-audit of #1483,
 * Low-2), pure half. The database half (a real LOGIN as the role carries the
 * values, and an idle transaction holding the definer lock is ended) is in
 * `tests/integration/social-publishing-credential-path-hardening.integration.test.ts`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import {
  APP_ROLE_SESSION_TIMEOUTS,
  DEDICATED_ROLE_SESSION_TIMEOUTS,
  evaluateDedicatedRoleTimeouts,
  WORKER_ROLE_SESSION_TIMEOUTS
} from "../scripts/lib/dedicated-role-timeouts";

const ROLE = "awcms_social_dispatch";
const GOOD = [
  "idle_in_transaction_session_timeout=15s",
  "transaction_timeout=30s"
];

describe("dedicated role session timeouts (re-audit Low-2)", () => {
  test("the reviewed role-wide values pass", () => {
    expect(
      evaluateDedicatedRoleTimeouts(
        ROLE,
        [{ scope: "role", config: GOOD }],
        DEDICATED_ROLE_SESSION_TIMEOUTS
      )
    ).toEqual([]);
  });

  test("a missing, relaxed or zero value is a finding", () => {
    for (const config of [
      null,
      ["transaction_timeout=30s"],
      ["idle_in_transaction_session_timeout=0", "transaction_timeout=30s"],
      ["idle_in_transaction_session_timeout=15s", "transaction_timeout=1h"]
    ]) {
      expect(
        evaluateDedicatedRoleTimeouts(
          ROLE,
          config === null ? [] : [{ scope: "role", config }],
          DEDICATED_ROLE_SESSION_TIMEOUTS
        ).length
      ).toBeGreaterThan(0);
    }
  });

  test("a per-database override of either key is a finding, an unrelated one is not", () => {
    expect(
      evaluateDedicatedRoleTimeouts(
        ROLE,
        [
          { scope: "role", config: GOOD },
          { scope: "database", config: ["transaction_timeout=0"] }
        ],
        DEDICATED_ROLE_SESSION_TIMEOUTS
      )
    ).toHaveLength(1);
    expect(
      evaluateDedicatedRoleTimeouts(
        ROLE,
        [
          { scope: "role", config: GOOD },
          { scope: "database", config: ["work_mem=8MB"] }
        ],
        DEDICATED_ROLE_SESSION_TIMEOUTS
      )
    ).toEqual([]);
  });
});

/**
 * The same rule for the two PRIMARY runtime roles (Issue #1975, sql/190). The
 * database half -- a real LOGIN as `awcms_app` carries the values and an idle
 * transaction past the bound is ended -- is in
 * `tests/integration/db-role-separation.integration.test.ts`.
 *
 * The last test is the drift guard: the migration and the expected map are two
 * copies of the same six values, and a pin that has drifted passes settings
 * nobody reviewed.
 */
describe("primary runtime role transaction bounds (Issue #1975)", () => {
  const APP_GOOD = [
    "app.current_tenant_id=00000000-0000-0000-0000-000000000000",
    "idle_in_transaction_session_timeout=30s",
    "transaction_timeout=120s",
    "statement_timeout=60s"
  ];

  test("the reviewed role-wide values pass, next to the tenant GUC sql/019 also sets", () => {
    expect(
      evaluateDedicatedRoleTimeouts(
        "awcms_app",
        [{ scope: "role", config: APP_GOOD }],
        APP_ROLE_SESSION_TIMEOUTS
      )
    ).toEqual([]);
  });

  test("a missing or relaxed value is a finding, per key", () => {
    const cases: [string, string[] | null][] = [
      ["nothing set at all", null],
      [
        "no transaction_timeout",
        ["idle_in_transaction_session_timeout=30s", "statement_timeout=60s"]
      ],
      [
        "idle disabled with 0",
        [
          "idle_in_transaction_session_timeout=0",
          "transaction_timeout=120s",
          "statement_timeout=60s"
        ]
      ],
      [
        "transaction bound widened to an hour",
        [
          "idle_in_transaction_session_timeout=30s",
          "transaction_timeout=1h",
          "statement_timeout=60s"
        ]
      ]
    ];

    for (const [label, config] of cases) {
      const findings = evaluateDedicatedRoleTimeouts(
        "awcms_app",
        config === null ? [] : [{ scope: "role", config }],
        APP_ROLE_SESSION_TIMEOUTS
      );

      expect(findings.length, label).toBeGreaterThan(0);
    }
  });

  test("a per-database override of any of the three keys is a finding", () => {
    const findings = evaluateDedicatedRoleTimeouts(
      "awcms_worker",
      [
        {
          scope: "role",
          config: [
            "idle_in_transaction_session_timeout=30s",
            "transaction_timeout=600s",
            "statement_timeout=300s"
          ]
        },
        { scope: "database", config: ["transaction_timeout=1d"] }
      ],
      WORKER_ROLE_SESSION_TIMEOUTS
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("per-database transaction_timeout");
  });

  // MUTATION-SENSITIVE: change a value in sql/190 or in either map alone and
  // this goes red.
  test("the expected maps are the migration's own values", () => {
    const migration = readFileSync(
      path.join(
        import.meta.dir,
        "..",
        "sql",
        "190_awcms_app_worker_transaction_timeouts.sql"
      ),
      "utf8"
    );
    const declared = (role: string) =>
      Object.fromEntries(
        [
          ...migration.matchAll(
            new RegExp(`ALTER ROLE ${role} SET (\\w+) = '([^']+)';`, "g")
          )
        ].map((match) => [match[1]!, match[2]!])
      );

    expect(declared("awcms_app")).toEqual({ ...APP_ROLE_SESSION_TIMEOUTS });
    expect(declared("awcms_worker")).toEqual({
      ...WORKER_ROLE_SESSION_TIMEOUTS
    });
  });
});

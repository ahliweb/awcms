/**
 * Issue #1397, last purges of the approved periods: removed SSO providers and
 * removed tenant domains (180 days) and module health checks (90 days). They go
 * through SECURITY DEFINER functions (`executionMode: "definer"`), so the
 * worker gains no table privilege.
 *
 * What is provable without a database: the descriptors, the registry rules, the
 * engine against a fake `sql`, and that `sql/1610`, `security:readiness` and
 * the grant check say the same. The real roles and floors are in
 * `tests/integration/definer-retention-purge.integration.test.ts`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { findDefinerPurgeGrantProblems } from "../scripts/data-lifecycle-worker-grants-check";
import {
  DEFINER_PURGE_BOUNDARIES,
  type DefinerPurgeBoundary
} from "../scripts/lib/definer-purge-readiness";
import {
  DEFINER_OWNER_ROLES,
  definerOwnerRoleMatrices,
  WORKER_COLUMN_GRANTS,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import { listModules } from "../src/modules";
import type {
  HighVolumeTableDescriptor,
  ModuleDescriptor
} from "../src/modules/_shared/module-contract";
import { runDataLifecycleArchivePurge } from "../src/modules/data-lifecycle/application/archive-purge-job";
import { planLifecycleDryRun } from "../src/modules/data-lifecycle/application/dry-run-planner";
import { createLegalHold } from "../src/modules/data-lifecycle/application/legal-hold-service";
import { collectHoldableLifecycleDescriptorKeys } from "../src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry";
import type { ArchivePort } from "../src/modules/data-lifecycle/domain/archive-port";
import { validateLifecycleRegistry } from "../src/modules/data-lifecycle/domain/lifecycle-registry";
import { purgeCandidates } from "../src/modules/data-lifecycle/domain/purgeable-rows";

const TENANT = "a1397400-0000-4000-8000-00000000000a";

const MIGRATION = readFileSync(
  "sql/1610_awcms_definer_retention_purges.sql",
  "utf8"
);
const STATEMENTS = MIGRATION.replace(/--[^\n]*/g, "");
const flat = (value: string) => value.replace(/\s+/g, " ").trim();

const EXPECTED = [
  {
    key: "identity_access.auth_providers",
    table: "awcms_auth_providers",
    scope: "tenant",
    cursor: "deleted_at",
    days: 180,
    hold: true
  },
  {
    key: "tenant_domain.tenant_domains",
    table: "awcms_tenant_domains",
    scope: "tenant",
    cursor: "deleted_at",
    days: 180,
    hold: true
  },
  {
    key: "module_management.module_health_checks",
    table: "awcms_module_health_checks",
    scope: "global",
    cursor: "checked_at",
    days: 90,
    hold: false
  }
] as const;

const descriptors = listModules().flatMap(
  (module) => module.dataLifecycle ?? []
);
const descriptorOf = (key: string) =>
  descriptors.find((entry) => entry.key === key)!;
const boundaryOf = (table: string): DefinerPurgeBoundary =>
  DEFINER_PURGE_BOUNDARIES.find((entry) => entry.table === table)!;

/** The body between the `$function$` quotes of one function of sql/1610. */
function bodyOf(name: string): string {
  const match = new RegExp(
    `CREATE OR REPLACE FUNCTION ${name}\\([\\s\\S]*?\\$function\\$([\\s\\S]*?)\\$function\\$`
  ).exec(MIGRATION);

  return match![1]!;
}

describe("the three descriptors", () => {
  test("carry the approved periods as the floor and are purged by functions", () => {
    for (const expected of EXPECTED) {
      const descriptor = descriptorOf(expected.key);

      expect({
        key: descriptor.key,
        table: descriptor.tableName,
        scope: descriptor.scope,
        cursor: descriptor.cursorColumn,
        days: descriptor.defaultRetentionDays,
        min: descriptor.retentionMinDays,
        hold: descriptor.legalHold.applicable,
        mode: descriptor.executionMode,
        archivable: descriptor.archive.archivable
      }).toEqual({
        key: expected.key,
        table: expected.table,
        scope: expected.scope,
        cursor: expected.cursor,
        days: expected.days,
        min: expected.days,
        hold: expected.hold,
        mode: "definer",
        archivable: false
      });
    }

    expect(
      descriptors
        .filter((entry) => entry.executionMode === "definer")
        .map((entry) => entry.key)
        .sort()
    ).toEqual(EXPECTED.map((entry) => entry.key).sort());
  });

  test("the generic delete cannot be built for them", () => {
    for (const { key } of EXPECTED) {
      expect(() =>
        purgeCandidates(descriptorOf(key), TENANT, new Date())
      ).toThrow();
    }
  });
});

describe("the registry rules of the definer mode", () => {
  const providers = () => descriptorOf("identity_access.auth_providers");
  const problems = (changed: Partial<HighVolumeTableDescriptor>): string =>
    validateLifecycleRegistry([
      {
        key: "identity_access",
        dataLifecycle: [{ ...providers(), ...changed }]
      } as ModuleDescriptor
    ])
      .issues.map((issue) => issue.message)
      .join("\n");

  test("the declared descriptor is valid", () => {
    expect(problems({})).toBe("");
  });

  test("what no function would honor is refused", () => {
    expect(problems({ definerPurge: undefined })).toContain("definerPurge");
    expect(
      problems({
        definerPurge: {
          countFunction: "pg_sleep",
          purgeFunction: "x; DROP TABLE y",
          reason: "r"
        }
      })
    ).toContain("countFunction");
    expect(problems({ purgeableRows: { rows: "all", reason: "r" } })).toContain(
      "purgeableRows"
    );
    expect(
      problems({ restrictionHolds: [{ column: "deleted_by" }] })
    ).toContain("restrictionHolds");
    expect(
      problems({
        archive: {
          archivable: true,
          rationale: "r",
          format: "jsonl",
          port: "local_offline"
        }
      })
    ).toContain("archivable");
    expect(problems({ executionMode: "generic" })).toContain("definerPurge");
  });

  test("a global table takes no legal hold, which is per tenant", () => {
    expect(problems({ scope: "global" })).toContain("legalHold");
  });
});

type Fake = {
  sql: Bun.SQL;
  /** What a transaction callback receives. */
  tx: Bun.SQL;
  statements: { text: string; values: unknown[] }[];
  calls: (fn: string) => unknown[][];
};

/** A `sql` that answers the purge and count functions with scripted numbers. */
function fake(options: { held?: boolean; due?: number } = {}): Fake {
  const statements: { text: string; values: unknown[] }[] = [];
  const left = new Map<string, number>();
  const answer = (text: string, values: unknown[] = []): unknown[] => {
    statements.push({ text, values });

    if (/FROM awcms_data_lifecycle_legal_holds/.test(text)) {
      return options.held
        ? [
            {
              id: crypto.randomUUID(),
              tenant_id: TENANT,
              descriptor_key: null,
              status: "active"
            }
          ]
        : [];
    }
    const fn = /SELECT (awcms_\w+_retention_(?:count|purge))\(/.exec(text)?.[1];

    if (fn) {
      if (fn.endsWith("_count")) return [{ count: options.due ?? 0 }];

      const remaining = left.get(fn) ?? options.due ?? 0;
      left.set(fn, 0);

      return [{ count: remaining }];
    }
    if (/^SELECT count\(\*\)/.test(text.trim())) return [{ count: 0 }];
    // The generic purges of the same run look up the primary key of each table.
    if (/FROM pg_index/.test(text)) return [{ column_name: "id" }];

    return /^\s*INSERT/.test(text) ? [{}] : [];
  };
  const tx = ((first: unknown, ...values: unknown[]) => {
    if (Array.isArray(first) && "raw" in first) {
      return Promise.resolve(
        answer((first as string[]).join("?").trim(), values)
      );
    }

    return first;
  }) as unknown as Bun.SQL & { unsafe: unknown };

  Object.assign(tx, {
    unsafe: async (text: string, values: unknown[]) =>
      answer(text.trim(), values)
  });

  const sql = Object.assign(
    ((first: TemplateStringsArray) =>
      Promise.resolve(answer(first.join("?").trim()))) as unknown as Bun.SQL,
    {
      begin: async (callback: (t: Bun.SQL) => Promise<unknown>) => callback(tx)
    }
  );

  return {
    sql,
    tx,
    statements,
    calls: (fn) =>
      statements
        .filter(({ text }) => text.includes(`${fn}(`))
        .map(({ values }) => values)
  };
}

const noArchive = {
  kind: "local_offline",
  isStoreReady: async () => false,
  write: async () => {
    throw new Error("nothing is archivable here");
  },
  verify: async () => false,
  read: async () => []
} as ArchivePort;

const run = (sql: Bun.SQL, dryRun = false) =>
  runDataLifecycleArchivePurge(
    sql,
    { dryRun, correlationId: "definer-retention" },
    { archivePort: noArchive, tenants: [{ id: TENANT }] }
  );

describe("the engine", () => {
  beforeEach(() => resetDatabaseCircuitBreakerForTests());

  test("the dry run reports what the count function answers", async () => {
    const { tx } = fake({ due: 4 });

    for (const { key, scope } of EXPECTED) {
      if (scope !== "tenant") continue;

      expect(
        await planLifecycleDryRun(tx, descriptorOf(key), TENANT, [], new Date())
      ).toMatchObject({ eligibleCount: 4, purgeableCount: 4, heldCount: 0 });
    }
  });

  test("calls each purge function, and counts the global one once per run", async () => {
    const { sql, statements, calls } = fake({ due: 2 });
    const result = await run(sql);

    const [tenantArgs] = calls("awcms_auth_providers_retention_purge");
    expect(tenantArgs).toHaveLength(3);
    expect(tenantArgs![0]).toBe(TENANT);
    expect(tenantArgs![2]).toBe(1000);
    // The global table has no tenant argument.
    expect(calls("awcms_module_health_checks_retention_purge")[0]).toHaveLength(
      2
    );
    // Once for the rows, once to see that none is left.
    expect(calls("awcms_module_health_checks_retention_purge")).toHaveLength(2);
    expect(result.totalPurged).toBeGreaterThanOrEqual(6);
    expect(
      result.descriptorFailures.filter((failure) =>
        EXPECTED.some(({ key }) => failure.endsWith(key))
      )
    ).toEqual([]);
    // No statement of the worker touches the three tables itself.
    expect(
      statements.filter(({ text }) =>
        /(FROM|UPDATE|INTO) (awcms_auth_providers|awcms_tenant_domains|awcms_module_health_checks)\b/.test(
          text
        )
      )
    ).toEqual([]);
  });

  test("a dry run calls no purge function", async () => {
    const { sql, statements, calls } = fake({ due: 2 });
    const result = await run(sql, true);

    expect(
      statements.filter(({ text }) => /_retention_purge\(/.test(text))
    ).toEqual([]);
    expect(calls("awcms_module_health_checks_retention_count")).toHaveLength(1);
    // A global table records no run row, so the result carries its count.
    expect(result.totalDryRunEligible).toBe(2);
  });

  test("a legal hold stops the tenant tables, not the global one", async () => {
    const { sql, calls } = fake({ held: true, due: 2 });

    await run(sql);

    expect(calls("awcms_auth_providers_retention_purge")).toEqual([]);
    expect(calls("awcms_tenant_domains_retention_purge")).toEqual([]);
    expect(calls("awcms_module_health_checks_retention_purge")).not.toEqual([]);
  });
});

describe("a legal hold and a global table", () => {
  const GLOBAL_WITHOUT_HOLD = [
    "module_management.module_health_checks",
    "identity_access.public_form_challenge_burns"
  ];

  test.each(GLOBAL_WITHOUT_HOLD)(
    "a hold that names %s is refused before any statement",
    async (descriptorKey) => {
      const log: string[] = [];
      const tx = ((strings: TemplateStringsArray) => {
        log.push(strings.join("?"));
        return Promise.resolve([]);
      }) as unknown as Bun.SQL;

      const result = await createLegalHold(tx, TENANT, TENANT, {
        descriptorKey,
        scopeDescription: "Health history of the instance",
        reason: "A regulator asked us to keep these rows",
        authorityReference: "REF-1",
        endsAt: null
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.map((error) => error.field)).toEqual([
          "descriptorKey"
        ]);
        expect(result.errors[0]!.message).toContain("global");
      }
      expect(log).toEqual([]);
    }
  );

  test("the keys a hold can name leave those out and keep the rest", () => {
    const keys = collectHoldableLifecycleDescriptorKeys(listModules());

    for (const key of GLOBAL_WITHOUT_HOLD) expect(keys).not.toContain(key);
    expect(keys).toContain("identity_access.auth_providers");
    expect(keys).toContain("tenant_domain.tenant_domains");
    expect(keys).toContain("edge_cache.purges");
  });

  test("the hold picker of the screen offers only those keys", () => {
    const page = readFileSync("src/pages/admin/data-lifecycle.astro", "utf8");

    expect(page).toContain(
      "const holdTargetKeys = collectHoldableLifecycleDescriptorKeys("
    );
  });
});

describe("sql/1610", () => {
  test("gives the worker no table privilege", () => {
    expect(STATEMENTS).not.toMatch(
      /GRANT (?!EXECUTE|USAGE)[^;]*\bTO (awcms_worker|awcms_setup|awcms_app)\b/
    );
    for (const table of [
      "awcms_auth_providers",
      "awcms_module_health_checks"
    ]) {
      expect(WORKER_ROLE_GRANTS[table] ?? []).toEqual([]);
      expect(WORKER_COLUMN_GRANTS[table]).toBeUndefined();
    }
    expect(WORKER_ROLE_GRANTS.awcms_tenant_domains ?? []).not.toContain(
      "DELETE"
    );
    expect(Object.keys(WORKER_COLUMN_GRANTS.awcms_tenant_domains!)).toEqual([
      "SELECT"
    ]);
  });

  test("puts the age floor inside every function", () => {
    for (const boundary of DEFINER_PURGE_BOUNDARIES) {
      const days = descriptors.find(
        (entry) => entry.tableName === boundary.table
      )!.retentionMinDays;

      for (const pin of boundary.functions) {
        const name = pin.signature.split("(")[0]!;

        expect(bodyOf(name), name).toContain(
          `LEAST(p_cutoff, now() - interval '${days} days')`
        );
      }
    }
  });

  test("keeps a removed row that another row refers to", () => {
    for (const verb of ["count", "purge"]) {
      const providers = bodyOf(`awcms_auth_providers_retention_${verb}`);

      expect(providers).toContain("awcms_external_identities");
      expect(providers).toContain("awcms_oidc_auth_requests");
      expect(bodyOf(`awcms_tenant_domains_retention_${verb}`)).toContain(
        "awcms_engagement_source_domains"
      );
    }
  });

  test("refuses a NULL cutoff, which LEAST would read as the floor", () => {
    for (const boundary of DEFINER_PURGE_BOUNDARIES) {
      for (const pin of boundary.functions) {
        const name = pin.signature.split("(")[0]!;

        expect(flat(bodyOf(name)), name).toMatch(
          /IF p_cutoff IS NULL THEN RAISE EXCEPTION '[^']+' USING ERRCODE = '22004'; END IF;/
        );
      }
    }
  });

  test("a tenant purge function asks for an active legal hold itself", () => {
    for (const { key, table } of EXPECTED.filter((entry) => entry.hold)) {
      expect(flat(bodyOf(`${table}_retention_purge`))).toContain(
        "AND NOT EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h " +
          "WHERE h.tenant_id = p_tenant_id AND h.status = 'active' " +
          `AND (h.descriptor_key IS NULL OR h.descriptor_key = '${key}') )`
      );
      // The count keeps held rows, so a dry run can report them as held.
      expect(bodyOf(`${table}_retention_count`)).not.toContain("legal_holds");
      expect(boundaryOf(table).grants.awcms_data_lifecycle_legal_holds).toEqual(
        { SELECT: ["descriptor_key", "status", "tenant_id"] }
      );
    }
  });

  test("binds a tenant function to the transaction tenant", () => {
    for (const table of ["awcms_auth_providers", "awcms_tenant_domains"]) {
      for (const verb of ["count", "purge"]) {
        const body = bodyOf(`${table}_retention_${verb}`);

        expect(body).toContain("app.current_tenant_id");
        expect(body).toContain("ERRCODE = '42501'");
        expect(body).toContain(".tenant_id = p_tenant_id");
      }
    }
  });
});

describe("security:readiness pins", () => {
  test("cover every function of every descriptor, body for body", () => {
    for (const { table } of EXPECTED) {
      const boundary = boundaryOf(table);
      const { definerPurge } = descriptors.find(
        (entry) => entry.tableName === table
      )!;

      expect(
        boundary.functions.map((pin) => pin.signature.split("(")[0])
      ).toEqual([definerPurge!.countFunction, definerPurge!.purgeFunction]);

      for (const pin of boundary.functions) {
        const name = pin.signature.split("(")[0]!;

        expect(pin.body.sha256, name).toBe(
          new Bun.CryptoHasher("sha256")
            .update(flat(bodyOf(name)))
            .digest("hex")
        );
        expect(pin.owner).toBe(boundary.role);
        expect([...pin.executors].sort()).toEqual([
          "awcms_app",
          "awcms_worker"
        ]);
        expect(STATEMENTS).toContain(
          `REVOKE ALL ON FUNCTION ${pin.signature
            .replaceAll("timestamp with time zone", "timestamptz")
            .replaceAll(",", ", ")} FROM PUBLIC;`
        );
      }
    }
  });

  test("each owner role is narrow, registered and holds what the SQL grants", () => {
    for (const boundary of DEFINER_PURGE_BOUNDARIES) {
      expect(DEFINER_OWNER_ROLES).toContain(boundary.role);
      expect(definerOwnerRoleMatrices()).toContain(boundary.grants);
      expect(STATEMENTS).toMatch(
        new RegExp(
          `CREATE ROLE ${boundary.role}\\s+NOLOGIN NOSUPERUSER NOBYPASSRLS`
        )
      );

      const granted = [
        ...STATEMENTS.matchAll(
          new RegExp(`GRANT ([^;]*?) ON (awcms_\\w+) TO ${boundary.role};`, "g")
        )
      ].map(([, privilege, table]) => `${flat(privilege!)} ${table}`);
      const reviewed = [
        ...Object.entries(boundary.grants).map(
          ([table, { SELECT }]) => `SELECT (${SELECT.join(", ")}) ${table}`
        ),
        `DELETE ${boundary.table}`
      ];

      expect(granted.sort()).toEqual(reviewed.sort());
    }
  });
});

describe("data-lifecycle:worker-grants:check", () => {
  const modules = listModules();

  test("is satisfied by sql/", () => {
    expect(findDefinerPurgeGrantProblems(modules, MIGRATION)).toEqual([]);
  });

  test("reports a function the worker may not execute", () => {
    const without = MIGRATION.replace(
      /GRANT EXECUTE ON FUNCTION awcms_tenant_domains_retention_purge\([^)]*\) TO awcms_worker;/,
      ""
    );

    expect(
      findDefinerPurgeGrantProblems(modules, without).join("\n")
    ).toContain("awcms_tenant_domains_retention_purge");
  });
});

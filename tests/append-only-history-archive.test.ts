/**
 * Issue #1397, owner decision of 2 January 2027: the three append-only histories
 * (business scope assignment events 730 days, tenant status transitions 730
 * days, domain event replays 180 days) are archived and then deleted. A
 * processing restriction of a person a row names holds that row (ADR-0203).
 *
 * What is provable without a database: the descriptors, the order of the
 * archive and purge passes against a fake `sql`, and that `sql/1590` and
 * `security:readiness` say the same. The real roles and floors are in
 * `tests/integration/append-only-history-archive.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { findPurgeableRowsProblems } from "../scripts/data-lifecycle-registry-check";
import {
  APPEND_ONLY_HISTORY_ARCHIVE_FLOOR_POLICIES,
  HISTORY_ARCHIVE_MARK_TRIGGERS,
  RETIRED_TENANT_TABLE_PRIVILEGES,
  WORKER_COLUMN_GRANTS,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import { TENANT_RETENTION_LOCK_NAMESPACE } from "../src/lib/database/tenant-retention-lock";
import { listModules } from "../src/modules";
import type {
  HighVolumeTableDescriptor,
  ModuleDescriptor
} from "../src/modules/_shared/module-contract";
import {
  runDataLifecycleArchivePurge,
  runGenericPurgePass,
  summarizeArchivePurgeOutcome
} from "../src/modules/data-lifecycle/application/archive-purge-job";
import { planLifecycleDryRun } from "../src/modules/data-lifecycle/application/dry-run-planner";
import type { ArchivePort } from "../src/modules/data-lifecycle/domain/archive-port";
import { resolveDataLifecycleConfig } from "../src/modules/data-lifecycle/domain/data-lifecycle-config";
import { validateLifecycleRegistry } from "../src/modules/data-lifecycle/domain/lifecycle-registry";
import { purgeCandidates } from "../src/modules/data-lifecycle/domain/purgeable-rows";
import {
  ARCHIVE_STORE_MARKER,
  createLocalArchiveAdapter
} from "../src/modules/data-lifecycle/infrastructure/local-archive-adapter";

const TENANT = "a1397300-0000-4000-8000-00000000000a";
const PLATFORM = "a1397300-0000-4000-8000-00000000000f";
const MIGRATION = readFileSync(
  "sql/1590_awcms_append_only_history_archive.sql",
  "utf8"
).replace(/--[^\n]*/g, "");
const flat = (value: string) => value.replace(/\s+/g, " ").trim();

const HISTORIES = [
  {
    key: "identity_access.business_scope_assignment_events",
    table: "awcms_business_scope_assignment_events",
    cursor: "occurred_at",
    days: 730
  },
  {
    key: "tenant_admin.tenant_status_transitions",
    table: "awcms_tenant_status_transitions",
    cursor: "created_at",
    days: 730
  },
  {
    key: "domain_event_runtime.event_replays",
    table: "awcms_domain_event_replays",
    cursor: "created_at",
    days: 180
  }
] as const;

const descriptors = listModules().flatMap(
  (module) => module.dataLifecycle ?? []
);
const descriptorOf = (key: string) =>
  descriptors.find((entry) => entry.key === key)!;

describe("the three histories", () => {
  test.each(HISTORIES)(
    "$key is archived, then deleted after $days days",
    ({ key, table, cursor, days }) => {
      const descriptor = descriptorOf(key);

      expect(descriptor.tableName).toBe(table);
      expect(descriptor.executionMode).toBe("generic");
      expect(descriptor.cursorColumn).toBe(cursor);
      expect(descriptor.retentionMinDays).toBe(days);
      expect(descriptor.defaultRetentionDays).toBe(days);
      expect(descriptor.archive).toMatchObject({
        archivable: true,
        format: "jsonl",
        port: "local_offline",
        archivedColumn: "archived_at",
        requiresConfiguredStore: true
      });
      expect(descriptor.deletion.mode).toBe("hard_delete");
      expect(descriptor.purgeableRows?.rows).toBe("all");
      expect(descriptor.legalHold).toEqual({
        applicable: true,
        precedence: "overrides_retention"
      });
    }
  );

  test("a table that needs a configured store needs the mark per row too", () => {
    const descriptor = descriptorOf(HISTORIES[0].key);
    const problems = (changed: HighVolumeTableDescriptor): string =>
      validateLifecycleRegistry([
        {
          key: changed.ownerModuleKey,
          dataLifecycle: [changed]
        } as ModuleDescriptor
      ])
        .issues.map((issue) => issue.message)
        .join("\n");
    const { archivedColumn: _mark, ...unmarked } = descriptor.archive;

    expect(problems(descriptor)).toBe("");
    expect(problems({ ...descriptor, archive: unmarked })).toContain(
      "requiresConfiguredStore"
    );
    expect(
      problems({
        ...descriptor,
        archive: { ...descriptor.archive, archivable: false }
      })
    ).toContain("requiresConfiguredStore");
  });

  test("the state-like columns are named, so a new one fails the gate", () => {
    // Besides the state columns, the columns `restrictionHolds` reads.
    const named: Record<string, string[]> = {
      awcms_business_scope_assignment_events: [
        "actor_tenant_user_id",
        "assignment_id"
      ],
      awcms_tenant_status_transitions: [
        "from_status",
        "to_status",
        "actor_tenant_user_id",
        "actor_tenant_id"
      ],
      awcms_domain_event_replays: ["requested_by"]
    };
    const columns = new Map(
      HISTORIES.map(({ table }) => [
        table as string,
        new Set(["archived_at", "ended_at", ...named[table]!])
      ])
    );
    columns.set(
      "awcms_business_scope_assignments",
      new Set(["tenant_id", "id", "tenant_user_id"])
    );
    const problems = findPurgeableRowsProblems(
      HISTORIES.map(({ key }) => descriptorOf(key)),
      columns
    ).map((issue) => issue.message);

    expect(problems.filter((m) => !m.includes("ended_at"))).toEqual([]);
    expect(problems).toHaveLength(3);
  });
});

describe("no archive store configured", () => {
  const previous = process.env.DATA_LIFECYCLE_ARCHIVE_ROOT_PATH;

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.DATA_LIFECYCLE_ARCHIVE_ROOT_PATH;
    } else {
      process.env.DATA_LIFECYCLE_ARCHIVE_ROOT_PATH = previous;
    }
  });

  test("the default path does not count as configured", () => {
    delete process.env.DATA_LIFECYCLE_ARCHIVE_ROOT_PATH;
    expect(resolveDataLifecycleConfig().archiveStoreConfigured).toBe(false);

    process.env.DATA_LIFECYCLE_ARCHIVE_ROOT_PATH = "   ";
    expect(resolveDataLifecycleConfig().archiveStoreConfigured).toBe(false);

    process.env.DATA_LIFECYCLE_ARCHIVE_ROOT_PATH = "./var/archive";
    expect(resolveDataLifecycleConfig().archiveStoreConfigured).toBe(true);
  });
});

/**
 * A fake `sql` for the whole job: every table is empty except the three
 * histories, which hold one row due for the archive.
 */
function harness(
  options: {
    held?: boolean;
    manifests?: { id: string; artifact_location: string }[];
    uncovered?: number;
    /** The platform operators the due status transitions name. */
    operators?: string[];
    /** Those of them without an open restriction. */
    free?: string[];
  } = {}
) {
  const statements: string[] = [];
  const bound: { text: string; values: unknown[] }[] = [];
  const archived = new Set<string>();

  const answer = (text: string, values: unknown[] = []): unknown[] => {
    statements.push(text);
    bound.push({ text, values });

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
    if (/FROM pg_index/.test(text)) return [{ column_name: "id" }];
    if (/^SELECT DISTINCT r\.actor_tenant_id/.test(text)) {
      return (options.operators ?? []).map((account) => ({
        tenant_id: PLATFORM,
        account
      }));
    }
    if (/current_setting\('app\.current_tenant_id'\)/.test(text)) {
      return [{ tenant_id: TENANT }];
    }
    if (/^SELECT u\.id FROM awcms_tenant_users/.test(text)) {
      return (options.free ?? []).map((id) => ({ id }));
    }
    if (/^SELECT min\(/.test(text)) {
      return [{ first: new Date(0), last: new Date(0) }];
    }
    if (/^SELECT count\(\*\)::int AS uncovered/.test(text)) {
      return [{ uncovered: options.uncovered ?? 0 }];
    }
    if (/^SELECT m\.id/.test(text)) {
      return (
        options.manifests ?? [
          { id: "covering-manifest", artifact_location: "/earlier/artifact" }
        ]
      ).map((row) => ({ ...row, checksum_hex: "abc" }));
    }

    const history = HISTORIES.find(({ table }) =>
      new RegExp(`(FROM|UPDATE) ${table}\\b`).test(text)
    );

    if (!history) {
      return /^\s*INSERT/.test(text) ? [{}] : [];
    }
    if (/^SELECT count\(\*\)/.test(text)) return [{ count: 1 }];
    if (/^SELECT r\.\*/.test(text)) {
      return archived.has(history.table)
        ? []
        : [{ id: crypto.randomUUID(), [history.cursor]: new Date(0) }];
    }
    if (/^UPDATE/.test(text)) {
      archived.add(history.table);

      return [{}];
    }

    return [];
  };
  const tx = ((first: unknown, ...values: unknown[]) => {
    if (Array.isArray(first) && "raw" in first) {
      return Promise.resolve(answer((first as string[]).join("?"), values));
    }

    return first;
  }) as unknown as Bun.SQL & { unsafe: unknown };

  Object.assign(tx, {
    unsafe: async (text: string, values: unknown[]) =>
      answer(text.trim(), values)
  });

  const sql = Object.assign(
    ((first: TemplateStringsArray) =>
      Promise.resolve(answer(first.join("?")))) as unknown as Bun.SQL,
    {
      begin: async (callback: (t: Bun.SQL) => Promise<unknown>) => {
        // Marks where a transaction starts, for the order within one.
        bound.push({ text: "BEGIN", values: [] });

        return callback(tx);
      }
    }
  );
  /** Statements that read, mark or delete rows of one of the three tables. */
  const touching = (pattern: string) =>
    HISTORIES.filter(({ table }) =>
      statements.some((text) =>
        new RegExp(`${pattern} ${table}\\b`).test(text.trim())
      )
    ).map(({ table }) => table as string);

  return { sql, statements, bound, touching };
}

function fakePort(
  options: {
    verifies?: boolean;
    fails?: boolean;
    ready?: boolean;
    broken?: string;
  } = {}
) {
  const written: string[] = [];
  const verified: string[] = [];
  const port: ArchivePort = {
    kind: "local_offline",
    isStoreReady: async () => options.ready ?? true,
    write: async (input) => {
      if (options.fails) throw new Error("no space left on device");
      written.push(input.descriptorKey);

      return {
        artifactLocation: `/archive/${input.descriptorKey}`,
        checksumHex: "abc",
        rowCount: input.rows.length,
        restoreProcedureRef: "README"
      };
    },
    verify: async (location) => {
      verified.push(location);

      return location !== options.broken && (options.verifies ?? true);
    },
    read: async () => []
  };

  return { port, written, verified };
}

const KEYS = HISTORIES.map(({ key }) => key as string);
const TABLES = HISTORIES.map(({ table }) => table as string);
const writtenHistories = (written: string[]) =>
  written.filter((key) => KEYS.includes(key));

function run(
  sql: Bun.SQL,
  archivePort: ArchivePort,
  options: { archiveStoreConfigured?: boolean; dryRun?: boolean } = {}
) {
  return runDataLifecycleArchivePurge(
    sql,
    { dryRun: options.dryRun ?? false, correlationId: "test" },
    {
      archivePort,
      archiveStoreConfigured: options.archiveStoreConfigured,
      tenants: [{ id: TENANT }]
    }
  );
}

describe("archive, verify, then delete", () => {
  beforeEach(() => resetDatabaseCircuitBreakerForTests());

  test("each row is written, read back, marked, and only marked rows go", async () => {
    const { sql, statements, touching } = harness();
    const { port, written, verified } = fakePort();

    const result = await run(sql, port, { archiveStoreConfigured: true });

    expect(result.descriptorFailures).toEqual([]);
    expect(writtenHistories(written).sort()).toEqual([...KEYS].sort());
    expect(
      verified.filter((location) => location !== "/earlier/artifact")
    ).toEqual(written.map((key) => `/archive/${key}`));
    expect(touching("UPDATE").sort()).toEqual([...TABLES].sort());

    for (const table of TABLES) {
      const deletes = statements.filter((text) =>
        text.startsWith(`DELETE FROM ${table} `)
      );

      expect(deletes.length).toBeGreaterThan(0);

      for (const text of deletes) {
        expect(text).toContain("r.archived_at IS NOT NULL");
        expect(text).toContain("LIMIT $");
        expect(text).toContain("r.tenant_id = $1");
      }

      // The mark comes after the read back of the artifact, never before.
      const mark = statements.findIndex((text) =>
        text.startsWith(`UPDATE ${table} `)
      );
      const manifest = statements
        .slice(0, mark)
        .filter((text) =>
          text.includes("awcms_data_lifecycle_archive_manifests")
        );

      expect(manifest.length).toBeGreaterThan(0);
    }
  });

  test("a copy that does not read back marks and deletes nothing", async () => {
    const { sql, touching } = harness();
    const { port } = fakePort({ verifies: false });

    const result = await run(sql, port, { archiveStoreConfigured: true });

    for (const key of KEYS) {
      expect(result.descriptorFailures).toContain(`${TENANT}:${key}`);
    }
    expect(touching("UPDATE")).toEqual([]);
    expect(touching("DELETE FROM")).toEqual([]);
    expect(summarizeArchivePurgeOutcome(result).status).toBe("partial");
  });

  test("a store that cannot be written deletes nothing", async () => {
    const { sql, touching } = harness();

    const result = await run(sql, fakePort({ fails: true }).port, {
      archiveStoreConfigured: true
    });

    expect(result.descriptorFailures.length).toBeGreaterThanOrEqual(3);
    expect(touching("UPDATE")).toEqual([]);
    expect(touching("DELETE FROM")).toEqual([]);
  });

  test.each([undefined, false])(
    "without a configured store (%p) nothing is read, marked or deleted, and the job says so",
    async (archiveStoreConfigured) => {
      const { sql, touching } = harness();
      const { port, written } = fakePort();

      const result = await run(sql, port, { archiveStoreConfigured });

      expect(writtenHistories(written)).toEqual([]);
      expect(touching("SELECT r\\.\\* FROM")).toEqual([]);
      expect(touching("UPDATE")).toEqual([]);
      expect(touching("DELETE FROM")).toEqual([]);
      expect(result.archiveStoreMissing.sort()).toEqual(
        KEYS.map((key) => `${TENANT}:${key}`).sort()
      );

      const outcome = summarizeArchivePurgeOutcome(result);

      expect(outcome.status).toBe("partial");
      expect(outcome.detail).toContain("DATA_LIFECYCLE_ARCHIVE_ROOT_PATH");
    }
  );

  test("a configured store without its marker counts as no store", async () => {
    const { sql, touching } = harness();
    const { port, written } = fakePort({ ready: false });

    const result = await run(sql, port, { archiveStoreConfigured: true });

    expect(writtenHistories(written)).toEqual([]);
    expect(touching("UPDATE")).toEqual([]);
    expect(touching("DELETE FROM")).toEqual([]);
    expect(result.archiveStoreMissing.sort()).toEqual(
      KEYS.map((key) => `${TENANT}:${key}`).sort()
    );
    expect(summarizeArchivePurgeOutcome(result).detail).toContain(
      ARCHIVE_STORE_MARKER
    );
  });

  test("the artifacts covering the rows are read back before the delete, which accepts only those", async () => {
    const { sql, statements, bound } = harness({
      manifests: [
        { id: "good", artifact_location: "/earlier/good" },
        { id: "gone", artifact_location: "/earlier/gone" }
      ]
    });
    const { port, verified } = fakePort({ broken: "/earlier/gone" });

    const result = await run(sql, port, { archiveStoreConfigured: true });

    expect(verified).toContain("/earlier/good");
    expect(verified).toContain("/earlier/gone");

    for (const { key, table } of HISTORIES) {
      expect(result.descriptorFailures).toContain(`${TENANT}:${key}`);

      const deletes = bound.filter(({ text }) =>
        text.startsWith(`DELETE FROM ${table} `)
      );

      expect(deletes.length).toBeGreaterThan(0);
      for (const { text, values } of deletes) {
        // A row needs a covering artifact, and no covering one unverified.
        expect(text).toContain(
          "AND EXISTS (SELECT 1 FROM awcms_data_lifecycle_archive_manifests"
        );
        expect(text).toContain(
          "AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_archive_manifests"
        );
        expect(values).toContain("good");
        expect(values).toContain(key);
      }
    }
    expect(statements.length).toBeGreaterThan(0);
  });

  test("a marked row that no manifest covers is reported, not deleted silently", async () => {
    const { sql } = harness({ manifests: [], uncovered: 1 });
    const { port } = fakePort();

    const result = await run(sql, port, { archiveStoreConfigured: true });

    for (const key of KEYS) {
      expect(result.descriptorFailures).toContain(`${TENANT}:${key}`);
    }
  });

  test("the purge pass refuses such a table without the verified cover", async () => {
    const { sql, statements } = harness();

    await expect(
      runGenericPurgePass(
        sql,
        descriptorOf(HISTORIES[0].key),
        TENANT,
        new Date(),
        "test"
      )
    ).rejects.toThrow(/verified/);
    expect(statements.filter((text) => text.startsWith("DELETE"))).toEqual([]);
  });

  test("a dry run writes nothing", async () => {
    const { sql, touching } = harness();
    const { port, written } = fakePort();

    await run(sql, port, { archiveStoreConfigured: true, dryRun: true });

    expect(written).toEqual([]);
    expect(touching("UPDATE")).toEqual([]);
    expect(touching("DELETE FROM")).toEqual([]);
  });

  test("a legal hold wins, and a held table is not reported as missing a store", async () => {
    for (const archiveStoreConfigured of [true, false]) {
      const { sql, touching } = harness({ held: true });
      const { port, written } = fakePort();

      const result = await run(sql, port, { archiveStoreConfigured });

      expect(written).toEqual([]);
      expect(touching("UPDATE")).toEqual([]);
      expect(touching("DELETE FROM")).toEqual([]);
      expect(result.archiveStoreMissing).toEqual([]);
    }
  });
});

describe("a processing restriction holds the row (ADR-0203)", () => {
  beforeEach(() => resetDatabaseCircuitBreakerForTests());

  const OPEN = "p.status IN ('requested', 'applied')";
  const cutoff = new Date();
  const transitions = () => descriptorOf(HISTORIES[1].key);

  test("each history names every person of its rows", () => {
    expect(
      HISTORIES.map(({ key }) => descriptorOf(key).restrictionHolds)
    ).toEqual([
      [
        { column: "actor_tenant_user_id" },
        {
          column: "tenant_user_id",
          through: {
            table: "awcms_business_scope_assignments",
            match: { id: "assignment_id" }
          }
        }
      ],
      [{ column: "actor_tenant_user_id", tenantColumn: "actor_tenant_id" }],
      [{ column: "requested_by" }]
    ]);
  });

  test("the rows that go leave them out, and the held ones are the rest", () => {
    for (const { key } of [HISTORIES[0], HISTORIES[2]]) {
      const { where, held } = purgeCandidates(
        descriptorOf(key),
        TENANT,
        cutoff
      );

      expect(where).toContain(OPEN);
      expect(where).toContain("o.tenant_id = ");
      expect(held).toContain("IS NOT TRUE");
    }

    const assignment = purgeCandidates(
      descriptorOf(HISTORIES[0].key),
      TENANT,
      cutoff
    ).where;

    expect(assignment).toContain(
      "FROM awcms_business_scope_assignments AS a WHERE a.tenant_id = r.tenant_id AND a.id = r.assignment_id"
    );
    expect(assignment).toContain("o.id = r.actor_tenant_user_id");
    expect(assignment).toContain("o.id = a.tenant_user_id");
  });

  test("an operator of another tenant holds the row unless released by name", () => {
    const none = purgeCandidates(transitions(), TENANT, cutoff);
    const one = purgeCandidates(transitions(), TENANT, cutoff, [
      `${PLATFORM}:op`
    ]);

    expect(none.params.at(-1)).toBe("");
    expect(one.params.at(-1)).toBe(`${PLATFORM}:op`);
    expect(none.where).toContain(
      "(r.actor_tenant_id::text || ':' || r.actor_tenant_user_id::text) = ANY (string_to_array($3, ','))"
    );
  });

  test("a table without the statement is unchanged", () => {
    const { restrictionHolds: _holds, ...plain } = transitions();
    const { where, held, params } = purgeCandidates(plain, TENANT, cutoff);

    expect(held).toBeNull();
    expect(where).toBe("r.tenant_id = $1 AND r.created_at < $2::timestamptz");
    expect(params).toHaveLength(2);
  });

  test("the copy and the delete both ask, before their LIMIT", async () => {
    const { sql, statements } = harness();

    await run(sql, fakePort().port, { archiveStoreConfigured: true });

    for (const table of TABLES) {
      const picked = statements.filter(
        (text) =>
          text.startsWith(`SELECT r.* FROM ${table} `) ||
          text.startsWith(`DELETE FROM ${table} `)
      );

      expect(picked.length).toBeGreaterThan(1);
      for (const text of picked) {
        const asked = text.includes("awcms_tenant_users")
          ? text.indexOf("awcms_tenant_users")
          : text.indexOf("string_to_array(");

        expect(asked).toBeGreaterThan(0);
        expect(asked).toBeLessThan(text.lastIndexOf("LIMIT $"));
      }
    }
  });

  test("the platform tenant is read under its own context and lock, then the context returns", async () => {
    const { sql, statements, bound } = harness({
      operators: ["free", "restricted"],
      free: ["free"]
    });

    const result = await run(sql, fakePort().port, {
      archiveStoreConfigured: true
    });

    expect(result.descriptorFailures).toEqual([]);

    const contexts = bound.filter(({ text }) => text.includes("set_config("));

    expect(contexts.length).toBeGreaterThan(1);
    expect(statements.join()).toContain("pg_advisory_xact_lock_shared");

    const asked = bound.findIndex(({ text }) =>
      text.startsWith("SELECT u.id FROM awcms_tenant_users")
    );

    expect(bound[asked]!.text).toContain(OPEN);
    expect(bound[asked]!.values).toEqual([PLATFORM, "free,restricted"]);
    expect(bound[asked - 1]!.text).toContain("set_config(");

    const table = HISTORIES[1].table;
    const removal = bound.find(({ text }) =>
      text.startsWith(`DELETE FROM ${table} `)
    )!;

    expect(removal.values).toContain(`${PLATFORM}:free`);
    expect(removal.values.join()).not.toContain("restricted");
  });

  test("the copy and the delete lock the platform tenant before they ask about it", async () => {
    const { sql, bound } = harness({ operators: ["free"], free: ["free"] });

    await run(sql, fakePort().port, { archiveStoreConfigured: true });

    const transactions: (typeof bound)[] = [];

    for (const statement of bound) {
      if (statement.text === "BEGIN") transactions.push([]);
      else transactions.at(-1)?.push(statement);
    }

    const table = HISTORIES[1].table;

    for (const start of [
      `SELECT r.* FROM ${table} `,
      `DELETE FROM ${table} `
    ]) {
      const writing = transactions.filter((statements) =>
        statements.some(({ text }) => text.startsWith(start))
      );

      expect(writing.length).toBeGreaterThan(0);
      for (const statements of writing) {
        const locked = statements.findIndex(
          ({ text, values }) =>
            text.includes("pg_advisory_xact_lock_shared") &&
            values.includes(PLATFORM)
        );
        const asked = statements.findIndex(({ text }) =>
          text.startsWith("SELECT u.id FROM awcms_tenant_users")
        );

        expect(locked).toBeGreaterThanOrEqual(0);
        expect(statements[locked]!.values).toEqual([
          TENANT_RETENTION_LOCK_NAMESPACE,
          PLATFORM
        ]);
        expect(locked).toBeLessThan(asked);
      }
    }
  });

  test("the dry run counts the held rows apart, and a wholly held table raises no store alarm", async () => {
    const answers: Record<string, number> = { held: 2, marked: 1, due: 3 };
    const tx = {
      unsafe: async (text: string) => {
        if (text.startsWith("SELECT DISTINCT")) return [];
        if (text.includes("IS NOT TRUE")) return [{ count: answers.held }];
        if (text.includes("r.archived_at IS NOT NULL")) {
          return [{ count: answers.marked }];
        }

        return [{ count: answers.due }];
      }
    } as unknown as Bun.SQL;

    for (const { key } of HISTORIES) {
      expect(
        await planLifecycleDryRun(tx, descriptorOf(key), TENANT, [], new Date())
      ).toMatchObject({
        eligibleCount: 5,
        heldCount: 2,
        purgeableCount: 1,
        blockedCount: 2
      });
    }
  });

  test("the registry refuses a hold no job would read", () => {
    const descriptor = transitions();
    const problems = (changed: Partial<HighVolumeTableDescriptor>): string =>
      validateLifecycleRegistry([
        {
          key: descriptor.ownerModuleKey,
          dataLifecycle: [{ ...descriptor, ...changed }]
        } as ModuleDescriptor
      ])
        .issues.map((issue) => issue.message)
        .join("\n");
    const {
      archivedColumn: _mark,
      requiresConfiguredStore: _store,
      ...unmarked
    } = descriptor.archive;

    expect(problems({ restrictionHolds: [] })).toContain("restrictionHolds");
    expect(
      problems({
        restrictionHolds: [
          {
            column: "a",
            tenantColumn: "b",
            through: { table: "awcms_x", match: { id: "y" } }
          }
        ]
      })
    ).toContain("restrictionHolds");
    expect(problems({ executionMode: "delegated" })).toContain(
      "restrictionHolds needs"
    );
    expect(problems({ archive: unmarked })).toContain("archivedColumn");
    expect(
      findPurgeableRowsProblems(
        [
          {
            ...descriptor,
            restrictionHolds: [{ column: "nobody_id" }]
          }
        ],
        new Map([
          [
            descriptor.tableName,
            new Set(["archived_at", "from_status", "to_status"])
          ]
        ])
      ).map((issue) => issue.message)
    ).toEqual([
      "purgeableRows names awcms_tenant_status_transitions.nobody_id, which does not exist."
    ]);
  });
});

describe("sql/1590", () => {
  test("the worker gets the mark, SELECT and DELETE; the application loses both writes", () => {
    for (const { table } of HISTORIES) {
      expect(MIGRATION).toContain(
        `ADD COLUMN IF NOT EXISTS archived_at timestamptz`
      );
      expect(flat(MIGRATION)).toContain(
        `GRANT SELECT, DELETE ON ${table} TO awcms_worker;`
      );
      expect(flat(MIGRATION)).toContain(
        `GRANT UPDATE (archived_at) ON ${table} TO awcms_worker;`
      );
      // sql/409 already revoked them on the assignment events.
      if (table !== "awcms_business_scope_assignment_events") {
        expect(flat(MIGRATION)).toContain(
          `REVOKE UPDATE, DELETE, TRUNCATE ON ${table} FROM awcms_app;`
        );
      }
    }
    expect(MIGRATION).not.toMatch(/GRANT[^;]*TO\s+awcms_app/);
    expect(MIGRATION).not.toMatch(
      /DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE|BYPASSRLS/i
    );
  });

  test("the floors are RESTRICTIVE, marked rows only, at the approved age", () => {
    expect(APPEND_ONLY_HISTORY_ARCHIVE_FLOOR_POLICIES).toEqual(
      HISTORIES.map(({ table, cursor, days }) => ({
        table,
        policy: `${table}_worker_retention_floor`,
        role: "awcms_worker",
        command: "d",
        expression: `((archived_at IS NOT NULL) AND (${cursor} < (now() - '${days} days'::interval)))`
      }))
    );

    for (const { table, cursor, days } of HISTORIES) {
      expect(flat(MIGRATION)).toContain(
        `CREATE POLICY ${table}_worker_retention_floor ON ${table} AS RESTRICTIVE FOR DELETE TO awcms_worker USING ( archived_at IS NOT NULL AND ${cursor} < now() - interval '${days} days' );`
      );
    }
  });

  test("the application cannot insert a row that is already marked", () => {
    const body = MIGRATION.split("$function$")[1]!;

    expect(HISTORY_ARCHIVE_MARK_TRIGGERS).toHaveLength(3);

    for (const pin of HISTORY_ARCHIVE_MARK_TRIGGERS) {
      expect(flat(pin.body)).toBe(flat(body));
      expect(flat(MIGRATION)).toContain(
        `CREATE TRIGGER ${pin.trigger} BEFORE INSERT OR UPDATE OF archived_at ON ${pin.table} FOR EACH ROW EXECUTE FUNCTION ${pin.fn}();`
      );
    }
  });

  test("security:readiness pins the grants", () => {
    for (const { table } of HISTORIES) {
      expect(RETIRED_TENANT_TABLE_PRIVILEGES[table]).toEqual([
        "SELECT",
        "INSERT"
      ]);
      expect(WORKER_ROLE_GRANTS[table]).toContain("SELECT");
      expect(WORKER_ROLE_GRANTS[table]).toContain("DELETE");
      expect(WORKER_ROLE_GRANTS[table]).not.toContain("UPDATE");
      expect(WORKER_COLUMN_GRANTS[table]).toEqual({
        UPDATE: ["archived_at"]
      });
    }
  });
});

describe("the local archive store", () => {
  let parent = "";

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), "archive-store-"));
  });

  afterEach(() => rmSync(parent, { recursive: true, force: true }));

  const input = (requireStore: boolean) => ({
    descriptorKey: "tenant_admin.tenant_status_transitions",
    tenantId: TENANT,
    format: "jsonl" as const,
    schemaVersion: "1",
    rows: [{ id: "one" }],
    cursorRangeStart: new Date(0),
    cursorRangeEnd: new Date(0),
    requireStore
  });
  const mode = (path: string) => statSync(path).mode & 0o777;

  test("without the marker the store is not ready and the root is never created", async () => {
    const root = join(parent, "unmounted");
    const adapter = createLocalArchiveAdapter(root);

    expect(await adapter.isStoreReady()).toBe(false);
    await expect(adapter.write(input(true))).rejects.toThrow(
      ARCHIVE_STORE_MARKER
    );
    expect(existsSync(root)).toBe(false);

    // An empty mount point exists, and is still not a store.
    expect(await createLocalArchiveAdapter(parent).isStoreReady()).toBe(false);
  });

  test("with the marker it writes directories 0700 and files 0600", async () => {
    writeFileSync(join(parent, ARCHIVE_STORE_MARKER), "");
    const adapter = createLocalArchiveAdapter(parent);

    expect(await adapter.isStoreReady()).toBe(true);

    const written = await adapter.write(input(true));

    expect(
      await adapter.verify(written.artifactLocation, written.checksumHex)
    ).toBe(true);
    expect(mode(written.artifactLocation)).toBe(0o600);
    for (
      let dir = dirname(written.artifactLocation);
      dir !== parent;
      dir = dirname(dir)
    ) {
      expect(mode(dir)).toBe(0o700);
    }
  });
});

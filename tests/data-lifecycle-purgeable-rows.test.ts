/**
 * Issue #2434: a `generic` lifecycle descriptor says which old rows may go. The
 * gate refuses a descriptor that does not, or that overlooks a state column; the
 * engine builds one parameterised clause from the statement.
 */
import { describe, expect, test } from "bun:test";

import {
  findPurgeableRowsProblems,
  isStateColumn
} from "../scripts/data-lifecycle-registry-check";
import { deriveRequiredGrants } from "../scripts/data-lifecycle-worker-grants-check";
import { parseTableColumns } from "../scripts/subject-data-registry-check";
import { listModules } from "../src/modules";
import type {
  HighVolumeTableDescriptor,
  LifecyclePurgeableRows,
  LifecycleRowCondition,
  ModuleDescriptor
} from "../src/modules/_shared/module-contract";
import { validateLifecycleRegistry } from "../src/modules/data-lifecycle/domain/lifecycle-registry";
import {
  MissingPurgeableRowsError,
  purgeCandidates
} from "../src/modules/data-lifecycle/domain/purgeable-rows";

const TENANT = "a2434000-0000-4000-8000-00000000000a";
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");
const generic = listModules()
  .flatMap((module) => module.dataLifecycle ?? [])
  .filter((descriptor) => descriptor.executionMode === "generic");
const real = generic.find((d) => d.key === "newsletter.subscribers")!;

function withStatement(
  purgeableRows: LifecyclePurgeableRows | undefined
): HighVolumeTableDescriptor {
  return { ...real, purgeableRows };
}

function gate(
  descriptor: HighVolumeTableDescriptor,
  sql = "CREATE TABLE IF NOT EXISTS awcms_newsletter_subscribers (\n  id uuid,\n  tenant_id uuid,\n  status text,\n  created_at timestamptz\n);"
): string[] {
  const shape = validateLifecycleRegistry([
    {
      key: descriptor.ownerModuleKey,
      dataLifecycle: [descriptor]
    } as ModuleDescriptor
  ]).issues;

  return [
    ...shape,
    ...findPurgeableRowsProblems(
      [descriptor],
      parseTableColumns([{ name: "x.sql", sql }])
    )
  ].map((issue) => issue.message);
}

describe("the gate", () => {
  test("a table with a status and no statement fails", () => {
    expect(gate(withStatement(undefined)).join()).toContain(
      "requires purgeableRows"
    );
  });

  test("all rows may go: every state-like column has to be named", () => {
    const all = { rows: "all", reason: "test" } as const;
    expect(gate(withStatement(all)).join()).toContain(
      "awcms_newsletter_subscribers.status looks like a state"
    );
    expect(gate(withStatement({ ...all, stateColumns: ["status"] }))).toEqual(
      []
    );
  });

  test("a state column that a later migration adds fails the gate, also as a second clause", () => {
    const sql =
      "CREATE TABLE awcms_newsletter_subscribers (\n  id uuid,\n  tenant_id uuid,\n  status text\n);\nALTER TABLE awcms_newsletter_subscribers\n  ADD COLUMN IF NOT EXISTS note text, -- one; two\n  ADD COLUMN IF NOT EXISTS revoked_at timestamptz;";
    expect(
      gate(
        withStatement({
          rows: "all",
          stateColumns: ["status"],
          reason: "test"
        }),
        sql
      ).join()
    ).toContain("awcms_newsletter_subscribers.revoked_at looks like a state");
  });

  test("a column or table that does not exist fails", () => {
    const messages = gate(
      withStatement({
        rows: "only",
        anyOf: [
          [
            { column: "stats", in: ["pending"] },
            { noRowIn: "awcms_nothing", match: { subscriber_id: "id" } }
          ]
        ],
        reason: "test"
      })
    ).join();
    expect(messages).toContain("awcms_newsletter_subscribers.stats");
    expect(messages).toContain("awcms_nothing.subscriber_id");
    expect(
      gate(
        withStatement({ rows: "all", stateColumns: ["gone_at"], reason: "x" })
      ).join()
    ).toContain("awcms_newsletter_subscribers.gone_at");
  });

  test("an empty list, an empty group and a missing reason fail", () => {
    for (const anyOf of [
      [],
      [[]],
      [[{ column: "status", in: [] }]],
      [[{ noRowIn: "awcms_newsletter_subscribers", match: {} }]],
      [[{ personVia: "awcms_newsletter_subscribers", match: {} }]]
    ]) {
      expect(
        gate(withStatement({ rows: "only", anyOf, reason: "test" })).join()
      ).toContain("at least one entry");
    }
    expect(gate(withStatement({ rows: "none", reason: " " })).join()).toContain(
      "reason is required"
    );
  });

  test("a condition the engine does not know fails, `isNull: false` too", () => {
    for (const condition of [
      { column: "status", isNull: false },
      { column: "created_at", before: "today" },
      { column: "created_at", olderThanDays: 0 },
      { column: "created_at", olderThanDays: 1.5 },
      { column: "created_at", olderThanDays: "365" },
      { column: "status" }
    ]) {
      const statement = {
        rows: "only",
        anyOf: [[condition]],
        reason: "test"
      } as unknown as LifecyclePurgeableRows;

      expect(gate(withStatement(statement)).join()).toContain(
        "a condition must be one of"
      );
      expect(() =>
        purgeCandidates(withStatement(statement), TENANT, CUTOFF)
      ).toThrow(MissingPurgeableRowsError);
    }
  });

  test("a delegated descriptor must not carry a statement the engine never applies", () => {
    expect(
      gate({
        ...withStatement({ rows: "none", reason: "test" }),
        executionMode: "delegated",
        existingAdopter: { purgeFunctionRef: "x", description: "x" }
      }).join()
    ).toContain("must not declare purgeableRows");
  });

  test("names that say a row is in force or over", () => {
    for (const name of [
      "status",
      "customer_state",
      "decision",
      "revoked_at",
      "expires_at",
      "challenge_expires_at",
      "ended_at",
      "confirmed",
      "leased_until"
    ]) {
      expect({ name, state: isStateColumn(name) }).toEqual({
        name,
        state: true
      });
    }
    for (const name of [
      "created_at",
      "updated_at",
      "statement",
      "decided_by"
    ]) {
      expect({ name, state: isStateColumn(name) }).toEqual({
        name,
        state: false
      });
    }
  });

  test("a table whose rows never go needs no DELETE for the worker", () => {
    const entry = deriveRequiredGrants(listModules()).find(
      (r) => r.tableName === "awcms_omes_repository_progress_config"
    );
    expect(entry?.privileges).toEqual(["SELECT"]);
  });
});

describe("an archive mark per row (Issue #2463)", () => {
  const requests = generic.find(
    (d) => d.key === "data_lifecycle.subject_requests"
  )!;
  const table = [
    {
      name: "x.sql",
      sql: "CREATE TABLE IF NOT EXISTS awcms_subject_requests (\n  id uuid,\n  tenant_id uuid,\n  status text,\n  created_at timestamptz,\n  decided_at timestamptz,\n  subject_tenant_user_id uuid\n);"
    }
  ];
  const problems = (descriptor: HighVolumeTableDescriptor): string[] =>
    [
      ...validateLifecycleRegistry([
        {
          key: descriptor.ownerModuleKey,
          dataLifecycle: [descriptor]
        } as ModuleDescriptor
      ]).issues,
      ...findPurgeableRowsProblems([descriptor], parseTableColumns(table))
    ].map((issue) => issue.message);

  test("an archived table that asks about a person has to have the mark", () => {
    const { archivedColumn: _mark, ...archive } = requests.archive;

    expect(problems({ ...requests, archive }).join("\n")).toContain(
      "needs archive.archivedColumn"
    );
  });

  test("the mark needs an archive, and its column has to exist", () => {
    expect(
      problems({
        ...requests,
        archive: { ...requests.archive, archivable: false }
      }).join("\n")
    ).toContain("needs archive.archivable true");
    expect(problems(requests).join("\n")).toContain(
      "awcms_subject_requests.archived_at, which does not exist"
    );
  });

  test("with the mark nothing is held back, without it the archive stops", () => {
    const marked = purgeCandidates(requests, TENANT, CUTOFF);
    const { archivedColumn: _mark, ...archive } = requests.archive;

    expect(marked.archivedColumn).toBe("archived_at");
    expect(marked.archiveBarrier).toBe("");
    expect(
      purgeCandidates({ ...requests, archive }, TENANT, CUTOFF).archiveBarrier
    ).toContain("COALESCE");
  });
});

describe("the decisions", () => {
  const keys = (rows: string) =>
    generic
      .filter((d) => d.purgeableRows?.rows === rows)
      .map((d) => d.key)
      .sort();

  test("the tables that keep some or all old rows", () => {
    expect(keys("none")).toEqual([
      "domain_event_runtime.event_replays",
      "identity_access.business_scope_assignment_events",
      "identity_access.roles",
      "omes_control.repository_progress_config",
      "tenant_admin.offices",
      "tenant_admin.tenant_status_transitions"
    ]);
    expect(keys("only")).toEqual([
      "blog_content.blog_ads",
      "blog_content.blog_menus",
      "blog_content.blog_revisions",
      "blog_content.blog_terms",
      "blog_content.news_portal_ad_placements",
      "data_lifecycle.erasure_notices",
      "data_lifecycle.subject_requests",
      "domain_event_runtime.consumer_effects",
      "hr_workforce.attendance_location_evidence",
      "identity_access.auth_providers",
      "identity_access.delegated_access_grants",
      "identity_access.invitations",
      "identity_access.password_reset_tokens",
      "identity_access.registration_requests",
      "newsletter.subscribers",
      "omes_control.ai_egress_approvals",
      "omes_control.ai_privacy_posture",
      "omes_control.deployments",
      "omes_control.enrollments",
      "omes_control.jobs",
      "omes_control.operation_requests",
      "omes_control.servers",
      "reporting.rebuild_runs",
      "reporting.scheduled_exports",
      "site_search.index_runs",
      "tax.snapshots",
      "tenant_domain.domains"
    ]);
    expect(keys("all").length).toBe(generic.length - 33);
  });
});

describe("the clause", () => {
  test("no statement: the engine refuses instead of falling back to the age", () => {
    expect(() =>
      purgeCandidates(withStatement(undefined), TENANT, CUTOFF)
    ).toThrow(MissingPurgeableRowsError);
    for (const anyOf of [[], [[]], [[{ column: "status", in: [] }]]]) {
      expect(() =>
        purgeCandidates(
          withStatement({ rows: "only", anyOf, reason: "test" }),
          TENANT,
          CUTOFF
        )
      ).toThrow(MissingPurgeableRowsError);
    }
  });

  test("values are bound and names are checked", () => {
    const value = "pending' OR true --";
    const clause = purgeCandidates(
      withStatement({
        rows: "only",
        anyOf: [[{ column: "status", in: [value, "b"] }]],
        reason: "test"
      }),
      TENANT,
      CUTOFF
    );
    expect(clause.where).toBe(
      "r.tenant_id = $1 AND r.created_at < $2::timestamptz AND ((r.status IN ($3, $4)))"
    );
    expect(clause.params).toEqual([TENANT, CUTOFF, value, "b"]);

    const unsafe: LifecycleRowCondition[] = [
      { column: "status; DROP", isNull: true },
      { noRowIn: "pg_authid", match: { a: "id" } },
      { noRowIn: "awcms_x", match: { "a = 1 OR a": "id" } },
      { noRowIn: "awcms_x", match: { a: "id) OR (true" } },
      { personVia: "pg_authid", match: { id: "id" } },
      { personVia: "awcms_x", match: { id: "id) OR (true" } }
    ];
    for (const condition of unsafe) {
      expect(() =>
        purgeCandidates(
          withStatement({ rows: "only", anyOf: [[condition]], reason: "x" }),
          TENANT,
          CUTOFF
        )
      ).toThrow("unsafe");
    }
  });

  test("a row waits when its person is restricted, has asked, or is not found", () => {
    const evidence = generic.find(
      (d) => d.key === "hr_workforce.attendance_location_evidence"
    )!;

    expect(purgeCandidates(evidence, TENANT, CUTOFF).where).toBe(
      "r.tenant_id = $1 AND r.evaluated_at < $2::timestamptz AND ((EXISTS (SELECT 1 FROM awcms_hr_employments AS o WHERE o.tenant_id = r.tenant_id AND o.id = r.employment_id AND NOT EXISTS (SELECT 1 FROM awcms_processing_restrictions AS p WHERE p.tenant_id = o.tenant_id AND p.profile_id = o.profile_id AND p.status IN ('requested', 'applied')))))"
    );
  });

  test("a row without an account asks by its address, in its tenant", () => {
    for (const key of [
      "identity_access.invitations",
      "identity_access.registration_requests"
    ]) {
      const descriptor = generic.find((d) => d.key === key)!;
      const { where } = purgeCandidates(descriptor, TENANT, CUTOFF);

      expect(where).toContain(
        "p.tenant_id = r.tenant_id AND p.status IN ('requested', 'applied') AND r.login_identifier <> '[erased]' AND lower(btrim(i.login_identifier)) = lower(btrim(r.login_identifier))"
      );
      expect(where).toContain(
        "pi.identifier_type = 'email' AND pi.normalized_value = lower(btrim(r.login_identifier))"
      );
    }

    expect(() =>
      purgeCandidates(
        withStatement({
          rows: "only",
          anyOf: [[{ personByAddress: "a) OR (true" }]],
          reason: "x"
        }),
        TENANT,
        CUTOFF
      )
    ).toThrow("unsafe");
  });

  test("an account names its person, and a completed erasure lets the row go", () => {
    const invitations = generic.find(
      (d) => d.key === "identity_access.invitations"
    )!;
    const { where } = purgeCandidates(invitations, TENANT, CUTOFF);

    expect(where).toContain(
      "FROM awcms_tenant_users AS o WHERE o.tenant_id = r.tenant_id AND o.id = r.accepted_tenant_user_id AND EXISTS (SELECT 1 FROM awcms_identities AS i"
    );
    expect(where).toContain("p.profile_id = i.profile_id");
    expect(where).toContain("p.subject_tenant_user_id = o.id");
    expect(where).toContain("r.accepted_tenant_user_id IS NULL");
  });

  test("the table that names the person has to name one", () => {
    expect(
      gate(
        withStatement({
          rows: "only",
          anyOf: [
            [{ personVia: "awcms_newsletter_subscribers", match: { id: "id" } }]
          ],
          reason: "test"
        })
      ).join()
    ).toContain("awcms_newsletter_subscribers.profile_id");
  });

  test("a period of its own is counted from the column (#2449)", () => {
    const clause = purgeCandidates(
      withStatement({
        rows: "only",
        anyOf: [[{ column: "unsubscribed_at", olderThanDays: 365 }]],
        reason: "test"
      }),
      TENANT,
      CUTOFF
    );
    expect(clause.where).toBe(
      "r.tenant_id = $1 AND r.created_at < $2::timestamptz AND ((r.unsubscribed_at < now() - make_interval(days => $3::int)))"
    );
    expect(clause.params).toEqual([TENANT, CUTOFF, 365]);
  });

  test("the age and the tenant are always part of it, in the other table too", () => {
    for (const descriptor of generic) {
      const { where } = purgeCandidates(descriptor, TENANT, CUTOFF);
      expect(where).toStartWith(
        `r.tenant_id = $1 AND r.${descriptor.cursorColumn} < `
      );
      expect(where.split("EXISTS (").length).toBe(
        where.split(/[iop]\.tenant_id = [ro]\.tenant_id/).length
      );
    }
  });
});

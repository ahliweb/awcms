/**
 * What a subject-access export may return WHOLE — Issue #1845 (ADR-0094),
 * contract 4.23.0. The behaviour against a real database is in
 * `tests/integration/subject-export-actor-rows.integration.test.ts`; this file
 * pins the pure half: which columns the plan treats as the person's, that an
 * unclassified column fails CLOSED, and that the stored replay body of a payroll
 * table keeps no actor-stamped row either.
 *
 * MUTATION PROOFS (run, not assumed):
 *
 * - `actorMatches` filtered with `kind === "actor"` (an unclassified column is
 *   then read as the person's) turns "an UNCLASSIFIED column is read as an actor
 *   stamp" RED.
 * - Deleting `kind: "actor"` from `awcms_invitations.invited_by_tenant_user_id`
 *   turns the registry gate and "the invitation the person SENT" RED.
 * - Making `stripPayrollRows` drop `actorStampedRows` handling turns "a payroll
 *   table's actor-stamped rows are stripped" RED.
 * - In `readActorStampedRows`: `IS DISTINCT FROM` -> `<>`, dropping the
 *   NOT-subject clause, disabling the read, and widening the column list to
 *   every column each turn the integration test RED.
 */
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import type { SubjectDataDescriptor } from "../src/modules/_shared/module-contract";
import { buildSubjectPlan } from "../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../src/modules/data-lifecycle/domain/subject-data-registry";
import {
  storedRowIds,
  stripPayrollRows,
  type ExportedTable
} from "../src/modules/data-lifecycle/domain/subject-export-payroll";

const SUBJECT = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  tenantUserId: "00000000-0000-4000-8000-000000000002",
  identityId: "00000000-0000-4000-8000-000000000003",
  profileId: "00000000-0000-4000-8000-000000000004"
};

const ALL = collectSubjectDataDescriptors(listModules());

function entryOf(key: string) {
  const entry = buildSubjectPlan(ALL, SUBJECT).entries.find(
    (candidate) => candidate.key === key
  );
  if (!entry) throw new Error(`no ${key} in the plan`);

  return entry;
}

describe("every exportable descriptor says which rows are the person's", () => {
  test("no exportable registry descriptor has an unclassified column", () => {
    const unclassified = ALL.filter(
      (descriptor) => descriptor.exportable && !descriptor.subjectVia
    ).flatMap((descriptor) =>
      descriptor.subjectColumns
        .filter((column) => column.kind === undefined)
        .map((column) => `${descriptor.key}.${column.column}`)
    );

    expect(unclassified).toEqual([]);
  });
});

describe("the plan splits a row's columns into the person's and the stamps", () => {
  test("the invitation the person SENT or REVOKED is reached through actor columns only", () => {
    const invitations = entryOf("identity_access.invitations");

    expect(invitations.erasureMatches.map((m) => m.column)).toEqual([
      "accepted_tenant_user_id"
    ]);
    expect(invitations.actorMatches.map((m) => m.column).sort()).toEqual([
      "invited_by_tenant_user_id",
      "revoked_by_tenant_user_id"
    ]);
  });

  test("the registration request the person REVIEWED is an actor match; the one their account came from is theirs", () => {
    const registrations = entryOf("identity_access.registration_requests");

    expect(registrations.erasureMatches.map((m) => m.column)).toEqual([
      "created_identity_id"
    ]);
    expect(registrations.actorMatches.map((m) => m.column)).toEqual([
      "reviewed_by_tenant_user_id"
    ]);
  });

  test("a profile that is not the person's is reached by the stamps; the person's own is reached by id", () => {
    const profiles = entryOf("profile_identity.profiles");

    expect(profiles.erasureMatches.map((m) => m.column)).toEqual(["id"]);
    expect(profiles.actorMatches.map((m) => m.column).sort()).toEqual(
      ["created_by", "deleted_by", "restored_by", "updated_by"].sort()
    );
    expect(profiles.actorRowColumns).toEqual(["profile_type"]);
  });

  test("the columns the person's own rows are redacted of are STILL redacted, and the third parties' fields are not on the allow-list", () => {
    for (const key of [
      "identity_access.invitations",
      "identity_access.registration_requests",
      "profile_identity.profiles"
    ]) {
      const entry = entryOf(key);

      for (const column of entry.actorRowColumns) {
        expect(entry.redactedColumns).not.toContain(column);
        expect([
          "login_identifier",
          "display_name",
          "legal_name",
          "token_hash"
        ]).not.toContain(column);
      }
    }
  });

  test("an UNCLASSIFIED column is read as an actor stamp (fail-closed)", () => {
    const descriptor: SubjectDataDescriptor = {
      key: "m.things",
      tableName: "awcms_things",
      ownerModuleKey: "m",
      subjectColumns: [
        { column: "tenant_user_id", references: "tenant_user" },
        {
          column: "owner_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "a long enough sentence to count as a real stated reason for this table"
    };
    const plan = buildSubjectPlan([descriptor], SUBJECT);
    const entry = plan.entries[0]!;

    expect(entry.erasureMatches.map((m) => m.column)).toEqual([
      "owner_tenant_user_id"
    ]);
    expect(entry.actorMatches.map((m) => m.column)).toEqual(["tenant_user_id"]);
  });
});

describe("a table that logs the person's OWN conduct is theirs, whole (review of #1855)", () => {
  test("the six conduct tables are subject-matched, so their `reason` and `note` text is exported", () => {
    for (const [key, column] of [
      ["comments.moderation_events", "actor_user_id"],
      ["domain_event_runtime.domain_event_replays", "requested_by"],
      ["tenant_admin.tenant_status_transitions", "actor_tenant_user_id"],
      ["identity_access.access_policy_events", "actor_tenant_user_id"],
      [
        "identity_access.business_scope_assignment_events",
        "actor_tenant_user_id"
      ],
      ["media_library.news_media_objects", "created_by_tenant_user_id"]
    ] as const) {
      const entry = entryOf(key);

      expect(entry.erasureMatches.map((m) => m.column)).toContain(column);
      // Nothing left to disclose only as metadata, so no stale allow-list.
      expect(entry.actorRowColumns).toEqual([]);
    }

    // The stamps stay actor: deleting somebody else's media is administering it.
    expect(
      entryOf("media_library.news_media_objects").actorMatches.map(
        (m) => m.column
      )
    ).toEqual(["deleted_by"]);
  });

  test("domain events the person only CAUSED are metadata, with the columns that say what happened", () => {
    const events = entryOf("domain_event_runtime.domain_events");

    expect(events.erasureMatches).toEqual([]);
    expect(events.actorRowColumns).toEqual(
      expect.arrayContaining([
        "event_type",
        "event_version",
        "aggregate_type",
        "aggregate_id",
        "producer_module"
      ])
    );
  });
});

describe("a payroll table's stored export body keeps no actor-stamped row", () => {
  const table: ExportedTable = {
    key: "hr_payroll.runs",
    tableName: "awcms_payroll_runs",
    ownerModuleKey: "hr_payroll",
    rows: [{ id: "00000000-0000-4000-8000-0000000000a1" }],
    actorStampedRows: [{ id: "00000000-0000-4000-8000-0000000000a2" }]
  };

  test("a payroll table's actor-stamped rows are stripped, and their ids kept for the replay", () => {
    const [stripped] = stripPayrollRows([table]);

    expect(stripped!.rows).toEqual([]);
    expect(stripped!.actorStampedRows).toEqual([]);
    expect(stripped!.payrollRowIds).toEqual([
      "00000000-0000-4000-8000-0000000000a1",
      "00000000-0000-4000-8000-0000000000a2"
    ]);
    expect(storedRowIds(stripped!)).toEqual(stripped!.payrollRowIds!);
  });

  test("a legacy un-stripped body still yields both classes of id", () => {
    expect(storedRowIds(table)).toEqual([
      "00000000-0000-4000-8000-0000000000a1",
      "00000000-0000-4000-8000-0000000000a2"
    ]);
  });
});
